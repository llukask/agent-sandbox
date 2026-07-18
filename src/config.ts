/**
 * Resolves parsed args + environment + defaults into a validated config.
 *
 * Pure: all IO (cwd realpath, home lookup) happens in the caller and is
 * passed in, so precedence and validation are unit-testable. Precedence is
 * flags > env (AGENT_SANDBOX_*) > built-in defaults.
 */
import { join, sep } from "node:path";
import type { ParsedArgs } from "./args.ts";
import { resolvePaths } from "./paths.ts";

export interface ResolvedConfig {
  workspaceHostPath: string;
  memory: string;
  cpus: number;
  /** minimum guest root-disk size (qcow2 grows sparsely, so a big value is cheap) */
  diskSize: string;
  /**
   * The static base of the egress allowlist: hosts from repeated
   * `--allow-host`. Everything else comes from the watched allow-files (the
   * user-level file is seeded with the Anthropic + dev hosts on first run).
   */
  extraHosts: string[];
  allowedHosts: string[];
  imageRebuild: boolean;
  /**
   * Guest home directory. Claude still runs as root, but HOME points at a
   * persistent path on the writable workspace checkpoint instead of /root
   * (gondolin mounts /root as tmpfs during boot).
   */
  guestHome: string;
  /** durable state (egress logs live here) */
  stateDir: string;
  /** regenerable cache (built guest images live here) */
  cacheDir: string;
  /** important user data (the sandbox Claude home lives here) */
  dataDir: string;
  printConfig: boolean;
  verbose: boolean;
  claudeArgs: string[];
  /**
   * Host directory bound into the guest as ~/.claude. This is the sandbox's
   * own Claude home (under the state dir), shared across projects and isolated
   * from the user's real ~/.claude — see claudeHome.ts.
   */
  sandboxClaudeDir: string;
  /** host file synced to/from the guest's ~/.claude.json (in the sandbox home) */
  sandboxClaudeJson: string;
  /**
   * Host path of the user's real global ~/.claude/CLAUDE.md. Seeded read-only
   * into the guest so user-level memory is shared; the only file we read from
   * the user's real ~/.claude (never written). Skipped when it doesn't exist.
   */
  userClaudeMd: string;
  /** host path of the per-project live allow-file the host reads + watches */
  allowFile: string;
  /**
   * Host path of the user-level (cross-project) allow-file, also watched. It
   * lives in the config dir, outside any workspace, so it is never reachable
   * from the guest.
   */
  userAllowFile: string;
  /**
   * Host directory to bind read-only into the guest under
   * /workspace/.agent-sandbox, so the agent can read but not rewrite the
   * allow-file. Undefined when --allow-file points outside the workspace
   * (already unreachable from the guest, so no masking needed).
   */
  allowConfigMountHostDir?: string;
  /** host paths of the image-overlay files to read (user, then project) */
  imageOverlayFiles: string[];
  /** dir (under the state dir) of the rotated daily egress logs */
  egressLogDir: string;
}

export interface ConfigInputs {
  args: ParsedArgs;
  env: NodeJS.ProcessEnv;
  homedir: string;
  /** already-realpath'd absolute workspace directory */
  workspaceHostPath: string;
  /** absolute path from --allow-file, pre-resolved by the caller */
  allowFileOverride?: string;
  /** absolute path from --user-allow-file, pre-resolved by the caller */
  userAllowFileOverride?: string;
}

/** Default allow-file location, relative to the workspace. */
export const ALLOW_DIR = ".agent-sandbox";
export const ALLOW_FILE = "allowed-hosts";
/** Image-overlay filename (in the config dir and/or the project's ALLOW_DIR). */
export const IMAGE_FILE = "image.json";
/** Dir (under the state dir) of the rotated daily egress logs (see egressLog.ts). */
export const EGRESS_DIR = "egress";

/** Guest home; claude runs as root since the FUSE mount is root-only. */
const GUEST_HOME = "/opt/agent-home";

export class ConfigError extends Error { }

const DEFAULTS = {
  // QEMU allocates guest RAM lazily, so this is a ceiling, not a reservation —
  // a small image only commits what it uses. Large toolchain images (rust/go)
  // need headroom to boot, so default generously.
  memory: "24G",
  cpus: 12,
  // Minimum virtual size of the guest root disk. Without it the disk is the
  // build-time ext4 (content + ~20% padding), leaving ~200 MiB for runtime
  // installs. The checkpoint qcow2 stays sparse, so 50G costs the host only
  // what the guest actually writes.
  diskSize: "50G",
} as const;

export function resolveConfig(inputs: ConfigInputs): ResolvedConfig {
  const { args, env, homedir, workspaceHostPath } = inputs;

  validateWorkspace(workspaceHostPath, homedir);

  const memory = args.memory ?? env.AGENT_SANDBOX_MEMORY ?? DEFAULTS.memory;
  validateMemory(memory);

  const cpus = parseCpus(args.cpus ?? env.AGENT_SANDBOX_CPUS);

  const diskSize = args.diskSize ?? env.AGENT_SANDBOX_DISK_SIZE ?? DEFAULTS.diskSize;
  validateDiskSize(diskSize);

  // Three XDG bases, each independently overridable (flag > env > XDG default),
  // because the data they hold is different in kind:
  //   - state: egress logs (persist, but disposable/not portable)
  //   - cache: built guest images (large, regenerable from a fingerprint)
  //   - data:  the sandbox Claude home (login + history, worth preserving)
  const xdg = resolvePaths(env, homedir);
  const stateDir = args.stateDir ?? env.AGENT_SANDBOX_STATE_DIR ?? xdg.stateDir;
  const cacheDir = args.cacheDir ?? env.AGENT_SANDBOX_CACHE_DIR ?? xdg.cacheDir;
  const dataDir = args.dataDir ?? env.AGENT_SANDBOX_DATA_DIR ?? xdg.dataDir;

  // The sandbox's own Claude home, isolated from the user's real ~/.claude and
  // shared across every project. Lives under the data dir so it survives runs
  // (a one-time in-sandbox login is reused) and isn't purged with the cache.
  const sandboxHome = join(dataDir, "claude-home");

  const extraHosts = args.allowHost;
  // The base allowlist is just the --allow-host entries; the Anthropic/dev
  // hosts live in the seeded user allow-file, not in a hard-coded mode.
  const allowedHosts = [...new Set(extraHosts)];

  const { allowFile, allowConfigMountHostDir } = resolveAllowFile(
    workspaceHostPath,
    inputs.allowFileOverride,
  );
  const userAllowFile = resolveUserAllowFile(
    workspaceHostPath,
    inputs.userAllowFileOverride,
    xdg.configDir,
  );

  // Image overlays: user-level first (lower priority), then project-level.
  const imageOverlayFiles = [
    join(xdg.configDir, IMAGE_FILE),
    join(workspaceHostPath, ALLOW_DIR, IMAGE_FILE),
  ];

  return {
    workspaceHostPath,
    memory,
    cpus,
    diskSize,
    extraHosts,
    allowedHosts,
    imageRebuild: args.imageRebuild,
    guestHome: GUEST_HOME,
    stateDir,
    cacheDir,
    dataDir,
    printConfig: args.printConfig,
    verbose: args.verbose,
    claudeArgs: args.claudeArgs,
    sandboxClaudeDir: join(sandboxHome, ".claude"),
    sandboxClaudeJson: join(sandboxHome, ".claude.json"),
    userClaudeMd: join(homedir, ".claude", "CLAUDE.md"),
    allowFile,
    userAllowFile,
    allowConfigMountHostDir,
    imageOverlayFiles,
    egressLogDir: join(stateDir, EGRESS_DIR),
  };
}

/**
 * Decide where the allow-file lives and whether to mask it read-only in the
 * guest.
 *
 * Default: `<workspace>/.agent-sandbox/allowed-hosts`, with the
 * `.agent-sandbox` dir mounted read-only so the sandboxed agent can read but
 * not rewrite it (which would let it self-grant network access).
 *
 * Override (`--allow-file`): an explicit host path. It MUST be outside the
 * workspace — otherwise the agent could write it through the RW workspace
 * mount, defeating the purpose — so we refuse an in-workspace override.
 */
function resolveAllowFile(
  workspaceHostPath: string,
  override: string | undefined,
): { allowFile: string; allowConfigMountHostDir?: string } {
  if (override !== undefined) {
    if (isInside(workspaceHostPath, override)) {
      throw new ConfigError(
        `--allow-file (${override}) is inside the workspace; the sandboxed agent could rewrite it. ` +
        `Place it outside the project, or use the default ${join(ALLOW_DIR, ALLOW_FILE)} (mounted read-only).`,
      );
    }
    return { allowFile: override };
  }
  const dir = join(workspaceHostPath, ALLOW_DIR);
  return { allowFile: join(dir, ALLOW_FILE), allowConfigMountHostDir: dir };
}

/**
 * The user-level (cross-project) allow-file. Defaults to the config dir,
 * outside any workspace, so the guest can never reach it. An override is
 * still refused inside the workspace, for the same reason as --allow-file.
 */
function resolveUserAllowFile(
  workspaceHostPath: string,
  override: string | undefined,
  configDir: string,
): string {
  if (override !== undefined) {
    if (isInside(workspaceHostPath, override)) {
      throw new ConfigError(
        `--user-allow-file (${override}) is inside the workspace; the sandboxed agent could rewrite it. ` +
        `Place it outside the project.`,
      );
    }
    return override;
  }
  return join(configDir, ALLOW_FILE);
}

/** True if `child` is `parent` or nested under it. */
function isInside(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

function validateWorkspace(workspace: string, homedir: string): void {
  if (workspace === "/") {
    throw new ConfigError("refusing to mount the filesystem root as the workspace");
  }
  if (workspace === homedir) {
    throw new ConfigError(
      `refusing to mount your entire home directory (${homedir}) as the workspace; run from a project subdirectory`,
    );
  }
}

function validateMemory(memory: string): void {
  if (!/^\d+[MG]$/i.test(memory)) {
    throw new ConfigError(`invalid --memory "${memory}" (expected e.g. 512M or 2G)`);
  }
}

function validateDiskSize(diskSize: string): void {
  // gondolin's rootfs.size accepts K/M/G/T suffixes; K is pointless for a
  // root disk, so accept the sizes a user would plausibly mean.
  if (!/^\d+[MGT]$/i.test(diskSize)) {
    throw new ConfigError(`invalid --disk-size "${diskSize}" (expected e.g. 20G or 512M)`);
  }
}

function parseCpus(raw: string | undefined): number {
  if (raw === undefined) return DEFAULTS.cpus;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new ConfigError(`invalid --cpus "${raw}" (expected a positive integer)`);
  }
  return n;
}
