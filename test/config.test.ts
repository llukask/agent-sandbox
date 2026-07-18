import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveConfig, ConfigError } from "../src/config.ts";
import { parseArgs } from "../src/args.ts";

function resolve(argv: string[], env: NodeJS.ProcessEnv = {}, workspace = "/home/user/dev/proj") {
  return resolveConfig({
    args: parseArgs(argv),
    env,
    homedir: "/home/user",
    workspaceHostPath: workspace,
  });
}

test("defaults are applied when nothing is specified", () => {
  const c = resolve([]);
  assert.equal(c.memory, "24G");
  assert.equal(c.cpus, 12);
  assert.equal(c.diskSize, "50G");
  assert.equal(c.guestHome, "/opt/agent-home");
});

test("precedence: flags override env which overrides defaults", () => {
  const env = { AGENT_SANDBOX_MEMORY: "8G", AGENT_SANDBOX_CPUS: "2", AGENT_SANDBOX_DISK_SIZE: "10G" };
  const c = resolve(["--memory", "4G", "--disk-size", "80G"], env);
  assert.equal(c.memory, "4G"); // flag wins
  assert.equal(c.cpus, 2); // env wins over default
  assert.equal(c.diskSize, "80G"); // flag wins over env
  assert.equal(resolve([], env).diskSize, "10G"); // env wins over default
});

// The sandbox Claude home is isolated from the user's real ~/.claude: it lives
// under the DATA dir (important, non-regenerable login/history worth
// preserving — not state or cache), and never in the user's home.
test("the sandbox claude home lives under the data dir, not in ~/.claude", () => {
  const c = resolve([]);
  assert.equal(c.sandboxClaudeDir, "/home/user/.local/share/agent-sandbox/claude-home/.claude");
  assert.equal(c.sandboxClaudeJson, "/home/user/.local/share/agent-sandbox/claude-home/.claude.json");
  // the shared user memory comes from the real home, not the sandbox home
  assert.equal(c.userClaudeMd, "/home/user/.claude/CLAUDE.md");
});

test("--data-dir relocates the sandbox claude home; --state-dir does not", () => {
  const c = resolve(["--data-dir", "/custom/data", "--state-dir", "/custom/state"]);
  assert.equal(c.sandboxClaudeDir, "/custom/data/claude-home/.claude");
});

// Each XDG base is overridable independently and holds a distinct data class.
test("images use the cache dir, egress logs the state dir, each independently", () => {
  const c = resolve(["--cache-dir", "/c", "--state-dir", "/s", "--data-dir", "/d"]);
  assert.equal(c.cacheDir, "/c");
  assert.equal(c.stateDir, "/s");
  assert.equal(c.dataDir, "/d");
  assert.equal(c.egressLogDir, "/s/egress");
});

test("the egress logs live in a dir under the state dir", () => {
  assert.equal(resolve([]).egressLogDir, "/home/user/.local/state/agent-sandbox/egress");
  assert.equal(resolve(["--state-dir", "/s"]).egressLogDir, "/s/egress");
});

// There are no network modes: the base allowlist is exactly the --allow-host
// entries (de-duplicated). The Anthropic/dev hosts come from the seeded
// user-level allow-file, not from config resolution.
test("the allowlist base is the de-duplicated --allow-host entries", () => {
  const c = resolve(["--allow-host", "x.dev", "--allow-host", "x.dev"]);
  assert.deepEqual(c.allowedHosts, ["x.dev"]);
  assert.ok(!c.allowedHosts.includes("api.anthropic.com"));
});

test("rejects mounting / or the home directory as workspace", () => {
  assert.throws(() => resolve([], {}, "/"), ConfigError);
  assert.throws(() => resolve([], {}, "/home/user"), ConfigError);
});

test("rejects malformed memory, cpus, and disk size", () => {
  assert.throws(() => resolve(["--memory", "2gigs"]), ConfigError);
  assert.throws(() => resolve(["--cpus", "0"]), ConfigError);
  assert.throws(() => resolve(["--cpus", "two"]), ConfigError);
  assert.throws(() => resolve(["--disk-size", "big"]), ConfigError);
});

test("default allow-file lives in the workspace and is masked read-only", () => {
  const c = resolve([]);
  assert.equal(c.allowFile, "/home/user/dev/proj/.agent-sandbox/allowed-hosts");
  assert.equal(c.allowConfigMountHostDir, "/home/user/dev/proj/.agent-sandbox");
});

test("--allow-file outside the workspace is used and needs no RO mount", () => {
  const c = resolveConfig({
    args: parseArgs([]),
    env: {},
    homedir: "/home/user",
    workspaceHostPath: "/home/user/dev/proj",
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
        homedir: "/home/user",
        workspaceHostPath: "/home/user/dev/proj",
        allowFileOverride: "/home/user/dev/proj/sub/hosts",
      }),
    ConfigError,
  );
});

test("user-level allow-file defaults to the config dir (outside any workspace)", () => {
  const c = resolve([]);
  assert.equal(c.userAllowFile, "/home/user/.config/agent-sandbox/allowed-hosts");
});

test("XDG_CONFIG_HOME relocates the user-level allow-file", () => {
  const c = resolve([], { XDG_CONFIG_HOME: "/xcfg" });
  assert.equal(c.userAllowFile, "/xcfg/agent-sandbox/allowed-hosts");
});

test("--user-allow-file override is honoured but refused inside the workspace", () => {
  const c = resolveConfig({
    args: parseArgs([]),
    env: {},
    homedir: "/home/user",
    workspaceHostPath: "/home/user/dev/proj",
    userAllowFileOverride: "/etc/agent-sandbox/global-hosts",
  });
  assert.equal(c.userAllowFile, "/etc/agent-sandbox/global-hosts");

  assert.throws(
    () =>
      resolveConfig({
        args: parseArgs([]),
        env: {},
        homedir: "/home/user",
        workspaceHostPath: "/home/user/dev/proj",
        userAllowFileOverride: "/home/user/dev/proj/x",
      }),
    ConfigError,
  );
});
