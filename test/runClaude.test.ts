import { test } from "node:test";
import assert from "node:assert/strict";
import { buildClaudeCommand, buildGuestEnv, GUEST_MITM_CA } from "../src/vm/runClaude.ts";

test("runs claude under a login shell, exec-ing to inherit the pty", () => {
  assert.deepEqual(buildClaudeCommand([]), ["/bin/bash", "-lc", "exec claude"]);
});

test("forwards claude passthrough args, shell-quoted", () => {
  const cmd = buildClaudeCommand(["-p", "hello world", "--model", "opus"]);
  assert.deepEqual(cmd.slice(0, 2), ["/bin/bash", "-lc"]);
  assert.equal(cmd[2], "exec claude '-p' 'hello world' '--model' 'opus'");
});

// Guard: an arg containing a single quote must not break out of the quoting.
test("safely quotes args containing single quotes", () => {
  const cmd = buildClaudeCommand(["it's"]);
  assert.equal(cmd[2], "exec claude 'it'\\''s'");
});

test("guest env sets the MITM CA and IS_SANDBOX (skip-permissions as root)", () => {
  const env = buildGuestEnv({ TERM: "screen-256color" }, "/root");
  assert.equal(env.NODE_EXTRA_CA_CERTS, GUEST_MITM_CA);
  assert.equal(env.IS_SANDBOX, "1");
  assert.equal(env.HOME, "/root");
  assert.equal(env.TERM, "screen-256color");
});

test("falls back to a sane TERM when the host has none", () => {
  assert.equal(buildGuestEnv({}, "/root").TERM, "xterm-256color");
});
