/**
 * Plans how the guest's Claude Code config is wired up.
 *
 * The guest does NOT use the user's real ~/.claude. Instead it has a dedicated
 * sandbox Claude home — a host-side directory shared across all sandboxes/
 * projects. It starts empty, so the agent logs in once inside the sandbox;
 * because the directory is bound live, that login (and its later token
 * refreshes) persists across runs without ever touching, or being polluted by,
 * the host's own Claude config.
 *
 * Pure: produces a declarative plan (paths + modes) that createVm/runClaude
 * turn into real providers and vm.fs calls, so it is unit-testable without a
 * VM or filesystem.
 *
 * Two artifacts matter:
 *   - `~/.claude/`      a directory (credentials, settings, history, …)
 *   - `~/.claude.json`  a single file at the home root
 *
 * RealFSProvider can only mount a directory, so the `.claude.json` file is
 * handled out-of-band: seeded into the guest rootfs after boot and synced
 * back to the host before shutdown (see vm/runClaude.ts).
 */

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
  guestHome: string;
  /** host directory holding the sandbox's own ~/.claude (shared, persistent) */
  sandboxClaudeDir: string;
  /** host file holding the sandbox's own ~/.claude.json */
  sandboxClaudeJson: string;
}

const CONFIG_MODE = 0o600;

export function buildClaudeMountPlan(input: ClaudeHomeInput): ClaudeMountPlan {
  const { guestHome, sandboxClaudeDir, sandboxClaudeJson } = input;
  const guestClaudeDir = `${guestHome}/.claude`;
  const guestClaudeJson = `${guestHome}/.claude.json`;

  // .claude.json holds the refreshed OAuth identity; it sits beside the mounted
  // directory rather than inside it, so it is seeded + synced separately.
  const claudeJsonFile: FileSpec = {
    guestPath: guestClaudeJson,
    hostPath: sandboxClaudeJson,
    mode: CONFIG_MODE,
  };

  // Bind the sandbox ~/.claude live: the in-sandbox login and its credential
  // refreshes persist straight to the host-side sandbox home as the host user.
  // (The guest's ~/.claude/CLAUDE.md — the injected sandbox memory plus the
  // user's global CLAUDE.md — is generated and written in vm/runClaude.ts.)
  return {
    dirMounts: [{ guestPath: guestClaudeDir, hostPath: sandboxClaudeDir, readonly: false }],
    seedFiles: [claudeJsonFile],
    syncBack: [claudeJsonFile],
  };
}
