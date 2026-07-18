#!/usr/bin/env node
/**
 * agent-sandbox entry point.
 *
 * Wires the pure config/plan layers to the real VM. Kept thin: the
 * interesting logic lives in the unit-tested modules; this file is the
 * integration seam exercised by the e2e tests.
 */
import { realpathSync, readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { parseArgs, ArgError } from "./args.ts";
import { resolveConfig, ConfigError, EGRESS_DIR, type ResolvedConfig } from "./config.ts";
import { buildClaudeMountPlan } from "./claudeHome.ts";
import { ensureImage, defaultDeps as ensureImageDeps, DependencyError } from "./image/ensureImage.ts";
import { defaultCreateVmDeps } from "./vm/createVm.ts";
import { createPersistentVm } from "./vm/persistentVm.ts";
import {
  acquireWorkspaceLock,
  checkpointPersistentVm,
  hasPersistentCheckpoint,
  persistentWorkspaceState,
  WorkspaceLockError,
} from "./vm/persistentState.ts";
import {
  checkpointKey,
  prebakeCheckpoint,
  runProvisionCommands,
  ProvisionError,
} from "./vm/provision.ts";
import { runClaude } from "./vm/runClaude.ts";
import { createAllowlist } from "./allowlist.ts";
import { startSpinner } from "./spinner.ts";
import { watchAllowFile, ensureAllowFile } from "./allowlistWatch.ts";
import { defaultAllowFileBody } from "./network.ts";
import { resolvePaths } from "./paths.ts";
import { realpathAllowingMissing } from "./realpath.ts";
import {
  createEgressRecorder,
  readEgressEvents,
  clearEgressLogs,
  summarizeHosts,
  renderReport,
  type EgressDecision,
} from "./egressLog.ts";
import { parseImageOverlay, mergeOverlays, type ImageOverlay } from "./imageOverlay.ts";
import { createLogger, type Logger } from "./log.ts";

const HELP = `agent-sandbox — run Claude Code inside a local microVM

Usage: agent-sandbox [options] [-- <claude args>]
       agent-sandbox rebuild [options]             rebuild the image, refreshing deps
       agent-sandbox egress [--allowed] [--json]   review logged egress

The current directory is mounted read-write into the VM as /workspace and
becomes the agent's working directory. The sandbox has its own Claude home
(isolated from your real ~/.claude); log in once inside it and that login is
reused by every later run.

Options:
  --memory <size>        VM memory ceiling, e.g. 4G or 16G    (default: 24G)
  --cpus <n>             VM virtual CPUs                       (default: 12)
  --disk-size <size>     minimum guest root-disk size          (default: 50G)
                         (sparse: only what the guest writes costs host space)
  --allow-host <host>    extra allowed egress host (repeatable). Egress is
                         otherwise governed by the watched allow-files below;
                         the user-level one is seeded with Anthropic + common
                         dev hosts on first run and is yours to edit.
  --allow-file <path>    project allow-file to read + watch (must be outside
                         the workspace; default: <ws>/.agent-sandbox/allowed-hosts,
                         mounted read-only so the agent can't edit it)
  --user-allow-file <p>  user-level allow-file shared across projects, watched
                         (default: <config-dir>/allowed-hosts, i.e.
                         ~/.config/agent-sandbox/allowed-hosts)
  --image-rebuild        force rebuild of the guest image
  --workspace <path>     directory to mount instead of the cwd
  --cache-dir <path>     override the cache dir (guest images; default: XDG cache)
  --state-dir <path>     override the state dir (VM checkpoints, egress logs;
                         default: XDG state)
  --data-dir <path>      override the data dir (sandbox Claude home; default:
                         XDG data)
  --print-config         print the resolved config and exit
  -v, --verbose          verbose logging to stderr
  -h, --help             show this help

Anything after -- is forwarded verbatim to claude, e.g.:
  agent-sandbox -- --dangerously-skip-permissions

Subcommands:
  rebuild                rebuild the guest image from scratch (docker
                         --no-cache), refreshing apt/npm dependencies — claude
                         and the baked tools — to their latest versions, run
                         any image.json commands, checkpoint, and exit without
                         starting a session. Unlike --image-rebuild, it does
                         not reuse docker's layer cache, so dependencies
                         actually update.
  egress                 show hosts the sandbox denied (the usual cause of a
                         failed request); --allowed shows reached hosts
                         instead, --json emits the raw summary, --clear wipes
                         the log.
`;

const REBUILD_HELP = `agent-sandbox rebuild — rebuild the guest image, refreshing dependencies

Usage: agent-sandbox rebuild [options]

Forces a from-scratch image build (docker build --no-cache) and re-packages
the microVM assets. Use it to pull newer versions of the baked-in
dependencies (claude, git, ripgrep, …) — a plain run reuses the cached image,
and --image-rebuild reuses docker's layer cache, so neither updates
dependencies on its own.

When the merged image.json has "commands", rebuild then boots the fresh image
once, runs them, and saves this workspace's checkpoint, so the next session
starts from it instead of paying the first-boot install. It exits without
starting a claude session either way.

The image is built for the current workspace's overlay, so run it from the
project (or pass --workspace) whose image.json you want applied.

  --workspace <path>     directory whose image overlay to apply (default: cwd)
  --state-dir <path>     override the state dir (images, VM checkpoints, egress logs, Claude home)
  -v, --verbose          verbose logging to stderr (streams the docker build)
  -h, --help             show this help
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
  // Subcommands. Everything else is the default "run a sandbox" flow; claude's
  // own args live after `--`, so a leading bare word is ours.
  if (argv[0] === "egress") return runEgressCommand(argv.slice(1));
  if (argv[0] === "rebuild") return runRebuildCommand(argv.slice(1));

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
    cfg = resolveCliConfig(args);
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

  logger.banner(formatStartup(cfg));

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
  let imageBuildId: string;
  try {
    ({ guestDir, assetBuildId: imageBuildId } = await ensureImage(cfg, overlay, ensureImageDeps(logger)));
  } catch (err) {
    if (err instanceof DependencyError) {
      process.stderr.write(`agent-sandbox: ${err.message}\n`);
      for (const stop of stopWatchers) stop();
      return 2;
    }
    throw err;
  }

  const persistentState = persistentWorkspaceState(cfg.stateDir, cfg.workspaceHostPath);
  let workspaceLock: ReturnType<typeof acquireWorkspaceLock>;
  try {
    workspaceLock = acquireWorkspaceLock(persistentState);
  } catch (err) {
    if (err instanceof WorkspaceLockError) {
      process.stderr.write(`agent-sandbox: ${err.message}\n`);
      for (const stop of stopWatchers) stop();
      return 2;
    }
    throw err;
  }

  // Record every egress decision to the JSONL log so denials (and reached
  // hosts) can be reviewed afterwards via `agent-sandbox egress`.
  const vmDeps = defaultCreateVmDeps();
  vmDeps.recordEgress = createEgressRecorder(cfg.egressLogDir, cfg.workspaceHostPath);
  logger.debug(`egress logs: ${cfg.egressLogDir}`);

  // Overlay commands run inside the VM on the first boot of a fresh
  // checkpoint, so they key the checkpoint lineage: editing them starts a new
  // checkpoint (and re-runs them) without rebuilding the docker image.
  const commands = overlay.commands ?? [];
  const imageKey = checkpointKey(imageBuildId, commands);
  const needsProvision = commands.length > 0 && !hasPersistentCheckpoint(persistentState, imageKey);

  // Everything from here until claude paints is silent — booting the VM and
  // then the seeding RPCs that block on the guest becoming ready — so spin
  // across the whole span. runClaude's onLaunch stops it the instant before the
  // pty attaches (claude owns the terminal then); the finally is the backstop.
  let spinner = startSpinner("booting microVM…");
  let vm: Awaited<ReturnType<typeof createPersistentVm>>;
  try {
    vm = await createPersistentVm(
      cfg,
      plan,
      allowlist,
      guestDir,
      persistentState,
      imageKey,
      vmDeps,
    );
  } catch (err) {
    spinner.stop();
    for (const stop of stopWatchers) stop();
    workspaceLock.release();
    throw err;
  }

  if (needsProvision) {
    spinner.stop(); // the commands stream their own output to stderr
    process.stderr.write("running image.json commands (first boot for this workspace)…\n");
    try {
      await runProvisionCommands(vm, commands, {
        guestHome: cfg.guestHome,
        hostEnv: process.env,
        logger,
      });
    } catch (err) {
      // Do NOT checkpoint: a half-provisioned disk must not become the
      // lineage others resume; the next run retries from the clean base.
      for (const stop of stopWatchers) stop();
      try {
        await vm.close();
      } catch {
        // the provisioning error is the story; close is best-effort
      } finally {
        workspaceLock.release();
      }
      if (err instanceof ProvisionError) {
        process.stderr.write(`agent-sandbox: ${err.message}\n`);
        return 2;
      }
      throw err;
    }
    spinner = startSpinner("starting claude…");
  }

  try {
    return await runClaude(vm, cfg, plan, {
      logger,
      hostEnv: process.env,
      onLaunch: () => spinner.stop(),
    });
  } finally {
    spinner.stop(); // idempotent backstop if runClaude threw before launch
    for (const stop of stopWatchers) stop();
    try {
      await checkpointPersistentVm(vm, persistentState, imageKey, logger);
    } finally {
      workspaceLock.release();
    }
  }
}

/**
 * A tidy, aligned startup banner (stderr; stdout is reserved for the claude
 * pty). ANSI styling only when stderr is a TTY, so piped/redirected output
 * stays clean. Labels are padded to a common width for column alignment.
 */
function formatStartup(cfg: ResolvedConfig): string {
  const tty = process.stderr.isTTY === true;
  const bold = (s: string) => (tty ? `\x1b[1m${s}\x1b[0m` : s);
  const dim = (s: string) => (tty ? `\x1b[2m${s}\x1b[0m` : s);
  const rows: [string, string][] = [
    ["workspace", cfg.workspaceHostPath],
    ["resources", `${cfg.memory} memory · ${cfg.cpus} vCPUs`],
    ["claude home", cfg.sandboxClaudeDir],
  ];
  const width = Math.max(...rows.map(([k]) => k.length));
  return [
    "",
    bold("▌ agent-sandbox"),
    ...rows.map(([k, v]) => `  ${dim(k.padEnd(width))}  ${v}`),
    "",
  ].join("\n");
}

/**
 * Resolve parsed args into a validated config, doing the host-side IO (cwd
 * realpath, home + allow-file path resolution) the pure config layer can't.
 * Shared by the default run flow and the `rebuild` subcommand. Throws
 * ConfigError, which callers map to a clean message + exit 2.
 */
function resolveCliConfig(args: ReturnType<typeof parseArgs>): ResolvedConfig {
  const workspaceHostPath = realpathSync(args.workspace ?? process.cwd());
  return resolveConfig({
    args,
    env: process.env,
    // Prefer $HOME (where the user's config lives) over the passwd entry,
    // so the config source can be redirected for testing or odd setups.
    homedir: process.env.HOME && process.env.HOME.length > 0 ? process.env.HOME : homedir(),
    workspaceHostPath,
    // Canonicalize the overrides the same way the workspace is realpath'd above.
    // The containment guard in config.ts compares by lexical prefix, so a
    // symlinked path component that resolves *into* the workspace would slip
    // past it and let the agent rewrite the allow-file through the RW workspace
    // mount — the exact thing the guard exists to prevent. realpath closes that
    // gap (and tolerates an allow-file that doesn't exist yet).
    allowFileOverride: args.allowFile ? realpathAllowingMissing(args.allowFile) : undefined,
    userAllowFileOverride: args.userAllowFile
      ? realpathAllowingMissing(args.userAllowFile)
      : undefined,
  });
}

/**
 * `agent-sandbox rebuild`: force a from-scratch image build with docker
 * --no-cache so the baked-in dependencies (claude, git, ripgrep, …) are
 * refetched at their current versions, then exit without starting a session.
 * A normal run reuses the cached image and --image-rebuild reuses docker's
 * layer cache, so this is the only path that actually updates dependencies.
 */
async function runRebuildCommand(argv: string[]): Promise<number> {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof ArgError) {
      process.stderr.write(`agent-sandbox rebuild: ${err.message}\n\n${REBUILD_HELP}`);
      return 2;
    }
    throw err;
  }

  if (args.help) {
    process.stdout.write(REBUILD_HELP);
    return 0;
  }

  let cfg: ResolvedConfig;
  try {
    cfg = resolveCliConfig(args);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`agent-sandbox: ${err.message}\n`);
      return 2;
    }
    throw err;
  }

  const logger = createLogger(cfg.verbose);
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

  const persistentState = persistentWorkspaceState(cfg.stateDir, cfg.workspaceHostPath);
  let workspaceLock: ReturnType<typeof acquireWorkspaceLock>;
  try {
    workspaceLock = acquireWorkspaceLock(persistentState);
  } catch (err) {
    if (err instanceof WorkspaceLockError) {
      process.stderr.write(`agent-sandbox: ${err.message}\n`);
      return 2;
    }
    throw err;
  }

  try {
    const result = await ensureImage(cfg, overlay, ensureImageDeps(logger), {
      forceRebuild: true,
      noCache: true,
    });
    process.stdout.write(`Guest image rebuilt with refreshed dependencies (${result.fingerprint}).\n`);

    // Prebake the workspace checkpoint: boot the fresh image once, run the
    // overlay commands, checkpoint, exit. Without this the next session would
    // pay the first-boot install; doing it here keeps `rebuild` the one
    // command that refreshes everything (baked deps AND command-installed
    // tools) for this workspace.
    const commands = overlay.commands ?? [];
    const imageKey = checkpointKey(result.assetBuildId, commands);
    if (commands.length > 0 && !hasPersistentCheckpoint(persistentState, imageKey)) {
      const plan = buildClaudeMountPlan({
        guestHome: cfg.guestHome,
        sandboxClaudeDir: cfg.sandboxClaudeDir,
        sandboxClaudeJson: cfg.sandboxClaudeJson,
      });
      mkdirSync(cfg.sandboxClaudeDir, { recursive: true });
      ensureAllowFile(
        cfg.userAllowFile,
        "user-level (applies to every project)",
        defaultAllowFileBody(),
      );
      ensureAllowFile(cfg.allowFile, "project-level (this workspace)");
      const allowlist = createAllowlist(cfg.allowedHosts);
      // Watched, not just read once: a long install that hits a blocked host
      // in a *later* command can be unblocked by an allow-file edit mid-run.
      const stopWatchers = [
        watchAllowFile(cfg.userAllowFile, (p) => allowlist.setSource("user", p), logger),
        watchAllowFile(cfg.allowFile, (p) => allowlist.setSource("project", p), logger),
      ];
      const vmDeps = defaultCreateVmDeps();
      vmDeps.recordEgress = createEgressRecorder(cfg.egressLogDir, cfg.workspaceHostPath);
      try {
        process.stderr.write("running image.json commands (provisioning this workspace's checkpoint)…\n");
        await prebakeCheckpoint(commands, {
          hasCheckpoint: () => hasPersistentCheckpoint(persistentState, imageKey),
          createVm: () =>
            createPersistentVm(cfg, plan, allowlist, result.guestDir, persistentState, imageKey, vmDeps),
          provision: (vm) =>
            runProvisionCommands(vm, commands, {
              guestHome: cfg.guestHome,
              hostEnv: process.env,
              logger,
            }),
          checkpoint: (vm) => checkpointPersistentVm(vm, persistentState, imageKey, logger),
          closeVm: (vm) => vm.close(),
        });
        process.stdout.write("Workspace checkpoint provisioned; the next session starts from it.\n");
      } finally {
        for (const stop of stopWatchers) stop();
      }
    }
    return 0;
  } catch (err) {
    if (err instanceof DependencyError || err instanceof ProvisionError) {
      process.stderr.write(`agent-sandbox: ${err.message}\n`);
      return 2;
    }
    throw err;
  } finally {
    workspaceLock.release();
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
  const dir = join(stateDir, EGRESS_DIR);

  if (clear) {
    const removed = clearEgressLogs(dir);
    process.stdout.write(
      removed > 0
        ? `Cleared ${removed} egress log file(s) in ${dir}\n`
        : `No egress logs to clear (${dir}).\n`,
    );
    return 0;
  }

  const summary = summarizeHosts(readEgressEvents(dir), decision);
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
