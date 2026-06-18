/**
 * User/project overlays that customize the guest image.
 *
 * An overlay adds packages, post-build commands, and baked-in env on top of
 * the base image (claude, git, ripgrep, node). Overlays are merged (user then
 * project) and folded into the generated BuildConfig — which is fingerprinted,
 * so any change rebuilds the image automatically on the next run.
 *
 * Parsing/merging is pure; reading the files happens in the CLI.
 */

export interface ImageOverlay {
  /**
   * override the Docker base image (the `FROM` line). Defaults to a Debian
   * (glibc) slim base. Claude Code is installed as its native binary via the
   * official installer, so the base just needs apt (for `packages`), `bash`,
   * and `curl` + `ca-certificates` — a Debian/Ubuntu slim is the safe choice.
   */
  baseImage?: string;
  /** extra Debian/apt packages installed into the image */
  packages?: string[];
  /** extra shell commands appended to the image's postBuild step */
  commands?: string[];
  /** environment variables baked into the guest image */
  env?: Record<string, string>;
  /**
   * A flake `devShell` reference to replicate inside the guest, e.g. `"."` or
   * `".#dev"`. The shell is realized at image-build time and its environment
   * baked in (see flake.ts). Phase 1 supports the workspace-root flake only.
   */
  devShell?: string;
}

export class ImageOverlayError extends Error {}

/**
 * Parse and validate an overlay file's JSON. Unknown keys are ignored (so the
 * format can grow); known keys are type-checked so a typo fails loudly rather
 * than silently producing a wrong image.
 */
export function parseImageOverlay(content: string): ImageOverlay {
  let data: unknown;
  try {
    data = JSON.parse(content);
  } catch (err) {
    throw new ImageOverlayError(`not valid JSON: ${(err as Error).message}`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new ImageOverlayError("must be a JSON object");
  }
  const obj = data as Record<string, unknown>;
  const overlay: ImageOverlay = {};
  if ("baseImage" in obj) overlay.baseImage = asNonEmptyString(obj.baseImage, "baseImage");
  if ("packages" in obj) overlay.packages = asStringArray(obj.packages, "packages");
  if ("commands" in obj) overlay.commands = asStringArray(obj.commands, "commands");
  if ("env" in obj) overlay.env = asStringRecord(obj.env, "env");
  if ("devShell" in obj) overlay.devShell = asNonEmptyString(obj.devShell, "devShell");
  return overlay;
}

/**
 * Merge overlays in priority order (later ones win for env). Packages are
 * unioned (de-duplicated, order preserved); commands are concatenated in
 * order so earlier overlays run first.
 */
export function mergeOverlays(overlays: readonly ImageOverlay[]): ImageOverlay {
  const packages: string[] = [];
  const commands: string[] = [];
  let env: Record<string, string> = {};
  let baseImage: string | undefined;
  let devShell: string | undefined;
  for (const o of overlays) {
    if (o.baseImage) baseImage = o.baseImage;
    if (o.packages) packages.push(...o.packages);
    if (o.commands) commands.push(...o.commands);
    if (o.env) env = { ...env, ...o.env };
    if (o.devShell) devShell = o.devShell;
  }
  const merged: ImageOverlay = {};
  if (baseImage !== undefined) merged.baseImage = baseImage;
  if (packages.length > 0) merged.packages = [...new Set(packages)];
  if (commands.length > 0) merged.commands = commands;
  if (Object.keys(env).length > 0) merged.env = env;
  if (devShell !== undefined) merged.devShell = devShell;
  return merged;
}

function asNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ImageOverlayError(`"${field}" must be a non-empty string`);
  }
  return value;
}

function asStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new ImageOverlayError(`"${field}" must be an array of strings`);
  }
  return value as string[];
}

function asStringRecord(value: unknown, field: string): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ImageOverlayError(`"${field}" must be an object of string values`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") throw new ImageOverlayError(`"${field}.${k}" must be a string`);
    out[k] = v;
  }
  return out;
}
