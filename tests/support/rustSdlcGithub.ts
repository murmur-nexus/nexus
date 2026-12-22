// The boards, repositories and stand-ins of the preset-runtime-rust-sdlc tests that run its scripts with no `gh` and no git login
// for GitHub (transitPresets.rustSdlc.github, .githubChecks, .githubPreflight, .programs, .changelog and .changelogRebase).
// The package is installed once for each value of allow_merge; every test works on its own copy of that board, with a `mur`
// that answers for GitHub (murToolGithub.ts), a `gh` that records calls and fails, and an origin git may not reach.
// Importing this file registers the hooks that install and remove.
import { before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse as parseYaml } from "yaml";

import { runTransitCli } from "../../src/transit/cli.js";
import { installMurStub } from "./murStub.js";
import { installMurToolGithub, type Check, type GithubState, type MurToolGithub } from "./murToolGithub.js";

export const PACKAGE = path.resolve(import.meta.dirname, "..", "..", "presets", "transit", "preset-runtime-rust-sdlc");
export const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-rsdlc-github-test-")));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const HOME = path.join(TMP, "home");
fs.mkdirSync(HOME);
fs.writeFileSync(path.join(HOME, "gitconfig"), "");
export const CO_AUTHOR = "Co-authored-by: Nexus by Murmur <332479982+nexus-by-murmur@users.noreply.github.com>";
export const ORIGIN = "https://github.com/example/tally.git";
/** Quotes, a backslash, a command substitution and a backtick: it must arrive unchanged and run nothing. */
export const TITLE = `Say "it's" \\n $(touch ran-by-title) \`touch ran-by-title\``;

export const ENV: NodeJS.ProcessEnv = {
  ...process.env,
  HOME,
  GIT_CONFIG_GLOBAL: path.join(HOME, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ALLOW_PROTOCOL: "file",
  GIT_AUTHOR_NAME: "A",
  GIT_AUTHOR_EMAIL: "a@x",
  GIT_COMMITTER_NAME: "A",
  GIT_COMMITTER_EMAIL: "a@x",
};
for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_AUTHOR_DATE", "GIT_CONFIG_COUNT", "GITHUB_TOKEN", "GH_TOKEN", "RSDLC_BOARD", "RSDLC_TRUNK"]) delete ENV[k];

export function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = ENV): string {
  return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function write(file: string, text: string, mode = 0o644): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode });
}

export function commit(cwd: string, file: string, text: string, message = `change ${file}`): string {
  write(path.join(cwd, file), text);
  git(cwd, ["add", file]);
  git(cwd, ["commit", "-q", "-m", message]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

/** Installed boards by allow_merge, as `nexus transit preset install` writes them. */
export const boards: Record<"true" | "false", string> = { true: path.join(TMP, "auto"), false: path.join(TMP, "owner") };

async function installBoards(projects: [project: string, sets: Record<string, string>][]): Promise<void> {
  const rustup = path.join(TMP, "rustup");
  const cargo = path.join(TMP, "cargo");
  fs.mkdirSync(path.join(rustup, "toolchains"), { recursive: true });
  fs.mkdirSync(cargo, { recursive: true });
  const stub = installMurStub({ murVersion: "99.0.0" });   // answers the install's readiness check; every test's own mur is murToolGithub's
  for (const [project, more] of projects) {
    fs.mkdirSync(project);
    execFileSync("git", ["init", "-q", "-b", "main", project]);
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let said = "";
    stdout.on("data", (c) => (said += c));
    stderr.on("data", (c) => (said += c));
    const sets = { github_repo: "example/tally", allow_merge: "true", trunk: "main", full_suite: "ci", rustup_home: rustup, cargo_home: cargo, vendor_dir: path.join(TMP, "cache", "vendor"), verify_dir: path.join(TMP, "cache", "verify"), ...more };
    const code = await runTransitCli(["preset", "install", PACKAGE, "--project", project, "--yes", "--no-install", ...Object.entries(sets).flatMap(([k, v]) => ["--set", `${k}=${v}`])], {
      cwd: TMP,
      stdout,
      stderr,
      interactive: false,
      hostName: "test-host",
      presetInstall: { env: {}, home: HOME },
    });
    assert.equal(code, 0, said);
  }
  stub.restore();
}
/** The installs of this file, one after another: hooks run side by side, and each install's stand-in `mur` changes PATH. */
let installs: Promise<void> = Promise.resolve();
const queueInstalls = (projects: [string, Record<string, string>][]): Promise<void> => (installs = installs.then(() => installBoards(projects)));
/** The allow_merge values whose board this file's worlds use; both unless the file calls `installOnly`. */
let wanted: ("true" | "false")[] = ["true", "false"];
/** Installs only the boards of these allow_merge values, which saves a file the install of the other. Call it at the top level. */
export function installOnly(...allow: ("true" | "false")[]): void {
  wanted = allow;
}
// The hook runs after the importing file's top level, so it sees what that file asked for.
before(() => queueInstalls(wanted.map((allow) => [boards[allow], { allow_merge: allow }])));

const programBoards = new Map<string, string>();
/** Before the tests run, installs one more board with each of these `extra_programs`, for `world(name, { extraPrograms })`. */
export function installWithExtraPrograms(...values: string[]): void {
  for (const v of values) programBoards.set(v, path.join(TMP, `programs-${programBoards.size}`));
  before(() => queueInstalls(values.map((v) => [programBoards.get(v)!, { extra_programs: v }])));
}

export interface Ran {
  code: number | null;
  out: string;
  err: string;
}

export function bash(argv: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<Ran> {
  return new Promise((resolve) => {
    execFile("bash", argv, { cwd, env, encoding: "utf8", maxBuffer: 1 << 26 }, (err, out, stderr) => resolve({ code: err ? (typeof err.code === "number" ? err.code : null) : 0, out, err: stderr })).stdin?.end();
  });
}

export interface World {
  dir: string;
  project: string;
  board: string;
  clone: string;
  github: MurToolGithub;
  env: NodeJS.ProcessEnv;
  /** The card's Ship stage, its confirm check and its reverse, run as preset.yaml runs them. */
  ship(env?: NodeJS.ProcessEnv): Promise<Ran>;
  check(env?: NodeJS.ProcessEnv): Promise<Ran>;
  reverse(env?: NodeJS.ProcessEnv): Promise<Ran>;
  /** Runs `body` in the clone with the clone's lib.sh sourced. */
  lib(body: string, env?: NodeJS.ProcessEnv): Promise<Ran>;
  head(): string;
  /** What the board wrote on the card and the moves it asked Nexus for. */
  notes(): string[];
  moves(): string[];
  seal(name: string): string;
  /** Nothing called gh, nothing of a call was left behind, nothing ran from the title. */
  clean(): void;
}

/** The repositories every world starts from, made once: `seed` (GitHub's main), the project and the card's clone, one commit ahead. */
let template: string | undefined;
function repositories(): string {
  if (template) return template;
  const dir = path.join(TMP, "template");
  const seed = path.join(dir, "seed");
  fs.mkdirSync(seed, { recursive: true });
  git(seed, ["init", "-q", "-b", "main"]);
  commit(seed, "README.md", "tally\n");
  commit(seed, "src/shared.txt", "one\n");
  const project = path.join(dir, "proj");
  git(dir, ["clone", "-q", `file://${seed}`, project]);
  git(project, ["remote", "set-url", "origin", ORIGIN]);
  const clone = path.join(dir, "proj-clones", "c1");
  fs.mkdirSync(path.dirname(clone));
  git(dir, ["clone", "-q", "--depth", "1", `file://${seed}`, clone]);
  git(clone, ["remote", "set-url", "origin", ORIGIN]);
  git(clone, ["checkout", "-q", "-b", "transit/c1"]);
  fs.appendFileSync(path.join(clone, ".git", "info", "exclude"), ".transit/\n");
  commit(clone, "src/mine.txt", "mine\n");
  return (template = dir);
}

/** A GitHub holding main, a project on it with the board installed, and the card's clone one commit ahead. */
export function world(name: string, opts: { merge?: "auto" | "owner"; suite?: "ci" | "local"; extraPrograms?: string; card?: string } = {}): World {
  const card = opts.card ?? "c1";
  const dir = path.join(TMP, name);
  fs.cpSync(repositories(), dir, { recursive: true });
  const github = installMurToolGithub(dir, path.join(dir, "seed"));
  const project = path.join(dir, "proj");
  const board = path.join(project, ".nexus", "transit");
  const allow = opts.merge === "owner" ? "false" : "true";
  assert.ok(opts.extraPrograms !== undefined || wanted.includes(allow), `this file installed no board with allow_merge=${allow}`);
  const installed = opts.extraPrograms === undefined ? boards[allow] : programBoards.get(opts.extraPrograms);
  assert.ok(installed, `no board was installed with extra_programs=${opts.extraPrograms}`);
  fs.cpSync(path.join(installed, ".nexus", "transit"), board, { recursive: true });
  if (opts.suite === "local") {
    const conf = path.join(board, "scripts", "board.conf");
    fs.writeFileSync(conf, fs.readFileSync(conf, "utf8").replace('RSDLC_FULL_SUITE="ci"', 'RSDLC_FULL_SUITE="local"'));
  }
  // The proofs themselves are not under test here: these scripts pass, and say that they ran.
  for (const s of ["gate.sh", "regress.sh"]) write(path.join(board, "scripts", s), `#!/bin/bash\necho ${s} >> "${dir}/proofs.log"\nexit 0\n`);
  write(path.join(project, ".nexus", "transit-run", "seals", `${card}.manifest`), "");

  const clone = path.join(dir, "proj-clones", card);
  if (card !== "c1") {
    fs.renameSync(path.join(dir, "proj-clones", "c1"), clone);
    git(clone, ["branch", "-m", `transit/${card}`]);
  }
  const preset = parseYaml(fs.readFileSync(path.join(board, "preset.yaml"), "utf8")) as { board_files: { from: string; to: string }[] };
  for (const f of preset.board_files) write(path.join(clone, f.to), fs.readFileSync(path.join(board, f.from), "utf8"));
  write(path.join(clone, ".transit", "pr-body.md"), "## Why\n\nBecause.\n");

  write(path.join(github.bin, "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${dir}/gh.log"\nexit 1\n`, 0o755);
  // The stand-in nexus records its arguments, one JSON array a line, and answers an empty board.
  write(
    path.join(github.bin, "nexus"),
    `#!/bin/bash\njq -nc '$ARGS.positional' --args -- "$@" >> "${dir}/nexus.log"\ncase "$2" in deliverables) echo '{"deliverables":[]}' ;; ls) echo '[]' ;; esac\nexit 0\n`,
    0o755,
  );
  const env: NodeJS.ProcessEnv = {
    ...ENV,
    PATH: `${github.bin}:${process.env.PATH}`,
    RS_GH_RETRY_WAIT: "0",
    RSDLC_CACHE: path.join(dir, "cache"),
    workspace: clone,
    card_id: card,
    number: "1",
    title: TITLE,
    commit_type: "feat",
    TRANSIT_CO_AUTHOR: CO_AUTHOR,
    TRANSIT_DELIVERABLES: path.join(board, "runs", "deliverables"),
  };
  fs.mkdirSync(path.join(board, "runs"));
  const run = (argv: string[], cwd: string, more: NodeJS.ProcessEnv = {}): Promise<Ran> => bash(argv, cwd, { ...env, ...more });
  const nexus = (): string[][] => {
    const file = path.join(dir, "nexus.log");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  const shipOnBoard = path.join(board, "scripts", "ship.sh");
  return {
    dir,
    project,
    board,
    clone,
    github,
    env,
    ship: (more) => run([path.join(clone, ".transit", "ship.sh")], clone, { RSDLC_BOARD: board, ...more }),
    check: (more) => run([shipOnBoard, "check"], project, more),
    reverse: (more) => run([shipOnBoard, "reverse"], project, more),
    lib: (body, more) => run(["-c", `. "${clone}/.transit/lib.sh"; ${body}`], clone, { RSDLC_BOARD: board, ...more }),
    head: () => git(clone, ["rev-parse", "HEAD"]),
    notes: () => nexus().filter((a) => a[1] === "log").map((a) => a[3]),
    moves: () => nexus().filter((a) => a[1] === "mv").map((a) => a.slice(2, 4).join(" ")),
    seal: (f) => path.join(project, ".nexus", "transit-run", "seals", f),
    clean() {
      assert.equal(fs.existsSync(path.join(dir, "gh.log")), false, "nothing calls gh");
      const folders = path.join(project, ".nexus", "transit-run", "github");
      if (fs.existsSync(folders)) assert.deepEqual(fs.readdirSync(folders), [], "every work folder is removed");
      for (const c of github.calls()) assert.ok(c.workdir.startsWith(`${folders}/`) || c.workdir.startsWith(`${dir}/`), c.workdir);
      for (const c of github.calls()) assert.ok(!c.workdir.startsWith(clone), "no call works in the card's clone");
      for (const where of [clone, project, dir]) assert.equal(fs.existsSync(path.join(where, "ran-by-title")), false, "the title ran as a command");
      for (const f of ["calls.json", "mur.err", "out"]) assert.equal(fs.existsSync(path.join(clone, f)), false);
    },
  };
}

export const checkRun = (name: string, conclusion: string | null): Check => ({ name, kind: "check_run", status: conclusion ? "completed" : "in_progress", conclusion });
export const passed = (s: GithubState): void => void (s.checks = { "*": [checkRun("test", "success")] });

/** Moves GitHub's main by one commit to `file`. */
export function moveTrunk(w: World, file: string): string {
  const other = path.join(w.dir, `other-${path.basename(file)}-${fs.readdirSync(w.dir).length}`);
  git(w.dir, ["clone", "-q", `file://${w.github.remote}`, other]);
  commit(other, file, `trunk ${file}\n`);
  git(other, ["push", "-q", "origin", "main"]);
  return git(other, ["rev-parse", "HEAD"]);
}
