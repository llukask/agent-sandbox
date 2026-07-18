/**
 * XDG-conventional locations for agent-sandbox state.
 *
 * Pure: takes the environment and home directory as arguments so it can be
 * tested without touching the real environment.
 */
import { join } from "node:path";

export interface AppPaths {
  /** durable state that is not important/portable enough to be data: logs */
  stateDir: string;
  /** disposable, regenerable cache: the built guest images */
  cacheDir: string;
  /** important user data worth preserving: the sandbox Claude home (login) */
  dataDir: string;
  /** user configuration (the user-level allow-file lives here) */
  configDir: string;
}

const APP = "agent-sandbox";

export function resolvePaths(env: NodeJS.ProcessEnv, homedir: string): AppPaths {
  const stateHome = nonEmpty(env.XDG_STATE_HOME) ?? join(homedir, ".local", "state");
  const cacheHome = nonEmpty(env.XDG_CACHE_HOME) ?? join(homedir, ".cache");
  const dataHome = nonEmpty(env.XDG_DATA_HOME) ?? join(homedir, ".local", "share");
  const configHome = nonEmpty(env.XDG_CONFIG_HOME) ?? join(homedir, ".config");
  return {
    stateDir: join(stateHome, APP),
    cacheDir: join(cacheHome, APP),
    dataDir: join(dataHome, APP),
    configDir: join(configHome, APP),
  };
}

function nonEmpty(value: string | undefined): string | undefined {
  return value && value.length > 0 ? value : undefined;
}
