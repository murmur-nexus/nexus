// What a capsule could plant in its git workspace's `.git` to make host-side git
// run a command: each plant touches a file in a marker directory when it runs.
import fs from "node:fs";
import path from "node:path";

import { snapshotPaths } from "../../src/dirSnapshot.js";

/** An empty `<parent>/markers`, outside every workspace. */
export function markerDir(parent: string): string {
  const dir = path.join(parent, "markers");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Appends `core.fsmonitor` set to a marker command to the clone's `.git/config`. */
export function plantFsmonitor(ws: string, markers: string): void {
  fs.appendFileSync(path.join(ws, ".git", "config"), `[core]\n\tfsmonitor = "touch ${markers}/fsmonitor; false"\n`);
}

/** Executable `post-checkout`, `post-index-change` and `reference-transaction` hooks in the clone's `.git/hooks`. */
export function plantHooks(ws: string, markers: string): void {
  const hooks = path.join(ws, ".git", "hooks");
  fs.mkdirSync(hooks, { recursive: true });
  for (const name of ["post-checkout", "post-index-change", "reference-transaction"]) {
    fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\ntouch '${path.join(markers, name)}'\n`, { mode: 0o755 });
  }
}

/** Rewrites a tracked file to the same length with an mtime an hour back, so git must read it again. */
export function staleRewrite(file: string): void {
  const body = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, "z".repeat(body.length - 1) + "\n");
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(file, old, old);
}

/**
 * Clones the committed submodule `sm` (its URL from the workspace's
 * `.gitmodules`) into the empty `<ws>/sm`, sets that repository's
 * `core.fsmonitor` to touch `<markers>/sub-fsmonitor`, and stale-rewrites its
 * `a.txt` so a git that recurses into it must ask the fsmonitor.
 */
export function plantSubmoduleRepo(git: (args: string[], cwd?: string) => string, ws: string, markers: string): void {
  const sm = path.join(ws, "sm");
  const url = git(["config", "--file", ".gitmodules", "submodule.sm.url"], ws);
  git(["clone", "-q", url, sm], ws);
  fs.appendFileSync(path.join(sm, ".git", "config"), `[core]\n\tfsmonitor = "touch ${markers}/sub-fsmonitor; false"\n`);
  staleRewrite(path.join(sm, "a.txt"));
}

/** Every file under `ws`, `.git` included, by size and mtime: proves a refusal changed nothing. */
export function treeState(ws: string): unknown {
  return [...snapshotPaths(ws, fs.readdirSync(ws)).entries];
}
