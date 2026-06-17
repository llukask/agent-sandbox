/**
 * A live network allowlist: a static base (from --network / --allow-host)
 * plus a mutable set loaded from a watched file in the workspace. The
 * connection gate (`isIpAllowed`) reads the current union on every check, so
 * file edits take effect for subsequent connections without restarting.
 *
 * Pure parsing/matching live here; the file watching is in allowlistWatch.ts.
 */
import type { HttpIpAllowInfo } from "@earendil-works/gondolin";

/**
 * Parse an allow-file: one host pattern per line, `#` comments and blank
 * lines ignored, surrounding whitespace trimmed, de-duplicated.
 */
export function parseAllowFile(content: string): string[] {
  const seen = new Set<string>();
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim().toLowerCase();
    if (line.length > 0) seen.add(line);
  }
  return [...seen];
}

/**
 * Match a hostname against a single pattern:
 *   - `*.example.com`  matches any subdomain of example.com (not the apex)
 *   - `example.com`    exact match only
 * Matching is case-insensitive.
 *
 * There is deliberately no allow-everything pattern: a bare `*` matches
 * nothing. Egress must be an explicit set of hosts, so a sandbox can never be
 * opened up to the whole internet by a single character.
 */
export function hostMatches(hostname: string, pattern: string): boolean {
  const h = hostname.toLowerCase();
  const p = pattern.toLowerCase();
  if (p.startsWith("*.")) return h.endsWith(p.slice(1)); // ".example.com"
  return h === p;
}

export interface Allowlist {
  /** gondolin connection gate; true => the guest may reach this host */
  isIpAllowed(info: HttpIpAllowInfo): boolean;
  /**
   * Replace the patterns for a named, watched source (e.g. "user", "project").
   * Sources layer additively on top of the base and on each other.
   */
  setSource(name: string, patterns: readonly string[]): void;
  /** the current effective union (base ∪ all sources), de-duplicated */
  effective(): string[];
}

export function createAllowlist(base: readonly string[]): Allowlist {
  const basePatterns = [...base];
  // Insertion order is irrelevant to matching (any match allows); a Map keeps
  // each watched file's contribution independent and replaceable.
  const sources = new Map<string, string[]>();

  const allows = (hostname: string): boolean => {
    for (const p of basePatterns) if (hostMatches(hostname, p)) return true;
    for (const patterns of sources.values()) {
      for (const p of patterns) if (hostMatches(hostname, p)) return true;
    }
    return false;
  };

  return {
    isIpAllowed: (info) => allows(info.hostname),
    setSource: (name, patterns) => {
      sources.set(name, [...patterns]);
    },
    effective: () => {
      const all = [...basePatterns];
      for (const patterns of sources.values()) all.push(...patterns);
      return [...new Set(all)];
    },
  };
}
