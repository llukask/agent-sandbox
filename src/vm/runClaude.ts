/**
 * Seeds the guest config, launches an interactive `claude` session as the
 * non-root guest user, then syncs mutated config files back to the host.
 *
 * The command/env construction is factored into pure helpers (tested) from
 * the VM orchestration (covered by e2e).
 */
import { readFileSync, writeFileSync } from "node:fs";
import type { VM } from "@earendil-works/gondolin";
import type { ResolvedConfig } from "../config.ts";
import type { ClaudeMountPlan } from "../claudeHome.ts";
import type { Logger } from "../log.ts";
import { GUEST_CLAUDE_BIN, GUEST_README_PATH } from "../image/buildConfig.ts";

/** Path where gondolin injects its MITM CA inside the guest. */
export const GUEST_MITM_CA = "/etc/gondolin/mitm/ca.crt";

/**
 * Always-on context injected as the guest's user-level memory
 * (`~/.claude/CLAUDE.md`), so every interactive session starts aware of the
 * sandbox. Points at the baked README (GUEST_README_PATH) for the full detail
 * the agent needs when asking the user to grant hosts or change the image.
 */
export const SANDBOX_MEMORY = `# Sandbox environment (agent-sandbox)

You are running inside **agent-sandbox**, an isolated Linux microVM. The VM is
the security boundary, so you run as root with permission prompts skipped — this
is intentional and safe here.

Key constraints:

- **Filesystem:** \`/workspace\` (the user's project) is shared with the host.
  The VM root disk is also checkpointed per workspace, so system changes such as
  \`apt install\`, tools in \`/usr/local\`, and files under \`$HOME\` persist across
  later sessions for this same workspace. \`/tmp\` and selected caches/log dirs are
  still tmpfs and should be treated as scratch space.
- **Adding tools/packages:** install them normally when you need them (for
  example with \`apt\`, \`npm\`, \`pip\`, \`cargo\`, or \`go\`). If a package manager needs
  a blocked host, ask the user to approve the narrowest host and retry.
- **Network:** egress is restricted to an allowlist. A failed request
  (connection refused, timeout, DNS failure) is most likely a *blocked host*,
  not a real outage. You cannot edit the allowlist yourself — ask the user to add
  the specific host to \`.agent-sandbox/allowed-hosts\`; it applies live, then retry.
- **Home:** \`~/.claude\` here is a sandbox-specific home, not the user's real one.

When you need the user to grant network access or change the image, read
\`${GUEST_README_PATH}\` (this tool's README, baked into the image) so you can give
them precise, correct instructions.
`;

/** Skip permission prompts by default: the VM is the safety boundary. */
const SKIP_PERMISSIONS_FLAG = "--dangerously-skip-permissions";

/**
 * Build the argv for vm.shell. Claude runs as root (gondolin's FUSE mount is
 * root-only, so a non-root user can't read the mounted credentials). We wrap
 * it in a login shell so /usr/local/bin (where the native claude binary is
 * symlinked) is on PATH, then `exec` so claude inherits the pty directly.
 *
 * `--dangerously-skip-permissions` is injected by default — the sandbox VM is
 * the real boundary (and `IS_SANDBOX=1` is set), so prompts add no safety here.
 * It is suppressed when the user is already steering permissions themselves
 * (they passed the flag, or any `--permission-mode`), which doubles as opt-out.
 */
export function buildClaudeCommand(claudeArgs: readonly string[]): string[] {
  const args = userControlsPermissions(claudeArgs)
    ? [...claudeArgs]
    : [SKIP_PERMISSIONS_FLAG, ...claudeArgs];
  const quotedArgs = args.map(shellQuote).join(" ");
  const inner = quotedArgs.length > 0 ? `exec claude ${quotedArgs}` : "exec claude";
  return ["/bin/bash", "-lc", inner];
}

/** True when the user's passthrough args already decide the permission posture. */
function userControlsPermissions(args: readonly string[]): boolean {
  return args.some(
    (a) =>
      a === SKIP_PERMISSIONS_FLAG ||
      a === "--permission-mode" ||
      a.startsWith("--permission-mode="),
  );
}

/**
 * Environment for the claude process.
 *
 * - NODE_EXTRA_CA_CERTS: belt-and-suspenders CA trust. The native claude binary
 *   trusts gondolin's MITM CA via SSL_CERT_FILE (which gondolin's guest init
 *   exports for every runtime), so TLS to api.anthropic.com verifies. We keep
 *   this var too in case a runtime honors it but ignores the system store.
 * - IS_SANDBOX: tells claude it is sandboxed, which lets it accept
 *   `--dangerously-skip-permissions` despite running as root. The VM is the
 *   real safety boundary, so this is exactly the intended posture.
 */
export function buildPersistentHomeEnv(guestHome: string): Record<string, string> {
  return {
    HOME: guestHome,
    XDG_CACHE_HOME: `${guestHome}/.cache`,
    XDG_CONFIG_HOME: `${guestHome}/.config`,
    XDG_DATA_HOME: `${guestHome}/.local/share`,
  };
}

export function buildGuestEnv(hostEnv: NodeJS.ProcessEnv, guestHome: string): Record<string, string> {
  return {
    ...buildPersistentHomeEnv(guestHome),
    NODE_EXTRA_CA_CERTS: GUEST_MITM_CA,
    IS_SANDBOX: "1",
    TERM: hostEnv.TERM ?? "xterm-256color",
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export interface RunClaudeDeps {
  logger: Logger;
  hostEnv: NodeJS.ProcessEnv;
  /**
   * Called once, immediately before claude takes over the terminal. The boot
   * RPCs below (seeding config, memory, the binary symlink) block until the
   * guest is actually ready, so they — not VM.create — are the bulk of the
   * wait; the caller uses this to stop its spinner just before the handover.
   */
  onLaunch?: () => void;
}

export async function runClaude(
  vm: VM,
  cfg: ResolvedConfig,
  plan: ClaudeMountPlan,
  deps: RunClaudeDeps,
): Promise<number> {
  await seedConfig(vm, cfg, plan, deps.logger);
  await seedSandboxMemory(vm, cfg, deps.logger);
  await linkClaudeBinary(vm, cfg.guestHome, deps.logger);

  const env = buildGuestEnv(deps.hostEnv, cfg.guestHome);
  const command = buildClaudeCommand(cfg.claudeArgs);
  deps.logger.debug(`launching: ${command.join(" ")}`);
  deps.onLaunch?.(); // release the terminal right before the pty attaches

  try {
    // shell() allocates a pty and attaches host stdin/stdout/stderr (with
    // resize forwarding) when running in a TTY.
    const result = await vm.shell({ command, cwd: "/workspace", env });
    return result.exitCode;
  } finally {
    await syncBack(vm, plan, deps.logger);
  }
}

/**
 * Write host config files into the guest. claude runs as root and vm.fs
 * writes as root, so no ownership change is needed; we set the file mode for
 * hygiene (credentials should stay 0600). The sandbox ~/.claude directory is
 * a live mount, so only the seedFiles (the sibling .claude.json) need copying.
 */
async function seedConfig(vm: VM, _cfg: ResolvedConfig, plan: ClaudeMountPlan, log: Logger): Promise<void> {
  for (const spec of plan.seedFiles) {
    const content = tryReadHost(spec.hostPath, log);
    if (content === null) continue;
    await ensureGuestDir(vm, parentDir(spec.guestPath));
    // VmFs writeFile has no mode option, so set permissions via chmod.
    await vm.fs.writeFile(spec.guestPath, content);
    await vm.exec(["chmod", spec.mode.toString(8), spec.guestPath]);
    log.debug(`seeded ${spec.guestPath} (${content.length} bytes)`);
  }
}

/**
 * Compose the guest's user memory: the always-on sandbox notice, followed by
 * the user's real global CLAUDE.md when they have one. Pure (no I/O) so the
 * composition is unit-testable.
 */
export function buildSandboxMemory(userMemory: string | null): string {
  const trimmed = userMemory?.trim();
  return trimmed ? `${SANDBOX_MEMORY}\n${trimmed}\n` : SANDBOX_MEMORY;
}

/**
 * Write the guest's `~/.claude/CLAUDE.md` (auto-loaded as user memory) so every
 * session is sandbox-aware. We also fold in the user's real global CLAUDE.md
 * read-only — read from the host, never written back, so the sandbox can't
 * mutate it. Lands in the live-mounted ~/.claude, written as the host user;
 * regenerated each run so host edits track. Best-effort: failure must not block
 * launch (the notice is helpful, not load-bearing).
 */
async function seedSandboxMemory(vm: VM, cfg: ResolvedConfig, log: Logger): Promise<void> {
  const userMemory = cfg.userClaudeMd ? tryReadHost(cfg.userClaudeMd, log) : null;
  const content = buildSandboxMemory(userMemory ? userMemory.toString("utf8") : null);
  const guestPath = `${cfg.guestHome}/.claude/CLAUDE.md`;
  try {
    await ensureGuestDir(vm, parentDir(guestPath));
    await vm.fs.writeFile(guestPath, Buffer.from(content, "utf8"));
    log.debug(`seeded sandbox memory ${guestPath} (${content.length} bytes)`);
  } catch (err) {
    log.debug(`could not seed sandbox memory (${guestPath}): ${(err as Error).message}`);
  }
}

/**
 * Recreate the canonical `$HOME/.local/bin/claude` symlink each boot.
 *
 * The native installer's self-check (and `/doctor`) expect the binary at that
 * path — it's where self-update writes. Our image installs it to a stable
 * /opt/claude-home location instead, while runtime HOME is /opt/agent-home on
 * the checkpointed root disk. `exec claude` resolves via the /usr/local/bin
 * symlink baked into the image; this link exists purely to keep the self-check
 * happy. Best-effort: a failure here must not block launch.
 */
async function linkClaudeBinary(vm: VM, guestHome: string, log: Logger): Promise<void> {
  const link = `${guestHome}/.local/bin/claude`;
  try {
    await vm.exec(["mkdir", "-p", `${guestHome}/.local/bin`]);
    await vm.exec(["ln", "-sf", GUEST_CLAUDE_BIN, link]);
    log.debug(`linked ${link} -> ${GUEST_CLAUDE_BIN}`);
  } catch (err) {
    log.debug(`could not link claude binary (${link}): ${(err as Error).message}`);
  }
}

async function syncBack(vm: VM, plan: ClaudeMountPlan, log: Logger): Promise<void> {
  for (const spec of plan.syncBack) {
    try {
      const buf = await vm.fs.readFile(spec.guestPath);
      writeFileSync(spec.hostPath, buf, { mode: spec.mode });
      log.debug(`synced back ${spec.guestPath} -> ${spec.hostPath}`);
    } catch (err) {
      // Best-effort: a failed sync-back (e.g. the file was never created)
      // must not mask the session's real exit status.
      log.debug(`sync-back skipped for ${spec.guestPath}: ${(err as Error).message}`);
    }
  }
}

async function ensureGuestDir(vm: VM, dir: string): Promise<void> {
  try {
    await vm.fs.mkdir(dir, { recursive: true });
  } catch {
    // already exists (e.g. a live mount point) — fine
  }
}

function tryReadHost(path: string, log: Logger): Buffer | null {
  try {
    return readFileSync(path);
  } catch {
    log.debug(`host config not found, skipping seed: ${path}`);
    return null;
  }
}

function parentDir(p: string): string {
  const idx = p.lastIndexOf("/");
  return idx <= 0 ? "/" : p.slice(0, idx);
}
