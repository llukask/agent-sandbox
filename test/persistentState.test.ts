import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  acquireWorkspaceLock,
  checkpointPathForImage,
  persistentWorkspaceState,
  WorkspaceLockError,
} from "../src/vm/persistentState.ts";

const root = join(process.cwd(), "tmp", "persistent-state-test");

function clean() {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
}

test("persistent workspace state is keyed by the real workspace path", () => {
  clean();
  const a = persistentWorkspaceState(root, "/home/user/dev/project");
  const b = persistentWorkspaceState(root, "/home/user/dev/other");

  assert.equal(a.workspaceStateDir.startsWith(join(root, "workspaces")), true);
  assert.notEqual(a.workspaceStateDir, b.workspaceStateDir);
  assert.equal(a.lockDir, join(a.workspaceStateDir, "lock"));
});

// This guards against two agents corrupting the same persistent qcow2 overlay.
test("workspace lock is exclusive until released", () => {
  clean();
  const state = persistentWorkspaceState(root, "/home/user/dev/project");
  const first = acquireWorkspaceLock(state);

  assert.throws(() => acquireWorkspaceLock(state), WorkspaceLockError);
  assert.equal(existsSync(state.lockDir), true);

  first.release();
  assert.equal(existsSync(state.lockDir), false);

  const second = acquireWorkspaceLock(state);
  second.release();
});

test("checkpoint path is scoped by image build id", () => {
  clean();
  const state = persistentWorkspaceState(root, "/home/user/dev/project");

  assert.equal(
    checkpointPathForImage(state, "abc123"),
    join(state.workspaceStateDir, "images", "abc123", "checkpoint.qcow2"),
  );
  assert.notEqual(checkpointPathForImage(state, "abc123"), checkpointPathForImage(state, "def456"));
});
