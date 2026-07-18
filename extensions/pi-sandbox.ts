import path from "node:path";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import type { VM } from "@earendil-works/gondolin";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  DEFAULT_MAX_BYTES,
  type BashOperations,
  type EditOperations,
  type ExtensionAPI,
  type ExtensionContext,
  type FindOperations,
  type GrepToolDetails,
  type GrepToolInput,
  type LsOperations,
  type ReadOperations,
  type WriteOperations,
  createBashTool,
  createEditTool,
  createFindTool,
  createGrepTool,
  createLsTool,
  createReadTool,
  createWriteTool,
  formatSize,
  truncateHead,
  truncateLine,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createAllowlist, parseAllowFile } from "../src/allowlist.ts";
import { ensureAllowFile, watchAllowFile } from "../src/allowlistWatch.ts";
import { buildClaudeMountPlan } from "../src/claudeHome.ts";
import { resolveConfig, ConfigError, type ResolvedConfig } from "../src/config.ts";
import { createEgressRecorder, readEgressEvents, renderReport, summarizeHosts } from "../src/egressLog.ts";
import { ensureImage, defaultDeps as ensureImageDeps, DependencyError } from "../src/image/ensureImage.ts";
import { parseImageOverlay, mergeOverlays, type ImageOverlay } from "../src/imageOverlay.ts";
import { createLogger } from "../src/log.ts";
import { defaultAllowFileBody } from "../src/network.ts";
import { realpathAllowingMissing } from "../src/realpath.ts";
import { defaultCreateVmDeps } from "../src/vm/createVm.ts";
import { createPersistentVm } from "../src/vm/persistentVm.ts";
import {
  acquireWorkspaceLock,
  checkpointPersistentVm,
  hasPersistentCheckpoint,
  persistentWorkspaceState,
  WorkspaceLockError,
  type PersistentWorkspaceState,
  type WorkspaceLock,
} from "../src/vm/persistentState.ts";
import { checkpointKey, runProvisionCommands, ProvisionError } from "../src/vm/provision.ts";
import { appendAllowPattern, validateAllowPattern } from "../src/pi/allowGrant.ts";
import { buildPersistentHomeEnv } from "../src/vm/runClaude.ts";

const GUEST_WORKSPACE = "/workspace";
const DEFAULT_GREP_LIMIT = 100;
const SANDBOX_TOOL_NAMES = ["read", "write", "edit", "bash", "ls", "find", "grep", "sandbox_allow_host"];

type TextToolResult<TDetails> = {
  content: Array<{ type: "text"; text: string }>;
  details: TDetails | undefined;
};

type Runtime = {
  cfg: ResolvedConfig;
  vm: VM;
  allowlist: ReturnType<typeof createAllowlist>;
  stopWatchers: Array<() => void>;
  persistentState: PersistentWorkspaceState;
  imageBuildId: string;
  /** checkpoint lineage key: build ID + overlay-commands hash (see vm/provision.ts) */
  imageKey: string;
  workspaceLock: WorkspaceLock;
};

function stripAtPrefix(value: string): string {
  return value.startsWith("@") ? value.slice(1) : value;
}

function toPosix(value: string): string {
  return value.split(path.sep).join(path.posix.sep);
}

function isInsideHostPath(root: string, value: string): boolean {
  const relativePath = path.relative(root, value);
  return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}

function hostPathToGuest(localCwd: string, hostPath: string): string {
  const relativePath = path.relative(localCwd, hostPath);
  if (!isInsideHostPath(localCwd, hostPath)) return toPosix(hostPath);
  return relativePath ? path.posix.join(GUEST_WORKSPACE, toPosix(relativePath)) : GUEST_WORKSPACE;
}

function toGuestPath(localCwd: string, inputPath: string): string {
  const trimmed = stripAtPrefix(inputPath.trim());
  if (!trimmed) return GUEST_WORKSPACE;
  if (path.isAbsolute(trimmed)) {
    if (isInsideHostPath(localCwd, trimmed)) return hostPathToGuest(localCwd, trimmed);
    return path.posix.resolve("/", toPosix(trimmed));
  }
  return path.posix.resolve(GUEST_WORKSPACE, toPosix(trimmed));
}

function createSandboxReadOps(vm: VM, localCwd: string): ReadOperations {
  return {
    readFile: async (filePath) => vm.fs.readFile(toGuestPath(localCwd, filePath)),
    access: async (filePath) => {
      await vm.fs.access(toGuestPath(localCwd, filePath));
    },
    detectImageMimeType: async (filePath) => {
      const ext = path.posix.extname(toGuestPath(localCwd, filePath)).toLowerCase();
      if (ext === ".png") return "image/png";
      if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
      if (ext === ".gif") return "image/gif";
      if (ext === ".webp") return "image/webp";
      return null;
    },
  };
}

function createSandboxWriteOps(vm: VM, localCwd: string): WriteOperations {
  return {
    writeFile: async (filePath, content) => {
      await vm.fs.writeFile(toGuestPath(localCwd, filePath), content, { encoding: "utf8" });
    },
    mkdir: async (dirPath) => {
      await vm.fs.mkdir(toGuestPath(localCwd, dirPath), { recursive: true });
    },
  };
}

function createSandboxEditOps(vm: VM, localCwd: string): EditOperations {
  const readOps = createSandboxReadOps(vm, localCwd);
  const writeOps = createSandboxWriteOps(vm, localCwd);
  return {
    readFile: readOps.readFile,
    writeFile: writeOps.writeFile,
    access: readOps.access,
  };
}

function createSandboxLsOps(vm: VM, localCwd: string): LsOperations {
  return {
    exists: async (filePath) => {
      try {
        await vm.fs.access(toGuestPath(localCwd, filePath));
        return true;
      } catch {
        return false;
      }
    },
    stat: async (filePath) => vm.fs.stat(toGuestPath(localCwd, filePath)),
    readdir: async (dirPath) => vm.fs.listDir(toGuestPath(localCwd, dirPath)),
  };
}

async function walkGuestFiles(
  vm: VM,
  root: string,
  visit: (guestPath: string, relativePath: string) => Promise<boolean>,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) throw new Error("Operation aborted");
  const stat = await vm.fs.stat(root, { signal });
  if (!stat.isDirectory()) return visit(root, path.posix.basename(root));

  const walkDirectory = async (dir: string, relativeDir: string): Promise<boolean> => {
    if (signal?.aborted) throw new Error("Operation aborted");
    const entries = await vm.fs.listDir(dir, { signal });
    for (const entry of entries) {
      if (entry === ".git" || entry === "node_modules") continue;
      const guestPath = path.posix.join(dir, entry);
      const relativePath = relativeDir ? path.posix.join(relativeDir, entry) : entry;
      let entryStat: Awaited<ReturnType<VM["fs"]["stat"]>>;
      try {
        entryStat = await vm.fs.stat(guestPath, { signal });
      } catch {
        continue;
      }
      if (entryStat.isDirectory()) {
        if (!(await walkDirectory(guestPath, relativePath))) return false;
      } else if (!(await visit(guestPath, relativePath))) {
        return false;
      }
    }
    return true;
  };

  return walkDirectory(root, "");
}

function matchesToolGlob(relativePath: string, pattern: string): boolean {
  const normalizedPattern = toPosix(pattern);
  if (normalizedPattern.includes("/")) {
    return (
      path.posix.matchesGlob(relativePath, normalizedPattern) ||
      path.posix.matchesGlob(relativePath, `**/${normalizedPattern}`)
    );
  }
  return path.posix.matchesGlob(path.posix.basename(relativePath), normalizedPattern);
}

function createSandboxFindOps(vm: VM, localCwd: string): FindOperations {
  return {
    exists: async (filePath) => {
      try {
        await vm.fs.access(toGuestPath(localCwd, filePath));
        return true;
      } catch {
        return false;
      }
    },
    glob: async (pattern, cwd, options) => {
      const root = toGuestPath(localCwd, cwd);
      const results: string[] = [];
      await walkGuestFiles(vm, root, async (guestPath, relativePath) => {
        if (results.length >= options.limit) return false;
        if (matchesToolGlob(relativePath, pattern)) results.push(guestPath);
        return results.length < options.limit;
      });
      return results;
    },
  };
}

function createLineMatcher(pattern: string, literal: boolean | undefined, ignoreCase: boolean | undefined) {
  if (literal) {
    const needle = ignoreCase ? pattern.toLowerCase() : pattern;
    return (line: string) => (ignoreCase ? line.toLowerCase() : line).includes(needle);
  }
  const regex = new RegExp(pattern, ignoreCase ? "i" : undefined);
  return (line: string) => regex.test(line);
}

function appendGrepBlock(params: {
  outputLines: string[];
  lines: string[];
  relativePath: string;
  lineIndex: number;
  contextLines: number;
}): boolean {
  let linesTruncated = false;
  const start = params.contextLines > 0 ? Math.max(0, params.lineIndex - params.contextLines) : params.lineIndex;
  const end =
    params.contextLines > 0
      ? Math.min(params.lines.length - 1, params.lineIndex + params.contextLines)
      : params.lineIndex;

  for (let index = start; index <= end; index++) {
    const rawLine = params.lines[index] ?? "";
    const { text, wasTruncated } = truncateLine(rawLine.replace(/\r/g, ""));
    if (wasTruncated) linesTruncated = true;
    const separator = index === params.lineIndex ? ":" : "-";
    params.outputLines.push(`${params.relativePath}${separator}${index + 1}${separator} ${text}`);
  }
  return linesTruncated;
}

async function executeSandboxGrep(
  vm: VM,
  localCwd: string,
  params: GrepToolInput,
  signal?: AbortSignal,
): Promise<TextToolResult<GrepToolDetails>> {
  const root = toGuestPath(localCwd, params.path ?? ".");
  const rootStat = await vm.fs.stat(root, { signal });
  const rootIsDirectory = rootStat.isDirectory();
  const matcher = createLineMatcher(params.pattern, params.literal, params.ignoreCase);
  const contextLines = params.context && params.context > 0 ? params.context : 0;
  const effectiveLimit = Math.max(1, params.limit ?? DEFAULT_GREP_LIMIT);
  const outputLines: string[] = [];
  const details: GrepToolDetails = {};
  let matchCount = 0;
  let matchLimitReached = false;
  let linesTruncated = false;

  await walkGuestFiles(
    vm,
    root,
    async (guestPath, relativePath) => {
      if (matchCount >= effectiveLimit) return false;
      if (params.glob && !matchesToolGlob(relativePath, params.glob)) return true;
      let content: string;
      try {
        content = await vm.fs.readFile(guestPath, { encoding: "utf8", signal });
      } catch {
        return true;
      }
      const lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
      const displayPath = rootIsDirectory ? relativePath : path.posix.basename(guestPath);
      for (let index = 0; index < lines.length; index++) {
        if (signal?.aborted) throw new Error("Operation aborted");
        if (!matcher(lines[index] ?? "")) continue;
        matchCount++;
        if (appendGrepBlock({ outputLines, lines, relativePath: displayPath, lineIndex: index, contextLines })) {
          linesTruncated = true;
        }
        if (matchCount >= effectiveLimit) {
          matchLimitReached = true;
          return false;
        }
      }
      return true;
    },
    signal,
  );

  if (matchCount === 0) return { content: [{ type: "text", text: "No matches found" }], details: undefined };

  const rawOutput = outputLines.join("\n");
  const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
  const notices: string[] = [];
  let output = truncation.content;

  if (matchLimitReached) {
    details.matchLimitReached = effectiveLimit;
    notices.push(`${effectiveLimit} matches limit reached`);
  }
  if (linesTruncated) {
    details.linesTruncated = true;
    notices.push("long lines truncated");
  }
  if (truncation.truncated) {
    details.truncation = truncation;
    notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
  }
  if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;

  return {
    content: [{ type: "text", text: output }],
    details: Object.keys(details).length > 0 ? details : undefined,
  };
}

function sanitizeEnv(env: NodeJS.ProcessEnv | undefined): Record<string, string> | undefined {
  if (!env) return undefined;
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
}

function createSandboxBashOps(vm: VM, localCwd: string, shellPath: string, guestHome: string): BashOperations {
  return {
    exec: async (command, cwd, { onData, signal, timeout, env }) => {
      if (signal?.aborted) throw new Error("aborted");
      const guestCwd = toGuestPath(localCwd, cwd);
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      signal?.addEventListener("abort", onAbort, { once: true });

      let timedOut = false;
      const timer =
        timeout && timeout > 0
          ? setTimeout(() => {
              timedOut = true;
              controller.abort();
            }, timeout * 1000)
          : undefined;

      try {
        const proc = vm.exec([shellPath, "-lc", command], {
          cwd: guestCwd,
          env: { ...buildPersistentHomeEnv(guestHome), ...(sanitizeEnv(env) ?? {}) },
          signal: controller.signal,
          stdout: "pipe",
          stderr: "pipe",
        });
        for await (const chunk of proc.output()) onData(chunk.data);
        const result = await proc;
        return { exitCode: result.exitCode };
      } catch (error) {
        if (signal?.aborted) throw new Error("aborted");
        if (timedOut) throw new Error(`timeout:${timeout}`);
        throw error;
      } finally {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}

function extensionArgs() {
  return {
    memory: undefined,
    cpus: undefined,
    allowHost: [],
    imageRebuild: false,
    workspace: undefined,
    allowFile: undefined,
    userAllowFile: undefined,
    stateDir: undefined,
    printConfig: false,
    verbose: process.env.AGENT_SANDBOX_VERBOSE === "1",
    help: false,
    claudeArgs: [],
  };
}

function resolveExtensionConfig(cwd: string): ResolvedConfig {
  const args = extensionArgs();
  const workspaceHostPath = realpathSync(cwd);
  return resolveConfig({
    args,
    env: process.env,
    homedir: process.env.HOME && process.env.HOME.length > 0 ? process.env.HOME : homedir(),
    workspaceHostPath,
    allowFileOverride: args.allowFile ? realpathAllowingMissing(args.allowFile) : undefined,
    userAllowFileOverride: args.userAllowFile ? realpathAllowingMissing(args.userAllowFile) : undefined,
  });
}

function loadImageOverlay(paths: readonly string[], logger: ReturnType<typeof createLogger>): ImageOverlay {
  const overlays: ImageOverlay[] = [];
  for (const overlayPath of paths) {
    let content: string;
    try {
      content = readFileSync(overlayPath, "utf8");
    } catch {
      continue;
    }
    try {
      overlays.push(parseImageOverlay(content));
      logger.debug(`image overlay: applied ${overlayPath}`);
    } catch (err) {
      throw new ConfigError(`invalid image overlay ${overlayPath}: ${(err as Error).message}`);
    }
  }
  return mergeOverlays(overlays);
}

async function startRuntime(ctx: ExtensionContext): Promise<Runtime> {
  const cfg = resolveExtensionConfig(ctx.cwd);
  const logger = createLogger(cfg.verbose);
  const plan = buildClaudeMountPlan({
    guestHome: cfg.guestHome,
    sandboxClaudeDir: cfg.sandboxClaudeDir,
    sandboxClaudeJson: cfg.sandboxClaudeJson,
  });

  mkdirSync(cfg.sandboxClaudeDir, { recursive: true });
  ensureAllowFile(cfg.userAllowFile, "user-level (applies to every project)", defaultAllowFileBody());
  ensureAllowFile(cfg.allowFile, "project-level (this workspace)");

  const allowlist = createAllowlist(cfg.allowedHosts);
  const stopWatchers = [
    watchAllowFile(cfg.userAllowFile, (patterns) => allowlist.setSource("user", patterns), logger),
    watchAllowFile(cfg.allowFile, (patterns) => allowlist.setSource("project", patterns), logger),
  ];

  let workspaceLock: WorkspaceLock | undefined;
  try {
    const overlay = loadImageOverlay(cfg.imageOverlayFiles, logger);
    const { guestDir, assetBuildId: imageBuildId } = await ensureImage(cfg, overlay, ensureImageDeps(logger));
    const persistentState = persistentWorkspaceState(cfg.stateDir, cfg.workspaceHostPath);
    workspaceLock = acquireWorkspaceLock(persistentState);
    const vmDeps = defaultCreateVmDeps();
    vmDeps.recordEgress = createEgressRecorder(cfg.egressLogDir, cfg.workspaceHostPath);
    const commands = overlay.commands ?? [];
    const imageKey = checkpointKey(imageBuildId, commands);
    const needsProvision = commands.length > 0 && !hasPersistentCheckpoint(persistentState, imageKey);
    const vm = await createPersistentVm(
      cfg,
      plan,
      allowlist,
      guestDir,
      persistentState,
      imageKey,
      vmDeps,
    );

    if (needsProvision) {
      ctx.ui.notify("agent-sandbox: running image.json commands (first boot for this workspace)…", "info");
      try {
        await runProvisionCommands(vm, commands, {
          guestHome: cfg.guestHome,
          hostEnv: process.env,
          logger,
        });
      } catch (err) {
        // A half-provisioned disk must not be checkpointed; close so the
        // session_shutdown handler never sees this runtime.
        try {
          await vm.close();
        } catch {
          // the provisioning error is the story; close is best-effort
        }
        if (err instanceof ProvisionError) {
          ctx.ui.notify(`agent-sandbox: ${err.message}`, "error");
        }
        throw err;
      }
    }

    const runtime = { cfg, vm, allowlist, stopWatchers, persistentState, imageBuildId, imageKey, workspaceLock };
    ctx.ui.setStatus("agent-sandbox", ctx.ui.theme.fg("accent", `agent-sandbox: ${GUEST_WORKSPACE}`));
    ctx.ui.notify(`agent-sandbox VM ready. ${cfg.workspaceHostPath} is mounted at ${GUEST_WORKSPACE}.`, "info");
    return runtime;
  } catch (err) {
    for (const stop of stopWatchers) stop();
    workspaceLock?.release();
    if (err instanceof WorkspaceLockError) {
      ctx.ui.notify(`agent-sandbox could not start: ${err.message}`, "error");
    }
    throw err;
  }
}

function refreshAllowSource(runtime: Runtime, scope: "project" | "user") {
  const filePath = scope === "user" ? runtime.cfg.userAllowFile : runtime.cfg.allowFile;
  runtime.allowlist.setSource(scope, parseAllowFile(readFileSync(filePath, "utf8")));
}

export default function (pi: ExtensionAPI) {
  const metadataCwd = process.cwd();
  const localRead = createReadTool(metadataCwd);
  const localWrite = createWriteTool(metadataCwd);
  const localEdit = createEditTool(metadataCwd);
  const localBash = createBashTool(metadataCwd);
  const localGrep = createGrepTool(metadataCwd);
  const localFind = createFindTool(metadataCwd);
  const localLs = createLsTool(metadataCwd);

  let runtime: Runtime | undefined;
  let runtimeStarting: Promise<Runtime> | undefined;
  let shellPath = "/bin/sh";

  async function ensureRuntime(ctx: ExtensionContext): Promise<Runtime> {
    if (runtime) return runtime;
    if (!runtimeStarting) {
      runtimeStarting = startRuntime(ctx)
        .then(async (started) => {
          const bashProbe = await started.vm.exec(["/bin/sh", "-lc", "command -v bash || true"]);
          shellPath = bashProbe.stdout.trim() || "/bin/sh";
          runtime = started;
          return started;
        })
        .catch((err) => {
          if (err instanceof DependencyError || err instanceof ConfigError) {
            ctx.ui.notify(`agent-sandbox could not start: ${err.message}`, "error");
          }
          throw err;
        })
        .finally(() => {
          runtimeStarting = undefined;
        });
    }
    return runtimeStarting;
  }

  pi.on("session_start", async (_event, ctx) => {
    const active = new Set(pi.getActiveTools());
    let changed = false;
    for (const toolName of SANDBOX_TOOL_NAMES) {
      if (!active.has(toolName)) {
        active.add(toolName);
        changed = true;
      }
    }
    if (changed) pi.setActiveTools([...active]);
    await ensureRuntime(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const activeRuntime = runtime;
    runtime = undefined;
    runtimeStarting = undefined;
    if (!activeRuntime) return;
    for (const stop of activeRuntime.stopWatchers) stop();
    ctx.ui.setStatus("agent-sandbox", ctx.ui.theme.fg("muted", "agent-sandbox: saving state"));
    try {
      await checkpointPersistentVm(
        activeRuntime.vm,
        activeRuntime.persistentState,
        activeRuntime.imageKey,
        createLogger(activeRuntime.cfg.verbose),
      );
    } catch (err) {
      ctx.ui.notify(`agent-sandbox could not save persistent VM state: ${(err as Error).message}`, "error");
    } finally {
      activeRuntime.workspaceLock.release();
      ctx.ui.setStatus("agent-sandbox", undefined);
    }
  });

  pi.registerTool({
    ...localRead,
    async execute(id, params, signal, onUpdate, ctx) {
      const active = await ensureRuntime(ctx);
      const tool = createReadTool(GUEST_WORKSPACE, {
        operations: createSandboxReadOps(active.vm, active.cfg.workspaceHostPath),
      });
      return tool.execute(id, params, signal, onUpdate);
    },
  });

  pi.registerTool({
    ...localWrite,
    async execute(id, params, signal, onUpdate, ctx) {
      const active = await ensureRuntime(ctx);
      const tool = createWriteTool(GUEST_WORKSPACE, {
        operations: createSandboxWriteOps(active.vm, active.cfg.workspaceHostPath),
      });
      return tool.execute(id, params, signal, onUpdate);
    },
  });

  pi.registerTool({
    ...localEdit,
    async execute(id, params, signal, onUpdate, ctx) {
      const active = await ensureRuntime(ctx);
      const tool = createEditTool(GUEST_WORKSPACE, {
        operations: createSandboxEditOps(active.vm, active.cfg.workspaceHostPath),
      });
      return tool.execute(id, params, signal, onUpdate);
    },
  });

  pi.registerTool({
    ...localBash,
    async execute(id, params, signal, onUpdate, ctx) {
      const active = await ensureRuntime(ctx);
      const tool = createBashTool(GUEST_WORKSPACE, {
        operations: createSandboxBashOps(active.vm, active.cfg.workspaceHostPath, shellPath, active.cfg.guestHome),
      });
      return tool.execute(id, params, signal, onUpdate);
    },
  });

  pi.registerTool({
    ...localLs,
    async execute(id, params, signal, onUpdate, ctx) {
      const active = await ensureRuntime(ctx);
      const tool = createLsTool(GUEST_WORKSPACE, {
        operations: createSandboxLsOps(active.vm, active.cfg.workspaceHostPath),
      });
      return tool.execute(id, params, signal, onUpdate);
    },
  });

  pi.registerTool({
    ...localFind,
    async execute(id, params, signal, onUpdate, ctx) {
      const active = await ensureRuntime(ctx);
      const tool = createFindTool(GUEST_WORKSPACE, {
        operations: createSandboxFindOps(active.vm, active.cfg.workspaceHostPath),
      });
      return tool.execute(id, params, signal, onUpdate);
    },
  });

  pi.registerTool({
    ...localGrep,
    async execute(_id, params, signal, _onUpdate, ctx) {
      const active = await ensureRuntime(ctx);
      return executeSandboxGrep(active.vm, active.cfg.workspaceHostPath, params, signal);
    },
  });

  pi.registerTool({
    name: "sandbox_allow_host",
    label: "Allow sandbox host",
    description:
      "Request user approval to add a host pattern to agent-sandbox's network allowlist, then retry the blocked command.",
    promptSnippet: "Request user approval for sandbox network access to a specific host",
    promptGuidelines: [
      "Use sandbox_allow_host when a sandboxed command fails because network access to a specific host is blocked; request the narrowest exact host possible.",
    ],
    parameters: Type.Object({
      host: Type.String({ description: "Exact host or scoped wildcard such as registry.npmjs.org or *.example.com" }),
      scope: Type.Optional(StringEnum(["project", "user"] as const)),
      reason: Type.Optional(Type.String({ description: "Why this host is needed" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const validation = validateAllowPattern(params.host);
      if (!validation.ok) {
        return { content: [{ type: "text", text: `Cannot request that host: ${validation.reason}` }] };
      }

      const active = await ensureRuntime(ctx);
      const scope = params.scope ?? "project";
      const filePath = scope === "user" ? active.cfg.userAllowFile : active.cfg.allowFile;
      const existing = parseAllowFile(readFileSync(filePath, "utf8"));
      if (existing.includes(validation.pattern)) {
        return { content: [{ type: "text", text: `${validation.pattern} is already allowed in the ${scope} allow-file.` }] };
      }

      if (!ctx.hasUI) {
        return {
          content: [
            {
              type: "text",
              text: `User approval is required before changing sandbox egress. Ask the user to add ${validation.pattern} to ${filePath}, then retry.`,
            },
          ],
        };
      }

      const wildcardWarning = validation.wildcard
        ? "\n\nThis is a wildcard grant; prefer an exact host if one will work."
        : "";
      const reasonLine = params.reason ? `\n\nReason: ${params.reason}` : "";
      const ok = await ctx.ui.confirm(
        "Allow sandbox network access?",
        `Allow ${validation.pattern} for ${scope === "user" ? "all agent-sandbox projects" : "this project"}?${reasonLine}${wildcardWarning}\n\nAllow-file: ${filePath}`,
      );
      if (!ok) {
        return { content: [{ type: "text", text: `User denied network access to ${validation.pattern}.` }] };
      }

      const result = await appendAllowPattern(filePath, validation.pattern, { reason: params.reason });
      refreshAllowSource(active, scope);
      const action = result.status === "added" ? "Added" : "Already present";
      return {
        content: [
          {
            type: "text",
            text: `${action} ${validation.pattern} in the ${scope} allow-file. New sandbox connections can use it now; retry the blocked command.`,
          },
        ],
        details: { filePath, scope, pattern: validation.pattern, status: result.status },
      };
    },
  });

  pi.on("user_bash", async (_event, ctx) => {
    const active = await ensureRuntime(ctx);
    return { operations: createSandboxBashOps(active.vm, active.cfg.workspaceHostPath, shellPath, active.cfg.guestHome) };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const active = await ensureRuntime(ctx);
    const hostLine = `Current working directory: ${active.cfg.workspaceHostPath}`;
    const guestLine = `Current working directory: ${GUEST_WORKSPACE} (agent-sandbox VM; host workspace mounted from ${active.cfg.workspaceHostPath})`;
    const rewritten = event.systemPrompt.includes(hostLine)
      ? event.systemPrompt.replace(hostLine, guestLine)
      : `${event.systemPrompt}\n\n${guestLine}`;
    return {
      systemPrompt: `${rewritten}\n\nagent-sandbox is active: Pi runs on the host, but read/write/edit/bash/ls/find/grep and ! shell commands operate inside the VM at ${GUEST_WORKSPACE}. The VM root disk is checkpointed per workspace, so installed packages and other system changes persist across sessions for this working directory. Network egress is allowlisted. If a sandboxed command needs a blocked domain, use sandbox_allow_host with the narrowest host pattern and wait for user approval before retrying.`,
    };
  });

  pi.registerCommand("sandbox-egress", {
    description: "Show recently denied agent-sandbox network hosts",
    handler: async (_args, ctx) => {
      const active = await ensureRuntime(ctx);
      const summary = summarizeHosts(readEgressEvents(active.cfg.egressLogDir), "deny");
      ctx.ui.notify(renderReport(summary, "deny"), "info");
    },
  });

  pi.registerCommand("sandbox-status", {
    description: "Show agent-sandbox VM and allow-file status",
    handler: async (_args, ctx) => {
      const active = await ensureRuntime(ctx);
      ctx.ui.notify(
        [
          `VM: ${active.vm.id}`,
          `Host workspace: ${active.cfg.workspaceHostPath}`,
          `Guest workspace: ${GUEST_WORKSPACE}`,
          `Project allow-file: ${active.cfg.allowFile}`,
          `User allow-file: ${active.cfg.userAllowFile}`,
          `Persistent state: ${active.persistentState.workspaceStateDir}`,
          `Image build id: ${active.imageBuildId}`,
          `Shell: ${shellPath}`,
        ].join("\n"),
        "info",
      );
    },
  });
}
