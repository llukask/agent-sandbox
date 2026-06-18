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
 * Generate the Dockerfile for the guest image. Deterministic for a given
 * overlay, so it can be fingerprinted to key the build cache.
 */
export function buildDockerfile(overlay: ImageOverlay = {}): string {
  const packages = dedupe([...BASE_APT_PACKAGES, ...(overlay.packages ?? [])]);
  const lines = [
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
    ...(overlay.commands ?? []).map((c) => `RUN ${c}`),
  ];
  return lines.join("\n") + "\n";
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

function dedupe(items: readonly string[]): string[] {
  return [...new Set(items)];
}
