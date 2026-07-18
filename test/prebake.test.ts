import { test } from "node:test";
import assert from "node:assert/strict";
import { prebakeCheckpoint, type PrebakeDeps } from "../src/vm/provision.ts";

interface FakeVm {
  id: string;
}

function makeDeps(overrides: Partial<PrebakeDeps<FakeVm>> = {}) {
  const calls: string[] = [];
  const deps: PrebakeDeps<FakeVm> = {
    hasCheckpoint: () => false,
    createVm: async () => {
      calls.push("createVm");
      return { id: "vm" };
    },
    provision: async () => {
      calls.push("provision");
    },
    checkpoint: async () => {
      calls.push("checkpoint");
    },
    closeVm: async () => {
      calls.push("closeVm");
    },
    ...overrides,
  };
  return { deps, calls };
}

// Rebuild must not boot a VM at all when there is nothing to provision — a
// plain `rebuild` on a commands-less config should stay image-only.
test("prebake skips without booting when there are no commands", async () => {
  const { deps, calls } = makeDeps();
  assert.equal(await prebakeCheckpoint([], deps), "skipped");
  assert.deepEqual(calls, []);
});

// An unchanged image (same asset build ID after rebuild) keeps its checkpoint;
// re-provisioning would discard runtime state for no reason.
test("prebake skips when the checkpoint already exists", async () => {
  const { deps, calls } = makeDeps({ hasCheckpoint: () => true });
  assert.equal(await prebakeCheckpoint(["cmd"], deps), "skipped");
  assert.deepEqual(calls, []);
});

test("prebake boots, provisions, then checkpoints", async () => {
  const { deps, calls } = makeDeps();
  assert.equal(await prebakeCheckpoint(["cmd"], deps), "provisioned");
  assert.deepEqual(calls, ["createVm", "provision", "checkpoint"]);
});

// The invariant shared with the session flow: a half-provisioned disk must
// never be checkpointed — the next attempt has to start from the clean base.
test("prebake closes the VM and does not checkpoint when provisioning fails", async () => {
  const { deps, calls } = makeDeps({
    provision: async () => {
      calls.push("provision");
      throw new Error("install failed");
    },
  });
  await assert.rejects(prebakeCheckpoint(["cmd"], deps), /install failed/);
  assert.deepEqual(calls, ["createVm", "provision", "closeVm"]);
});
