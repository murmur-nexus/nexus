// The boards, repositories and stand-ins of the preset-runtime-rust-sdlc tests that run its scripts. The package is installed
// once; every test works on its own copy of that board, with a bare repository on this disk as origin, a `mur` that answers
// `doctor --json --programs` and a `nexus` that records its arguments. Importing this file registers the hooks that install and remove.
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

export const PACKAGE = path.resolve(import.meta.dirname, "..", "..", "presets", "transit", "preset-runtime-rust-sdlc");
export const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-rsdlc-board-test-")));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const HOME = path.join(TMP, "home");
fs.mkdirSync(HOME);
fs.writeFileSync(path.join(HOME, "gitconfig"), "");
export const CO_AUTHOR = "Co-authored-by: Nexus by Murmur <332479982+nexus-by-murmur@users.noreply.github.com>";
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
for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_AUTHOR_DATE", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "GITHUB_TOKEN", "GH_TOKEN", "RSDLC_BOARD", "RSDLC_TRUNK", "RSDLC_CACHE"]) delete ENV[k];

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

/** The installed board, as `nexus transit preset install` writes it. */
export const INSTALLED = path.join(TMP, "installed");

async function installBoards(projects: [project: string, sets: Record<string, string>][]): Promise<void> {
  const rustup = path.join(TMP, "rustup");
  const cargo = path.join(TMP, "cargo");
  fs.mkdirSync(path.join(rustup, "toolchains"), { recursive: true });
  fs.mkdirSync(cargo, { recursive: true });
  const stub = installMurStub({ murVersion: "99.0.0" });   // answers the install's readiness check; a world has a mur of its own
  for (const [project, more] of projects) {
    fs.mkdirSync(project);
    execFileSync("git", ["init", "-q", "-b", "main", project]);
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let said = "";
    stdout.on("data", (c) => (said += c));
    stderr.on("data", (c) => (said += c));
    const sets = { trunk: "main", rustup_home: rustup, cargo_home: cargo, vendor_dir: path.join(TMP, "cache", "vendor"), verify_dir: path.join(TMP, "cache", "verify"), ...more };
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
let plain = true;
/** Leaves out the board with the default settings, for a file whose worlds all name `extraPrograms`. Call it at the top level. */
export function noDefaultBoard(): void {
  plain = false;
}
// The hook runs after the importing file's top level, so it sees what that file asked for.
before(() => queueInstalls(plain ? [[INSTALLED, {}]] : []));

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

/** Where `mur doctor --programs` departs from what the manifest's shell.allow says. */
export interface Doctor {
  refuses?: Record<string, { cause: string; reason: string; detail?: string }>;
  manifestRefused?: string | null;
  /** Printed instead of an answer. */
  prints?: string | null;
}

/** A `mur` that answers `doctor --json --programs <names>` for the murmur.yaml it runs beside, as capsule-tool-calls 0.1.0 does. */
const MUR = `const fs = require("node:fs");
const argv = process.argv.slice(2);
fs.appendFileSync(DIR + "/mur.log", JSON.stringify(argv) + "\\n");
if (argv[0] !== "doctor" || argv[1] !== "--json" || argv[2] !== "--programs" || argv.length !== 4) {
  console.error("error[E-CLI-001]: the stand-in does not know: mur " + argv.join(" "));
  process.exit(1);
}
const D = fs.existsSync(DIR + "/doctor.json") ? JSON.parse(fs.readFileSync(DIR + "/doctor.json", "utf8")) : {};
if (typeof D.prints === "string") { process.stdout.write(D.prints); process.exit(0); }
const allow = require(YAML_PATH).parse(fs.readFileSync("murmur.yaml", "utf8")).capabilities.shell.allow.map(String);
// What it starts for these; every other program is asked for its --version.
const PROBES = { python3: ["python3", "-c", "pass"], node: ["node", "-e", "0"], cargo: ["cargo", "build", "--offline", "--quiet", "--manifest-path", "hello/Cargo.toml", "--target-dir", "hello/target"] };
const probed = argv[3].split(",").map((program) => {
  const listed = allow.includes(program);
  const why = !listed ? { cause: "not-in-shell-allow", reason: program + " is not in capabilities.shell.allow" } : (D.refuses || {})[program];
  return Object.assign({ program, status: why ? "refused" : "runs", in_shell_allow: listed, probe: PROBES[program] || [program, "--version"], cause: null, reason: null, grant: null, detail: null }, why);
});
const refused = typeof D.manifestRefused === "string";
const findings = [{ severity: "warning", code: "W-SEC-024", message: "a warning", fix: null }].concat(refused ? [{ severity: "error", code: "E-CAP-023", message: D.manifestRefused, fix: null }] : []);
console.log(JSON.stringify({ verdict: refused ? "refused" : "ready", exit_code: refused ? 1 : 0, errors: refused ? 1 : 0, findings, programs: refused ? null : { probed } }));
`;

const jsonLines = (file: string): string[][] => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

export interface World {
  dir: string;
  project: string;
  board: string;
  /** The card's clone, one commit ahead of origin's main. */
  clone: string;
  /** The bare repository that is origin, of the project and of the clone. */
  origin: string;
  /** First on PATH: a test puts its stand-ins here. */
  bin: string;
  env: NodeJS.ProcessEnv;
  /** The commit a branch of origin is on. */
  tip(branch: string): string;
  /** Changes what the stand-in `mur doctor` answers. */
  doctor(change: Doctor): void;
  /** The arguments of every call of `mur`. */
  murRuns(): string[][];
  head(): string;
  /** What the board wrote on the card and the moves it asked Nexus for. */
  notes(): string[];
  moves(): string[];
  seal(name: string): string;
  /** Nothing ran from the title. */
  clean(): void;
}

/** The repositories every world starts from, made once: origin, the project and the card's clone, one commit ahead. */
let template: string | undefined;
function repositories(): string {
  if (template) return template;
  const dir = path.join(TMP, "template");
  const seed = path.join(dir, "seed");
  fs.mkdirSync(seed, { recursive: true });
  git(seed, ["init", "-q", "-b", "main"]);
  commit(seed, "README.md", "tally\n");
  commit(seed, "src/shared.txt", "one\n");
  const origin = path.join(dir, "origin.git");
  git(dir, ["clone", "-q", "--bare", seed, origin]);
  git(dir, ["clone", "-q", `file://${origin}`, path.join(dir, "proj")]);
  const clone = path.join(dir, "proj-clones", "c1");
  fs.mkdirSync(path.dirname(clone));
  git(dir, ["clone", "-q", "--depth", "1", `file://${origin}`, clone]);
  git(clone, ["checkout", "-q", "-b", "transit/c1"]);
  fs.appendFileSync(path.join(clone, ".git", "info", "exclude"), ".transit/\n");
  commit(clone, "src/mine.txt", "mine\n");
  return (template = dir);
}

/** An origin holding main, a project on it with the board installed, and the card's clone one commit ahead. */
export function world(name: string, opts: { extraPrograms?: string; card?: string } = {}): World {
  const card = opts.card ?? "c1";
  const dir = path.join(TMP, name);
  fs.cpSync(repositories(), dir, { recursive: true });
  const origin = path.join(dir, "origin.git");
  const bin = path.join(dir, "bin");
  const project = path.join(dir, "proj");
  const board = path.join(project, ".nexus", "transit");
  const installed = opts.extraPrograms === undefined ? INSTALLED : programBoards.get(opts.extraPrograms);
  assert.ok(installed, `no board was installed with extra_programs=${opts.extraPrograms}`);
  fs.cpSync(path.join(installed, ".nexus", "transit"), board, { recursive: true });
  // The proofs themselves are not under test here: these scripts pass, and say that they ran.
  for (const s of ["gate.sh", "regress.sh"]) write(path.join(board, "scripts", s), `#!/bin/bash\necho ${s} >> "${dir}/proofs.log"\nexit 0\n`);
  write(path.join(project, ".nexus", "transit-run", "seals", `${card}.manifest`), "");

  const clone = path.join(dir, "proj-clones", card);
  if (card !== "c1") {
    fs.renameSync(path.join(dir, "proj-clones", "c1"), clone);
    git(clone, ["branch", "-m", `transit/${card}`]);
  }
  for (const repo of [project, clone]) git(repo, ["remote", "set-url", "origin", `file://${origin}`]);
  const preset = parseYaml(fs.readFileSync(path.join(board, "preset.yaml"), "utf8")) as { board_files: { from: string; to: string }[] };
  for (const f of preset.board_files) write(path.join(clone, f.to), fs.readFileSync(path.join(board, f.from), "utf8"));

  const yaml = path.resolve(import.meta.dirname, "..", "..", "node_modules", "yaml");
  write(path.join(bin, "mur.cjs"), `const DIR = ${JSON.stringify(dir)}, YAML_PATH = ${JSON.stringify(yaml)};\n${MUR}`);
  write(path.join(bin, "mur"), `#!/bin/sh\nexec "${process.execPath}" "${bin}/mur.cjs" "$@"\n`, 0o755);
  // The stand-in nexus records its arguments, one JSON array a line, and answers an empty board.
  write(
    path.join(bin, "nexus"),
    `#!/bin/bash\njq -nc '$ARGS.positional' --args -- "$@" >> "${dir}/nexus.log"\ncase "$2" in deliverables) echo '{"deliverables":[]}' ;; ls) echo '[]' ;; esac\nexit 0\n`,
    0o755,
  );
  const env: NodeJS.ProcessEnv = {
    ...ENV,
    PATH: `${bin}:${process.env.PATH}`,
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
  const nexus = (): string[][] => jsonLines(path.join(dir, "nexus.log"));
  let doctor: Doctor = {};
  return {
    dir,
    project,
    board,
    clone,
    origin,
    bin,
    env,
    tip: (branch) => git(origin, ["rev-parse", branch]),
    doctor: (change) => write(path.join(dir, "doctor.json"), JSON.stringify((doctor = { ...doctor, ...change }))),
    murRuns: () => jsonLines(path.join(dir, "mur.log")),
    head: () => git(clone, ["rev-parse", "HEAD"]),
    notes: () => nexus().filter((a) => a[1] === "log").map((a) => a[3]),
    moves: () => nexus().filter((a) => a[1] === "mv").map((a) => a.slice(2, 4).join(" ")),
    seal: (f) => path.join(project, ".nexus", "transit-run", "seals", f),
    clean() {
      for (const where of [clone, project, dir]) assert.equal(fs.existsSync(path.join(where, "ran-by-title")), false, "the title ran as a command");
    },
  };
}

/** Moves origin's main by one commit to `file`. */
export function moveTrunk(w: World, file: string): string {
  const other = path.join(w.dir, `other-${path.basename(file)}-${fs.readdirSync(w.dir).length}`);
  git(w.dir, ["clone", "-q", `file://${w.origin}`, other]);
  commit(other, file, `trunk ${file}\n`);
  git(other, ["push", "-q", "origin", "main"]);
  return git(other, ["rev-parse", "HEAD"]);
}

/**
 * Puts the card's branch on origin's main with a `--no-ff` merge, and leaves the branch on origin, as `push: stage` and Ship's
 * merge queue do between them. The queue itself runs in transitPresets.rustSdlc.landCheck.test.ts.
 */
export function land(w: World, clone = w.clone): void {
  git(clone, ["push", "-q", "origin", "HEAD"]);
  const other = fs.mkdtempSync(path.join(w.dir, "land-"));
  git(w.dir, ["clone", "-q", `file://${w.origin}`, other]);
  git(other, ["merge", "-q", "--no-ff", "-m", "Merge card", `origin/${git(clone, ["rev-parse", "--abbrev-ref", "HEAD"])}`]);
  git(other, ["push", "-q", "origin", "main"]);
}

/** Puts `dir` as the verify folder in the board's and the clone's machine.conf. Guard refuses one under /tmp, where a world is. */
export function setVerifyDir(w: World, dir: string, clone = w.clone): void {
  for (const conf of [path.join(w.board, "scripts", "machine.conf"), path.join(clone, ".transit", "machine.conf")]) {
    fs.writeFileSync(conf, fs.readFileSync(conf, "utf8").replace(/^RSDLC_VERIFY_DIR=.*$/m, `RSDLC_VERIFY_DIR="${dir}"`));
  }
}
