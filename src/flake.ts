/**
 * Resolves a project Nix flake into the bytes the guest image needs.
 *
 * agent-sandbox can replicate a flake **devShell** inside the guest. The shell
 * is realized at *image-build time* (host-side, during `docker build`, where
 * the network isn't allowlist-gated) and its environment captured into
 * `/etc/profile.d`, so the VM boots with the toolchain already present and no
 * nix daemon at runtime — preserving the read-only rootfs and the egress
 * allowlist untouched.
 *
 * Phase 1 supports a **self-contained workspace-root flake**: `flake.nix` +
 * `flake.lock` are base64-injected into the build (no build context is sent),
 * so the flake must not import sibling files or reference the repo via
 * `path:./.`. A committed `flake.lock` is required: it pins the inputs (the
 * build is otherwise non-reproducible) and is folded into the image
 * fingerprint, so editing the flake rebuilds the image.
 *
 * Parsing/resolution is pure — the file reads are injected — so it is
 * unit-testable without touching the filesystem.
 */

export interface ResolvedFlake {
  /** devShell attribute to build, e.g. "default" or "dev" (the part after `#`). */
  attr: string;
  /** contents of the workspace `flake.nix` */
  flakeNix: string;
  /** contents of the workspace `flake.lock` */
  flakeLock: string;
}

/** A flake reference is unsupported, or its flake files are missing. */
export class FlakeError extends Error {}

/**
 * Parse a `devShell` reference into the devShell attribute to build.
 *
 * Phase 1 only injects the workspace-root flake, so the reference must point at
 * it: `"."`, `".#<attr>"`, or a bare `"#<attr>"`. A reference to a
 * subdirectory (`path:./nix`) or a remote input (`github:…`) needs a build
 * context we don't yet send, so it's rejected with a clear message rather than
 * silently building the wrong thing. With no `#<attr>`, the `default` devShell
 * is used (matching Nix's own resolution).
 */
export function parseFlakeRef(ref: string): { attr: string } {
  const trimmed = ref.trim();
  if (trimmed === "") throw new FlakeError("empty flake reference");

  const hashIdx = trimmed.indexOf("#");
  const base = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
  const attr = hashIdx === -1 ? "default" : trimmed.slice(hashIdx + 1);

  if (base !== "" && base !== ".") {
    throw new FlakeError(
      `unsupported flake reference "${ref}": only the workspace-root flake is supported ` +
        `(use "." or ".#<devShell>"). A flake in a subdirectory or a remote input isn't supported yet.`,
    );
  }
  if (attr === "" || /[#\s]/.test(attr)) {
    throw new FlakeError(`invalid devShell attribute in flake reference "${ref}"`);
  }
  return { attr };
}

/**
 * Resolve a `devShell` reference against the workspace into the flake bytes the
 * image build needs. `readWorkspaceFile` reads a path relative to the workspace
 * root, returning `null` when absent (injected so this stays pure/testable).
 */
export function resolveFlake(
  ref: string,
  readWorkspaceFile: (name: string) => string | null,
): ResolvedFlake {
  const { attr } = parseFlakeRef(ref);

  const flakeNix = readWorkspaceFile("flake.nix");
  if (flakeNix === null) {
    throw new FlakeError(
      `devShell "${ref}" was requested but no flake.nix exists in the workspace root.`,
    );
  }
  const flakeLock = readWorkspaceFile("flake.lock");
  if (flakeLock === null) {
    throw new FlakeError(
      `devShell "${ref}" requires a committed flake.lock — it pins the inputs (the build is ` +
        `otherwise non-reproducible) and keys the image cache. None found in the workspace root; ` +
        `run \`nix flake lock\` and commit it.`,
    );
  }
  return { attr, flakeNix, flakeLock };
}
