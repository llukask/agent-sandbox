import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BuildConfig, BuildResult } from "@earendil-works/gondolin";
import {
  ensureImage,
  missingBuildDependencies,
  DependencyError,
  REQUIRED_BUILD_COMMANDS,
  type EnsureImageDeps,
} from "../src/image/ensureImage.ts";
import { resolveConfig } from "../src/config.ts";
import { parseArgs } from "../src/args.ts";
import { createLogger } from "../src/log.ts";

function makeCfg(stateDir: string, argv: string[] = []) {
  return resolveConfig({
    args: parseArgs(["--state-dir", stateDir, ...argv]),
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
      return { outputDir: options.outputDir, manifestPath: "", manifest: {} as never } as BuildResult;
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
    assert.equal(builds.length, 1);

    const second = await ensureImage(cfg, {}, deps);
    assert.equal(second.rebuilt, false);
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

// The flake is baked into the Dockerfile (base64), so it MUST change the
// fingerprint — that is how editing flake.nix/flake.lock triggers a rebuild —
// and a flake build must docker-build the nix builder stage.
test("a flake devShell changes the fingerprint and bakes a nix stage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "as-img-"));
  try {
    const plain = countingDeps();
    const r1 = await ensureImage(makeCfg(dir), {}, plain.deps);

    const withFlake = countingDeps();
    const flake = { attr: "default", flakeNix: "{ outputs = _: {}; }", flakeLock: '{"nodes":{}}' };
    const r2 = await ensureImage(
      makeCfg(mkdtempSync(join(tmpdir(), "as-img-"))),
      {},
      withFlake.deps,
      {},
      flake,
    );

    assert.notEqual(r1.fingerprint, r2.fingerprint);
    assert.match(withFlake.dockerBuilds[0].dockerfile, /FROM nixos\/nix:\S+ AS devshell/);

    // A different flake.lock must rebuild under a new key.
    const relocked = countingDeps();
    const r3 = await ensureImage(
      makeCfg(mkdtempSync(join(tmpdir(), "as-img-"))),
      {},
      relocked.deps,
      {},
      { ...flake, flakeLock: '{"nodes":{"nixpkgs":{}}}' },
    );
    assert.notEqual(r2.fingerprint, r3.fingerprint);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
