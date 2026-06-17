/**
 * Plans how the host's Claude Code config is exposed inside the guest.
 *
 * Pure: produces a declarative plan (paths + modes) that createVm/runClaude
 * turn into real providers and vm.fs calls. Keeping it pure means the
 * minimal-vs-full logic is unit-testable without a VM or filesystem.
 *
 * Two artifacts matter:
 *   - `~/.claude/`      a directory (credentials, settings, history, …)
 *   - `~/.claude.json`  a single file at the home root
 *
 * RealFSProvider can only mount a directory, so the `.claude.json` file is
 * handled out-of-band: seeded into the guest rootfs after boot and synced
 * back to the host before shutdown (see vm/runClaude.ts).
 */

export type MountConfigMode = "full" | "minimal";

/** A directory bound from the host into the guest via RealFSProvider. */
export interface DirMount {
  guestPath: string;
  hostPath: string;
  readonly: boolean;
}

/** A host file copied into the guest rootfs (not a live mount). */
export interface FileSpec {
  guestPath: string;
  hostPath: string;
  mode: number;
}

export interface ClaudeMountPlan {
  /** live directory mounts (host writes happen as the host user) */
  dirMounts: DirMount[];
  /** files written into the guest after boot */
  seedFiles: FileSpec[];
  /** files read out of the guest before shutdown and persisted to host */
  syncBack: FileSpec[];
}

export interface ClaudeHomeInput {
  mode: MountConfigMode;
  guestHome: string;
  /** host ~/.claude directory */
  hostClaudeDir: string;
  /** host ~/.claude.json file */
  hostClaudeJson: string;
}

const CONFIG_MODE = 0o600;

export function buildClaudeMountPlan(input: ClaudeHomeInput): ClaudeMountPlan {
  const { guestHome, hostClaudeDir, hostClaudeJson } = input;
  const guestClaudeDir = `${guestHome}/.claude`;
  const guestClaudeJson = `${guestHome}/.claude.json`;

  // The big config file is always seeded + synced (it holds the refreshed
  // OAuth identity and project state), independent of mode.
  const claudeJsonFile: FileSpec = {
    guestPath: guestClaudeJson,
    hostPath: hostClaudeJson,
    mode: CONFIG_MODE,
  };

  if (input.mode === "full") {
    // Bind the whole ~/.claude live: credentials refresh, history, and
    // project state persist straight to the host as the host user.
    return {
      dirMounts: [{ guestPath: guestClaudeDir, hostPath: hostClaudeDir, readonly: false }],
      seedFiles: [claudeJsonFile],
      syncBack: [claudeJsonFile],
    };
  }

  // Minimal: don't bind the host ~/.claude (keeps history/projects/plugins
  // out of the sandbox). Seed only the auth + settings, and sync the
  // refreshed credentials + identity back so the next run stays logged in.
  const credentials: FileSpec = {
    guestPath: `${guestClaudeDir}/.credentials.json`,
    hostPath: `${hostClaudeDir}/.credentials.json`,
    mode: CONFIG_MODE,
  };
  const settings: FileSpec = {
    guestPath: `${guestClaudeDir}/settings.json`,
    hostPath: `${hostClaudeDir}/settings.json`,
    mode: 0o644,
  };
  return {
    dirMounts: [],
    seedFiles: [credentials, settings, claudeJsonFile],
    syncBack: [credentials, claudeJsonFile],
  };
}
