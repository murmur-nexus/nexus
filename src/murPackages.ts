// Which WIT packages the `mur` on PATH serves, read from `mur version --json`.
//
// murmur-sdk-ts reads only `commands` and `mur_version` from that report, so the
// `packages` list is read here. A capability is checked by its package name, never by a
// mur version or WIT level number.

import { spawnSync } from "node:child_process";

/** The WIT package a WASM tool needs to start a session process, such as tool-browser's browser. */
export const MUR_PROCESS_PACKAGE = "murmur:process";

export type MurPackagesResult = { ok: true; packages: ReadonlySet<string> } | { ok: false; error: string };

const COMMAND = "mur version --json";

/**
 * The names in `packages[].package` of a `mur version --json` report. A report without
 * `packages` serves none; an entry without a string `package` is skipped.
 */
export function parseMurPackages(stdout: string): MurPackagesResult {
  let report: unknown;
  try {
    report = JSON.parse(stdout);
  } catch {
    return { ok: false, error: `${COMMAND} printed something that is not JSON` };
  }
  if (report === null || typeof report !== "object" || Array.isArray(report)) {
    return { ok: false, error: `${COMMAND} printed JSON that is not an object` };
  }
  const list = (report as { packages?: unknown }).packages;
  if (list === undefined || list === null) return { ok: true, packages: new Set() };
  if (!Array.isArray(list)) return { ok: false, error: `${COMMAND} printed a "packages" that is not a list` };
  const packages = new Set<string>();
  for (const entry of list) {
    const name = entry !== null && typeof entry === "object" ? (entry as { package?: unknown }).package : undefined;
    if (typeof name === "string" && name !== "") packages.add(name);
  }
  return { ok: true, packages };
}

interface ReadMurPackagesOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/** Runs `mur version --json` once with the `mur` on PATH and reads its `packages`. */
export function readMurPackages({ env = process.env, timeoutMs = 5_000 }: ReadMurPackagesOptions = {}): MurPackagesResult {
  const result = spawnSync("mur", ["version", "--json"], { env, encoding: "utf8", timeout: timeoutMs });
  const stderr = (result.stderr ?? "").trim();
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ETIMEDOUT") return { ok: false, error: `${COMMAND} did not answer within ${timeoutMs / 1000} s` };
    if (code === "ENOENT") return { ok: false, error: `${COMMAND} could not run: mur is not on $PATH` };
    return { ok: false, error: `${COMMAND} could not run: ${result.error.message}` };
  }
  if (result.status !== 0) {
    const how = result.status === null ? `was stopped by ${result.signal}` : `exited ${result.status}`;
    return { ok: false, error: `${COMMAND} ${how}${stderr ? `: ${stderr}` : ""}` };
  }
  return parseMurPackages(result.stdout ?? "");
}
