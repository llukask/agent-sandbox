import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseAllowFile } from "../allowlist.ts";

export type AllowPatternValidation =
  | { ok: true; pattern: string; wildcard: boolean }
  | { ok: false; reason: string };

export interface AppendAllowPatternOptions {
  reason?: string;
  now?: Date;
}

export type AppendAllowPatternResult =
  | { status: "added"; pattern: string }
  | { status: "already-present"; pattern: string };

export function normalizeAllowPattern(input: string): string {
  let pattern = input.trim().toLowerCase();
  if (pattern.endsWith(".")) pattern = pattern.slice(0, -1);
  return pattern;
}

export function validateAllowPattern(input: string): AllowPatternValidation {
  const pattern = normalizeAllowPattern(input);
  if (pattern.length === 0) return { ok: false, reason: "host is empty" };
  if (pattern === "*") return { ok: false, reason: "bare * would allow every host" };
  if (/[\s/#:]/.test(pattern)) {
    return { ok: false, reason: "enter a host pattern only, not a URL, port, path, or comment" };
  }

  const wildcard = pattern.startsWith("*.");
  const host = wildcard ? pattern.slice(2) : pattern;
  if (host.includes("*")) return { ok: false, reason: "wildcards are only supported as a leading *." };
  if (!isValidHostname(host)) return { ok: false, reason: "invalid hostname" };
  if (wildcard && host.split(".").length < 2) {
    return { ok: false, reason: "wildcards must be scoped to a domain such as *.example.com" };
  }

  return { ok: true, pattern, wildcard };
}

export async function appendAllowPattern(
  filePath: string,
  input: string,
  options: AppendAllowPatternOptions = {},
): Promise<AppendAllowPatternResult> {
  const validation = validateAllowPattern(input);
  if (!validation.ok) throw new Error(validation.reason);

  let existing = "";
  try {
    existing = await readFile(filePath, "utf8");
  } catch {
    // Missing files are created below.
  }

  if (parseAllowFile(existing).includes(validation.pattern)) {
    return { status: "already-present", pattern: validation.pattern };
  }

  const timestamp = (options.now ?? new Date()).toISOString();
  const reason = options.reason?.trim();
  const suffix = reason ? `: ${sanitizeComment(reason)}` : "";
  const entry = `# Added by pi agent-sandbox after user approval at ${timestamp}${suffix}\n${validation.pattern}\n`;
  const separator = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";

  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${existing}${separator}${entry}`, "utf8");
  return { status: "added", pattern: validation.pattern };
}

function isValidHostname(host: string): boolean {
  if (host.length > 253) return false;
  const labels = host.split(".");
  return labels.every((label) => {
    if (label.length < 1 || label.length > 63) return false;
    return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label);
  });
}

function sanitizeComment(value: string): string {
  return value.replace(/[\r\n#]/g, " ").replace(/\s+/g, " ").trim();
}
