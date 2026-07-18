/**
 * Lazily builds (and caches) the custom guest image.
 *
 * Two stages: (1) `docker build` bakes claude + tools into a Debian image
 * (non-root, via docker-group membership); (2) gondolin turns that image into
 * VM assets (kernel + rootfs). Both are injectable so tests can exercise the
 * cache logic without a real build.
 *
 * Images are cached under the state dir keyed by a content fingerprint of the
 * generated Dockerfile, so a given config is built once and reused. Editing
 * an image.json overlay changes the Dockerfile and thus rebuilds.
 */
import { execFileSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import {
  buildAssets as realBuildAssets,
  getAssetVersion,
  getDefaultArch,
  loadAssetManifest,
  type Architecture,
} from "@earendil-works/gondolin";
import type { ResolvedConfig } from "../config.ts";
import { buildDockerfile, buildGuestConfig, GUEST_INIT_EXTRA } from "./buildConfig.ts";
import {
  acquireImageBuildLock,
  defaultBuildLockDeps,
  type BuildLockDeps,
} from "./buildLock.ts";
import { fingerprint } from "./fingerprint.ts";
import type { Logger } from "../log.ts";
import type { ImageOverlay } from "../imageOverlay.ts";

export interface EnsureImageDeps {
  /**
   * build a Docker image from `dockerfile`, tagging it `tag`. `noCache` passes
   * `--no-cache` so apt/npm layers are refetched instead of reused — that is
   * the only way a rebuild actually picks up newer dependency versions.
   */
  dockerBuild: (dockerfile: string, tag: string, verbose: boolean, noCache: boolean) => void;
  /** the (slow) gondolin asset builder — injected for testing */
  buildAssets: typeof realBuildAssets;
  /** true if `command` is an executable on PATH — injected for testing */
  commandExists: (command: string) => boolean;
  /** a string that changes when gondolin changes (cache-busts on upgrade) */
  gondolinVersion: string;
  logger: Logger;
  /** pid-liveness + sleep for the per-image build lock — injected for testing */
  buildLockDeps?: BuildLockDeps;
}

/**
 * External executables the image build shells out to: `docker` bakes the base
 * image (stage 1) and gondolin packs it into VM assets with `lz4`, `cpio`, and
 * `mkfs.ext4` (stage 2). Missing any of these only surfaces as a cryptic
 * mid-build ENOENT, so we check up front.
 */
export const REQUIRED_BUILD_COMMANDS: readonly string[] = [
  "docker",
  "lz4",
  "cpio",
  "mkfs.ext4",
];

/** Required build commands not found by `exists`, in declaration order. */
export function missingBuildDependencies(
  exists: (command: string) => boolean,
  required: readonly string[] = REQUIRED_BUILD_COMMANDS,
): string[] {
  return required.filter((command) => !exists(command));
}

/** A required external build tool is absent. Reported cleanly, not as a crash. */
export class DependencyError extends Error {}

export interface EnsureImageResult {
  guestDir: string;
  fingerprint: string;
  /** Content-derived Gondolin asset build ID from the generated manifest. */
  assetBuildId: string;
  imageTag: string;
  rebuilt: boolean;
}

export interface EnsureImageOptions {
  /** force a rebuild even when the fingerprint is already cached */
  forceRebuild?: boolean;
  /**
   * pass `--no-cache` to docker so apt/npm dependencies are refetched rather
   * than served from the layer cache. Used by `agent-sandbox rebuild` to pull
   * newer dependency versions without any Dockerfile (and thus fingerprint)
   * change.
   */
  noCache?: boolean;
}

const FINGERPRINT_FILE = "fingerprint.txt";

export function defaultDeps(logger: Logger): EnsureImageDeps {
  return {
    dockerBuild: defaultDockerBuild,
    buildAssets: realBuildAssets,
    commandExists: commandOnPath,
    gondolinVersion: getAssetVersion(),
    logger,
  };
}

/** True if `command` resolves to an executable file on any PATH entry. */
function commandOnPath(command: string): boolean {
  const dirs = (process.env.PATH ?? "").split(":").filter((d) => d.length > 0);
  return dirs.some((dir) => {
    try {
      accessSync(join(dir, command), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** Run `docker build` reading the Dockerfile from stdin (no build context). */
function defaultDockerBuild(dockerfile: string, tag: string, verbose: boolean, noCache: boolean): void {
  execFileSync("docker", ["build", ...(noCache ? ["--no-cache"] : []), "-t", tag, "-"], {
    input: dockerfile,
    stdio: ["pipe", verbose ? "inherit" : "ignore", "inherit"],
  });
}

/**
 * Identity of the image for a given overlay: the Dockerfile, its fingerprint,
 * and the derived local image tag. Deterministic for a given gondolin version
 * and the installed package contents (it bakes our README into the image, so
 * the README is folded into the fingerprint). Shared by ensureImage and the
 * e2e tests so they agree on the cache location.
 */
export function imageIdentity(
  overlay: ImageOverlay,
  gondolinVersion: string,
  // The init-extra snippet ships outside the Dockerfile, so it joins the
  // fingerprint here; parameterized (with the real default) for testability.
  initExtra: string = GUEST_INIT_EXTRA,
): { dockerfile: string; arch: Architecture; fingerprint: string; imageTag: string } {
  const arch = getDefaultArch();
  const dockerfile = buildDockerfile(overlay, readPackagedReadme() ?? undefined);
  const fp = fingerprint({ dockerfile, arch, initExtra }, gondolinVersion);
  return { dockerfile, arch, fingerprint: fp, imageTag: `agent-sandbox-guest:${fp}` };
}

/**
 * The package's own README, baked into the guest for the agent to read. Resolved
 * relative to this module so it works from both `src/` and the shipped `dist/`
 * (README sits at the package root, two levels up from image/). Best-effort: a
 * missing README just means it isn't baked.
 */
function readPackagedReadme(): string | null {
  try {
    return readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  } catch {
    return null;
  }
}

export async function ensureImage(
  cfg: ResolvedConfig,
  overlay: ImageOverlay,
  deps: EnsureImageDeps,
  opts: EnsureImageOptions = {},
): Promise<EnsureImageResult> {
  const { dockerfile, arch, fingerprint: fp, imageTag } = imageIdentity(
    overlay,
    deps.gondolinVersion,
  );
  // Built images are large and fully regenerable from the fingerprint, so they
  // live in the cache dir, not state.
  const imageDir = join(cfg.cacheDir, "images", fp);
  const guestDir = join(imageDir, "assets");
  const fpFile = join(imageDir, FINGERPRINT_FILE);

  const forceRebuild = cfg.imageRebuild || opts.forceRebuild === true;
  if (!forceRebuild && isCached(guestDir, fpFile, fp)) {
    deps.logger.debug(`reusing cached image ${fp}`);
    return { guestDir, fingerprint: fp, assetBuildId: readAssetBuildId(guestDir), imageTag, rebuilt: false };
  }

  // Only the build path needs these tools (a cache hit reuses prior output),
  // so check here rather than at startup, and before announcing a long build.
  const missing = missingBuildDependencies(deps.commandExists);
  if (missing.length > 0) {
    throw new DependencyError(
      `cannot build the guest image: missing required tool(s) on PATH: ${missing.join(", ")}. ` +
        `The image is baked with docker and packed with lz4/cpio/mkfs.ext4 (e2fsprogs); ` +
        `install the missing tool(s) — the Nix flake bundles everything except docker — and retry.`,
    );
  }

  // The image cache is shared across workspaces (same fingerprint for every
  // project with the same overlay), so builders of the same image must be
  // serialized: without this, one process's rmSync(imageDir) deletes another's
  // in-progress build mid-mke2fs. The lock dir sits NEXT TO the image dir so
  // that rmSync can't remove it.
  mkdirSync(join(cfg.cacheDir, "images"), { recursive: true });
  const lockDeps = deps.buildLockDeps ?? defaultBuildLockDeps();
  const releaseLock = await acquireImageBuildLock(join(cfg.cacheDir, "images", `${fp}.lock`), {
    ...lockDeps,
    onWait: () =>
      deps.logger.info("another agent-sandbox is building this image; waiting for it to finish…"),
  });
  try {
    // Re-check under the lock: if we waited, the winner usually built exactly
    // this fingerprint and this is now a plain cache hit.
    if (!forceRebuild && isCached(guestDir, fpFile, fp)) {
      deps.logger.info("image was built by a concurrent agent-sandbox; reusing it.");
      return { guestDir, fingerprint: fp, assetBuildId: readAssetBuildId(guestDir), imageTag, rebuilt: false };
    }

    deps.logger.info(
      opts.noCache
        ? "rebuilding guest image from scratch (--no-cache; refreshing dependencies)…"
        : forceRebuild
          ? "rebuilding guest image (--image-rebuild)…"
          : "building guest image (first run for this config; this can take a few minutes)…",
    );

    // Stage 1: bake the Debian image with docker (no root needed).
    deps.logger.info("[1/2] building base image with docker…");
    deps.dockerBuild(dockerfile, imageTag, cfg.verbose, opts.noCache === true);

    // Stage 2: gondolin turns the prebuilt image into VM assets (export rootfs,
    // fetch kernel, build the ext4 disk + initramfs). This is the step that used
    // to look like a hang right after docker finished, so we announce it and let
    // gondolin stream its own progress (verbose) regardless of -v.
    deps.logger.info("[2/2] packaging microVM image (exporting rootfs, kernel, initramfs)…");
    rmSync(imageDir, { recursive: true, force: true });
    mkdirSync(guestDir, { recursive: true });
    // Own the gondolin work dir: gondolin's default cleanup (`finally { rmSync }`)
    // throws EACCES when the extracted rootfs contains read-only dirs (e.g. a
    // baked Nix store), masking the real build error. Passing workDir disables
    // that cleanup; forceRmSync below handles the read-only case, and doing it in
    // a plain finally lets the original error surface.
    const workDir = join(imageDir, "build-work");
    mkdirSync(workDir, { recursive: true });
    // gondolin wants the init-extra script as a file path; stage it in the
    // work dir we already own for this build.
    const initExtraPath = join(workDir, "init-extra.sh");
    writeFileSync(initExtraPath, GUEST_INIT_EXTRA);
    const config = buildGuestConfig({ arch, imageTag, env: overlay.env, initExtraPath });
    try {
      await deps.buildAssets(config, { outputDir: guestDir, verbose: true, workDir });
    } finally {
      try {
        forceRmSync(workDir);
      } catch (err) {
        // Never mask the build error with a cleanup error.
        deps.logger.info(`warning: could not remove build work dir ${workDir}: ${String(err)}`);
      }
    }

    writeFileSync(fpFile, fp);
    deps.logger.info("guest image ready.");
    return { guestDir, fingerprint: fp, assetBuildId: readAssetBuildId(guestDir), imageTag, rebuilt: true };
  } finally {
    releaseLock();
  }
}

/**
 * `rmSync` that also handles read-only directories. Unlinking an entry needs
 * write permission on its *parent dir*, so a tree containing 0555 dirs (a Nix
 * store extracted from an OCI image) defeats plain `rmSync`. Retry after
 * making every directory writable.
 */
export function forceRmSync(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
    return;
  } catch {
    // fall through to the chmod pass
  }
  makeDirsWritable(dir);
  rmSync(dir, { recursive: true, force: true });
}

/** Add owner-write to every directory in the tree (files don't need it). */
function makeDirsWritable(root: string): void {
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      chmodSync(current, 0o700);
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue; // best effort; the retried rmSync reports what remains
    }
    // isDirectory() is false for symlinks, so this never follows one out of
    // the tree.
    for (const e of entries) if (e.isDirectory()) stack.push(join(current, e.name));
  }
}

function readAssetBuildId(guestDir: string): string {
  const buildId = loadAssetManifest(guestDir)?.buildId;
  if (!buildId) throw new Error(`guest image manifest is missing buildId: ${guestDir}`);
  return buildId;
}

function isCached(guestDir: string, fpFile: string, fp: string): boolean {
  if (!existsSync(guestDir) || !existsSync(fpFile)) return false;
  try {
    return readFileSync(fpFile, "utf8").trim() === fp;
  } catch {
    return false;
  }
}
