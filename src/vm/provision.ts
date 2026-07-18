/**
 * Runs image-overlay `commands` inside the booted VM.
 *
 * They used to be Dockerfile RUN steps, but that had two flaws: docker RUNs
 * can produce rootfs content gondolin's OCI packaging cannot handle (a Nix
 * store's read-only dirs and absolute symlinks break its symlink hardening),
 * and host-side docker gives a *project* overlay unrestricted network. Inside
 * the VM the commands see the real runtime environment (persistent HOME,
 * MITM CA, login-shell PATH) and egress goes through the same allowlist as
 * everything else the agent does.
 *
 * Commands run once per checkpoint lineage: on the first boot for a given
 * (image build, commands) pair, before claude starts. The shutdown checkpoint
 * then persists the result, so later sessions resume it and skip provisioning.
 */
import { createHash } from "node:crypto";
import { buildGuestEnv } from "./runClaude.ts";
import type { Logger } from "../log.ts";

/** An overlay command failed inside the VM. Reported cleanly, not as a crash. */
export class ProvisionError extends Error {}

/**
 * Checkpoint lineage key for an image + overlay commands. Without commands
 * this is the bare asset build ID — deliberately, so checkpoints created
 * before this feature keep resolving. With commands, their hash joins the key:
 * commands run only on first boot, so editing them must start a fresh lineage
 * (reusing the old checkpoint would silently skip the new commands).
 */
export function checkpointKey(imageBuildId: string, commands: readonly string[]): string {
  if (commands.length === 0) return imageBuildId;
  const hash = createHash("sha256").update(JSON.stringify(commands)).digest("hex").slice(0, 16);
  return `${imageBuildId}-cmd-${hash}`;
}

/**
 * The slice of gondolin's VM.exec used here, as an interface so tests can
 * record calls without a VM. `stdout`/`stderr` accept a writable stream
 * (gondolin's ExecOutputMode).
 */
export interface ProvisionRunner {
  exec(
    command: string[],
    options: {
      env: Record<string, string>;
      cwd: string;
      stdout: NodeJS.WritableStream;
      stderr: NodeJS.WritableStream;
    },
  ): PromiseLike<{ exitCode: number }>;
}

export interface ProvisionOptions {
  /** guest HOME (the persistent /opt/agent-home), so installs survive */
  guestHome: string;
  hostEnv: NodeJS.ProcessEnv;
  logger: Logger;
  /** where command output streams; default stderr (stdout belongs to the claude pty) */
  output?: NodeJS.WritableStream;
}

/**
 * Everything prebakeCheckpoint needs, injected: it orders the steps and owns
 * the "never checkpoint a failed provision" invariant, while the callers bind
 * the real VM/provision/checkpoint implementations.
 */
export interface PrebakeDeps<V> {
  hasCheckpoint: () => boolean;
  createVm: () => Promise<V>;
  provision: (vm: V) => Promise<void>;
  /** persist the provisioned disk (the real impl closes the VM on its own errors) */
  checkpoint: (vm: V) => Promise<void>;
  closeVm: (vm: V) => Promise<void>;
}

/**
 * `rebuild`-time provisioning: boot the freshly built image once, run the
 * overlay commands, and checkpoint — so the workspace's next session resumes
 * instantly instead of paying the first-boot install. Skips (without booting)
 * when there is nothing to run or the lineage already has a checkpoint (an
 * unchanged image after rebuild keeps its runtime state).
 */
export async function prebakeCheckpoint<V>(
  commands: readonly string[],
  deps: PrebakeDeps<V>,
): Promise<"skipped" | "provisioned"> {
  if (commands.length === 0 || deps.hasCheckpoint()) return "skipped";
  const vm = await deps.createVm();
  try {
    await deps.provision(vm);
  } catch (err) {
    // Same invariant as the session flow: no checkpoint of a half-provisioned
    // disk; the next attempt starts from the clean base.
    try {
      await deps.closeVm(vm);
    } catch {
      // the provisioning error is the story; close is best-effort
    }
    throw err;
  }
  await deps.checkpoint(vm);
  return "provisioned";
}

/**
 * Run the overlay commands in order, stopping at the first failure — later
 * commands typically build on earlier ones, so continuing past a failure
 * would provision a half-broken disk. The caller must NOT checkpoint the VM
 * when this throws, so the next session retries from the clean base.
 */
export async function runProvisionCommands(
  runner: ProvisionRunner,
  commands: readonly string[],
  opts: ProvisionOptions,
): Promise<void> {
  const output = opts.output ?? process.stderr;
  // Same env as the claude launch: persistent HOME, MITM CA, IS_SANDBOX. The
  // login shell applies the image's profile.d PATH entries.
  const env = buildGuestEnv(opts.hostEnv, opts.guestHome);
  for (const command of commands) {
    opts.logger.info(`image.json command: ${command}`);
    const result = await runner.exec(["/bin/bash", "-lc", command], {
      env,
      cwd: "/workspace",
      stdout: output,
      stderr: output,
    });
    if (result.exitCode !== 0) {
      throw new ProvisionError(
        `image.json command failed with exit code ${result.exitCode}: ${command}\n` +
          `The VM was not checkpointed; the next run retries from the base image. ` +
          `If the command needed a blocked host, check \`agent-sandbox egress\` and add it to an allow-file.`,
      );
    }
  }
}
