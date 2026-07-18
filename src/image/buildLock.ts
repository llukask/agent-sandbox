/**
 * Per-image build lock.
 *
 * The image cache is keyed by fingerprint and shared across workspaces, but
 * the workspace lock only serializes per-workspace VMs — so two projects with
 * the same overlay used to race in ensureImage: one process's
 * `rmSync(imageDir)` deleted the other's in-progress build out from under
 * mke2fs ("No such file or directory while lstat"). This lock serializes
 * builders of the same fingerprint; a waiter re-checks the cache after
 * acquiring and normally turns into a cache hit.
 *
 * The lock dir lives NEXT TO the image dir (`<fp>.lock`), never inside it —
 * the build path rmSyncs the image dir wholesale.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface BuildLockDeps {
  /** true if the pid is a live process (injectable for tests) */
  isPidAlive: (pid: number) => boolean;
  /** wait between lock polls (injectable for tests) */
  sleep: (ms: number) => Promise<void>;
  /** called once when we start waiting on another builder */
  onWait?: () => void;
}

export function defaultBuildLockDeps(): BuildLockDeps {
  return {
    isPidAlive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        // EPERM means the pid exists but belongs to another user.
        return (err as NodeJS.ErrnoException).code === "EPERM";
      }
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

const POLL_MS = 1000;

/**
 * Acquire the build lock at `lockDir`, waiting while a live owner holds it
 * and stealing it when the owner process is gone (a crashed build must not
 * deadlock every later run). Returns the release function.
 */
export async function acquireImageBuildLock(
  lockDir: string,
  deps: BuildLockDeps,
): Promise<() => void> {
  let waited = false;
  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(
        join(lockDir, "owner.json"),
        JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }) + "\n",
      );
      return () => rmSync(lockDir, { recursive: true, force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }

    const ownerPid = readOwnerPid(lockDir);
    // An unreadable owner file is likely mid-write by the other process;
    // treat it as live — deleting on a hunch recreates the original race.
    if (ownerPid !== null && !deps.isPidAlive(ownerPid)) {
      rmSync(lockDir, { recursive: true, force: true });
      continue; // stale: steal via a fresh mkdir attempt (one racer wins)
    }
    if (!waited) {
      waited = true;
      deps.onWait?.();
    }
    await deps.sleep(POLL_MS);
  }
}

function readOwnerPid(lockDir: string): number | null {
  try {
    const owner = JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")) as {
      pid?: unknown;
    };
    return typeof owner.pid === "number" ? owner.pid : null;
  } catch {
    return null;
  }
}
