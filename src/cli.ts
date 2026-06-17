#!/usr/bin/env node
/**
 * agent-sandbox entry point.
 *
 * Wires the pure config/plan layers to the real VM. Kept thin: the
 * interesting logic lives in the unit-tested modules; this file is the
 * integration seam exercised by the e2e tests.
 */
import { realpathSync, readFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { resolve as resolvePath, join } from "node:path";
import { homedir } from "node:os";
import { parseArgs, ArgError } from "./args.ts";
import { resolveConfig, ConfigError, EGRESS_LOG, type ResolvedConfig } from "./config.ts";
import { buildClaudeMountPlan } from "./claudeHome.ts";
import { ensureImage, defaultDeps as ensureImageDeps, DependencyError } from "./image/ensureImage.ts";
import { createVm, defaultCreateVmDeps } from "./vm/createVm.ts";
import { runClaude } from "./vm/runClaude.ts";
import { createAllowlist } from "./allowlist.ts";
import { watchAllowFile, ensureAllowFile } from "./allowlistWatch.ts";
import { defaultAllowFileBody } from "./network.ts";
import { resolvePaths } from "./paths.ts";
import {
  createEgressRecorder,
  parseEgressLog,
  summarizeHosts,
  renderReport,
  type EgressDecision,
} from "./egressLog.ts";
import { parseImageOverlay, mergeOverlays, type ImageOverlay } from "./imageOverlay.ts";
import { createLogger, type Logger } from "./log.ts";

const HELP = `agent-sandbox — run Claude Code inside a local microVM

Usage: agent-sandbox [options] [-- <claude args>]
       agent-sandbox egress [--allowed] [--json]   review logged egress

The current directory is mounted read-write into the VM as /workspace and
becomes the agent's working directory. The sandbox has its own Claude home
(isolated from your real ~/.claude); log in once inside it and that login is
reused by every later run.

Options:
  --memory <size>        VM memory ceiling, e.g. 4G or 16G    (default: 24G)
  --cpus <n>             VM virtual CPUs                       (default: 12)
  --allow-host <host>    extra allowed egress host (repeatable). Egress is
                         otherwise governed by the watched allow-files below;
                         the user-level one is seeded with Anthropic + common
                         dev hosts on first run and is yours to edit.
  --allow-file <path>    project allow-file to read + watch (must be outside
                         the workspace; default: <ws>/.agent-sandbox/allowed-hosts,
                         mounted read-only so the agent can't edit it)
  --user-allow-file <p>  user-level allow-file shared across projects, watched
                         (default: <config-dir>/agent-sandbox/allowed-hosts)
  --image-rebuild        force rebuild of the guest image
  --workspace <path>     directory to mount instead of the cwd
  --state-dir <path>     override the image cache location
  --print-config         print the resolved config and exit
  -v, --verbose          verbose logging to stderr
  -h, --help             show this help

Anything after -- is forwarded verbatim to claude, e.g.:
  agent-sandbox -- --dangerously-skip-permissions

Subcommand:
  egress                 show hosts the sandbox denied (the usual cause of a
                         failed request); --allowed shows reached hosts
                         instead, --json emits the raw summary, --clear wipes
                         the log.
`;

const EGRESS_HELP = `agent-sandbox egress — review logged egress decisions

Usage: agent-sandbox egress [--allowed] [--json] [--state-dir <path>]

By default lists the hosts the sandbox blocked, aggregated by host with a
count and last-seen time, most recent first. Add a denied host to an
allow-file to permit it.

  --allowed              list allowed (reached) hosts instead of denied
  --json                 emit the summary as JSON
  --clear                delete the egress log and exit
  --state-dir <path>     read the log from this state dir (default: XDG)
  -h, --help             show this help
`;

async function main(argv: string[]): Promise<number> {
  // The only subcommand. Everything else is the default "run a sandbox" flow;
  // claude's own args live after `--`, so a leading bare word is ours.
  if (argv[0] === "egress") return runEgressCommand(argv.slice(1));

  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof ArgError) {
      process.stderr.write(`agent-sandbox: ${err.message}\n\n${HELP}`);
      return 2;
    }
    throw err;
  }

  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }

  let cfg: ResolvedConfig;
  try {
    const workspaceHostPath = realpathSync(args.workspace ?? process.cwd());
    cfg = resolveConfig({
      args,
      env: process.env,
      // Prefer $HOME (where the user's config lives) over the passwd entry,
      // so the config source can be redirected for testing or odd setups.
      homedir: process.env.HOME && process.env.HOME.length > 0 ? process.env.HOME : homedir(),
      workspaceHostPath,
      allowFileOverride: args.allowFile ? resolvePath(args.allowFile) : undefined,
      userAllowFileOverride: args.userAllowFile ? resolvePath(args.userAllowFile) : undefined,
    });
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`agent-sandbox: ${err.message}\n`);
      return 2;
    }
    throw err;
  }

  const logger = createLogger(cfg.verbose);
  const plan = buildClaudeMountPlan({
    guestHome: cfg.guestHome,
    sandboxClaudeDir: cfg.sandboxClaudeDir,
    sandboxClaudeJson: cfg.sandboxClaudeJson,
  });

  if (cfg.printConfig) {
    process.stdout.write(JSON.stringify({ config: cfg, mountPlan: plan }, null, 2) + "\n");
    return 0;
  }

  logger.debug(`workspace: ${cfg.workspaceHostPath}`);
  logger.debug(`allowlist base (--allow-host): ${cfg.allowedHosts.join(", ") || "(none)"}`);

  // The sandbox's Claude home is bound live, so it must exist on the host
  // before the VM mounts it. It starts empty: the first run prompts a login
  // inside the sandbox, which then persists here and is reused on later runs.
  mkdirSync(cfg.sandboxClaudeDir, { recursive: true });
  logger.debug(`sandbox claude home: ${cfg.sandboxClaudeDir}`);

  // The live allowlist: a small static base (--allow-host) plus two watched,
  // host-controlled files — a user-level one shared across projects and a
  // per-project one in the workspace. Edits apply to new connections. The
  // user-level file is seeded with the default hosts on first run, so from
  // then on it is the editable source of truth (no network modes).
  ensureAllowFile(
    cfg.userAllowFile,
    "user-level (applies to every project)",
    defaultAllowFileBody(),
  );
  ensureAllowFile(cfg.allowFile, "project-level (this workspace)");
  logger.info(`network allowlist: edit ${cfg.userAllowFile} (user) or ${cfg.allowFile} (project) to grant hosts (applies live)`);
  const allowlist = createAllowlist(cfg.allowedHosts);
  const stopWatchers = [
    watchAllowFile(cfg.userAllowFile, (p) => allowlist.setSource("user", p), logger),
    watchAllowFile(cfg.allowFile, (p) => allowlist.setSource("project", p), logger),
  ];

  let overlay: ImageOverlay;
  try {
    overlay = loadImageOverlay(cfg.imageOverlayFiles, logger);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`agent-sandbox: ${err.message}\n`);
      return 2;
    }
    throw err;
  }
  let guestDir: string;
  try {
    ({ guestDir } = await ensureImage(cfg, overlay, ensureImageDeps(logger)));
  } catch (err) {
    if (err instanceof DependencyError) {
      process.stderr.write(`agent-sandbox: ${err.message}\n`);
      for (const stop of stopWatchers) stop();
      return 2;
    }
    throw err;
  }

  logger.debug("starting microVM…");
  // Record every egress decision to the JSONL log so denials (and reached
  // hosts) can be reviewed afterwards via `agent-sandbox egress`.
  const vmDeps = defaultCreateVmDeps();
  vmDeps.recordEgress = createEgressRecorder(cfg.egressLogFile, cfg.workspaceHostPath);
  logger.debug(`egress log: ${cfg.egressLogFile}`);
  const vm = await createVm(cfg, plan, allowlist, guestDir, vmDeps);
  try {
    return await runClaude(vm, cfg, plan, { logger, hostEnv: process.env });
  } finally {
    for (const stop of stopWatchers) stop();
    await vm.close();
  }
}

/**
 * `agent-sandbox egress`: print the hosts the sandbox denied (or, with
 * --allowed, the hosts it reached), aggregated from the JSONL egress log. Read
 * only and independent of any workspace, so it runs from anywhere; it resolves
 * the state dir the same way the main flow does (flag > env > XDG).
 */
function runEgressCommand(argv: readonly string[]): number {
  let decision: EgressDecision = "deny";
  let json = false;
  let clear = false;
  let stateDirOverride: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--allowed") decision = "allow";
    else if (a === "--json") json = true;
    else if (a === "--clear") clear = true;
    else if (a === "--state-dir") stateDirOverride = argv[++i];
    else if (a === "-h" || a === "--help") {
      process.stdout.write(EGRESS_HELP);
      return 0;
    } else {
      process.stderr.write(`agent-sandbox egress: unexpected argument "${a}"\n\n${EGRESS_HELP}`);
      return 2;
    }
  }

  const home = process.env.HOME && process.env.HOME.length > 0 ? process.env.HOME : homedir();
  const stateDir =
    stateDirOverride ?? process.env.AGENT_SANDBOX_STATE_DIR ?? resolvePaths(process.env, home).stateDir;
  const file = join(stateDir, EGRESS_LOG);

  if (clear) {
    const existed = existsSync(file);
    rmSync(file, { force: true });
    process.stdout.write(existed ? `Cleared egress log: ${file}\n` : `No egress log to clear (${file}).\n`);
    return 0;
  }

  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    content = ""; // no log yet → empty report
  }
  const summary = summarizeHosts(parseEgressLog(content), decision);
  const body = json ? JSON.stringify(summary, null, 2) : renderReport(summary, decision);
  process.stdout.write(body + "\n");
  return 0;
}

/**
 * Read and merge the image-overlay files (missing files are skipped). A
 * malformed overlay is fatal — it would otherwise silently produce the wrong
 * image.
 */
function loadImageOverlay(paths: readonly string[], logger: Logger): ImageOverlay {
  const overlays: ImageOverlay[] = [];
  for (const path of paths) {
    let content: string;
    try {
      content = readFileSync(path, "utf8");
    } catch {
      continue; // absent overlay is fine
    }
    try {
      overlays.push(parseImageOverlay(content));
      logger.debug(`image overlay: applied ${path}`);
    } catch (err) {
      throw new ConfigError(`invalid image overlay ${path}: ${(err as Error).message}`);
    }
  }
  return mergeOverlays(overlays);
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    process.stderr.write(`agent-sandbox: fatal: ${(err as Error).stack ?? err}\n`);
    process.exitCode = 1;
  });
