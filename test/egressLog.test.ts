import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatEvent,
  parseEgressLog,
  summarizeHosts,
  renderReport,
  type EgressEvent,
} from "../src/egressLog.ts";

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
