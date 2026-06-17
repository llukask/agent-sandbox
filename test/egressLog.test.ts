import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HttpIpAllowInfo } from "@earendil-works/gondolin";
import {
  formatEvent,
  parseEgressLog,
  summarizeHosts,
  renderReport,
  dailyLogName,
  parseLogDate,
  expiredLogs,
  pruneEgressLogs,
  readEgressEvents,
  clearEgressLogs,
  createEgressRecorder,
  type EgressEvent,
} from "../src/egressLog.ts";

const ipInfo = (hostname: string): HttpIpAllowInfo => ({
  hostname,
  ip: "1.2.3.4",
  family: 4,
  port: 443,
  protocol: "https",
});

function event(
  decision: "allow" | "deny",
  hostname: string,
  time: string,
  workspace = "/ws",
): EgressEvent {
  return { time, decision, hostname, port: 443, protocol: "https", ip: "1.2.3.4", workspace };
}

const deny = (h: string, t: string, w?: string) => event("deny", h, t, w);

test("formatEvent emits one newline-terminated JSON line that round-trips", () => {
  const e = deny("blocked.example", "2026-06-17T10:00:00.000Z");
  const line = formatEvent(e);
  assert.ok(line.endsWith("\n"));
  assert.deepEqual(parseEgressLog(line), [e]);
});

// A crash mid-write, an editor poking the file, etc. must not abort the report.
test("parseEgressLog skips blank and malformed lines without throwing", () => {
  const good = formatEvent(deny("a.example", "2026-06-17T10:00:00.000Z"));
  const content = good + "  \nnot json\n{\"partial\":true}\n" + good;
  const events = parseEgressLog(content);
  assert.equal(events.length, 2);
  assert.ok(events.every((e) => e.hostname === "a.example"));
});

test("summarizeHosts aggregates by host with count, first/last seen, workspaces", () => {
  const events = [
    deny("x.example", "2026-06-17T10:00:00.000Z", "/ws/a"),
    deny("x.example", "2026-06-17T10:05:00.000Z", "/ws/b"),
    deny("x.example", "2026-06-17T09:00:00.000Z", "/ws/a"),
    deny("y.example", "2026-06-17T11:00:00.000Z", "/ws/a"),
  ];
  const summary = summarizeHosts(events, "deny");
  // most-recent-first: y (11:00) outranks x (last seen 10:05)
  assert.deepEqual(summary.map((s) => s.hostname), ["y.example", "x.example"]);
  const x = summary.find((s) => s.hostname === "x.example")!;
  assert.equal(x.count, 3);
  assert.equal(x.firstSeen, "2026-06-17T09:00:00.000Z");
  assert.equal(x.lastSeen, "2026-06-17T10:05:00.000Z");
  assert.deepEqual(x.workspaces, ["/ws/a", "/ws/b"]);
});

// allow and deny share one log; each view filters to its own decision so the
// denied report never bleeds allowed hosts (and vice versa).
test("summarizeHosts filters strictly by decision", () => {
  const events = [
    deny("d.example", "2026-06-17T10:00:00.000Z"),
    event("allow", "ok.example", "2026-06-17T10:01:00.000Z"),
  ];
  assert.deepEqual(summarizeHosts(events, "deny").map((s) => s.hostname), ["d.example"]);
  assert.deepEqual(summarizeHosts(events, "allow").map((s) => s.hostname), ["ok.example"]);
});

test("renderReport lists each host with its count; friendly when empty", () => {
  assert.match(renderReport([], "deny"), /No denied egress/i);
  assert.match(renderReport([], "allow"), /No allowed egress/i);
  const report = renderReport(
    summarizeHosts(
      [
        deny("blocked.example", "2026-06-17T10:00:00.000Z"),
        deny("blocked.example", "2026-06-17T10:01:00.000Z"),
      ],
      "deny",
    ),
    "deny",
  );
  assert.match(report, /blocked\.example/);
  assert.match(report, /\b2\b/);
});

test("dailyLogName / parseLogDate use the UTC date and round-trip", () => {
  // 23:30Z stays on the same UTC day (no local-time drift).
  assert.equal(dailyLogName(new Date("2026-06-17T23:30:00.000Z")), "egress-2026-06-17.jsonl");
  assert.equal(parseLogDate("egress-2026-06-17.jsonl"), "2026-06-17");
  assert.equal(parseLogDate("egress.jsonl"), null);
  assert.equal(parseLogDate("notes.txt"), null);
});

test("expiredLogs flags only daily logs older than the retention window", () => {
  const today = new Date("2026-06-17T12:00:00.000Z");
  const names = [
    "egress-2026-06-17.jsonl", // today
    "egress-2026-06-10.jsonl", // exactly 7 days → kept (not strictly older)
    "egress-2026-06-09.jsonl", // 8 days → expired
    "egress-2026-01-01.jsonl", // ancient → expired
    "egress.jsonl", // not a daily log → ignored
    "other.txt",
  ];
  assert.deepEqual(expiredLogs(names, today).sort(), [
    "egress-2026-01-01.jsonl",
    "egress-2026-06-09.jsonl",
  ]);
});

test("the recorder writes one file per UTC day and reads back across files", () => {
  const dir = mkdtempSync(join(tmpdir(), "as-egress-"));
  try {
    let clock = new Date("2026-06-17T10:00:00.000Z");
    const rec = createEgressRecorder(dir, "/ws", () => clock);
    rec(ipInfo("a.example"), false);
    clock = new Date("2026-06-18T10:00:00.000Z");
    rec(ipInfo("b.example"), true);

    const files = readdirSync(dir).filter((n) => parseLogDate(n)).sort();
    assert.deepEqual(files, ["egress-2026-06-17.jsonl", "egress-2026-06-18.jsonl"]);

    const events = readEgressEvents(dir);
    assert.deepEqual(events.map((e) => e.hostname), ["a.example", "b.example"]);
    assert.deepEqual(events.map((e) => e.decision), ["deny", "allow"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pruneEgressLogs removes logs older than 7 days, keeping the rest", () => {
  const dir = mkdtempSync(join(tmpdir(), "as-egress-"));
  try {
    for (const d of ["2026-06-01", "2026-06-09", "2026-06-10", "2026-06-17"]) {
      writeFileSync(join(dir, `egress-${d}.jsonl`), "");
    }
    const removed = pruneEgressLogs(dir, new Date("2026-06-17T00:00:00.000Z")).sort();
    assert.deepEqual(removed, ["egress-2026-06-01.jsonl", "egress-2026-06-09.jsonl"]);
    assert.deepEqual(readdirSync(dir).sort(), ["egress-2026-06-10.jsonl", "egress-2026-06-17.jsonl"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the recorder prunes expired logs on startup", () => {
  const dir = mkdtempSync(join(tmpdir(), "as-egress-"));
  try {
    writeFileSync(join(dir, "egress-2026-06-01.jsonl"), ""); // ancient
    createEgressRecorder(dir, "/ws", () => new Date("2026-06-17T10:00:00.000Z"));
    assert.ok(!existsSync(join(dir, "egress-2026-06-01.jsonl")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clearEgressLogs removes every daily log but leaves other files", () => {
  const dir = mkdtempSync(join(tmpdir(), "as-egress-"));
  try {
    writeFileSync(join(dir, "egress-2026-06-16.jsonl"), "");
    writeFileSync(join(dir, "egress-2026-06-17.jsonl"), "");
    writeFileSync(join(dir, "keep.txt"), "x");
    assert.equal(clearEgressLogs(dir), 2);
    assert.deepEqual(readdirSync(dir), ["keep.txt"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
