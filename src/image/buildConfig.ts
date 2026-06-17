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
 * A user/project `ImageOverlay` layers onto the Dockerfile: `packages` join
 * the apt install, `commands` become extra `RUN`s, and `env` is baked in.
 */
import type { BuildConfig, Architecture } from "@earendil-works/gondolin";
import type { ImageOverlay } from "../imageOverlay.ts";

/** Debian (glibc) base with Node 22 preinstalled. Multi-arch. */
export const BASE_IMAGE = "node:22-bookworm-slim";

/** apt packages always installed (Node/npm come from the base image). */
const BASE_APT_PACKAGES = ["ca-certificates", "git", "ripgrep", "curl", "openssh-client"];

/**
 * Generate the Dockerfile for the guest image. Deterministic for a given
 * overlay, so it can be fingerprinted to key the build cache.
 */
export function buildDockerfile(overlay: ImageOverlay = {}): string {
  const packages = dedupe([...BASE_APT_PACKAGES, ...(overlay.packages ?? [])]);
  const lines = [
    `FROM ${BASE_IMAGE}`,
    ...Object.entries(overlay.env ?? {}).map(([k, v]) => `ENV ${k}=${dockerQuote(v)}`),
    `RUN apt-get update \\`,
    ` && apt-get install -y --no-install-recommends ${packages.join(" ")} \\`,
    ` && rm -rf /var/lib/apt/lists/*`,
    // Install Claude Code globally (lands on /usr/local/bin, already on PATH).
    `RUN npm install -g @anthropic-ai/claude-code`,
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
