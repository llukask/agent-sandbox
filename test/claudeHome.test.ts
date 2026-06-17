import { test } from "node:test";
import assert from "node:assert/strict";
import { buildClaudeMountPlan } from "../src/claudeHome.ts";

const input = {
  guestHome: "/root",
  hostClaudeDir: "/home/lukas/.claude",
  hostClaudeJson: "/home/lukas/.claude.json",
} as const;

test("full mode binds the whole ~/.claude live and seeds/syncs .claude.json", () => {
  const plan = buildClaudeMountPlan({ ...input, mode: "full" });
  assert.deepEqual(plan.dirMounts, [
    { guestPath: "/root/.claude", hostPath: "/home/lukas/.claude", readonly: false },
  ]);
  const json = { guestPath: "/root/.claude.json", hostPath: "/home/lukas/.claude.json", mode: 0o600 };
  assert.deepEqual(plan.seedFiles, [json]);
  assert.deepEqual(plan.syncBack, [json]);
});

test("minimal mode mounts no host dir, seeds only auth + settings", () => {
  const plan = buildClaudeMountPlan({ ...input, mode: "minimal" });
  assert.equal(plan.dirMounts.length, 0);
  const seeded = plan.seedFiles.map((f) => f.guestPath);
  assert.deepEqual(seeded.sort(), [
    "/root/.claude.json",
    "/root/.claude/.credentials.json",
    "/root/.claude/settings.json",
  ].sort());
});

// Guard: credentials must round-trip so OAuth refresh isn't lost each run,
// but transient settings need not be written back.
test("minimal mode syncs back credentials and .claude.json but not settings", () => {
  const plan = buildClaudeMountPlan({ ...input, mode: "minimal" });
  const back = plan.syncBack.map((f) => f.guestPath);
  assert.ok(back.includes("/root/.claude/.credentials.json"));
  assert.ok(back.includes("/root/.claude.json"));
  assert.ok(!back.includes("/root/.claude/settings.json"));
});
