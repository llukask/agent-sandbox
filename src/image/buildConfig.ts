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
 * overrides the `FROM`, `packages` join the apt install, and `env` is baked
 * in. Overlay `commands` deliberately do NOT become `RUN`s — they execute
 * inside the booted VM instead (see vm/provision.ts): docker-side RUNs can
 * produce rootfs content gondolin's OCI packaging can't handle, and host-side
 * docker would give project overlays unrestricted network.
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
 * native Claude installer; `e2fsprogs` provides the resize2fs that gondolin's
 * boot-time root-disk grow (VMOptions rootfs.size) runs in the guest — the
 * slim base doesn't ship it; the rest is the agent's baseline toolage.
 */
const BASE_APT_PACKAGES = ["ca-certificates", "git", "ripgrep", "curl", "openssh-client", "e2fsprogs"];

/**
 * Persistent home the native Claude installer writes into at build time. The
 * runtime /root is a fresh tmpfs on every boot, while /opt lives on the
 * checkpointed root disk, so the binary must live on /opt instead — hence a
 * dedicated install home rather than the installer's default ~/.local.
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
 * Generate the Dockerfile for the guest image. Deterministic for a given
 * overlay, so it can be fingerprinted to key the build cache.
 */
export function buildDockerfile(overlay: ImageOverlay = {}, readme?: string): string {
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
    // at runtime) on PATH. A profile.d snippet runs after /etc/profile sets the
    // base PATH, so this prepend sticks for the `bash -lc` login shell that
    // launches claude.
    `RUN printf 'export PATH="$HOME/.local/bin:$PATH"\\n' > /etc/profile.d/claude-path.sh`,
    // The runtime HOME used by agent-sandbox. It lives on the checkpointed root
    // disk (unlike /root, which gondolin mounts as tmpfs), so user-level package
    // installs such as cargo/npm/pip tools can survive across sessions.
    `RUN mkdir -p /opt/agent-home && chmod 700 /opt/agent-home`,
    // Workspace files are FUSE-served and may appear owned by another uid;
    // git refuses to operate on "dubious ownership" dirs without this.
    `RUN printf '[safe]\\n\\tdirectory = *\\n' > /etc/gitconfig`,
    // Bake our README so the agent can read how the sandbox works. No docker
    // build context is sent (the Dockerfile is piped via stdin), so embed it as
    // base64 rather than COPY. Folds into the fingerprint, so README edits
    // rebuild. base64 is in coreutils (present in the Debian base).
    ...(readme ? [readmeRun(readme)] : []),
  ];
  return lines.join("\n") + "\n";
}

/**
 * Shell appended to the guest init (gondolin's `init.rootfsInitExtra`), run on
 * every boot before sandboxd starts. devtmpfs provides device nodes only, so
 * the conventional /dev/fd + std* symlinks are missing — and bash process
 * substitution `<(...)` needs /dev/fd (nix develop's get-env.sh broke on
 * this). Folded into the image fingerprint by imageIdentity, so edits here
 * rebuild the image.
 */
export const GUEST_INIT_EXTRA = `# Conventional /dev symlinks (devtmpfs provides only real device nodes).
[ -e /dev/fd ] || ln -s /proc/self/fd /dev/fd
[ -e /dev/stdin ] || ln -s /proc/self/fd/0 /dev/stdin
[ -e /dev/stdout ] || ln -s /proc/self/fd/1 /dev/stdout
[ -e /dev/stderr ] || ln -s /proc/self/fd/2 /dev/stderr
`;

export interface GuestConfigOptions {
  arch: Architecture;
  /** local tag of the prebuilt Docker image to use as the rootfs */
  imageTag: string;
  /** env baked into the guest at runtime (gondolin sets it from the manifest) */
  env?: Record<string, string>;
  /** host path of the init-extra script (the GUEST_INIT_EXTRA content) */
  initExtraPath?: string;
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
    ...(opts.initExtraPath ? { init: { rootfsInitExtra: opts.initExtraPath } } : {}),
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
  const b64 = Buffer.from(readme, "utf8").toString("base64");
  const dir = GUEST_README_PATH.slice(0, GUEST_README_PATH.lastIndexOf("/"));
  return `RUN mkdir -p ${dir} && printf %s '${b64}' | base64 -d > ${GUEST_README_PATH}`;
}

function dedupe(items: readonly string[]): string[] {
  return [...new Set(items)];
}
