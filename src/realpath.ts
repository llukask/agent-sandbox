/**
 * Canonicalize a path whose final component may not exist yet.
 *
 * `fs.realpathSync` resolves every symlink in a path but throws if the target
 * is missing. We need the symlink resolution for paths whose leaf (an
 * allow-file the user may not have created yet) can be absent, so we realpath
 * the deepest existing ancestor and re-append the not-yet-created tail. The
 * result is absolute and symlink-free up to the first missing component.
 */
import { realpathSync } from "node:fs";
import { resolve as resolvePath, join, dirname, basename } from "node:path";

export function realpathAllowingMissing(p: string): string {
  let current = resolvePath(p);
  // Components peeled off while walking up to an existing ancestor, deepest
  // first; reversed back into root-to-leaf order when we rejoin them.
  const tail: string[] = [];
  while (true) {
    try {
      return join(realpathSync(current), ...tail.reverse());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const parent = dirname(current);
      if (parent === current) return join(current, ...tail.reverse()); // reached root
      tail.push(basename(current));
      current = parent;
    }
  }
}
