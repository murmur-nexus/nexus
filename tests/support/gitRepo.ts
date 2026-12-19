// A scratch git repository for workspace tests: `<parent>/proj` with two commits
// on `main`, and an environment that keeps the user's own git config out.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface TestRepo {
  /** Real path of the temporary directory holding the checkout, `home` and `gitconfig`. */
  parent: string;
  /** `<parent>/proj`, the checkout. */
  dir: string;
  env: NodeJS.ProcessEnv;
  /** Runs git with `env` in `cwd` (default `dir`); returns trimmed stdout. */
  git(args: string[], cwd?: string): string;
}

export function makeRepo(name: string): TestRepo {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `nexus-${name}-test-`)));
  const dir = path.join(parent, "proj");
  const home = path.join(parent, "home");
  const gitconfig = path.join(parent, "gitconfig");
  fs.mkdirSync(home);
  fs.writeFileSync(gitconfig, "");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
  };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[name];
  const git = (args: string[], cwd: string = dir): string =>
    execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  git(["init", "-q", "-b", "main", dir], parent);
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(["add", "a.txt"]);
  git(["commit", "-q", "-m", "a"]);
  fs.writeFileSync(path.join(dir, "b.txt"), "b\n");
  git(["add", "b.txt"]);
  git(["commit", "-q", "-m", "b"]);
  return { parent, dir, env, git };
}

/** Commits `sub` as a submodule of `r` at `sm`. */
export function addSubmodule(r: TestRepo, sub: TestRepo): void {
  r.git(["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub.dir, "sm"]);
  r.git(["commit", "-q", "-m", "sm"]);
}
