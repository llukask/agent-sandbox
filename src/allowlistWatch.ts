/**
 * Watches the workspace allow-file and pushes parsed patterns to a callback.
 *
 * The file is host-controlled and only ever written on the host (it is mounted
 * read-only into the guest, so the agent cannot edit it to self-grant access).
 *
 * Uses fs.watchFile (polling) rather than fs.watch because: the file often
 * does not exist yet when watching starts, and editors save via atomic rename
 * (replacing the inode), which fs.watch's inotify watch does not follow.
 * Polling tolerates both.
 */
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  watchFile,
  unwatchFile,
  type StatWatcher,
} from "node:fs";
import { dirname } from "node:path";
import { parseAllowFile } from "./allowlist.ts";
import type { Logger } from "./log.ts";

function template(scope: string, body: string): string {
  return `# agent-sandbox network allowlist — ${scope}.
# Host-controlled; the sandboxed agent cannot write it, so granting access
# stays a deliberate, host-side action.
#
# One host pattern per line ('#' starts a comment). Edits apply live to the
# running sandbox; new connections to a newly-allowed host succeed on retry.
#
#   example.com      exact host
#   *.example.com    any subdomain of example.com
${body}`;
}

/**
 * Create the allow-file (and its parent dir) with a documented template if it
 * does not exist. Never clobbers an existing file. The default project-file
 * dir must exist for its read-only guest mount to work.
 *
 * `body` is appended after the header — used to seed the user-level file with
 * the default hosts so it becomes the editable source of truth. Omit it (the
 * default empty body) for a project file that starts with no extra hosts.
 */
export function ensureAllowFile(filePath: string, scope: string, body = ""): void {
  if (existsSync(filePath)) return;
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, template(scope, body));
}

export interface WatchOptions {
  /** poll interval in ms (default 1000) */
  intervalMs?: number;
}

/**
 * Begin watching `filePath`. Reads it immediately and on every change,
 * passing the parsed patterns (empty array if missing/unreadable) to
 * `onPatterns`. Returns a stop function.
 */
export function watchAllowFile(
  filePath: string,
  onPatterns: (patterns: string[]) => void,
  logger: Logger,
  options: WatchOptions = {},
): () => void {
  const load = (reason: string): void => {
    let patterns: string[] = [];
    try {
      patterns = parseAllowFile(readFileSync(filePath, "utf8"));
      logger.debug(`allow-file ${reason}: ${patterns.length} pattern(s) from ${filePath}`);
    } catch {
      logger.debug(`allow-file ${reason}: ${filePath} absent/unreadable, none applied`);
    }
    onPatterns(patterns);
  };

  load("loaded");

  let watcher: StatWatcher | undefined;
  try {
    watcher = watchFile(filePath, { interval: options.intervalMs ?? 1000 }, () => load("changed"));
  } catch (err) {
    logger.debug(`allow-file watch could not start: ${(err as Error).message}`);
  }

  return () => {
    if (watcher) unwatchFile(filePath);
  };
}
