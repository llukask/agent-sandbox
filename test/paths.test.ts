import { test } from "node:test";
import assert from "node:assert/strict";
import { resolvePaths } from "../src/paths.ts";

test("falls back to ~/.local/state, ~/.cache, ~/.local/share, ~/.config when XDG vars unset", () => {
  const p = resolvePaths({}, "/home/user");
  assert.equal(p.stateDir, "/home/user/.local/state/agent-sandbox");
  assert.equal(p.cacheDir, "/home/user/.cache/agent-sandbox");
  assert.equal(p.dataDir, "/home/user/.local/share/agent-sandbox");
  assert.equal(p.configDir, "/home/user/.config/agent-sandbox");
});

test("honours XDG_STATE_HOME / XDG_CACHE_HOME / XDG_DATA_HOME / XDG_CONFIG_HOME when set", () => {
  const p = resolvePaths(
    {
      XDG_STATE_HOME: "/xstate",
      XDG_CACHE_HOME: "/xcache",
      XDG_DATA_HOME: "/xdata",
      XDG_CONFIG_HOME: "/xconfig",
    },
    "/home/user",
  );
  assert.equal(p.stateDir, "/xstate/agent-sandbox");
  assert.equal(p.cacheDir, "/xcache/agent-sandbox");
  assert.equal(p.dataDir, "/xdata/agent-sandbox");
  assert.equal(p.configDir, "/xconfig/agent-sandbox");
});

// Guard: an empty env var must not produce a path rooted at "/agent-sandbox".
test("treats empty XDG vars as unset", () => {
  const p = resolvePaths({ XDG_STATE_HOME: "" }, "/home/user");
  assert.equal(p.stateDir, "/home/user/.local/state/agent-sandbox");
});
