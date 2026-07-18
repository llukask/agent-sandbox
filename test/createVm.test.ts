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

const info = (hostname: string): HttpIpAllowInfo => ({
  hostname,
  ip: "1.2.3.4",
  family: 4,
  port: 443,
  protocol: "https",
});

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
  homedir: "/home/user",
  workspaceHostPath: "/home/user/dev/proj",
});
const plan = buildClaudeMountPlan({
  guestHome: "/opt/agent-home",
  sandboxClaudeDir: cfg.sandboxClaudeDir,
  sandboxClaudeJson: cfg.sandboxClaudeJson,
});
const allowlist = createAllowlist(cfg.allowedHosts);

test("mounts the workspace and the sandbox .claude dir at the host paths", () => {
  const opts = buildVmOptions(cfg, plan, allowlist, deps([]));
  const mounts = opts.vfs!.mounts!;
  assert.equal((mounts[WORKSPACE_GUEST_PATH] as any).__hostPath, "/home/user/dev/proj");
  assert.equal((mounts["/opt/agent-home/.claude"] as any).__hostPath, cfg.sandboxClaudeDir);
});

// The allow-file dir must be mounted read-only so the agent can't self-grant.
test("masks the allow-config dir read-only under the workspace", () => {
  const opts = buildVmOptions(cfg, plan, allowlist, deps([]));
  const m = opts.vfs!.mounts![ALLOW_CONFIG_GUEST_PATH] as any;
  assert.ok(m, "expected a mount at the allow-config path");
  assert.equal(m.__hostPath, "/home/user/dev/proj/.agent-sandbox");
  assert.equal(m.__ro, true);
});

test("passes memory and cpus through to VM options", () => {
  const opts = buildVmOptions(cfg, plan, allowlist, deps([]));
  assert.equal(opts.memory, "4G");
  assert.equal(opts.cpus, 6);
});

// Without rootfs.size the guest disk is the build-time ext4 (content + ~20%
// padding — ~200 MiB free), and runtime installs ENOSPC. gondolin grows the
// qcow2 to this minimum and resize2fs-es it at boot; sparse, so a big value
// costs the host only what's actually written.
test("requests the configured minimum root disk size", () => {
  const opts = buildVmOptions(cfg, plan, allowlist, deps([]));
  assert.equal(opts.rootfs?.size, "50G");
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
  assert.equal(captured[0].isIpAllowed!(info("api.anthropic.com")), true);
  assert.equal(captured[0].isIpAllowed!(info("evil.example")), false);
});

// Every decision flows to recordEgress (cli wires it to the JSONL egress log)
// with the allow/deny verdict, so denied hosts can be diagnosed afterwards.
test("the gate reports each egress decision to recordEgress", () => {
  const captured: CreateHttpHooksOptions[] = [];
  const seen: { hostname: string; allowed: boolean }[] = [];
  const d = deps(captured);
  d.recordEgress = (i, allowed) => seen.push({ hostname: i.hostname, allowed });
  const al = createAllowlist(["api.anthropic.com"]);
  buildVmOptions(cfg, plan, al, d);
  const gate = captured[0].isIpAllowed!;
  gate(info("api.anthropic.com"));
  gate(info("evil.example"));
  assert.deepEqual(seen, [
    { hostname: "api.anthropic.com", allowed: true },
    { hostname: "evil.example", allowed: false },
  ]);
});
