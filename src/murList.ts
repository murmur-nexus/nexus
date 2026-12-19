// What `mur list` shows installed, read from the table it prints.
//
// `mur list` has no machine-readable form (no `--json`, and no `list` key in
// `mur version --json`'s `commands` map), so its table is read by its header: the
// header's tokens give each column's index, and only the columns before PLATFORMS
// are read, since PLATFORMS and CONTRACTS may hold ", ". A table whose header lacks
// NAME, VERSION or RUNTIME is refused rather than guessed at.

import { spawnSync } from "node:child_process";

export interface MurListRow {
  store: "project" | "global";
  name: string;
  version: string;
  runtime: string;
}

type MurListResult = { ok: true; rows: MurListRow[] } | { ok: false; error: string };

export const MUR_LIST_UNREADABLE = "mur list printed a table nexus cannot read";

/**
 * The rows of `mur list`'s table. Without a STORE column every row is `defaultStore`'s
 * (`mur list` is the project store, `mur list -g` the global one).
 */
export function parseMurListTable(stdout: string, defaultStore: MurListRow["store"]): MurListResult {
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (lines.length === 0 || (lines.length === 1 && lines[0].trim() === "No artifacts found.")) return { ok: true, rows: [] };

  const header = lines[0].trim().split(/\s+/);
  const nameAt = header.indexOf("NAME");
  const versionAt = header.indexOf("VERSION");
  const runtimeAt = header.indexOf("RUNTIME");
  const storeAt = header.indexOf("STORE");
  if (nameAt < 0 || versionAt < 0 || runtimeAt < 0) return { ok: false, error: MUR_LIST_UNREADABLE };
  const needed = Math.max(nameAt, versionAt, runtimeAt, storeAt) + 1;

  const rows: MurListRow[] = [];
  for (const line of lines.slice(1)) {
    const cells = line.trim().split(/\s+/);
    if (cells.length < needed) continue;
    const store = storeAt < 0 ? defaultStore : cells[storeAt];
    if (store !== "project" && store !== "global") continue;
    rows.push({ store, name: cells[nameAt], version: cells[versionAt], runtime: cells[runtimeAt] });
  }
  return { ok: true, rows };
}

interface ReadMurListOptions {
  /** `mur list` reads the project store of this folder. */
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** `--all`: both stores, with a STORE column. Otherwise the project store alone. */
  all: boolean;
  timeoutMs?: number;
}

/** Runs `mur list` (or `mur list --all`) once and reads its table. */
export function readMurList({ cwd, env, all, timeoutMs = 10_000 }: ReadMurListOptions): MurListResult {
  const args = all ? ["list", "--all"] : ["list"];
  const command = `mur ${args.join(" ")}`;
  const result = spawnSync("mur", args, { cwd, env, encoding: "utf8", timeout: timeoutMs });
  const stderr = (result.stderr ?? "").trim();
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ETIMEDOUT") return { ok: false, error: `${command} did not answer within ${timeoutMs / 1000} s` };
    if (code === "ENOENT") return { ok: false, error: `${command} could not run: mur is not on $PATH` };
    return { ok: false, error: `${command} could not run: ${result.error.message}` };
  }
  if (result.status !== 0) {
    const how = result.status === null ? `was stopped by ${result.signal}` : `exited ${result.status}`;
    return { ok: false, error: `${command} ${how}${stderr ? `: ${stderr}` : ""}` };
  }
  return parseMurListTable(result.stdout ?? "", "project");
}
