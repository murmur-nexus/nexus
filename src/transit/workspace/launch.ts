import path from "node:path";

import type { LaunchOptions } from "murmur-sdk-ts";

import type { WorkspaceHandle } from "./types.js";

/**
 * The launch option that puts a stage in its workspace: the handle's path becomes
 * `mur run --workdir`, a single capsule's or a roster's entry member's (ADR 0022).
 */
export function workdirLaunchOption(handle: WorkspaceHandle): Pick<LaunchOptions, "workdir"> {
  if (typeof handle.path !== "string" || !path.isAbsolute(handle.path)) {
    throw new TypeError(`workspace path must be absolute to be used as --workdir, got ${JSON.stringify(handle.path)}`);
  }
  return { workdir: handle.path } satisfies Pick<LaunchOptions, "workdir">;
}
