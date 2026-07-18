/**
 * Per-workspace persistent VM state.
 *
 * The guest image is an immutable base. Runtime mutations live in a qcow2
 * checkpoint below a workspace-specific state dir and are resumed on the next
 * session for the same workspace and image key — the content-derived Gondolin
 * asset build ID plus the overlay-commands hash (see vm/provision.ts).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { VM } from "@earendil-works/gondolin";
import type { Logger } from "../log.ts";

export interface PersistentWorkspaceState {
  workspaceHostPath: string;
  workspaceKey: string;
  workspaceStateDir: string;
  lockDir: string;
}

export interface WorkspaceLock {
  state: PersistentWorkspaceState;
  release: () => void;
}

export class WorkspaceLockError extends Error {}

export function persistentWorkspaceState(
  stateDir: string,
  workspaceHostPath: string,
): PersistentWorkspaceState {
  const workspaceKey = createHash("sha256").update(workspaceHostPath).digest("hex").slice(0, 32);
  const workspaceStateDir = join(stateDir, "workspaces", workspaceKey);
  return {
    workspaceHostPath,
    workspaceKey,
    workspaceStateDir,
    lockDir: join(workspaceStateDir, "lock"),
  };
}

export function acquireWorkspaceLock(state: PersistentWorkspaceState): WorkspaceLock {
  mkdirSync(state.workspaceStateDir, { recursive: true });
  try {
    mkdirSync(state.lockDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      throw new WorkspaceLockError(
        `another agent-sandbox VM is already running for ${state.workspaceHostPath} (lock: ${state.lockDir})`,
      );
    }
    throw err;
  }

  writeFileSync(
    join(state.lockDir, "owner.json"),
    JSON.stringify(
      {
        pid: process.pid,
        workspace: state.workspaceHostPath,
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    ) + "\n",
  );

  let released = false;
  return {
    state,
    release: () => {
      if (released) return;
      released = true;
      rmSync(state.lockDir, { recursive: true, force: true });
    },
  };
}

export function checkpointPathForImage(
  state: PersistentWorkspaceState,
  imageKey: string,
): string {
  return join(state.workspaceStateDir, "images", imageKey, "checkpoint.qcow2");
}

export function hasPersistentCheckpoint(
  state: PersistentWorkspaceState,
  imageKey: string,
): boolean {
  return existsSync(checkpointPathForImage(state, imageKey));
}

export async function checkpointPersistentVm(
  vm: VM,
  state: PersistentWorkspaceState,
  imageKey: string,
  logger: Logger,
): Promise<void> {
  const checkpointPath = checkpointPathForImage(state, imageKey);
  const checkpointDir = join(state.workspaceStateDir, "images", imageKey);
  const tmpPath = join(checkpointDir, `.checkpoint.${process.pid}.${Date.now()}.tmp.qcow2`);
  mkdirSync(checkpointDir, { recursive: true });
  rmSync(tmpPath, { force: true });

  try {
    logger.info("saving persistent VM state…");
    await vm.checkpoint(tmpPath);
    renameSync(tmpPath, checkpointPath);
    logger.info("persistent VM state saved.");
  } catch (err) {
    rmSync(tmpPath, { force: true });
    try {
      await vm.close();
    } catch {
      // Preserve the checkpoint error; close is best-effort cleanup here.
    }
    throw err;
  }
}
