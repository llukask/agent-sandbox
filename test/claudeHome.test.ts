import { test } from "node:test";
import assert from "node:assert/strict";
import { buildClaudeMountPlan } from "../src/claudeHome.ts";

const input = {
  guestHome: "/opt/agent-home",
  sandboxClaudeDir: "/state/agent-sandbox/claude-home/.claude",
  sandboxClaudeJson: "/state/agent-sandbox/claude-home/.claude.json",
} as const;

// One mode only: the guest's ~/.claude is a dedicated, host-side sandbox home
// (shared across projects), never the user's real ~/.claude. It is bound live
// so a one-time login inside the sandbox persists across runs.
test("binds the shared sandbox .claude dir live and seeds/syncs .claude.json", () => {
  const plan = buildClaudeMountPlan(input);
  assert.deepEqual(plan.dirMounts, [
    {
      guestPath: "/opt/agent-home/.claude",
      hostPath: "/state/agent-sandbox/claude-home/.claude",
      readonly: false,
    },
  ]);
  const json = {
    guestPath: "/opt/agent-home/.claude.json",
    hostPath: "/state/agent-sandbox/claude-home/.claude.json",
    mode: 0o600,
  };
  assert.deepEqual(plan.seedFiles, [json]);
  assert.deepEqual(plan.syncBack, [json]);
});

// Guard: .claude.json must round-trip (it carries the refreshed OAuth identity),
// since RealFSProvider can only mount the directory, not the sibling file.
test("the .claude.json file is both seeded and synced back", () => {
  const plan = buildClaudeMountPlan(input);
  assert.equal(plan.seedFiles.length, 1);
  assert.deepEqual(
    plan.seedFiles.map((f) => f.guestPath),
    plan.syncBack.map((f) => f.guestPath),
  );
});
