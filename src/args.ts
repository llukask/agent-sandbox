/**
 * Command-line parsing for agent-sandbox.
 *
 * Everything after the first standalone `--` is forwarded verbatim to
 * `claude` (so the user can pass claude's own flags, including ones that
 * collide with ours). We split on `--` manually before handing the head to
 * Node's `util.parseArgs`, which otherwise has subtle positional behaviour.
 */
import { parseArgs as nodeParseArgs } from "node:util";

export interface ParsedArgs {
  memory?: string;
  cpus?: string;
  diskSize?: string;
  allowHost: string[];
  imageRebuild: boolean;
  workspace?: string;
  allowFile?: string;
  userAllowFile?: string;
  stateDir?: string;
  cacheDir?: string;
  dataDir?: string;
  printConfig: boolean;
  verbose: boolean;
  help: boolean;
  /** arguments after `--`, passed through to claude */
  claudeArgs: string[];
}

export class ArgError extends Error {}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const sep = argv.indexOf("--");
  const head = sep === -1 ? argv : argv.slice(0, sep);
  const claudeArgs = sep === -1 ? [] : argv.slice(sep + 1);

  let parsed;
  try {
    parsed = nodeParseArgs({
      args: [...head],
      allowPositionals: false,
      options: {
        memory: { type: "string" },
        cpus: { type: "string" },
        "disk-size": { type: "string" },
        "allow-host": { type: "string", multiple: true },
        "image-rebuild": { type: "boolean" },
        workspace: { type: "string" },
        "allow-file": { type: "string" },
        "user-allow-file": { type: "string" },
        "state-dir": { type: "string" },
        "cache-dir": { type: "string" },
        "data-dir": { type: "string" },
        "print-config": { type: "boolean" },
        verbose: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (err) {
    throw new ArgError((err as Error).message);
  }

  const v = parsed.values;
  return {
    memory: v.memory,
    cpus: v.cpus,
    diskSize: v["disk-size"],
    allowHost: (v["allow-host"] as string[] | undefined) ?? [],
    imageRebuild: v["image-rebuild"] ?? false,
    workspace: v.workspace,
    allowFile: v["allow-file"],
    userAllowFile: v["user-allow-file"],
    stateDir: v["state-dir"],
    cacheDir: v["cache-dir"],
    dataDir: v["data-dir"],
    printConfig: v["print-config"] ?? false,
    verbose: v.verbose ?? false,
    help: v.help ?? false,
    claudeArgs,
  };
}
