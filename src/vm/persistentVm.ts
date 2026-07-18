import { existsSync } from "node:fs";
import { VmCheckpoint, type VM, type VMOptions } from "@earendil-works/gondolin";
import type { ResolvedConfig } from "../config.ts";
import type { ClaudeMountPlan } from "../claudeHome.ts";
import type { Allowlist } from "../allowlist.ts";
import { buildVmOptions, type CreateVmDeps } from "./createVm.ts";
import {
  checkpointPathForImage,
  type PersistentWorkspaceState,
} from "./persistentState.ts";

export interface PersistentVmDeps {
  checkpointExists: (checkpointPath: string) => boolean;
  resumeCheckpoint: (checkpointPath: string, options: VMOptions) => Promise<VM>;
}

export function defaultPersistentVmDeps(): PersistentVmDeps {
  return {
    checkpointExists: existsSync,
    resumeCheckpoint: async (checkpointPath, options) =>
      VmCheckpoint.load(checkpointPath).resume<VM>(options),
  };
}

export async function createPersistentVm(
  cfg: ResolvedConfig,
  plan: ClaudeMountPlan,
  allowlist: Allowlist,
  guestDir: string,
  state: PersistentWorkspaceState,
  imageBuildId: string,
  createVmDeps: CreateVmDeps,
  persistentDeps: PersistentVmDeps = defaultPersistentVmDeps(),
): Promise<VM> {
  createVmDeps.setGuestDir(guestDir);
  const options = withGuestImage(buildVmOptions(cfg, plan, allowlist, createVmDeps), guestDir);
  const checkpointPath = checkpointPathForImage(state, imageBuildId);
  if (persistentDeps.checkpointExists(checkpointPath)) {
    return persistentDeps.resumeCheckpoint(checkpointPath, options);
  }
  return createVmDeps.vmFactory(options);
}

function withGuestImage(options: VMOptions, guestDir: string): VMOptions {
  return {
    ...options,
    sandbox: {
      ...(options.sandbox ?? {}),
      imagePath: guestDir,
    },
  };
}
