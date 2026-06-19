/**
 * Defines the agent-sandbox guest image.
 *
 * The image is **Debian-based** (glibc, not Alpine/musl). gondolin can't run
 * an apt `postBuild` chroot without root, and its OCI path rejects the
 * non-root container build — so instead we bake everything into a Docker
 * image with `docker build` (which only needs docker-group membership, no
 * root), then hand that prebuilt image to gondolin as the OCI rootfs with an
 * empty `postBuild`. gondolin supplies the kernel from Alpine's `linux-virt`.
 *
 * A user/project `ImageOverlay` layers onto the Dockerfile: `baseImage`
 * overrides the `FROM`, `packages` join the apt install, `commands` become
 * extra `RUN`s, and `env` is baked in.
 */
import type { BuildConfig, Architecture } from "@earendil-works/gondolin";
import type { ImageOverlay } from "../imageOverlay.ts";
import type { ResolvedFlake } from "../flake.ts";

/**
 * Debian trixie (glibc) base. Multi-arch. No Node needed: Claude Code is
 * installed as its native (Bun) binary, so a plain Debian slim is enough.
 */
export const BASE_IMAGE = "debian:trixie-slim";

/**
 * apt packages always installed. `curl` + `ca-certificates` are needed for the
 * native Claude installer; the rest is the agent's baseline toolage.
 */
const BASE_APT_PACKAGES = ["ca-certificates", "git", "ripgrep", "curl", "openssh-client"];

/**
 * Persistent home the native Claude installer writes into at build time. The
 * runtime $HOME (/root) is a fresh tmpfs on every boot and the rootfs is
 * read-only, so the binary must live on the persistent rootfs instead — hence a
 * dedicated /opt home rather than the installer's default ~/.local.
 */
export const GUEST_CLAUDE_INSTALL_HOME = "/opt/claude-home";
/** The claude launcher the installer drops under that home. */
export const GUEST_CLAUDE_BIN = `${GUEST_CLAUDE_INSTALL_HOME}/.local/bin/claude`;

/**
 * Where agent-sandbox's own README is baked into the guest. The injected
 * sandbox memory (see vm/runClaude.ts) points the agent here so it can read how
 * the sandbox works (granting hosts, image.json, …) when asking the user to act.
 */
export const GUEST_README_PATH = "/etc/agent-sandbox/README.md";

/**
 * Official Nix image used as a throwaway build stage to realize a flake
 * devShell (see flakeBuilderStage). Pinning the tag is avoided for the same
 * reason the Debian base and apt versions aren't pinned: `agent-sandbox
 * rebuild` (docker --no-cache) is the documented way to refresh, and the tag
 * string is folded into the fingerprint regardless.
 */
export const NIX_BUILDER_IMAGE = "nixos/nix:latest";

/** Where the captured devShell environment is sourced by the login shell. */
export const DEVSHELL_ENV_FILE = "/etc/profile.d/20-devshell.sh";

/**
 * Generate the Dockerfile for the guest image. Deterministic for a given
 * overlay (and flake), so it can be fingerprinted to key the build cache.
 *
 * When a flake is given, a `nixos/nix` builder stage realizes its devShell and
 * captures the environment; the final stage copies the realized store closure
 * and the env script in. All of that happens host-side at build time, so the
 * runtime rootfs stays read-only and the egress allowlist is untouched.
 */
export function buildDockerfile(
  overlay: ImageOverlay = {},
  readme?: string,
  flake?: ResolvedFlake,
): string {
  const packages = dedupe([...BASE_APT_PACKAGES, ...(overlay.packages ?? [])]);
  const lines = [
    ...(flake ? flakeBuilderStage(flake) : []),
    `FROM ${overlay.baseImage ?? BASE_IMAGE}`,
    ...Object.entries(overlay.env ?? {}).map(([k, v]) => `ENV ${k}=${dockerQuote(v)}`),
    `RUN apt-get update \\`,
    ` && apt-get install -y --no-install-recommends ${packages.join(" ")} \\`,
    ` && rm -rf /var/lib/apt/lists/*`,
    // Install Claude Code as its native (Bun) binary via the official installer
    // — the recommended method, so the base needs no Node/npm. Two wrinkles:
    // (1) gondolin remounts /root as tmpfs at boot, wiping anything the
    // installer's default ~/.local would hold, so install under /opt with HOME
    // overridden; (2) `exec claude` resolves via PATH, so symlink the launcher
    // into /usr/local/bin. (The canonical ~/.local/bin/claude that `/doctor`
    // expects is re-linked at runtime — see vm/runClaude.ts.) TLS to the API
    // works because gondolin's init exports SSL_CERT_FILE (system CAs + its MITM
    // CA) for every runtime.
    `RUN HOME=${GUEST_CLAUDE_INSTALL_HOME} bash -c 'curl -fsSL https://claude.ai/install.sh | bash' \\`,
    ` && ln -s ${GUEST_CLAUDE_BIN} /usr/local/bin/claude`,
    // Claude's self-check wants ~/.local/bin (its canonical install dir, linked
    // at runtime) on PATH. The runtime $HOME is tmpfs so its shell rc can't hold
    // this; a profile.d snippet runs after /etc/profile sets the base PATH, so
    // this prepend sticks for the `bash -lc` login shell that launches claude.
    `RUN printf 'export PATH="$HOME/.local/bin:$PATH"\\n' > /etc/profile.d/claude-path.sh`,
    // Workspace files are FUSE-served and may appear owned by another uid;
    // git refuses to operate on "dubious ownership" dirs without this.
    `RUN printf '[safe]\\n\\tdirectory = *\\n' > /etc/gitconfig`,
    // Bake our README so the agent can read how the sandbox works. No docker
    // build context is sent (the Dockerfile is piped via stdin), so embed it as
    // base64 rather than COPY. Folds into the fingerprint, so README edits
    // rebuild. base64 is in coreutils (present in the Debian base).
    ...(readme ? [readmeRun(readme)] : []),
    // Pull the realized devShell into the final image before overlay commands,
    // so those commands can use the shell's tools if they want to.
    ...(flake ? flakeCopyLines() : []),
    ...(overlay.commands ?? []).map((c) => `RUN ${c}`),
  ];
  return lines.join("\n") + "\n";
}

/**
 * A `nixos/nix` build stage that realizes the flake's devShell and captures its
 * environment. The flake files are base64-injected (no build context is sent,
 * same as the README), so this only works for a self-contained workspace-root
 * flake. `print-dev-env` builds the devShell's inputs as a side effect and
 * emits bash that reproduces its environment; we append the guest's system
 * dirs to PATH so git/ripgrep and the baked `claude` launcher in
 * /usr/local/bin stay resolvable alongside the (earlier, higher-priority)
 * devShell tools.
 */
function flakeBuilderStage(flake: ResolvedFlake): string[] {
  const ref = `path:/flake#${flake.attr}`;
  const nix = `nix --extra-experimental-features 'nix-command flakes'`;
  return [
    `FROM ${NIX_BUILDER_IMAGE} AS devshell`,
    `RUN mkdir -p /flake`,
    base64WriteRun(flake.flakeNix, "/flake/flake.nix"),
    base64WriteRun(flake.flakeLock, "/flake/flake.lock"),
    `RUN ${nix} print-dev-env '${ref}' > /devshell-env.sh \\`,
    ` && printf 'export PATH="$PATH:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"\\n' >> /devshell-env.sh`,
    // Nix ships store directories as mode 0555 (no write bit). gondolin extracts
    // the rootfs as the non-root build user and then cleans up its work dir with
    // rmSync; a read-only directory makes that fail with EACCES (which rmSync's
    // `force` doesn't swallow), aborting the build. Add the owner write bit so
    // the copied store is removable. Harmless at runtime — the guest rootfs is
    // read-only and nothing runs Nix there.
    `RUN chmod -R u+w /nix`,
  ];
}

/**
 * Copy the realized store closure (read-only at runtime, exactly how Nix wants
 * it) and the captured devShell env from the builder stage into the final
 * image. The env script lands in profile.d so the `bash -lc` that launches
 * claude sources it; `20-` orders it before claude-path.sh.
 */
function flakeCopyLines(): string[] {
  return [
    `COPY --from=devshell /nix /nix`,
    `COPY --from=devshell /devshell-env.sh ${DEVSHELL_ENV_FILE}`,
  ];
}

export interface GuestConfigOptions {
  arch: Architecture;
  /** local tag of the prebuilt Docker image to use as the rootfs */
  imageTag: string;
  /** env baked into the guest at runtime (gondolin sets it from the manifest) */
  env?: Record<string, string>;
}

export function buildGuestConfig(opts: GuestConfigOptions): BuildConfig {
  return {
    arch: opts.arch,
    distro: "alpine", // provides the kernel/initramfs toolchain
    alpine: {
      version: "3.23.0",
      kernelPackage: "linux-virt",
      kernelImage: "vmlinuz-virt",
    },
    // Use the image we just built locally; never pull it.
    oci: { image: opts.imageTag, runtime: "docker", pullPolicy: "never" },
    ...(opts.env ? { env: opts.env } : {}),
    // Customization happened in the Docker image; nothing to do in-chroot
    // (which would need root).
    postBuild: { commands: [] },
  };
}

function dockerQuote(value: string): string {
  return `"${value.replace(/(["\\])/g, "\\$1")}"`;
}

/**
 * A `RUN` that writes `readme` to GUEST_README_PATH via base64 (decoded in the
 * guest), avoiding any escaping of the file's contents. base64 alphabet is
 * shell-safe inside single quotes, and `printf %s` adds no trailing newline.
 */
function readmeRun(readme: string): string {
  const dir = GUEST_README_PATH.slice(0, GUEST_README_PATH.lastIndexOf("/"));
  return `RUN mkdir -p ${dir} && ${base64WritePipe(readme, GUEST_README_PATH)}`;
}

/**
 * A `RUN` that writes `content` to `path` via base64 (decoded in the guest),
 * avoiding any escaping of the content. Used to inject files when no docker
 * build context is sent (the Dockerfile is piped via stdin). Assumes the parent
 * dir already exists.
 */
function base64WriteRun(content: string, path: string): string {
  return `RUN ${base64WritePipe(content, path)}`;
}

function base64WritePipe(content: string, path: string): string {
  const b64 = Buffer.from(content, "utf8").toString("base64");
  return `printf %s '${b64}' | base64 -d > ${path}`;
}

function dedupe(items: readonly string[]): string[] {
  return [...new Set(items)];
}
