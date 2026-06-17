/**
 * Network egress policy.
 *
 * gondolin intercepts guest traffic transparently and only permits the
 * hosts we list. The translation from a coarse "mode" to a concrete host
 * allowlist lives here so it can be unit-tested without a VM.
 */

export type NetworkMode = "minimal" | "dev" | "host-list";

/**
 * Hosts Claude Code itself needs to function. Included in every mode —
 * omitting any of these breaks login, token refresh, or telemetry.
 */
export const ANTHROPIC_HOSTS: readonly string[] = [
  "api.anthropic.com",
  "console.anthropic.com",
  "statsig.anthropic.com",
  "claude.ai",
];

/**
 * Hosts a coding agent typically needs to fetch dependencies, clone
 * repositories, and install tools.
 */
export const DEV_HOSTS: readonly string[] = [
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "github.com",
  "objects.githubusercontent.com",
  "raw.githubusercontent.com",
];

/**
 * Build the resolved host allowlist for a network mode.
 *
 * `extraHosts` (from repeated `--allow-host`) are always appended, in any
 * mode, so a user can widen access without abandoning a preset. The result
 * is de-duplicated while preserving first-seen order.
 */
export function buildAllowedHosts(
  mode: NetworkMode,
  extraHosts: readonly string[] = [],
): string[] {
  const base = mode === "dev" ? [...ANTHROPIC_HOSTS, ...DEV_HOSTS] : [...ANTHROPIC_HOSTS];
  return dedupe([...base, ...extraHosts]);
}

function dedupe(items: readonly string[]): string[] {
  return [...new Set(items)];
}
