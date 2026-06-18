import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realpathAllowingMissing } from "../src/realpath.ts";

function tmpDir(): string {
  // realpath the temp root: on macOS /tmp is itself a symlink, which would
  // otherwise make the assertions below compare against the wrong canonical
  // base and pass/fail for the wrong reason.
  return realpathSync(mkdtempSync(join(tmpdir(), "realpath-test-")));
}

// The security-critical case: a path that reaches its target *through* a
// symlinked directory must resolve to the real location, not the lexical one —
// this is what lets config.ts detect an allow-file that actually lives inside
// the workspace despite a path that lexically points elsewhere.
test("resolves symlinked directory components to their real target", () => {
  const root = tmpDir();
  try {
    const real = join(root, "real");
    mkdirSync(real);
    const linkedFile = join(real, "allowed-hosts");
    writeFileSync(linkedFile, "");
    const link = join(root, "link");
    symlinkSync(real, link);

    // Access the file through the symlink; the lexical path is <root>/link/...
    const resolved = realpathAllowingMissing(join(link, "allowed-hosts"));
    assert.equal(resolved, linkedFile);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The allow-file need not exist yet: a missing leaf under a real (or symlinked)
// directory still resolves, with the directory canonicalized.
test("resolves a not-yet-created leaf under a symlinked directory", () => {
  const root = tmpDir();
  try {
    const real = join(root, "real");
    mkdirSync(real);
    const link = join(root, "link");
    symlinkSync(real, link);

    const resolved = realpathAllowingMissing(join(link, "does-not-exist-yet"));
    assert.equal(resolved, join(real, "does-not-exist-yet"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A fully real, existing path is returned canonical and unchanged.
test("returns an existing real path unchanged", () => {
  const root = tmpDir();
  try {
    const f = join(root, "f");
    writeFileSync(f, "");
    assert.equal(realpathAllowingMissing(f), f);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
