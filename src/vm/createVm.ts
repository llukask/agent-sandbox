/**
 * Assembles VM.create options from the resolved config and mount plan.
 *
 * The VM factory and provider constructors are injectable so a unit test can
 * assert the assembled options (mounts, memory, allowlist) without booting a
 * real VM.
 */
import {
  VM,
  RealFSProvider as RealRealFSProvider,
  ReadonlyProvider as RealReadonlyProvider,
  createHttpHooks as realCreateHttpHooks,
  type VMOptions,
  type VirtualProvider,
  type HttpIpAllowInfo,
} from "@earendil-works/gondolin";
import type { ResolvedConfig } from "../config.ts";
import type { ClaudeMountPlan } from "../claudeHome.ts";
import type { Allowlist } from "../allowlist.ts";

export const WORKSPACE_GUEST_PATH = "/workspace";
/** Where the read-only allow-file config dir is masked into the guest. */
export const ALLOW_CONFIG_GUEST_PATH = `${WORKSPACE_GUEST_PATH}/.agent-sandbox`;

export interface CreateVmDeps {
  vmFactory: (options: VMOptions) => Promise<VM>;
  makeRealFSProvider: (hostPath: string) => VirtualProvider;
  makeReadonlyProvider: (inner: VirtualProvider) => VirtualProvider;
  createHttpHooks: typeof realCreateHttpHooks;
  /** sets GONDOLIN_GUEST_DIR so VM.create uses our custom image */
  setGuestDir: (dir: string) => void;
  /**
   * Records each egress decision for diagnostics (default: no-op). cli.ts
   * wires this to the JSONL egress log; see egressLog.ts.
   */
  recordEgress?: (info: HttpIpAllowInfo, allowed: boolean) => void;
}

export function defaultCreateVmDeps(): CreateVmDeps {
  return {
    vmFactory: (options) => VM.create(options),
    makeRealFSProvider: (hostPath) => new RealRealFSProvider(hostPath),
    makeReadonlyProvider: (inner) => new RealReadonlyProvider(inner),
    createHttpHooks: realCreateHttpHooks,
    setGuestDir: (dir) => {
      process.env.GONDOLIN_GUEST_DIR = dir;
    },
  };
}

export function buildVmOptions(
  cfg: ResolvedConfig,
  plan: ClaudeMountPlan,
  allowlist: Allowlist,
  deps: CreateVmDeps,
): VMOptions {
  const mounts: Record<string, VirtualProvider> = {
    [WORKSPACE_GUEST_PATH]: deps.makeRealFSProvider(cfg.workspaceHostPath),
  };
  for (const m of plan.dirMounts) {
    mounts[m.guestPath] = deps.makeRealFSProvider(m.hostPath);
  }
  // Mask the allow-file dir read-only so the agent can read the allowlist but
  // not rewrite it (a nested mount shadows the RW workspace for this subtree).
  if (cfg.allowConfigMountHostDir) {
    mounts[ALLOW_CONFIG_GUEST_PATH] = deps.makeReadonlyProvider(
      deps.makeRealFSProvider(cfg.allowConfigMountHostDir),
    );
  }

  // We own the connection gate (isIpAllowed) so the allowlist can change at
  // runtime; gondolin's allowedHosts can only narrow and is left unset. The
  // gate also records each decision to the egress log for later diagnosis.
  const record = deps.recordEgress;
  const isIpAllowed = (info: HttpIpAllowInfo): boolean => {
    const allowed = allowlist.isIpAllowed(info);
    record?.(info, allowed);
    return allowed;
  };
  const { httpHooks } = deps.createHttpHooks({ isIpAllowed });

  return {
    vfs: { mounts },
    httpHooks,
    memory: cfg.memory,
    cpus: cfg.cpus,
    // Minimum virtual root-disk size: gondolin grows the (sparse) qcow2 and
    // resize2fs-es it at boot. Without this the disk is the build-time ext4
    // with ~20% padding, and runtime installs quickly hit ENOSPC.
    rootfs: { size: cfg.diskSize },
  };
}

export async function createVm(
  cfg: ResolvedConfig,
  plan: ClaudeMountPlan,
  allowlist: Allowlist,
  guestDir: string,
  deps: CreateVmDeps,
): Promise<VM> {
  deps.setGuestDir(guestDir);
  return deps.vmFactory(buildVmOptions(cfg, plan, allowlist, deps));
}
