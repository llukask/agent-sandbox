import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveConfig, ConfigError } from "../src/config.ts";
import { parseArgs } from "../src/args.ts";

function resolve(argv: string[], env: NodeJS.ProcessEnv = {}, workspace = "/home/lukas/dev/proj") {
  return resolveConfig({
    args: parseArgs(argv),
    env,
    homedir: "/home/lukas",
    workspaceHostPath: workspace,
  });
}

test("defaults are applied when nothing is specified", () => {
  const c = resolve([]);
  assert.equal(c.memory, "24G");
  assert.equal(c.cpus, 12);
  assert.equal(c.networkMode, "dev");
  assert.equal(c.mountConfig, "full");
  assert.equal(c.guestHome, "/root");
});

test("precedence: flags override env which overrides defaults", () => {
  const env = { AGENT_SANDBOX_MEMORY: "8G", AGENT_SANDBOX_CPUS: "2" };
  const c = resolve(["--memory", "4G"], env);
  assert.equal(c.memory, "4G"); // flag wins
  assert.equal(c.cpus, 2); // env wins over default
});

test("derives host config paths from the home directory", () => {
  const c = resolve([]);
  assert.equal(c.hostClaudeDir, "/home/lukas/.claude");
  assert.equal(c.hostClaudeJson, "/home/lukas/.claude.json");
});

test("resolves the allowlist for the chosen mode plus extra hosts", () => {
  const c = resolve(["--network", "minimal", "--allow-host", "x.dev"]);
  assert.ok(c.allowedHosts.includes("api.anthropic.com"));
  assert.ok(c.allowedHosts.includes("x.dev"));
  assert.ok(!c.allowedHosts.includes("github.com"));
});

test("rejects mounting / or the home directory as workspace", () => {
  assert.throws(() => resolve([], {}, "/"), ConfigError);
  assert.throws(() => resolve([], {}, "/home/lukas"), ConfigError);
});

test("rejects malformed memory and cpus", () => {
  assert.throws(() => resolve(["--memory", "2gigs"]), ConfigError);
  assert.throws(() => resolve(["--cpus", "0"]), ConfigError);
  assert.throws(() => resolve(["--cpus", "two"]), ConfigError);
});

test("rejects an unknown network mode", () => {
  assert.throws(() => resolve(["--network", "wild"]), ConfigError);
});

test("default allow-file lives in the workspace and is masked read-only", () => {
  const c = resolve([]);
  assert.equal(c.allowFile, "/home/lukas/dev/proj/.agent-sandbox/allowed-hosts");
  assert.equal(c.allowConfigMountHostDir, "/home/lukas/dev/proj/.agent-sandbox");
});

test("--allow-file outside the workspace is used and needs no RO mount", () => {
  const c = resolveConfig({
    args: parseArgs([]),
    env: {},
    homedir: "/home/lukas",
    workspaceHostPath: "/home/lukas/dev/proj",
    allowFileOverride: "/etc/agent-sandbox/hosts",
  });
  assert.equal(c.allowFile, "/etc/agent-sandbox/hosts");
  assert.equal(c.allowConfigMountHostDir, undefined);
});

// Guard: an allow-file inside the RW workspace would be agent-writable, so it
// must be refused — that is the whole point of this feature.
test("refuses --allow-file inside the workspace", () => {
  assert.throws(
    () =>
      resolveConfig({
        args: parseArgs([]),
        env: {},
        homedir: "/home/lukas",
        workspaceHostPath: "/home/lukas/dev/proj",
        allowFileOverride: "/home/lukas/dev/proj/sub/hosts",
      }),
    ConfigError,
  );
});

test("user-level allow-file defaults to the config dir (outside any workspace)", () => {
  const c = resolve([]);
  assert.equal(c.userAllowFile, "/home/lukas/.config/agent-sandbox/allowed-hosts");
});

test("XDG_CONFIG_HOME relocates the user-level allow-file", () => {
  const c = resolve([], { XDG_CONFIG_HOME: "/xcfg" });
  assert.equal(c.userAllowFile, "/xcfg/agent-sandbox/allowed-hosts");
});

test("--user-allow-file override is honoured but refused inside the workspace", () => {
  const c = resolveConfig({
    args: parseArgs([]),
    env: {},
    homedir: "/home/lukas",
    workspaceHostPath: "/home/lukas/dev/proj",
    userAllowFileOverride: "/etc/agent-sandbox/global-hosts",
  });
  assert.equal(c.userAllowFile, "/etc/agent-sandbox/global-hosts");

  assert.throws(
    () =>
      resolveConfig({
        args: parseArgs([]),
        env: {},
        homedir: "/home/lukas",
        workspaceHostPath: "/home/lukas/dev/proj",
        userAllowFileOverride: "/home/lukas/dev/proj/x",
      }),
    ConfigError,
  );
});
