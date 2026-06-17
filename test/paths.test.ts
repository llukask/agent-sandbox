import { test } from "node:test";
import assert from "node:assert/strict";
import { resolvePaths } from "../src/paths.ts";

test("falls back to ~/.local/state, ~/.cache, ~/.config when XDG vars unset", () => {
  const p = resolvePaths({}, "/home/lukas");
  assert.equal(p.stateDir, "/home/lukas/.local/state/agent-sandbox");
  assert.equal(p.cacheDir, "/home/lukas/.cache/agent-sandbox");
  assert.equal(p.configDir, "/home/lukas/.config/agent-sandbox");
});

test("honours XDG_STATE_HOME / XDG_CACHE_HOME / XDG_CONFIG_HOME when set", () => {
  const p = resolvePaths(
    { XDG_STATE_HOME: "/xstate", XDG_CACHE_HOME: "/xcache", XDG_CONFIG_HOME: "/xconfig" },
    "/home/lukas",
  );
  assert.equal(p.stateDir, "/xstate/agent-sandbox");
  assert.equal(p.cacheDir, "/xcache/agent-sandbox");
  assert.equal(p.configDir, "/xconfig/agent-sandbox");
});

// Guard: an empty env var must not produce a path rooted at "/agent-sandbox".
test("treats empty XDG vars as unset", () => {
  const p = resolvePaths({ XDG_STATE_HOME: "" }, "/home/lukas");
  assert.equal(p.stateDir, "/home/lukas/.local/state/agent-sandbox");
});
