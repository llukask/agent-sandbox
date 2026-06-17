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
 * connection — fine for diagnostics, but the file grows unbounded; rotation is
 * left as future work (see SESSION.md).
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { HttpIpAllowInfo } from "@earendil-works/gondolin";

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

/**
 * A recorder for the connection gate: appends each egress decision to
 * `filePath` as JSONL. Never throws — a diagnostics write must not break the
 * gate. `now` is injectable for tests.
 */
export function createEgressRecorder(
  filePath: string,
  workspace: string,
  now: () => Date = () => new Date(),
): (info: HttpIpAllowInfo, allowed: boolean) => void {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
  } catch {
    // best-effort; the append below will simply fail and be swallowed
  }
  return (info, allowed) => {
    const event: EgressEvent = {
      time: now().toISOString(),
      decision: allowed ? "allow" : "deny",
      hostname: info.hostname,
      port: info.port,
      protocol: info.protocol,
      ip: info.ip,
      workspace,
    };
    try {
      appendFileSync(filePath, formatEvent(event));
    } catch {
      // drop the record on IO failure rather than disrupt egress
    }
  };
}
