/**
 * Structured egress-decision log.
 *
 * The connection gate (see vm/createVm.ts) records every egress decision —
 * both allowed and denied hosts — as JSON Lines in the state dir. Denials are
 * the usual cause of an agent's network request failing, so the `egress`
 * subcommand surfaces them; allowed hosts are kept too, for an informational
 * view of what the sandbox actually reached.
 *
 * The pure shaping (format/parse/summarize/render) lives here and is unit
 * tested; the file append is a thin side effect (createEgressRecorder).
 *
 * Logging both decisions means an active session writes a line per outbound
 * connection, so the log is rotated: one file per UTC day
 * (`egress-YYYY-MM-DD.jsonl`) in a dedicated dir, with files older than the
 * retention window pruned on startup and on day rollover.
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { HttpIpAllowInfo } from "@earendil-works/gondolin";

/** Days of daily egress logs to retain; older files are pruned. */
export const EGRESS_RETENTION_DAYS = 7;

const DAILY_RE = /^egress-(\d{4}-\d{2}-\d{2})\.jsonl$/;

export type EgressDecision = "allow" | "deny";

export interface EgressEvent {
  /** ISO-8601 UTC timestamp (lexicographically sortable) */
  time: string;
  decision: EgressDecision;
  hostname: string;
  port: number;
  protocol: string;
  ip: string;
  /** host path of the workspace whose sandbox made the request */
  workspace: string;
}

export interface HostSummary {
  hostname: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  /** distinct workspaces that reached this host, sorted */
  workspaces: string[];
}

/** Serialize one event as a single JSON Lines record (newline-terminated). */
export function formatEvent(event: EgressEvent): string {
  return JSON.stringify(event) + "\n";
}

/**
 * Parse a JSONL egress log, skipping blank and malformed lines (a partially
 * written final line must never abort the report).
 */
export function parseEgressLog(content: string): EgressEvent[] {
  const events: EgressEvent[] = [];
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (isEgressEvent(obj)) events.push(obj);
  }
  return events;
}

function isEgressEvent(obj: unknown): obj is EgressEvent {
  if (typeof obj !== "object" || obj === null) return false;
  const e = obj as Record<string, unknown>;
  return typeof e.hostname === "string" && typeof e.time === "string";
}

/**
 * Aggregate events of one decision by host: how many times, the first and last
 * time, and which workspaces. Sorted most-recent-first (then by count, then
 * host) so the freshest event is at the top.
 */
export function summarizeHosts(
  events: readonly EgressEvent[],
  decision: EgressDecision,
): HostSummary[] {
  const byHost = new Map<string, { count: number; first: string; last: string; ws: Set<string> }>();
  for (const e of events) {
    if (e.decision !== decision) continue;
    const cur = byHost.get(e.hostname);
    if (cur === undefined) {
      byHost.set(e.hostname, { count: 1, first: e.time, last: e.time, ws: new Set([e.workspace]) });
    } else {
      cur.count += 1;
      if (e.time < cur.first) cur.first = e.time;
      if (e.time > cur.last) cur.last = e.time;
      cur.ws.add(e.workspace);
    }
  }
  const out: HostSummary[] = [...byHost.entries()].map(([hostname, v]) => ({
    hostname,
    count: v.count,
    firstSeen: v.first,
    lastSeen: v.last,
    workspaces: [...v.ws].sort(),
  }));
  out.sort((a, b) =>
    b.lastSeen.localeCompare(a.lastSeen) || b.count - a.count || a.hostname.localeCompare(b.hostname),
  );
  return out;
}

/** Human-readable table for the `egress` subcommand. */
export function renderReport(summary: readonly HostSummary[], decision: EgressDecision): string {
  const label = decision === "deny" ? "denied" : "allowed";
  if (summary.length === 0) {
    return decision === "deny"
      ? "No denied egress recorded. Hosts the sandbox blocks will appear here;\nadd them to an allow-file to permit access."
      : "No allowed egress recorded yet.";
  }
  const header = { hostname: "HOST", count: label === "denied" ? "DENIALS" : "REQUESTS", lastSeen: "LAST SEEN (UTC)" };
  const rows = summary.map((h) => ({ hostname: h.hostname, count: String(h.count), lastSeen: h.lastSeen }));
  const wHost = Math.max(header.hostname.length, ...rows.map((r) => r.hostname.length));
  const wCount = Math.max(header.count.length, ...rows.map((r) => r.count.length));
  const fmt = (r: { hostname: string; count: string; lastSeen: string }) =>
    `${r.hostname.padEnd(wHost)}  ${r.count.padStart(wCount)}  ${r.lastSeen}`;
  return [fmt(header), ...rows.map(fmt)].join("\n");
}

/** UTC date (YYYY-MM-DD) component of a Date. */
function utcDateStamp(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Filename of the daily egress log for `date` (by UTC date). */
export function dailyLogName(date: Date): string {
  return `egress-${utcDateStamp(date)}.jsonl`;
}

/** The YYYY-MM-DD a daily-log filename is for, or null if it isn't one. */
export function parseLogDate(filename: string): string | null {
  const m = DAILY_RE.exec(filename);
  return m ? m[1] : null;
}

/**
 * Of `filenames`, the daily logs strictly older than `maxAgeDays` relative to
 * `today` (by UTC date). Non-matching names are ignored. Pure.
 */
export function expiredLogs(
  filenames: readonly string[],
  today: Date,
  maxAgeDays = EGRESS_RETENTION_DAYS,
): string[] {
  const todayMid = Date.parse(utcDateStamp(today) + "T00:00:00.000Z");
  const expired: string[] = [];
  for (const name of filenames) {
    const date = parseLogDate(name);
    if (date === null) continue;
    const ageDays = (todayMid - Date.parse(date + "T00:00:00.000Z")) / 86_400_000;
    if (ageDays > maxAgeDays) expired.push(name);
  }
  return expired;
}

/** Remove daily logs older than the retention window; returns removed names. */
export function pruneEgressLogs(
  dir: string,
  today: Date,
  maxAgeDays = EGRESS_RETENTION_DAYS,
): string[] {
  const expired = expiredLogs(listDir(dir), today, maxAgeDays);
  for (const name of expired) {
    try {
      rmSync(join(dir, name), { force: true });
    } catch {
      // best-effort prune; a stuck file must not break the run
    }
  }
  return expired;
}

/** All events across the daily logs in `dir`, oldest file first. */
export function readEgressEvents(dir: string): EgressEvent[] {
  const daily = listDir(dir)
    .filter((n) => parseLogDate(n) !== null)
    .sort();
  const events: EgressEvent[] = [];
  for (const name of daily) {
    try {
      events.push(...parseEgressLog(readFileSync(join(dir, name), "utf8")));
    } catch {
      // skip an unreadable day rather than abort the whole report
    }
  }
  return events;
}

/** Delete every daily log in `dir`; returns how many were removed. */
export function clearEgressLogs(dir: string): number {
  const daily = listDir(dir).filter((n) => parseLogDate(n) !== null);
  for (const name of daily) {
    try {
      rmSync(join(dir, name), { force: true });
    } catch {
      // best-effort
    }
  }
  return daily.length;
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return []; // dir absent → empty
  }
}

/**
 * A recorder for the connection gate: appends each egress decision to the
 * current day's log in `dir` as JSONL, pruning expired daily logs on startup
 * and whenever the UTC day rolls over mid-session. Never throws — a
 * diagnostics write must not break the gate. `now` is injectable for tests.
 */
export function createEgressRecorder(
  dir: string,
  workspace: string,
  now: () => Date = () => new Date(),
): (info: HttpIpAllowInfo, allowed: boolean) => void {
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // best-effort; appends below will simply fail and be swallowed
  }

  // Resolve the day's file, re-pruning when the day changes (and at startup).
  let currentDay = "";
  const dayFile = (date: Date): string => {
    const name = dailyLogName(date);
    if (name !== currentDay) {
      currentDay = name;
      pruneEgressLogs(dir, date);
    }
    return join(dir, name);
  };
  dayFile(now()); // prime + prune for today at creation

  return (info, allowed) => {
    const date = now();
    const file = dayFile(date);
    const event: EgressEvent = {
      time: date.toISOString(),
      decision: allowed ? "allow" : "deny",
      hostname: info.hostname,
      port: info.port,
      protocol: info.protocol,
      ip: info.ip,
      workspace,
    };
    try {
      appendFileSync(file, formatEvent(event));
    } catch {
      // drop the record on IO failure rather than disrupt egress
    }
  };
}
