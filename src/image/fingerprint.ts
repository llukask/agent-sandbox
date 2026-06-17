/**
 * Content-addressed fingerprint of a guest image build.
 *
 * The fingerprint keys the on-disk asset cache: identical inputs reuse a
 * built image, any change triggers a rebuild. It must be deterministic and
 * insensitive to key ordering, so we hash a canonical JSON encoding.
 */
import { createHash } from "node:crypto";

/**
 * Bump when the build inputs gain meaning that the inputs alone do not
 * capture (e.g. a change in how we invoke the builder), forcing a rebuild
 * even though the input bytes are unchanged.
 *
 * v2: switched from an Alpine chroot build to a Debian Docker-image build.
 */
export const SCHEMA_VERSION = 2;

export function fingerprint(
  inputs: unknown,
  gondolinVersion: string,
  schemaVersion: number = SCHEMA_VERSION,
): string {
  const canonical = stableStringify({ inputs, gondolinVersion, schemaVersion });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export function isStale(storedFingerprint: string | null, current: string): boolean {
  return storedFingerprint !== current;
}

/**
 * Deterministic JSON with object keys sorted recursively. Arrays keep their
 * order (significant for package lists / commands).
 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) sorted[key] = sortKeys(obj[key]);
    return sorted;
  }
  return value;
}
