import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BuildConfig, BuildResult } from "@earendil-works/gondolin";
import {
  ensureImage,
  imageIdentity,
  missingBuildDependencies,
  DependencyError,
  REQUIRED_BUILD_COMMANDS,
  type EnsureImageDeps,
} from "../src/image/ensureImage.ts";
import { resolveConfig } from "../src/config.ts";
import { parseArgs } from "../src/args.ts";
import { createLogger } from "../src/log.ts";

// Images live under the cache dir, so point that at the temp dir the test owns.
function makeCfg(cacheDir: string, argv: string[] = []) {
  return resolveConfig({
    args: parseArgs(["--cache-dir", cacheDir, ...argv]),
    env: {},
    homedir: "/home/user",
    workspaceHostPath: "/home/user/dev/proj",
  });
}

interface Recorder {
  deps: EnsureImageDeps;
  builds: BuildConfig[];
  dockerBuilds: { dockerfile: string; tag: string; noCache: boolean }[];
}

function countingDeps(): Recorder {
  const builds: BuildConfig[] = [];
  const dockerBuilds: { dockerfile: string; tag: string; noCache: boolean }[] = [];
  const deps: EnsureImageDeps = {
    gondolinVersion: "test-1",
    logger: createLogger(false),
    commandExists: () => true,
    dockerBuild: (dockerfile, tag, _verbose, noCache) => {
      dockerBuilds.push({ dockerfile, tag, noCache });
    },
    buildAssets: async (config, options) => {
      builds.push(config);
      // Simulate the builder writing assets into outputDir.
      const { writeFileSync } = await import("node:fs");
      writeFileSync(join(options.outputDir, "rootfs.ext4"), "x");
      const manifest = { version: 1, buildId: `test-build-${builds.length}` };
      const manifestPath = join(options.outputDir, "manifest.json");
      writeFileSync(manifestPath, JSON.stringify(manifest));
      return { outputDir: options.outputDir, manifestPath, manifest: manifest as never } as BuildResult;
    },
  };
  return { deps, builds, dockerBuilds };
}

test("missingBuildDependencies reports exactly the absent commands", () => {
  const present = new Set(["docker", "lz4"]);
  const missing = missingBuildDependencies((cmd) => present.has(cmd));
  // Every required command not in `present` should be reported, and nothing else.
  assert.ok(missing.length > 0);
  for (const cmd of missing) assert.ok(REQUIRED_BUILD_COMMANDS.includes(cmd));
  assert.ok(!missing.includes("docker"));
  assert.deepEqual(missing, REQUIRED_BUILD_COMMANDS.filter((c) => !present.has(c)));
});

// Guard: a multi-minute build must not start (and must not bury the cause in a
// raw ENOENT from docker) when a required tool is absent.
test("ensureImage fails fast with a named tool before building", async () => {
  const dir = mkdtempSync(join(tmpdir(), "as-img-"));
  try {
    const { deps, dockerBuilds, builds } = countingDeps();
    deps.commandExists = (cmd) => cmd !== "docker"; // docker unavailable
    await assert.rejects(ensureImage(makeCfg(dir), {}, deps), (err: Error) => {
      assert.ok(err instanceof DependencyError);
      assert.match(err.message, /docker/);
      return true;
    });
    assert.equal(dockerBuilds.length, 0);
    assert.equal(builds.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("builds on first run, then reuses the cached image", async () => {
  const dir = mkdtempSync(join(tmpdir(), "as-img-"));
  try {
    const cfg = makeCfg(dir);
    const { deps, builds } = countingDeps();

    const first = await ensureImage(cfg, {}, deps);
    assert.equal(first.rebuilt, true);
    assert.equal(first.assetBuildId, "test-build-1");
    assert.equal(builds.length, 1);

    const second = await ensureImage(cfg, {}, deps);
    assert.equal(second.rebuilt, false);
    assert.equal(second.assetBuildId, first.assetBuildId);
    assert.equal(builds.length, 1, "should not rebuild when fingerprint matches");
    assert.equal(second.guestDir, first.guestDir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--image-rebuild forces a rebuild even when cached", async () => {
  const dir = mkdtempSync(join(tmpdir(), "as-img-"));
  try {
    const { deps, builds } = countingDeps();
    await ensureImage(makeCfg(dir), {}, deps);
    await ensureImage(makeCfg(dir, ["--image-rebuild"]), {}, deps);
    assert.equal(builds.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// `agent-sandbox rebuild` passes forceRebuild + noCache: it must rebuild even
// when cached, and docker must run --no-cache so dependencies are refetched
// (a plain rebuild reuses the layer cache and leaves deps stale).
test("forceRebuild + noCache rebuilds a cached image with docker --no-cache", async () => {
  const dir = mkdtempSync(join(tmpdir(), "as-img-"));
  try {
    const { deps, builds, dockerBuilds } = countingDeps();
    await ensureImage(makeCfg(dir), {}, deps);
    assert.equal(dockerBuilds[0].noCache, false, "first build uses the cache");

    const r = await ensureImage(makeCfg(dir), {}, deps, { forceRebuild: true, noCache: true });
    assert.equal(builds.length, 2, "should rebuild despite the cache hit");
    assert.equal(r.rebuilt, true);
    assert.equal(dockerBuilds[1].noCache, true, "rebuild must bypass docker's layer cache");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The image is baked via docker build, then handed to gondolin by tag with a
// "never" pull policy.
test("docker-builds the image, then points gondolin at it by tag", async () => {
  const dir = mkdtempSync(join(tmpdir(), "as-img-"));
  try {
    const { deps, builds, dockerBuilds } = countingDeps();
    const r = await ensureImage(makeCfg(dir), {}, deps);

    assert.equal(dockerBuilds.length, 1);
    assert.match(dockerBuilds[0].dockerfile, /^FROM debian:.*trixie/m);
    assert.equal(dockerBuilds[0].tag, r.imageTag);

    assert.equal(builds[0].oci!.image, r.imageTag);
    assert.equal(builds[0].oci!.pullPolicy, "never");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The overlay is part of image content, so it MUST change the fingerprint —
// that is how editing image.json triggers a rebuild.
test("a different image overlay produces a different fingerprint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "as-img-"));
  try {
    const cfg = makeCfg(dir);
    const a = countingDeps();
    const r1 = await ensureImage(cfg, {}, a.deps);

    const b = countingDeps();
    const r2 = await ensureImage(makeCfg(mkdtempSync(join(tmpdir(), "as-img-"))), { packages: ["jq"] }, b.deps);

    assert.notEqual(r1.fingerprint, r2.fingerprint);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Guard: gondolin's own work-dir cleanup (`finally { rmSync }`) throws EACCES
// on read-only dirs (e.g. an extracted Nix store), masking the real build
// error. Passing our own workDir disables that cleanup, so ensureImage must
// both provide one and remove it afterwards.
test("passes its own work dir to buildAssets and removes it after a build", async () => {
  const dir = mkdtempSync(join(tmpdir(), "as-img-"));
  try {
    const { deps } = countingDeps();
    let seenWorkDir: string | undefined;
    const inner = deps.buildAssets;
    deps.buildAssets = async (config, options) => {
      seenWorkDir = options.workDir;
      assert.ok(options.workDir && existsSync(options.workDir), "work dir should exist during the build");
      return inner(config, options);
    };
    await ensureImage(makeCfg(dir), {}, deps);
    assert.ok(seenWorkDir, "buildAssets should receive a workDir");
    assert.ok(seenWorkDir.startsWith(dir), "work dir should live under the cache dir");
    assert.ok(!existsSync(seenWorkDir), "work dir should be removed after the build");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The Nix-store case: a failed build leaves read-only (0555) directories that
// plain rmSync cannot delete. The original build error must surface (not an
// EACCES from cleanup), and the work dir must still be fully removed.
test("cleans up a work dir with read-only dirs and propagates the build error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "as-img-"));
  try {
    const { deps } = countingDeps();
    let seenWorkDir: string | undefined;
    deps.buildAssets = async (_config, options) => {
      seenWorkDir = options.workDir!;
      const store = join(seenWorkDir, "rootfs", "nix", "store", "abc-pkg");
      mkdirSync(store, { recursive: true });
      writeFileSync(join(store, "lib.so"), "x");
      chmodSync(store, 0o555);
      throw new Error("symlink escaping the rootfs");
    };
    await assert.rejects(ensureImage(makeCfg(dir), {}, deps), /symlink escaping/);
    assert.ok(seenWorkDir && !existsSync(seenWorkDir), "work dir should be removed despite read-only dirs");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Two projects sharing an overlay share the image fingerprint, and the
// workspace lock doesn't cover the image cache — so two concurrent first runs
// used to race: one's rmSync(imageDir) deleted the other's in-progress build
// (mke2fs: "No such file or directory while lstat"). The build lock makes the
// second process wait, and it must then reuse the winner's cache, not rebuild.
test("a concurrent build of the same image is awaited and its result reused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "as-img-"));
  try {
    const cfg = makeCfg(dir);
    const { deps, builds } = countingDeps();
    const { fingerprint } = imageIdentity({}, deps.gondolinVersion);
    const imageDir = join(dir, "images", fingerprint);
    const lockDir = join(dir, "images", `${fingerprint}.lock`);

    // Simulate the other process: it holds the lock now and finishes its
    // build (cache files + lock release) while we wait.
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: 12345 }));
    deps.buildLockDeps = {
      isPidAlive: () => true,
      sleep: async () => {
        mkdirSync(join(imageDir, "assets"), { recursive: true });
        writeFileSync(join(imageDir, "assets", "manifest.json"), JSON.stringify({ version: 1, buildId: "winner" }));
        writeFileSync(join(imageDir, "fingerprint.txt"), fingerprint);
        rmSync(lockDir, { recursive: true, force: true });
      },
    };

    const r = await ensureImage(cfg, {}, deps);
    assert.equal(r.rebuilt, false, "should reuse the concurrent winner's cache");
    assert.equal(r.assetBuildId, "winner");
    assert.equal(builds.length, 0, "must not build over the winner's output");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The init-extra script isn't part of the Dockerfile, so it must be folded
// into the fingerprint separately — otherwise editing it would keep serving
// cached images without the change.
test("editing the guest init snippet changes the fingerprint", () => {
  const a = imageIdentity({}, "test-1");
  const b = imageIdentity({}, "test-1", "ln -s /proc/self/fd /dev/fd # v2");
  assert.equal(a.dockerfile, b.dockerfile, "the Dockerfile itself is unchanged");
  assert.notEqual(a.fingerprint, b.fingerprint);
});

// Guard: a gondolin version bump must invalidate the cache.
test("a different gondolin version triggers a rebuild under a new key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "as-img-"));
  try {
    const cfg = makeCfg(dir);
    const a = countingDeps();
    const r1 = await ensureImage(cfg, {}, a.deps);

    const b = countingDeps();
    b.deps.gondolinVersion = "test-2";
    const r2 = await ensureImage(cfg, {}, b.deps);

    assert.notEqual(r1.fingerprint, r2.fingerprint);
    assert.equal(b.builds.length, 1, "new version should build, not reuse");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
