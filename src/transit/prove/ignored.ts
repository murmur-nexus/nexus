import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { proveGitEnv } from "./scratch.js";
import { errorMessage } from "../../util.js";

// Which paths git ignores, for a steer's commit: it never adds a git-ignored path.
// Both checks use `git check-ignore --no-index`, which matches the ignore rules
// whether or not a path is tracked, so the load check (against the proving set's `project/`)
// and the run-time check (against the card's workspace) give the same answer.

/**
 * Unique, sorted paths `check-ignore` printed, or why it could not run.
 * `core.excludesFile=/dev/null`: git reads `$XDG_CONFIG_HOME/git/ignore` (or
 * `~/.config/git/ignore`) even with no global config, and a person's own ignore list
 * must not change what a canary may commit or which canary is refused.
 */
function checkIgnore(gitArgs: string[], cwd: string, paths: readonly string[]): string[] | { problem: string } {
  const config = ["-c", "core.fsmonitor=false", "-c", "core.excludesFile=/dev/null"];
  const res = spawnSync("git", [...gitArgs, ...config, "check-ignore", "--no-index", "-z", "--stdin"], {
    cwd,
    env: proveGitEnv(),
    input: paths.map((p) => `${p}\0`).join(""),
    encoding: "utf8",
  });
  if (res.error !== undefined) return { problem: res.error.message };
  // Exit 1: no path is ignored.
  if (res.status === 1) return [];
  if (res.status !== 0) {
    const first = (res.stderr ?? "").trim().split("\n")[0];
    return { problem: first || (res.status === null ? `signal ${res.signal}` : `exit ${res.status}`) };
  }
  return [...new Set(res.stdout.split("\0").filter((p) => p !== ""))].sort();
}

/**
 * The `paths` (relative to `workdir`, `/`-separated) that `workdir`'s git ignore rules
 * match, unique and sorted; or why the check failed. No paths: `[]`, and no git runs.
 */
export function ignoredInWorkspace(workdir: string, paths: readonly string[]): string[] | { problem: string } {
  if (paths.length === 0) return [];
  return checkIgnore([], workdir, paths);
}

/** The line `makeScratchProject` appends to the scratch project's `.git/info/exclude`. */
const SCRATCH_EXCLUDE = "\n.nexus/\n";

/**
 * The `paths` that the scratch project's ignore rules would match: `projectDir`'s own
 * `.gitignore` files, read in place, plus the `.nexus/` exclude `makeScratchProject`
 * adds. `projectDir` null: only `.nexus/` matches. Unique and sorted; or why the check
 * failed. A throwaway git dir under the system temp folder holds the exclude and is
 * always removed. No paths: `[]`, and nothing is created.
 */
export function ignoredInTestProject(projectDir: string | null, paths: readonly string[]): string[] | { problem: string } {
  if (paths.length === 0) return [];
  let tmp: string | null = null;
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-prove-ignore-"));
    const init = spawnSync("git", ["init", "-q"], { cwd: tmp, env: proveGitEnv(), encoding: "utf8" });
    if (init.error !== undefined) return { problem: init.error.message };
    if (init.status !== 0) return { problem: (init.stderr ?? "").trim().split("\n")[0] || `git init: exit ${init.status}` };
    const gitDir = path.join(tmp, ".git");
    fs.mkdirSync(path.join(gitDir, "info"), { recursive: true });
    fs.appendFileSync(path.join(gitDir, "info", "exclude"), SCRATCH_EXCLUDE);
    const workTree = projectDir ?? tmp;
    return checkIgnore([`--git-dir=${gitDir}`, `--work-tree=${workTree}`], workTree, paths);
  } catch (err) {
    return { problem: errorMessage(err) };
  } finally {
    if (tmp !== null) fs.rmSync(tmp, { recursive: true, force: true });
  }
}
