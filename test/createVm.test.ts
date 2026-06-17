import { test } from "node:test";
import assert from "node:assert/strict";
import type { VirtualProvider, CreateHttpHooksOptions, HttpIpAllowInfo } from "@earendil-works/gondolin";
import {
  buildVmOptions,
  WORKSPACE_GUEST_PATH,
  ALLOW_CONFIG_GUEST_PATH,
  type CreateVmDeps,
} from "../src/vm/createVm.ts";
import { resolveConfig } from "../src/config.ts";
import { parseArgs } from "../src/args.ts";
import { buildClaudeMountPlan } from "../src/claudeHome.ts";
import { createAllowlist } from "../src/allowlist.ts";

// A provider stub that records its host path and whether it was wrapped RO.
function fakeProvider(hostPath: string): VirtualProvider {
  return { __hostPath: hostPath, __ro: false } as unknown as VirtualProvider;
}

function deps(capturedHooks: CreateHttpHooksOptions[]): CreateVmDeps {
  return {
    vmFactory: async () => {
      throw new Error("not used in buildVmOptions");
    },
    makeRealFSProvider: (hostPath) => fakeProvider(hostPath),
    makeReadonlyProvider: (inner) => ({ ...(inner as any), __ro: true }) as unknown as VirtualProvider,
    createHttpHooks: (opts) => {
      capturedHooks.push(opts ?? {});
      return { httpHooks: {} as never, env: {}, allowedHosts: [], secretManager: {} as never };
    },
    setGuestDir: () => {},
  };
}

const cfg = resolveConfig({
  args: parseArgs(["--memory", "4G", "--cpus", "6"]),
  env: {},
  homedir: "/home/lukas",
  workspaceHostPath: "/home/lukas/dev/proj",
});
const plan = buildClaudeMountPlan({
  mode: "full",
  guestHome: "/root",
  hostClaudeDir: "/home/lukas/.claude",
  hostClaudeJson: "/home/lukas/.claude.json",
});
const allowlist = createAllowlist(cfg.allowedHosts);

test("mounts the workspace and the full-mode .claude dir at the host paths", () => {
  const opts = buildVmOptions(cfg, plan, allowlist, deps([]));
  const mounts = opts.vfs!.mounts!;
  assert.equal((mounts[WORKSPACE_GUEST_PATH] as any).__hostPath, "/home/lukas/dev/proj");
  assert.equal((mounts["/root/.claude"] as any).__hostPath, "/home/lukas/.claude");
});

// The allow-file dir must be mounted read-only so the agent can't self-grant.
test("masks the allow-config dir read-only under the workspace", () => {
  const opts = buildVmOptions(cfg, plan, allowlist, deps([]));
  const m = opts.vfs!.mounts![ALLOW_CONFIG_GUEST_PATH] as any;
  assert.ok(m, "expected a mount at the allow-config path");
  assert.equal(m.__hostPath, "/home/lukas/dev/proj/.agent-sandbox");
  assert.equal(m.__ro, true);
});

test("passes memory and cpus through to VM options", () => {
  const opts = buildVmOptions(cfg, plan, allowlist, deps([]));
  assert.equal(opts.memory, "4G");
  assert.equal(opts.cpus, 6);
});

// The gate must be our dynamic allowlist (so file edits apply at runtime),
// not gondolin's static allowedHosts.
test("wires the dynamic allowlist gate into createHttpHooks", () => {
  const captured: CreateHttpHooksOptions[] = [];
  const al = createAllowlist(["api.anthropic.com"]);
  buildVmOptions(cfg, plan, al, deps(captured));
  assert.equal(captured.length, 1);
  assert.equal(typeof captured[0].isIpAllowed, "function");
  assert.equal(captured[0].allowedHosts, undefined);
  const info = (hostname: string): HttpIpAllowInfo => ({ hostname, ip: "1.2.3.4", family: 4, port: 443, protocol: "https" });
  assert.equal(captured[0].isIpAllowed!(info("api.anthropic.com")), true);
  assert.equal(captured[0].isIpAllowed!(info("evil.example")), false);
});
