import path from "node:path";

import type { LaunchOptions } from "murmur-sdk-ts";

import type { WorkspaceHandle } from "./types.js";

/**
 * The launch option that puts a single-capsule stage in its workspace: the
 * handle's path becomes `mur run --workdir` (ADR 0017 d).
 *
 * A multi-member stage has no counterpart. The SDK's `FormationLaunchOptions`
 * has no workdir and `mur run --roster` refuses `--workdir`: that is the runtime
 * gap ADR 0017 d records.
 */
export function workdirLaunchOption(handle: WorkspaceHandle): Pick<LaunchOptions, "workdir"> {
  if (typeof handle.path !== "string" || !path.isAbsolute(handle.path)) {
    throw new TypeError(`workspace path must be absolute to be used as --workdir, got ${JSON.stringify(handle.path)}`);
  }
  return { workdir: handle.path } satisfies Pick<LaunchOptions, "workdir">;
}
