import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireImageBuildLock, type BuildLockDeps } from "../src/image/buildLock.ts";

function tempLockPath(): { dir: string; lock: string } {
  const dir = mkdtempSync(join(tmpdir(), "as-lock-"));
  return { dir, lock: join(dir, "fp.lock") };
}

const neverSleep: BuildLockDeps = {
  isPidAlive: () => true,
  sleep: async () => {
    throw new Error("should not wait");
  },
};

test("acquires a free lock and releases it", async () => {
  const { dir, lock } = tempLockPath();
  try {
    const release = await acquireImageBuildLock(lock, neverSleep);
    assert.ok(existsSync(lock), "lock dir should exist while held");
    release();
    assert.ok(!existsSync(lock), "lock dir should be gone after release");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The whole point of the lock: a second builder for the same image must wait
// for the first instead of wiping its in-progress work dir (the mke2fs
// "lstat: No such file or directory" failure).
test("waits while a live owner holds the lock, then acquires", async () => {
  const { dir, lock } = tempLockPath();
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: 12345 }));
    let sleeps = 0;
    const release = await acquireImageBuildLock(lock, {
      isPidAlive: () => true,
      sleep: async () => {
        // Simulate the other process finishing during our second wait.
        sleeps++;
        if (sleeps === 2) rmSync(lock, { recursive: true, force: true });
      },
    });
    assert.equal(sleeps, 2, "should have waited until the owner released");
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A crashed builder must not deadlock every later run: a lock whose owner pid
// is gone is stale and gets stolen without waiting.
test("steals a stale lock whose owner is dead", async () => {
  const { dir, lock } = tempLockPath();
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: 999999 }));
    const release = await acquireImageBuildLock(lock, {
      isPidAlive: () => false,
      sleep: async () => {
        throw new Error("stale lock must be stolen, not waited on");
      },
    });
    release();
    assert.ok(!existsSync(lock));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// An owner file that can't be read yet (mid-write by the other process) must
// be treated as live — deleting it on a hunch recreates the original race.
test("treats an unreadable owner as live and waits", async () => {
  const { dir, lock } = tempLockPath();
  try {
    mkdirSync(lock); // no owner.json yet
    let sleeps = 0;
    const release = await acquireImageBuildLock(lock, {
      isPidAlive: () => {
        throw new Error("must not probe a pid we could not read");
      },
      sleep: async () => {
        sleeps++;
        if (sleeps === 1) rmSync(lock, { recursive: true, force: true });
      },
    });
    assert.equal(sleeps, 1);
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
