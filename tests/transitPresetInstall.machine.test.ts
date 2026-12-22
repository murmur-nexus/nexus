// 3ff5c639: a `type: path` parameter's value is a machine value and never reaches a tracked
// file. Two scratch homes stand for two machines. The preset file stays tracked with the
// machine placeholder left; the manifest and the script that hold one are machine files,
// written rendered and listed in .git/info/exclude; `.preset-install.json` holds what is
// the same everywhere and `.preset-install.local.json` the rest. A fresh clone installs
// with a clean `git status`; an old-layout board moves over with a `git rm --cached` line.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { runTransitCli } from "../src/transit/cli.js";
import { loadPreset } from "../src/transit/preset/index.js";
import { INSTALL_RECORD, MACHINE_INSTALL_RECORD, readInstallRecord } from "../src/transit/presetPackage/index.js";
import { installMurStub } from "./support/murStub.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-machine-test-")));
const ORIGINAL_HOME = process.env.HOME;
const HOME_A = path.join(TMP, "homeA");
const HOME_B = path.join(TMP, "homeB");
fs.mkdirSync(HOME_A);
fs.mkdirSync(HOME_B);
process.env.HOME = HOME_A;
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  process.env.HOME = ORIGINAL_HOME;
});

let counter = 0;
function freshDir(name: string): string {
  const dir = path.join(TMP, `${name}-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const PRESET = `version: 2
name: "Machine demo"
stages:
  - name: Backlog
    executor: null
    advance_on: manual
  - name: Work
    workspace_provider: { type: tmpdir, config: { root: "{{ param.cache_dir }}/work" } }
    executor:
      type: roster
      roster: { path: rosters/agent }
      template: templates/briefing.md
    advance_on: executor_success
  - name: Done
    executor: null
    advance_on: manual
`;

const PACKAGE_FILES: Record<string, string> = {
  "package.yaml": `format: 1
name: mdemo
version: "0.1.0"
parameters:
  - name: cache_dir
    type: path
    question: "Where is the cache?"
    default: ~/.cache/mdemo
    create: true
  - name: repo
    type: text
    question: "Which repository?"
    default: o/n
requires: { mur: ">=0.18.0" }
`,
  "preset.yaml": PRESET,
  "rosters/agent/roster.yaml": "roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsules/agent\n    entry: true\n",
  "capsules/agent/murmur.yaml": `name: agent
version: "0.1.0"
runtime: capsule
artifacts:
  - name: murmur/tool-github
    runtime: tool
    version: "0.6.0"
    config:
      repo: "{{ param.repo }}"
      data: "{{ param.cache_dir }}"
`,
  "capsules/agent/murmur.lock": "lock_version: 3\nartifacts: []\n",
  "templates/briefing.md": "# Briefing\n\n{{ card }}\n\nRepository: {{ param.repo }}\n",
  "scripts/dirs.sh": 'CACHE="{{ param.cache_dir }}"\n',
  "scripts/board.sh": "#!/bin/sh\n. scripts/dirs.sh\n",
};

const PKG = (() => {
  const dir = freshDir("pkg");
  for (const [rel, text] of Object.entries(PACKAGE_FILES)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
})();

const MACHINE_FILES = ["capsules/agent/murmur.yaml", "scripts/dirs.sh"];
const TRACKED_FILES = ["capsules/agent/murmur.lock", "preset.yaml", "rosters/agent/roster.yaml", "scripts/board.sh", "templates/briefing.md"];

interface Ran {
  code: number;
  out: string;
  err: string;
}

/** `nexus transit <argv>` with `$HOME` set to `home` for the run. */
async function cli(argv: string[], home: string): Promise<Ran> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const before = process.env.HOME;
  process.env.HOME = home;
  try {
    const code = await runTransitCli(argv, {
      cwd: TMP,
      stdout,
      stderr,
      interactive: false,
      hostName: "test-host",
      presetInstall: { env: {}, home, run: async () => ({ exit: 0, stdout: "", stderr: "" }) },
    });
    return { code, out, err };
  } finally {
    process.env.HOME = before;
  }
}

function install(project: string, home: string, extra: string[] = []): Promise<Ran> {
  return cli(["preset", "install", PKG, "--project", project, "--yes", ...extra], home);
}

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function gitProject(name: string): string {
  const dir = freshDir(name);
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  return dir;
}

function transit(project: string, ...rel: string[]): string {
  return path.join(project, ".nexus", "transit", ...rel);
}

function readJson(file: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function excludeFile(project: string): string {
  return path.join(project, ".git", "info", "exclude");
}

function section(out: string, heading: string): string[] {
  const lines = out.split("\n");
  const start = lines.indexOf(heading);
  if (start < 0) return [];
  const body: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (!l.startsWith("  ")) break;
    body.push(l);
  }
  return body;
}

const EXCLUDED = [
  "/.nexus/transit/.preset-install.local.json",
  "/.nexus/transit/capsules/agent/murmur.yaml",
  "/.nexus/transit/scripts/dirs.sh",
  "/.nexus/transit/capsules/agent/murmur.yaml.new",
  "/.nexus/transit/scripts/dirs.sh.new",
  "/.nexus/transit/**/.murmur/",
  "/.nexus/transit/**/murmur.nexus-launch.yaml",
  "/.nexus/transit/**/murmur.nexus-chat.yaml",
  "/.nexus/transit/**/*.nexus-model-*.yaml",
  "/.nexus/transit/learned-limits.json",
];

test("the split: the preset keeps the machine placeholder, the machine files are rendered, both records, the exclude lines once", async () => {
  const project = gitProject("split");
  const r = await install(project, HOME_A);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  const cache = path.join(HOME_A, ".cache", "mdemo");

  // The tracked preset holds the placeholder; it loads with this machine's value.
  assert.equal(fs.readFileSync(transit(project, "preset.yaml"), "utf8"), PRESET);
  const { preset } = await loadPreset(transit(project, "preset.yaml"));
  assert.equal(preset.stages.find((s) => s.name === "Work")!.workspaceProvider?.config.root, `${cache}/work`);
  assert.equal(fs.readFileSync(transit(project, "scripts", "dirs.sh"), "utf8"), `CACHE="${cache}"\n`);
  assert.match(fs.readFileSync(transit(project, "capsules", "agent", "murmur.yaml"), "utf8"), new RegExp(`data: "${cache}"`));

  // The records.
  const tracked = readJson(transit(project, INSTALL_RECORD));
  assert.deepEqual(Object.keys(tracked), ["presetInstall", "package", "preset", "values", "credentials", "files", "machineParameters", "machineFiles"]);
  assert.deepEqual(tracked.values, { repo: "o/n" });
  assert.deepEqual(Object.keys(tracked.files).sort(), TRACKED_FILES);
  assert.deepEqual(tracked.machineParameters, ["cache_dir"]);
  assert.deepEqual(tracked.machineFiles, MACHINE_FILES);
  assert.ok(!JSON.stringify(tracked).includes(HOME_A), "the tracked record holds no path of this machine");
  const local = readJson(transit(project, MACHINE_INSTALL_RECORD));
  assert.deepEqual(Object.keys(local), ["presetInstallLocal", "package", "source", "home", "values", "files"]);
  assert.equal(local.source, PKG);
  assert.equal(local.home, HOME_A);
  assert.deepEqual(local.values, { cache_dir: cache });
  assert.deepEqual(Object.keys(local.files).sort(), MACHINE_FILES);

  // Output: the parameter row marks the machine value; the git section names each exclude line.
  assert.match(r.out, /^ {2}cache_dir +\S+ +default · this machine$/m);
  assert.match(r.out, /^ {2}repo +o\/n +default$/m);
  assert.deepEqual(section(r.out, "git"), EXCLUDED.map((l) => `  excluded  ${l}`));
  assert.equal(fs.readFileSync(excludeFile(project), "utf8").split("\n").filter((l) => EXCLUDED.includes(l)).length, EXCLUDED.length);

  // git sees only tracked files; nothing tracked holds this machine's home.
  const untracked = git(project, "status", "--porcelain", "--untracked-files=all").split("\n").filter((l) => l !== "").map((l) => l.slice(3)).sort();
  assert.deepEqual(untracked, [".nexus/transit/.preset-install.json", ...TRACKED_FILES.map((f) => `.nexus/transit/${f}`)].sort());
  git(project, "add", ".nexus/transit");
  git(project, "commit", "-q", "-m", "board");
  assert.throws(() => git(project, "grep", "-n", "-e", HOME_A, "HEAD", "--", ".nexus/transit"), "no committed file holds this machine's home");

  // A second install adds no line and changes no file.
  const before = fs.readFileSync(excludeFile(project));
  const again = await install(project, HOME_A);
  assert.equal(again.code, 0, `${again.out}\n${again.err}`);
  assert.deepEqual(fs.readFileSync(excludeFile(project)), before);
  assert.deepEqual(section(again.out, "git"), [`  nothing to exclude: ${excludeFile(project)} already holds every line`]);
  assert.match(again.out, /^ {2}cache_dir +\S+ +recorded · this machine$/m);
  assert.equal(git(project, "status", "--porcelain"), "");
  const outcome = section(again.out, "files");
  for (const rel of [...TRACKED_FILES, ...MACHINE_FILES]) assert.ok(outcome.includes(`  unchanged ${rel}`), `${rel}\n${again.out}`);
});

test("a fresh clone on another machine: install leaves git status clean, verify matches, the manifest names this machine's folder", async () => {
  const a = gitProject("origin");
  assert.equal((await install(a, HOME_A)).code, 0);
  git(a, "add", ".nexus/transit");
  git(a, "commit", "-q", "-m", "board");
  const b = path.join(freshDir("clone"), "proj");
  execFileSync("git", ["clone", "-q", a, b]);

  // Before install: verify names the missing machine files and the install; loading refuses with the missing value.
  const early = await cli(["preset", "verify", "--project", b, "--json"], HOME_B);
  assert.equal(early.code, 1, early.out);
  const earlyDoc = JSON.parse(early.out);
  assert.deepEqual(earlyDoc.files.missing, MACHINE_FILES);
  assert.deepEqual(earlyDoc.machine, { recorded: false, parameters: ["cache_dir"], files: MACHINE_FILES });
  assert.equal(earlyDoc.installed.source, "", "the tracked record names no source");
  const earlyText = await cli(["preset", "verify", "--project", b], HOME_B);
  assert.match(earlyText.out, new RegExp(`this machine has no \\.preset-install\\.local\\.json, so its machine files are not installed here: run nexus transit preset install mdemo --project ${b}`));
  const doctor = await cli(["doctor", "--project", b], HOME_B);
  assert.notEqual(doctor.code, 0);
  assert.match(doctor.err, /this machine has no value for cache_dir; run nexus transit preset install mdemo --project /);

  const r = await install(b, HOME_B);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.match(r.out, /\(reinstall\)/, "a tracked record makes it a reinstall");
  assert.match(r.out, /^ {2}repo +o\/n +recorded$/m, "the project value comes from the tracked record");
  assert.match(r.out, /^ {2}cache_dir +\S+ +default · this machine$/m, "the machine value resolves for this machine");
  assert.equal(git(b, "status", "--porcelain"), "");
  const cacheB = path.join(HOME_B, ".cache", "mdemo");
  assert.match(fs.readFileSync(transit(b, "capsules", "agent", "murmur.yaml"), "utf8"), new RegExp(`data: "${cacheB}"`));
  for (const rel of [...MACHINE_FILES, MACHINE_INSTALL_RECORD]) assert.ok(!fs.readFileSync(transit(b, rel), "utf8").includes(HOME_A), rel);
  const verified = await cli(["preset", "verify", "--project", b, "--json"], HOME_B);
  assert.equal(verified.code, 0, verified.out);
  assert.deepEqual(JSON.parse(verified.out).machine, { recorded: true, parameters: ["cache_dir"], files: MACHINE_FILES });
  assert.equal(JSON.parse(verified.out).installed.source, PKG);

  // Tracked bytes are the same on both machines, records included, and the same as a separate first install under B.
  const other = gitProject("independent");
  assert.equal((await install(other, HOME_B)).code, 0);
  for (const rel of [INSTALL_RECORD, ...TRACKED_FILES]) {
    assert.deepEqual(fs.readFileSync(transit(b, rel)), fs.readFileSync(transit(a, rel)), rel);
    assert.deepEqual(fs.readFileSync(transit(other, rel)), fs.readFileSync(transit(a, rel)), rel);
  }
});

test("a project that is not a git repository installs and says nothing was excluded", async () => {
  const project = freshDir("plain");
  const r = await install(project, HOME_A);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.deepEqual(section(r.out, "git"), [
    `  not a git repository: ${project}; nothing excluded (keep .nexus/transit/.preset-install.local.json and the machine files out of version control yourself)`,
  ]);
  assert.ok(fs.existsSync(transit(project, MACHINE_INSTALL_RECORD)));
});

test("an exclude file reached through a symlink, or a git that fails, is one warning line and the install succeeds", async () => {
  const project = gitProject("symlinked");
  const real = path.join(freshDir("elsewhere"), "exclude");
  fs.writeFileSync(real, "# mine\n");
  fs.rmSync(excludeFile(project), { force: true });
  fs.symlinkSync(real, excludeFile(project));
  const r = await install(project, HOME_A);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.deepEqual(section(r.out, "git"), [`  warning: ${excludeFile(project)} is a symlink; nexus writes no exclude line through one; nothing excluded`]);
  assert.equal(fs.readFileSync(real, "utf8"), "# mine\n", "nothing written through the symlink");

  // A git that fails for another reason than "not a repository".
  const failingProject = gitProject("failing");
  const bin = freshDir("bin");
  fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\necho 'fatal: something broke' >&2\nexit 128\n", { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
  try {
    const failing = await install(failingProject, HOME_A);
    assert.equal(failing.code, 0, `${failing.out}\n${failing.err}`);
    assert.deepEqual(section(failing.out, "git"), ["  warning: git rev-parse --show-prefix failed: fatal: something broke; nothing excluded"]);
  } finally {
    process.env.PATH = savedPath;
  }
});

test("a project below the repository root gets exclude lines with its prefix", async () => {
  const repo = gitProject("outer");
  const project = path.join(repo, "sub", "proj");
  fs.mkdirSync(project, { recursive: true });
  const r = await install(project, HOME_A);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.ok(section(r.out, "git").includes("  excluded  /sub/proj/.nexus/transit/scripts/dirs.sh"), r.out);
  const status = git(repo, "status", "--porcelain", "--untracked-files=all");
  assert.doesNotMatch(status, /dirs\.sh|murmur\.yaml|local\.json/);
});

/** Rewrites an installed board into the layout main wrote: one record with the source, every value and every hash, the preset fully rendered, no machine record. */
function toOldLayout(project: string, home: string): void {
  const tracked = readJson(transit(project, INSTALL_RECORD));
  const local = readJson(transit(project, MACHINE_INSTALL_RECORD));
  const fullPreset = PRESET.replace("{{ param.cache_dir }}", String(local.values.cache_dir));
  fs.writeFileSync(transit(project, "preset.yaml"), fullPreset);
  const hash = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
  const old = {
    presetInstall: 1,
    package: tracked.package,
    source: local.source,
    preset: tracked.preset,
    home,
    values: { cache_dir: local.values.cache_dir, repo: tracked.values.repo },
    credentials: {},
    files: { ...tracked.files, ...local.files, "preset.yaml": hash(fullPreset) },
  };
  fs.writeFileSync(transit(project, INSTALL_RECORD), `${JSON.stringify(old)}\n`);
  fs.rmSync(transit(project, MACHINE_INSTALL_RECORD));
}

test("an old-layout board: values kept as recorded, files refreshed, both records rewritten, the git rm --cached line printed", async () => {
  const project = gitProject("old");
  assert.equal((await install(project, HOME_A, ["--set", "repo=a/b"])).code, 0);
  toOldLayout(project, HOME_A);
  fs.writeFileSync(excludeFile(project), "");
  git(project, "add", "-f", ".nexus/transit");
  git(project, "commit", "-q", "-m", "old layout");
  const cache = path.join(HOME_A, ".cache", "mdemo");
  assert.equal(readInstallRecord(transit(project))!.legacy, true);
  // An old-layout record verifies as before: every file as recorded.
  const before = await cli(["preset", "verify", "--project", project], HOME_A);
  assert.equal(before.code, 0, before.out);
  assert.match(before.out, new RegExp(`installed from mdemo 0\\.1\\.0 \\(${PKG}\\)`));

  const r = await install(project, HOME_A);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.match(r.out, /^ {2}cache_dir +\S+ +recorded · this machine$/m);
  assert.match(r.out, /^ {2}repo +a\/b +recorded$/m);
  assert.ok(section(r.out, "files").includes("  refreshed preset.yaml"), r.out);
  assert.equal(fs.readFileSync(transit(project, "preset.yaml"), "utf8"), PRESET);
  const gitSection = section(r.out, "git");
  for (const rel of MACHINE_FILES) assert.ok(gitSection.includes(`  tracked   .nexus/transit/${rel} (git tracks this machine file; see left to do)`), gitSection.join("\n"));
  const rm = `git -C ${project} rm --cached -- .nexus/transit/capsules/agent/murmur.yaml .nexus/transit/scripts/dirs.sh`;
  const todo = section(r.out, "left to do");
  assert.equal(todo[0], `  - ${rm}`);
  assert.equal(todo[1], `  - then commit; each other clone runs nexus transit preset install mdemo --project <dir> after pulling`);
  const tracked = readJson(transit(project, INSTALL_RECORD));
  assert.equal(Object.hasOwn(tracked, "source"), false);
  assert.deepEqual(tracked.values, { repo: "a/b" });
  assert.deepEqual(readJson(transit(project, MACHINE_INSTALL_RECORD)).values, { cache_dir: cache });

  // Running the printed line and committing leaves no home path in the tree, and a clean status.
  execFileSync("sh", ["-c", rm], { stdio: "ignore" });
  git(project, "add", ".nexus/transit");
  git(project, "commit", "-q", "-m", "machine files leave git");
  assert.throws(() => git(project, "grep", "-n", "-e", HOME_A, "HEAD", "--", ".nexus/transit"), "no committed file holds this machine's home");
  assert.equal(git(project, "status", "--porcelain"), "");
  const after = await install(project, HOME_A);
  assert.deepEqual(section(after.out, "left to do").filter((l) => l.includes("rm --cached")), []);
});

test("a hand edit of a machine file, of the preset or of a tracked file is changed in verify and kept by a later install", async () => {
  const project = gitProject("edits");
  assert.equal((await install(project, HOME_A)).code, 0);
  for (const rel of ["capsules/agent/murmur.yaml", "scripts/dirs.sh", "preset.yaml"]) fs.appendFileSync(transit(project, rel), "# edited\n");
  const v = await cli(["preset", "verify", "--project", project, "--json"], HOME_A);
  assert.equal(v.code, 1);
  assert.deepEqual(JSON.parse(v.out).files.changed, ["capsules/agent/murmur.yaml", "preset.yaml", "scripts/dirs.sh"]);
  const r = await install(project, HOME_A);
  for (const rel of ["capsules/agent/murmur.yaml", "scripts/dirs.sh", "preset.yaml"]) {
    assert.ok(section(r.out, "files").some((l) => l.startsWith(`  kept      ${rel} (changed since the last install)`)), r.out);
    assert.ok(fs.existsSync(transit(project, `${rel}.new`)));
  }
  // The fresh copy beside a machine file is extra, for the person to compare and remove.
  assert.ok(JSON.parse((await cli(["preset", "verify", "--project", project, "--json"], HOME_A)).out).files.extra.includes("scripts/dirs.sh.new"));
});

// With #291's conditional_files: a machine file the new values leave out is removed when it is as
// the last install wrote it (its hash is in .preset-install.local.json), left when edited, and
// dropped from machineFiles and from the local record either way.
const SWITCH_FILES: Record<string, string> = {
  "package.yaml": `format: 1
name: sdemo
version: "0.1.0"
parameters:
  - name: cache_dir
    type: path
    question: "Where is the cache?"
    default: ~/.cache/sdemo
    create: true
  - name: transport
    type: text
    pattern: '^(a|b)$'
    question: "Which set?"
    default: a
conditional_files:
  - path: capsules/a/
    when: { transport: a }
  - path: capsules/b/
    when: { transport: b }
requires: { mur: ">=0.18.0" }
`,
  "preset.yaml": PRESET,
  "rosters/agent/roster.yaml": "roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsules/{{ param.transport }}/agent\n    entry: true\n",
  "templates/briefing.md": "# Briefing\n\n{{ card }}\n",
  ...Object.fromEntries(
    ["a", "b"].flatMap((set) =>
      ["agent", "helper"].map((c) => [
        `capsules/${set}/${c}/murmur.yaml`,
        `name: ${c}\nversion: "0.1.0"\nruntime: capsule\nartifacts:\n  - name: murmur/tool-github\n    runtime: tool\n    version: "0.6.0"\n    config:\n      data: "{{ param.cache_dir }}"\n`,
      ]),
    ),
  ),
};

test("a transport switch removes the old set's unchanged machine files, leaves an edited one, and drops both from the records", async () => {
  const pkg = freshDir("switch-pkg");
  for (const [rel, text] of Object.entries(SWITCH_FILES)) {
    fs.mkdirSync(path.dirname(path.join(pkg, rel)), { recursive: true });
    fs.writeFileSync(path.join(pkg, rel), text);
  }
  const project = gitProject("switch");
  const first = await cli(["preset", "install", pkg, "--project", project, "--yes"], HOME_A);
  assert.equal(first.code, 0, `${first.out}\n${first.err}`);
  const setA = ["capsules/a/agent/murmur.yaml", "capsules/a/helper/murmur.yaml"];
  const setB = ["capsules/b/agent/murmur.yaml", "capsules/b/helper/murmur.yaml"];
  assert.deepEqual(readJson(transit(project, INSTALL_RECORD)).machineFiles, setA);
  assert.deepEqual(Object.keys(readJson(transit(project, MACHINE_INSTALL_RECORD)).files).sort(), setA);

  fs.appendFileSync(transit(project, "capsules/a/helper/murmur.yaml"), "# edited\n");
  const r = await cli(["preset", "install", pkg, "--project", project, "--yes", "--set", "transport=b"], HOME_A);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  const files = section(r.out, "files");
  assert.ok(files.includes("  removed   capsules/a/agent/murmur.yaml (placed only when transport is a; deleted: it was as the last install wrote it)"), r.out);
  assert.ok(files.includes("  left      capsules/a/helper/murmur.yaml (placed only when transport is a; changed since the last install, so it stays on disk, no longer recorded)"), r.out);
  assert.equal(fs.existsSync(transit(project, "capsules/a/agent/murmur.yaml")), false);
  assert.equal(fs.existsSync(transit(project, "capsules/a/helper/murmur.yaml")), true);
  assert.deepEqual(readJson(transit(project, INSTALL_RECORD)).machineFiles, setB);
  assert.deepEqual(Object.keys(readJson(transit(project, MACHINE_INSTALL_RECORD)).files).sort(), setB);

  // Exclude lines are only ever added: set a's lines stay in .git/info/exclude after the switch. That is
  // deliberate (a stale line ignores a file that is no longer placed, and the edited one left on disk stays
  // out of git); set b's lines are added beside them.
  const exclude = fs.readFileSync(excludeFile(project), "utf8").split("\n");
  for (const rel of [...setA, ...setB]) assert.ok(exclude.includes(`/.nexus/transit/${rel}`), rel);
  assert.equal(git(project, "status", "--porcelain", "--untracked-files=all").includes("capsules/"), false);
});

// 2267e750: a file git ignores is not carried by git, while its hash in the committed record is.
// After one clone upgrades and another pulls, the second has the new hash and the old file. The
// install also records an ignored file's hash in .preset-install.local.json, and refreshes a file
// that still matches what this machine's last install wrote; a file a person edited is still kept.
const DEMO_PRESET = `version: 2
name: demo
stages:
  - { name: Backlog, executor: null, advance_on: manual }
  - { name: Done, executor: null, advance_on: manual }
`;

/** A package `demo` at `version`, with a CHANGELOG.md and README.md naming it, plus `files`. */
function demoPackage(version: string, files: Record<string, string> = {}, manifestExtra = ""): string {
  const dir = freshDir(`demo-${version}`);
  const all: Record<string, string> = {
    "package.yaml": `format: 1\nname: demo\nversion: "${version}"\n${manifestExtra}`,
    "preset.yaml": DEMO_PRESET,
    "CHANGELOG.md": `changes ${version}\n`,
    "README.md": `readme ${version}\n`,
    ...files,
  };
  for (const [rel, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

async function put(pkg: string, project: string, home: string): Promise<string[]> {
  const r = await cli(["preset", "install", pkg, "--project", project, "--yes"], home);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  return section(r.out, "files");
}

/**
 * Two clones of a project whose .gitignore holds `ignore`: `a` installs `first` and commits, `b`
 * clones and installs it under HOME_B, `a` installs `next` and commits, `b` pulls.
 */
async function pulledUpgrade(name: string, first: string, next: string, ignore = "/.nexus/transit/CHANGELOG.md*\n"): Promise<{ a: string; b: string }> {
  const a = gitProject(`${name}-a`);
  fs.writeFileSync(path.join(a, ".gitignore"), ignore);
  await put(first, a, HOME_A);
  git(a, "add", "-A");
  git(a, "commit", "-q", "-m", "one");
  const b = path.join(freshDir(`${name}-b`), "proj");
  execFileSync("git", ["clone", "-q", a, b]);
  await put(first, b, HOME_B);
  await put(next, a, HOME_A);
  git(a, "add", "-A");
  git(a, "commit", "-q", "-m", "two");
  git(b, "pull", "-q", "--ff-only");
  return { a, b };
}

const LOCAL_KEYS = ["presetInstallLocal", "package", "source", "home", "values", "files"];

test("an ignored changelog is refreshed after a pull, and the committed record keeps its shape", async () => {
  const { a, b } = await pulledUpgrade("ignored", demoPackage("0.1.0"), demoPackage("0.2.0"));
  const local = readJson(transit(b, MACHINE_INSTALL_RECORD));
  assert.deepEqual(Object.keys(local), LOCAL_KEYS);
  assert.deepEqual(Object.keys(local.files), ["CHANGELOG.md"], "the first install on b recorded the ignored file's hash");
  const committed = fs.readFileSync(transit(b, INSTALL_RECORD), "utf8");

  const files = await put(demoPackage("0.2.0"), b, HOME_B);
  assert.ok(files.includes("  refreshed CHANGELOG.md"), files.join("\n"));
  assert.equal(fs.readFileSync(transit(b, "CHANGELOG.md"), "utf8"), "changes 0.2.0\n");
  assert.equal(fs.existsSync(transit(b, "CHANGELOG.md.new")), false);
  assert.equal(git(b, "status", "--porcelain"), "");
  assert.equal(fs.readFileSync(transit(b, INSTALL_RECORD), "utf8"), committed, "the committed record is as a wrote it");
  assert.deepEqual(fs.readFileSync(transit(b, INSTALL_RECORD)), fs.readFileSync(transit(a, INSTALL_RECORD)));
  const after = readJson(transit(b, MACHINE_INSTALL_RECORD));
  assert.deepEqual(Object.keys(after), LOCAL_KEYS);
  assert.deepEqual(after.files, { "CHANGELOG.md": readJson(transit(b, INSTALL_RECORD)).files["CHANGELOG.md"] });

  // verify prints what it printed before: the refreshed file is the same as recorded.
  const v = await cli(["preset", "verify", "--project", b, "--json"], HOME_B);
  assert.equal(v.code, 0, v.out);
});

test("an ignored file a person edited is kept, and stays kept on the next install", async () => {
  const { b } = await pulledUpgrade("ignored-edit", demoPackage("0.1.0"), demoPackage("0.2.0"));
  fs.appendFileSync(transit(b, "CHANGELOG.md"), "mine\n");
  const hashBefore = readJson(transit(b, MACHINE_INSTALL_RECORD)).files["CHANGELOG.md"];
  for (let i = 0; i < 2; i++) {
    const files = await put(demoPackage("0.2.0"), b, HOME_B);
    assert.ok(files.some((l) => l.startsWith("  kept      CHANGELOG.md (changed since the last install)")), files.join("\n"));
    assert.equal(fs.readFileSync(transit(b, "CHANGELOG.md"), "utf8"), "changes 0.1.0\nmine\n");
    assert.equal(fs.readFileSync(transit(b, "CHANGELOG.md.new"), "utf8"), "changes 0.2.0\n");
    assert.equal(readJson(transit(b, MACHINE_INSTALL_RECORD)).files["CHANGELOG.md"], hashBefore, "a kept file keeps its earlier local hash");
  }
});

test("a file git does not ignore, put back to the bytes an earlier install wrote, is kept", async () => {
  const { b } = await pulledUpgrade("not-ignored", demoPackage("0.1.0"), demoPackage("0.2.0"));
  assert.deepEqual(Object.keys(readJson(transit(b, MACHINE_INSTALL_RECORD)).files), ["CHANGELOG.md"]);
  await put(demoPackage("0.2.0"), b, HOME_B);
  fs.writeFileSync(transit(b, "README.md"), "readme 0.1.0\n");
  const files = await put(demoPackage("0.2.0"), b, HOME_B);
  assert.ok(files.some((l) => l.startsWith("  kept      README.md (changed since the last install)")), files.join("\n"));
  assert.equal(fs.readFileSync(transit(b, "README.md"), "utf8"), "readme 0.1.0\n");
});

test("a local record with no hash for an ignored file keeps it; deleting the file lets the next install write it", async () => {
  const { b } = await pulledUpgrade("no-local-hash", demoPackage("0.1.0"), demoPackage("0.2.0"));
  const local = readJson(transit(b, MACHINE_INSTALL_RECORD));
  fs.writeFileSync(transit(b, MACHINE_INSTALL_RECORD), `${JSON.stringify({ ...local, files: {} })}\n`);
  const kept = await put(demoPackage("0.2.0"), b, HOME_B);
  assert.ok(kept.some((l) => l.startsWith("  kept      CHANGELOG.md (changed since the last install)")), kept.join("\n"));
  assert.deepEqual(readJson(transit(b, MACHINE_INSTALL_RECORD)).files, {});

  fs.rmSync(transit(b, "CHANGELOG.md"));
  const wrote = await put(demoPackage("0.2.0"), b, HOME_B);
  assert.ok(wrote.includes("  wrote     CHANGELOG.md"), wrote.join("\n"));
  assert.equal(fs.readFileSync(transit(b, "CHANGELOG.md"), "utf8"), "changes 0.2.0\n");
  const hash = `sha256:${createHash("sha256").update("changes 0.2.0\n").digest("hex")}`;
  assert.deepEqual(readJson(transit(b, MACHINE_INSTALL_RECORD)).files, { "CHANGELOG.md": hash });
});

test("a file that matches an ignore pattern but that git tracks gets no hash in the local record", async () => {
  const project = gitProject("forced");
  fs.writeFileSync(path.join(project, ".gitignore"), "/.nexus/transit/CHANGELOG.md*\n");
  await put(demoPackage("0.1.0"), project, HOME_A);
  assert.deepEqual(Object.keys(readJson(transit(project, MACHINE_INSTALL_RECORD)).files), ["CHANGELOG.md"]);
  git(project, "add", "-A");
  git(project, "add", "-f", ".nexus/transit/CHANGELOG.md");
  git(project, "commit", "-q", "-m", "board");
  const files = await put(demoPackage("0.1.0"), project, HOME_A);
  assert.ok(files.includes("  unchanged CHANGELOG.md"), files.join("\n"));
  assert.deepEqual(readJson(transit(project, MACHINE_INSTALL_RECORD)).files, {});
  assert.equal(git(project, "status", "--porcelain"), "");
});

test("an ignored file conditional_files leaves out after a pull is removed as this machine wrote it, left when edited", async () => {
  const notes = (v: string) => ({ "notes.md": `notes ${v}\n` });
  const leavesOut = `parameters:
  - name: mode
    type: text
    pattern: '^(a|b)$'
    question: "Which mode?"
    default: b
conditional_files:
  - path: notes.md
    when: { mode: a }
`;
  const ignore = "/.nexus/transit/notes.md*\n";
  for (const edited of [false, true]) {
    const { b } = await pulledUpgrade(`left-out-${edited}`, demoPackage("0.1.0", notes("0.1.0")), demoPackage("0.2.0", notes("0.2.0")), ignore);
    if (edited) fs.appendFileSync(transit(b, "notes.md"), "mine\n");
    const files = await put(demoPackage("0.3.0", notes("0.3.0"), leavesOut), b, HOME_B);
    if (edited) {
      assert.ok(files.includes("  left      notes.md (placed only when mode is a; changed since the last install, so it stays on disk, no longer recorded)"), files.join("\n"));
      assert.equal(fs.readFileSync(transit(b, "notes.md"), "utf8"), "notes 0.1.0\nmine\n");
    } else {
      assert.ok(files.includes("  removed   notes.md (placed only when mode is a; deleted: it was as the last install wrote it)"), files.join("\n"));
      assert.equal(fs.existsSync(transit(b, "notes.md")), false);
    }
    assert.deepEqual(readJson(transit(b, MACHINE_INSTALL_RECORD)).files, {});
  }
});
