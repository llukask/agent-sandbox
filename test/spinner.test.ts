import { test } from "node:test";
import assert from "node:assert/strict";
import { startSpinner } from "../src/spinner.ts";

function fakeStream(isTTY: boolean) {
  const writes: string[] = [];
  return { isTTY, writes, write: (s: string) => (writes.push(s), true) };
}

// Piped/redirected output must stay clean: one prefixed line, no escape codes.
test("non-TTY prints the label once and animates nothing", () => {
  const s = fakeStream(false);
  const spinner = startSpinner("booting…", s as never);
  spinner.stop();
  assert.deepEqual(s.writes, ["agent-sandbox: booting…\n"]);
  assert.ok(!s.writes.some((w) => w.includes("\x1b")));
});

test("non-TTY stop(final) prints the final line", () => {
  const s = fakeStream(false);
  startSpinner("booting…", s as never).stop("ready");
  assert.deepEqual(s.writes, ["agent-sandbox: booting…\n", "agent-sandbox: ready\n"]);
});

// On a TTY it hides the cursor and, on stop, clears the line and restores it.
test("TTY hides the cursor, renders a frame, and cleans up on stop", () => {
  const s = fakeStream(true);
  const spinner = startSpinner("booting…", s as never);
  assert.equal(s.writes[0], "\x1b[?25l"); // cursor hidden first
  assert.match(s.writes[1], /booting…$/); // initial frame rendered
  spinner.stop();
  assert.ok(s.writes.at(-1)!.includes("\x1b[?25h")); // cursor restored last
});

// Idempotent: a double stop (e.g. error path then finally) must not double-write.
test("stop is idempotent", () => {
  const s = fakeStream(true);
  const spinner = startSpinner("x", s as never);
  spinner.stop();
  const count = s.writes.length;
  spinner.stop();
  assert.equal(s.writes.length, count);
});
