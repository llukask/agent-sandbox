/**
 * Network egress defaults.
 *
 * There are no network "modes". Egress is governed entirely by the watched
 * allow-files (see allowlist.ts): a user-level file shared across projects and
 * a per-project file. On first run the user-level file is seeded with the
 * hosts below; from then on it is the single source of truth, and the user can
 * freely add or remove hosts (e.g. drop the dev hosts for a stricter default).
 *
 * gondolin intercepts guest traffic transparently and only permits the hosts
 * the allowlist matches.
 */

/**
 * Hosts Claude Code itself needs to function. Seeded into the user-level
 * allow-file — omitting any of these breaks login, token refresh, or
 * telemetry, so the seed comment flags them as load-bearing.
 */
export const ANTHROPIC_HOSTS: readonly string[] = [
  "api.anthropic.com",
  "console.anthropic.com",
  "platform.claude.com",
  "statsig.anthropic.com",
  "claude.ai",
];

/**
 * Hosts a coding agent typically needs to fetch dependencies, clone
 * repositories, and install tools. Seeded into the user-level allow-file, but
 * safe to remove for a tighter default.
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
 * The body seeded into a fresh user-level allow-file: the default hosts as
 * active (uncommented) entries, grouped with explanatory comments so the file
 * is comfortable to hand-edit. The header (provenance/format) is added by
 * ensureAllowFile; this is just the host block.
 */
export function defaultAllowFileBody(): string {
  return [
    "# Anthropic endpoints — required for Claude Code to log in, refresh",
    "# tokens, and reach the API. Removing these will break the agent.",
    ...ANTHROPIC_HOSTS,
    "",
    "# Common development hosts — package registries and source hosting.",
    "# Remove any you don't want this machine's sandboxes to reach.",
    ...DEV_HOSTS,
    "",
  ].join("\n");
}
