import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchAllowFile } from "../src/allowlistWatch.ts";
import { createLogger } from "../src/log.ts";

const log = createLogger(false);

test("loads existing patterns immediately on start", () => {
  const dir = mkdtempSync(join(tmpdir(), "as-watch-"));
  try {
    const file = join(dir, "allowed-hosts");
    writeFileSync(file, "pkg.go.dev\n# note\n*.npmjs.org\n");
    let got: string[] | undefined;
    const stop = watchAllowFile(file, (p) => (got = p), log);
    stop();
    assert.deepEqual(got, ["pkg.go.dev", "*.npmjs.org"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Guard: a missing file must yield an empty list, not throw — it is the
// common case on first run before the agent has written anything.
test("applies an empty list when the file does not exist", () => {
  const dir = mkdtempSync(join(tmpdir(), "as-watch-"));
  try {
    let got: string[] | undefined;
    const stop = watchAllowFile(join(dir, "nope"), (p) => (got = p), log);
    stop();
    assert.deepEqual(got, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
