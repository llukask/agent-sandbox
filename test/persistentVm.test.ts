import { test } from "node:test";
import assert from "node:assert/strict";
import type { VM, VMOptions, VirtualProvider, CreateHttpHooksOptions } from "@earendil-works/gondolin";
import { createPersistentVm } from "../src/vm/persistentVm.ts";
import { checkpointPathForImage, persistentWorkspaceState } from "../src/vm/persistentState.ts";
import { resolveConfig } from "../src/config.ts";
import { parseArgs } from "../src/args.ts";
import { buildClaudeMountPlan } from "../src/claudeHome.ts";
import { createAllowlist } from "../src/allowlist.ts";
import type { CreateVmDeps } from "../src/vm/createVm.ts";

function fakeProvider(hostPath: string): VirtualProvider {
  return { __hostPath: hostPath } as unknown as VirtualProvider;
}

function deps(calls: { factory: VMOptions[]; resume: Array<{ checkpointPath: string; options: VMOptions }> }): CreateVmDeps {
  return {
    vmFactory: async (options) => {
      calls.factory.push(options);
      return { id: "fresh" } as unknown as VM;
    },
    makeRealFSProvider: (hostPath) => fakeProvider(hostPath),
    makeReadonlyProvider: (inner) => inner,
    createHttpHooks: (_opts?: CreateHttpHooksOptions) => ({ httpHooks: {} as never, env: {}, allowedHosts: [], secretManager: {} as never }),
    setGuestDir: () => {},
  };
}

const cfg = resolveConfig({
  args: parseArgs([]),
  env: {},
  homedir: "/home/user",
  workspaceHostPath: "/home/user/dev/proj",
});
const plan = buildClaudeMountPlan({
  guestHome: cfg.guestHome,
  sandboxClaudeDir: cfg.sandboxClaudeDir,
  sandboxClaudeJson: cfg.sandboxClaudeJson,
});
const allowlist = createAllowlist(cfg.allowedHosts);
const state = persistentWorkspaceState("/state", cfg.workspaceHostPath);

// This guards against resuming a custom workspace checkpoint without knowing
// which custom image assets its qcow2 backing chain belongs to.
test("fresh persistent VM passes the custom image path explicitly", async () => {
  const calls = { factory: [] as VMOptions[], resume: [] as Array<{ checkpointPath: string; options: VMOptions }> };
  await createPersistentVm(cfg, plan, allowlist, "/guest/assets", state, "fp", deps(calls), {
    checkpointExists: () => false,
    resumeCheckpoint: async () => ({ id: "resumed" }) as unknown as VM,
  });

  assert.equal(calls.factory.length, 1);
  assert.equal(calls.factory[0].sandbox?.imagePath, "/guest/assets");
});

test("existing persistent checkpoint is resumed instead of booting a fresh VM", async () => {
  const calls = { factory: [] as VMOptions[], resume: [] as Array<{ checkpointPath: string; options: VMOptions }> };
  const vm = await createPersistentVm(cfg, plan, allowlist, "/guest/assets", state, "fp", deps(calls), {
    checkpointExists: () => true,
    resumeCheckpoint: async (checkpointPath, options) => {
      calls.resume.push({ checkpointPath, options });
      return { id: "resumed" } as unknown as VM;
    },
  });

  assert.equal((vm as { id: string }).id, "resumed");
  assert.equal(calls.factory.length, 0);
  assert.equal(calls.resume.length, 1);
  assert.equal(calls.resume[0].checkpointPath, checkpointPathForImage(state, "fp"));
  assert.equal(calls.resume[0].options.sandbox?.imagePath, "/guest/assets");
});
