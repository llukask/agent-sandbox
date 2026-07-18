import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildClaudeCommand,
  buildGuestEnv,
  buildSandboxMemory,
  SANDBOX_MEMORY,
  GUEST_MITM_CA,
} from "../src/vm/runClaude.ts";

test("runs claude under a login shell, skipping permissions by default", () => {
  assert.deepEqual(buildClaudeCommand([]), [
    "/bin/bash",
    "-lc",
    "exec claude '--dangerously-skip-permissions'",
  ]);
});

test("forwards claude passthrough args after the default flag, shell-quoted", () => {
  const cmd = buildClaudeCommand(["-p", "hello world", "--model", "opus"]);
  assert.deepEqual(cmd.slice(0, 2), ["/bin/bash", "-lc"]);
  assert.equal(
    cmd[2],
    "exec claude '--dangerously-skip-permissions' '-p' 'hello world' '--model' 'opus'",
  );
});

// Guard: an arg containing a single quote must not break out of the quoting.
test("safely quotes args containing single quotes", () => {
  const cmd = buildClaudeCommand(["it's"]);
  assert.equal(cmd[2], "exec claude '--dangerously-skip-permissions' 'it'\\''s'");
});

// The default must not be duplicated when the user passes it explicitly.
test("does not duplicate --dangerously-skip-permissions when the user passes it", () => {
  const cmd = buildClaudeCommand(["--dangerously-skip-permissions"]);
  assert.equal(cmd[2], "exec claude '--dangerously-skip-permissions'");
});

// Passing a --permission-mode is the opt-out: we leave the posture to the user.
test("suppresses the default flag when the user sets --permission-mode", () => {
  assert.equal(buildClaudeCommand(["--permission-mode", "plan"])[2], "exec claude '--permission-mode' 'plan'");
  assert.equal(buildClaudeCommand(["--permission-mode=plan"])[2], "exec claude '--permission-mode=plan'");
});

test("guest env sets the MITM CA and persistent home for root-run tools", () => {
  const env = buildGuestEnv({ TERM: "screen-256color" }, "/opt/agent-home");
  assert.equal(env.NODE_EXTRA_CA_CERTS, GUEST_MITM_CA);
  assert.equal(env.IS_SANDBOX, "1");
  assert.equal(env.HOME, "/opt/agent-home");
  assert.equal(env.XDG_CACHE_HOME, "/opt/agent-home/.cache");
  assert.equal(env.XDG_CONFIG_HOME, "/opt/agent-home/.config");
  assert.equal(env.XDG_DATA_HOME, "/opt/agent-home/.local/share");
  assert.equal(env.TERM, "screen-256color");
});

test("falls back to a sane TERM when the host has none", () => {
  assert.equal(buildGuestEnv({}, "/opt/agent-home").TERM, "xterm-256color");
});

// The injected memory must always carry the sandbox notice and point at the
// baked README, so the agent knows where to read the constraints in detail.
test("sandbox memory references the baked README", () => {
  assert.match(SANDBOX_MEMORY, /\/etc\/agent-sandbox\/README\.md/);
  assert.match(SANDBOX_MEMORY, /allowlist/);
});

test("buildSandboxMemory appends the user's global CLAUDE.md when present", () => {
  const out = buildSandboxMemory("# my memory\nbe terse");
  assert.ok(out.startsWith(SANDBOX_MEMORY)); // notice comes first
  assert.match(out, /be terse/);
});

test("buildSandboxMemory is just the notice when there is no user memory", () => {
  assert.equal(buildSandboxMemory(null), SANDBOX_MEMORY);
  assert.equal(buildSandboxMemory("   "), SANDBOX_MEMORY); // blank/whitespace ignored
});
