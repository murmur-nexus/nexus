import fs from "node:fs";
import path from "node:path";

import { readLockedVersions } from "./murmurLock.js";
import type { InstallArtifactFn } from "./scaffold.js";
import { errorMessage } from "./util.js";

export type LockedVersionResolution =
  | { readonly ok: true; readonly version: string }
  | { readonly ok: false; readonly output: string; readonly spawnError?: string };

/**
 * Installs `artifact` into the project at `dir` with `mur install` and no version,
 * then reads back the version mur picked and pinned in `dir`/murmur.lock. Nexus never
 * picks a version itself.
 *
 * Never throws: on failure, `output` is everything mur printed, and `spawnError` is
 * set when mur could not be started at all. An unreadable lock is a failure; a
 * missing one reads as empty, so it fails as a lock with no entry for `artifact`.
 */
export async function resolveLockedVersion(
  artifact: string,
  dir: string,
  installArtifact: InstallArtifactFn,
): Promise<LockedVersionResolution> {
  let output = "";
  let result;
  try {
    result = await installArtifact(artifact, dir, (chunk) => {
      output += chunk;
    });
  } catch (err) {
    return { ok: false, output, spawnError: errorMessage(err) };
  }
  if (result.code !== 0 || result.signal !== null) return { ok: false, output };

  let lockText = "";
  try {
    lockText = fs.readFileSync(path.join(dir, "murmur.lock"), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      return { ok: false, output: `${output}\ncould not read murmur.lock: ${(err as Error).message}` };
    }
  }
  const version = readLockedVersions(lockText).get(artifact);
  if (version === undefined) {
    return { ok: false, output: `${output}\nmur install exited 0 but murmur.lock has no entry for ${artifact}` };
  }
  return { ok: true, version };
}
