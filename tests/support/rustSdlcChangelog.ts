// What the preset-runtime-rust-sdlc changelog tests share (transitPresets.rustSdlc.changelog and .changelogRebase): a changelog, and
// how GitHub's main and a card's clone get one. It imports nothing at run time from rustSdlcGithub.ts, whose import installs
// boards, so that .changelogRebase can do without them.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const LOG = "CHANGELOG.md";
export const OLD = "# Changelog\n\n## Unreleased\n\n- Old entry.\n";

/** The folders these helpers work in: a world of rustSdlcGithub.ts, or a clone of a bare repository standing in for GitHub. */
export interface Repos {
  dir: string;
  clone: string;
  github: { remote: string };
}

/** git with no configuration of the user's and a fixed author. */
export const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ALLOW_PROTOCOL: "file",
  GIT_AUTHOR_NAME: "A",
  GIT_AUTHOR_EMAIL: "a@x",
  GIT_COMMITTER_NAME: "A",
  GIT_COMMITTER_EMAIL: "a@x",
};
for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_AUTHOR_DATE", "GIT_CONFIG_COUNT"]) delete GIT_ENV[k];

export function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function commit(cwd: string, file: string, text: string | Buffer, message = `change ${file}`): void {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), text);
  git(cwd, ["add", file]);
  git(cwd, ["commit", "-q", "-m", message]);
}

/** Pushes one commit that writes `files` to GitHub's main. */
export function pushTrunk(w: Repos, files: Record<string, string | Buffer>): void {
  const other = fs.mkdtempSync(path.join(w.dir, "trunk-"));
  git(w.dir, ["clone", "-q", `file://${w.github.remote}`, other]);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(other, file)), { recursive: true });
    fs.writeFileSync(path.join(other, file), text);
  }
  git(other, ["add", "-A"]);
  git(other, ["commit", "-q", "-m", "trunk"]);
  git(other, ["push", "-q", "origin", "main"]);
  fs.rmSync(other, { recursive: true, force: true });
}

export const inClone = (w: Repos, file = LOG): string => fs.readFileSync(path.join(w.clone, file), "utf8");

/** Moves the clone onto GitHub's main before the card has touched the changelog. */
export function startFrom(w: Repos, files: Record<string, string | Buffer>): void {
  pushTrunk(w, files);
  git(w.clone, ["fetch", "-q", `file://${w.github.remote}`, "+main:refs/remotes/origin/main"]);
  git(w.clone, ["rebase", "-q", "origin/main"]);
}
