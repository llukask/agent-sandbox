import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgs, ArgError } from "../src/args.ts";

test("defaults: no flags means empty passthrough and falsey booleans", () => {
  const a = parseArgs([]);
  assert.deepEqual(a.claudeArgs, []);
  assert.equal(a.imageRebuild, false);
  assert.equal(a.printConfig, false);
  assert.deepEqual(a.allowHost, []);
});

test("everything after -- is forwarded verbatim to claude, even claude's own flags", () => {
  const a = parseArgs(["--memory", "8G", "--", "--dangerously-skip-permissions", "-p", "hi"]);
  assert.equal(a.memory, "8G");
  assert.deepEqual(a.claudeArgs, ["--dangerously-skip-permissions", "-p", "hi"]);
});

test("--allow-host is repeatable", () => {
  const a = parseArgs(["--allow-host", "a.com", "--allow-host", "b.com"]);
  assert.deepEqual(a.allowHost, ["a.com", "b.com"]);
});

test("collects scalar flags and the -v short form", () => {
  const a = parseArgs(["--memory", "4G", "--cpus", "8", "--state-dir", "/s", "-v"]);
  assert.equal(a.memory, "4G");
  assert.equal(a.cpus, "8");
  assert.equal(a.stateDir, "/s");
  assert.equal(a.verbose, true);
});

test("--flake captures the devShell reference", () => {
  assert.equal(parseArgs(["--flake", ".#dev"]).flake, ".#dev");
  assert.equal(parseArgs([]).flake, undefined);
});

test("an unknown flag before -- is a hard error", () => {
  assert.throws(() => parseArgs(["--nope"]), ArgError);
});

// Guard: a bare `--` with nothing after it should yield no claude args,
// not undefined.
test("trailing -- with no args yields empty claudeArgs", () => {
  assert.deepEqual(parseArgs(["--", ]).claudeArgs, []);
});
