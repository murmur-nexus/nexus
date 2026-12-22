// 1d394d04: `package.yaml` `conditional_files`. A package's files are rendered whole, then
// only those an entry's `when` places under the resolved values are checked, written and
// recorded; switching a choice deletes the install's own unchanged copies; verify on a clone
// of a committed board matches; `preset verify --package` and `nexus transit prove` see the
// selection and the whole package respectively. Packages are built in temporary folders
// and installed with `preset install` (artifact pins faked), as in transitPresetVerify.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { runTransitCli } from "../src/transit/cli.js";
import type { TransitCliIo } from "../src/transit/command.js";
import {
  describeWhen,
  formatPlaceOutcome,
  INSTALL_RECORD,
  installPresetPackage,
  leftOutReferenceProblems,
  listPackageFiles,
  MACHINE_INSTALL_RECORD,
  PackageError,
  packageFileProblems,
  parsePackageText,
  readPackage,
  selectPackageFiles,
  type InstallRecord,
  type NamedReference,
  type NotPlaced,
  type PresetInstallOutcome,
} from "../src/transit/presetPackage/index.js";
import { renderPackageSource } from "../src/transit/prove/source.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { installMurStub } from "./support/murStub.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-conditional-files-test-")));
const ORIGINAL_HOME = process.env.HOME;
process.env.HOME = path.join(TMP, "home");
fs.mkdirSync(process.env.HOME);
const stub = installMurStub({ murVersion: "99.0.0" });
const repos: TestRepo[] = [];
after(() => {
  stub.restore();
  process.env.HOME = ORIGINAL_HOME;
  fs.rmSync(TMP, { recursive: true, force: true });
  for (const r of repos) fs.rmSync(r.parent, { recursive: true, force: true });
});

const LIBRARY = path.join(TMP, "library");
fs.mkdirSync(LIBRARY);

let counter = 0;
function freshDir(name: string): string {
  const dir = path.join(TMP, `${name}-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}

function makePackage(files: Record<string, string>): string {
  const dir = freshDir("pkg");
  writeFiles(dir, files);
  return dir;
}

const PRESET = `version: 2
name: "Demo"
stages:
  - name: Backlog
    executor: null
    advance_on: manual
  - name: Work
    executor:
      type: roster
      roster: { path: rosters/agent }
      template: templates/briefing.md
    advance_on: executor_success
  - name: Done
    executor: null
    advance_on: manual
`;

function manifest(set: string): string {
  return `name: agent-${set}
version: "0.1.0"
runtime: capsule
artifacts:
  - name: murmur/tool-github
    runtime: tool
    version: "0.6.0"
    config:
      repo: "{{ param.repo }}"
`;
}

const CONDITIONAL = `conditional_files:
  - path: proving/
    when: { proving: true }
  - path: capsules/a/
    when: { transport: a }
  - path: capsules/b/
    when: { transport: b }
  - path: extra-b.md
    when: { transport: b, proving: false }
`;

function packageYaml(version = "0.1.0", conditional = CONDITIONAL): string {
  return `format: 1
name: demo
version: "${version}"
parameters:
  - { name: transport, type: text, pattern: '^(a|b)$', question: "Which set?", default: a }
  - { name: proving, type: boolean, question: "Place the kit?", default: false }
  - { name: repo, type: text, question: "Repo?", default: acme/tool }
requires: { mur: ">=0.18.0" }
${conditional}`;
}

function demoFiles(): Record<string, string> {
  return {
    "package.yaml": packageYaml(),
    "preset.yaml": PRESET,
    // The one roster names the manifest set: its member's source follows the transport.
    "rosters/agent/roster.yaml": "roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsules/{{ param.transport }}/agent\n    entry: true\n",
    "templates/briefing.md": "# Briefing\n\n{{ card }}\n\nRepository: {{ param.repo }}\n",
    "templates/other.md": "# Other\n",
    "capsules/a/agent/murmur.yaml": manifest("a"),
    "capsules/a/agent/murmur.lock": "lock_version: 3\nartifacts: []\n",
    "capsules/a/agent/notes.md": "notes a\n",
    "capsules/a/agent/sub/x.md": "x\n",
    "capsules/b/agent/murmur.yaml": manifest("b"),
    "capsules/b/agent/murmur.lock": "lock_version: 3\nartifacts: []\n",
    "proving/cards/one.toml": 'id = "one"\n',
    "proving/fixtures/data.txt": "{{ param.repo }}\n",
    "proving/check.sh": "#!/bin/sh\n",
    "extra-b.md": "only for b\n",
  };
}

const ALWAYS = ["preset.yaml", "rosters/agent/roster.yaml", "templates/briefing.md", "templates/other.md"];
const SET_A = ["capsules/a/agent/murmur.lock", "capsules/a/agent/murmur.yaml", "capsules/a/agent/notes.md", "capsules/a/agent/sub/x.md"];
const SET_B = ["capsules/b/agent/murmur.lock", "capsules/b/agent/murmur.yaml"];
const KIT = ["proving/check.sh", "proving/cards/one.toml", "proving/fixtures/data.txt"];

interface Ran {
  code: number;
  out: string;
  err: string;
}

async function cli(argv: string[], io: Partial<TransitCliIo> = {}): Promise<Ran> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(argv, {
    cwd: TMP,
    stdout,
    stderr,
    interactive: false,
    hostName: "test-host",
    presetLibrary: LIBRARY,
    presetInstall: { run: async () => ({ exit: 0, stdout: "", stderr: "" }) },
    ...io,
  });
  return { code, out, err };
}

function install(pkg: string, project: string, extra: string[] = []): Promise<Ran> {
  return cli(["preset", "install", pkg, "--project", project, "--no-install", ...extra]);
}

function verify(project: string, ...extra: string[]): Promise<Ran> {
  return cli(["preset", "verify", "--project", project, ...extra]);
}

/** `installPresetPackage` itself, for the outcome as data; `inspect` sees the folder the render was loaded from. */
async function installDirect(
  pkg: string,
  project: string,
  sets: Record<string, string> = {},
  inspect?: (dir: string) => void,
): Promise<{ outcome: PresetInstallOutcome; lines: string[] }> {
  const lines: string[] = [];
  const outcome = await installPresetPackage(
    {
      source: pkg,
      projectDir: project,
      cwd: TMP,
      library: LIBRARY,
      sets: new Map(Object.entries(sets)),
      noInstall: true,
      ask: null,
      answers: new PassThrough(),
      run: async () => ({ exit: 0, stdout: "", stderr: "" }),
      hostName: "test-host",
      readiness: false,
      ...(inspect === undefined ? {} : { inspect: (_preset, dir) => inspect(dir) }),
    },
    (l) => lines.push(l),
  );
  return { outcome, lines };
}

function transit(project: string, ...rel: string[]): string {
  return path.join(project, ".nexus", "transit", ...rel);
}

function record(project: string): InstallRecord {
  return JSON.parse(fs.readFileSync(transit(project, INSTALL_RECORD), "utf8")) as InstallRecord;
}

function walk(dir: string, root = dir): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name), root) : [path.relative(root, path.join(dir, e.name)).split(path.sep).join("/")]))
    .sort();
}

function lastLine(out: string): string {
  const lines = out.trimEnd().split("\n");
  return lines[lines.length - 1];
}

/** The `<word> <path>` rows of one section of verify's text output. */
function section(out: string, heading: RegExp): [string, string][] {
  const lines = out.split("\n");
  const start = lines.findIndex((l) => heading.test(l));
  assert.ok(start >= 0, `no section ${heading} in\n${out}`);
  const rows: [string, string][] = [];
  for (const l of lines.slice(start + 1)) {
    const m = /^ {2}(same|changed|missing|extra|differs|not in package) +(\S+)/.exec(l);
    if (m === null) break;
    rows.push([m[1], m[2]]);
  }
  return rows;
}

function rowsOf(rows: [string, string][], word: string): string[] {
  return rows.filter(([w]) => w === word).map(([, p]) => p);
}

// ── 1. Parse ────────────────────────────────────────────────────────────────

const HEAD = `format: 1
name: demo
version: "0.1.0"
parameters:
  - { name: transport, type: text, pattern: '^(a|b)$', question: "Which set?", default: a }
  - { name: proving, type: boolean, question: "Kit?", default: false }
  - { name: cpu, type: integer, min: 50, max: 400, question: "CPU?", default: 100 }
  - { name: mode, type: select, options: [fast, slow], question: "Mode?", default: fast }
  - { name: home_dir, type: path, question: "Where?", default: /tmp }
`;
// HEAD is 9 lines; conditional_files starts on line 10.

function problemsOf(conditional: string): string[] {
  try {
    parsePackageText(HEAD + conditional, "package.yaml", "/pkg");
  } catch (err) {
    assert.ok(err instanceof PackageError, String(err));
    return [...err.problems];
  }
  assert.fail("expected a PackageError");
}

test("parse: the three-entry shape reads into conditionalFiles, path normalized with its trailing / kept, when in order", () => {
  const pkg = parsePackageText(
    HEAD +
      `conditional_files:
  - path: proving/
    when: { proving: true }
  - path: ./capsules//set1/
    when: { transport: a, cpu: 200, mode: slow }
  - path: capsules\\set2
    when: { transport: b }
`,
    "package.yaml",
    "/pkg",
  );
  assert.deepEqual(pkg.conditionalFiles, [
    { path: "proving/", when: { proving: true } },
    { path: "capsules/set1/", when: { transport: "a", cpu: 200, mode: "slow" } },
    { path: "capsules/set2", when: { transport: "b" } },
  ]);
  assert.deepEqual(Object.keys(pkg.conditionalFiles[1].when), ["transport", "cpu", "mode"]);
  assert.deepEqual(parsePackageText(HEAD, "package.yaml", "/pkg").conditionalFiles, []);
  const bare = freshDir("bare");
  fs.writeFileSync(path.join(bare, "preset.yaml"), PRESET);
  assert.deepEqual(readPackage(bare).conditionalFiles, []);
});

test("parse: each refusal is a PackageError line naming conditional_files[i]… and its line", () => {
  const one = (conditional: string): string => {
    const p = problemsOf(conditional);
    assert.equal(p.length, 1, p.join("\n"));
    return p[0];
  };
  assert.equal(one("conditional_files: proving/\n"), "package.yaml line 10: conditional_files: must be a list of entries (path, when)");
  assert.equal(one("conditional_files:\n  - proving/\n"), "package.yaml line 11: conditional_files[0]: must be a mapping (path, when)");
  assert.equal(
    one("conditional_files:\n  - path: proving/\n    when: { proving: true }\n    unless: { proving: false }\n"),
    "package.yaml line 13: conditional_files[0].unless: unknown key; a conditional_files entry takes path, when",
  );
  assert.match(one("conditional_files:\n  - when: { proving: true }\n"), /^package\.yaml line 11: conditional_files\[0\]: path is required/);
  assert.equal(
    one("conditional_files:\n  - path: /etc/x\n    when: { proving: true }\n"),
    "package.yaml line 11: conditional_files[0].path: must be a path inside the package folder, not an absolute one",
  );
  assert.equal(
    one("conditional_files:\n  - path: ~/x\n    when: { proving: true }\n"),
    "package.yaml line 11: conditional_files[0].path: must be a path inside the package folder, not an absolute one",
  );
  assert.equal(
    one("conditional_files:\n  - path: a/../../x\n    when: { proving: true }\n"),
    "package.yaml line 11: conditional_files[0].path: must be a path inside the package folder",
  );
  assert.match(one("conditional_files:\n  - path: proving/\n"), /^package\.yaml line 11: conditional_files\[0\]: when is required/);
  assert.equal(
    one("conditional_files:\n  - path: proving/\n    when: {}\n"),
    "package.yaml line 12: conditional_files[0].when: must name at least one parameter",
  );
  assert.equal(
    one("conditional_files:\n  - path: proving/\n    when: proving\n"),
    "package.yaml line 12: conditional_files[0].when: must be a mapping of parameter name to value, such as { proving: true }",
  );
  assert.equal(
    one("conditional_files:\n  - path: proving/\n    when: { nope: true }\n"),
    "package.yaml line 12: conditional_files[0].when.nope: names no parameter the package declares; it declares transport, proving, cpu, mode, home_dir",
  );
  assert.equal(
    one("conditional_files:\n  - path: proving/\n    when: { home_dir: /tmp }\n"),
    "package.yaml line 12: conditional_files[0].when.home_dir: home_dir is a path parameter, whose value differs from machine to machine; a condition may not name one",
  );
  assert.equal(
    one('conditional_files:\n  - path: proving/\n    when: { proving: "yes" }\n'),
    'package.yaml line 12: conditional_files[0].when.proving: proving is a boolean parameter: must be true or false, got "yes"',
  );
  assert.equal(
    one("conditional_files:\n  - path: proving/\n    when: { cpu: 500 }\n"),
    "package.yaml line 12: conditional_files[0].when.cpu: 500 is above cpu's max 400",
  );
  assert.equal(
    one("conditional_files:\n  - path: proving/\n    when: { cpu: 10 }\n"),
    "package.yaml line 12: conditional_files[0].when.cpu: 10 is below cpu's min 50",
  );
  assert.equal(
    one("conditional_files:\n  - path: proving/\n    when: { cpu: 100.5 }\n"),
    "package.yaml line 12: conditional_files[0].when.cpu: cpu is an integer parameter: must be a whole number (unquoted), got 100.5",
  );
  assert.equal(
    one("conditional_files:\n  - path: proving/\n    when: { cpu: 100.0 }\n"),
    "package.yaml line 12: conditional_files[0].when.cpu: cpu is an integer parameter: must be a whole number (unquoted), got 100.0",
  );
  assert.equal(
    one("conditional_files:\n  - path: proving/\n    when: { mode: medium }\n"),
    'package.yaml line 12: conditional_files[0].when.mode: mode is a select parameter: must be one of the options fast, slow, got "medium"',
  );
  assert.equal(
    one("conditional_files:\n  - path: proving/\n    when: { transport: c }\n"),
    `package.yaml line 12: conditional_files[0].when.transport: "c" does not match transport's pattern ^(a|b)$`,
  );
  // The second entry's problem names [1] and its own line.
  assert.equal(
    one("conditional_files:\n  - path: proving/\n    when: { proving: true }\n  - path: capsules/a/\n    when: { transport: z }\n"),
    `package.yaml line 14: conditional_files[1].when.transport: "z" does not match transport's pattern ^(a|b)$`,
  );
});

test("parse: package.yaml's unknown-key message lists conditional_files", () => {
  const p = problemsOf("conditional_file: []\n");
  assert.equal(
    p[0],
    "package.yaml line 10: conditional_file: unknown key; package.yaml takes format, name, version, description, preset, requires, parameters, credentials, after_install, conditional_files, script_capsules",
  );
});

// ── 2. Listing ──────────────────────────────────────────────────────────────

test("listing: an entry covering no file, the preset file, or a file another covers is a problem; install refuses and writes nothing", async () => {
  const cases: [string, string][] = [
    [
      "conditional_files:\n  - path: nowhere/\n    when: { proving: true }\n",
      "package.yaml conditional_files[0]: path nowhere/ holds no file of the package",
    ],
    [
      "conditional_files:\n  - path: preset.yaml\n    when: { proving: true }\n",
      "package.yaml conditional_files[0]: path preset.yaml holds preset.yaml; the preset file preset.yaml is always placed",
    ],
    [
      "conditional_files:\n  - path: capsules/\n    when: { proving: true }\n  - path: capsules/b/\n    when: { transport: b }\n",
      "package.yaml conditional_files[0] and conditional_files[1] both hold capsules/b/agent/murmur.lock",
    ],
  ];
  for (const [conditional, want] of cases) {
    const pkg = makePackage({ ...demoFiles(), "package.yaml": packageYaml("0.1.0", conditional) });
    const listed = packageFileProblems(readPackage(pkg));
    assert.equal(listed.problems.length, 1, listed.problems.join("\n"));
    assert.ok(listed.problems[0].startsWith(want), `${listed.problems[0]}\nwanted ${want}`);
    const project = freshDir("project");
    const r = await install(pkg, project);
    assert.equal(r.code, 1, `${r.out}\n${r.err}`);
    assert.ok(r.err.includes(want), r.err);
    assert.match(r.err, /nothing was written\n$/);
    assert.equal(fs.existsSync(path.join(project, ".nexus")), false);
  }
});

// ── 3. Units ────────────────────────────────────────────────────────────────

test("selectPackageFiles splits placed and left out, counts each unmet entry; describeWhen joins with and", () => {
  const pkg = readPackage(makePackage(demoFiles()));
  const { files } = listPackageFiles(pkg.dir);
  const all = files.map((f) => f.rel);

  const byDefault = selectPackageFiles(pkg, files, [
    { name: "transport", value: "a" },
    { name: "proving", value: false },
  ]);
  assert.deepEqual(byDefault.placed.map((f) => f.rel).sort(), [...ALWAYS, ...SET_A].sort());
  assert.deepEqual(byDefault.leftOut.map((l) => l.rel).sort(), [...SET_B, ...KIT, "extra-b.md"].sort());
  assert.deepEqual(byDefault.leftOut.find((l) => l.rel === "proving/check.sh"), { rel: "proving/check.sh", when: "proving is true" });
  assert.deepEqual(byDefault.notPlaced, [
    { path: "proving/", when: { proving: true }, files: 3 },
    { path: "capsules/b/", when: { transport: "b" }, files: 2 },
    { path: "extra-b.md", when: { transport: "b", proving: false }, files: 1 },
  ]);
  // The order given is kept.
  assert.deepEqual(
    byDefault.placed.map((f) => f.rel),
    all.filter((r) => byDefault.placed.some((f) => f.rel === r)),
  );

  const other = selectPackageFiles(pkg, files, [
    { name: "transport", value: "b" },
    { name: "proving", value: true },
  ]);
  assert.deepEqual(other.placed.map((f) => f.rel).sort(), [...ALWAYS, ...SET_B, ...KIT].sort());
  assert.deepEqual(
    other.notPlaced.map((n) => n.path),
    ["capsules/a/", "extra-b.md"],
  );
  // Strict equality on the typed value: "true" is not true.
  assert.equal(selectPackageFiles(pkg, files, [{ name: "proving", value: "true" }]).placed.some((f) => f.rel.startsWith("proving/")), false);

  assert.equal(describeWhen({ transport: "set2-http", proving: true }), "transport is set2-http and proving is true");
  assert.equal(describeWhen({ cpu: 200 }), "cpu is 200");
});

// ── 4. Install places only the choice ───────────────────────────────────────

test("install places only the choice: no row for a left-out path, then a not placed line per unmet entry; the record holds the placed files", async () => {
  const pkg = makePackage(demoFiles());
  const project = freshDir("project");
  const r = await install(pkg, project);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  const lines = r.out.split("\n");
  const start = lines.indexOf("files");
  // 3ff5c639: a git section follows files.
  const end = lines.indexOf("git");
  const filesSection = lines.slice(start + 1, end);
  assert.deepEqual(filesSection, [
    ...[...ALWAYS.slice(0, 1), ...SET_A, ...ALWAYS.slice(1)]
      .sort((a, b) => (a < b ? -1 : 1))
      .map((p) => `  wrote     ${p}`),
    "  not placed proving/ (3 files): placed only when proving is true",
    "  not placed capsules/b/ (2 files): placed only when transport is b",
    "  not placed extra-b.md (1 file): placed only when transport is b and proving is false",
  ]);
  assert.deepEqual(Object.keys(record(project).files).sort(), [...ALWAYS, ...SET_A].sort());
  assert.deepEqual(walk(transit(project)), [INSTALL_RECORD, MACHINE_INSTALL_RECORD, ...ALWAYS, ...SET_A].sort());
  const v = await verify(project);
  assert.equal(v.code, 0, v.out);
  assert.equal(lastLine(v.out), `matches: ${ALWAYS.length + SET_A.length} files as installed`);
});

test("install: outcome.notPlaced matches, and the preset was loaded from a folder holding only the placed files", async () => {
  const pkg = makePackage(demoFiles());
  const project = freshDir("project");
  let seen: string[] = [];
  const { outcome } = await installDirect(pkg, project, { transport: "b" }, (dir) => (seen = walk(dir)));
  assert.equal(outcome.refused, null, outcome.stderr.join("\n"));
  // extra-b.md is placed: transport is b and proving is false.
  assert.deepEqual(seen, [...ALWAYS, ...SET_B, "extra-b.md"].sort());
  assert.deepEqual(outcome.notPlaced, [
    { path: "proving/", when: { proving: true }, files: 3 },
    { path: "capsules/a/", when: { transport: "a" }, files: 4 },
  ]);
  assert.deepEqual(outcome.files.map((o) => o.action), Array(ALWAYS.length + SET_B.length + 1).fill("wrote"));
  assert.notEqual(outcome.presetFile, null);
});

// ── 5. Commit and clone ─────────────────────────────────────────────────────

test("commit and clone: verify on the clone matches with no reinstall; a deleted placed file is missing, an edited one changed", async () => {
  const repo = makeRepo("conditional-clone");
  repos.push(repo);
  const pkg = makePackage(demoFiles());
  const r = await install(pkg, repo.dir);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  repo.git(["add", ".nexus"]);
  repo.git(["commit", "-q", "-m", "board"]);
  const clone = path.join(repo.parent, "clone");
  repo.git(["clone", "-q", repo.dir, clone], repo.parent);

  const v = await verify(clone);
  assert.equal(v.code, 0, `${v.out}\n${v.err}`);
  assert.equal(lastLine(v.out), `matches: ${ALWAYS.length + SET_A.length} files as installed`);

  fs.rmSync(transit(clone, "capsules", "a", "agent", "murmur.yaml"));
  fs.appendFileSync(transit(clone, "capsules", "a", "agent", "notes.md"), "edited\n");
  const after = await verify(clone);
  assert.equal(after.code, 1, after.out);
  const rows = section(after.out, /^files$/);
  assert.deepEqual(rowsOf(rows, "missing"), ["capsules/a/agent/murmur.yaml"]);
  assert.deepEqual(rowsOf(rows, "changed"), ["capsules/a/agent/notes.md"]);
  assert.equal(lastLine(after.out), "differs: 1 changed, 1 missing");
});

// ── 6. Switching ────────────────────────────────────────────────────────────

test("switching: unchanged copies removed, absent ones dropped, an edited one left; dropped paths stay plain left; nothing unrecorded or a folder is removed", async () => {
  const pkg = makePackage(demoFiles());
  const project = freshDir("project");
  const first = await install(pkg, project);
  assert.equal(first.code, 0, `${first.out}\n${first.err}`);
  const lockBefore = fs.readFileSync(transit(project, "capsules", "a", "agent", "murmur.lock"));
  // Edited, deleted by hand, and an unrecorded file at a left-out path.
  fs.appendFileSync(transit(project, "capsules", "a", "agent", "murmur.lock"), "# mine\n");
  const edited = fs.readFileSync(transit(project, "capsules", "a", "agent", "murmur.lock"));
  assert.notDeepEqual(edited, lockBefore);
  fs.rmSync(transit(project, "capsules", "a", "agent", "notes.md"));
  writeFiles(transit(project), { "proving/cards/one.toml": "mine, never recorded\n" });

  // The next version drops templates/other.md from the package altogether.
  const next = freshDir("pkg-next");
  fs.cpSync(pkg, next, { recursive: true });
  fs.writeFileSync(path.join(next, "package.yaml"), packageYaml("0.2.0"));
  fs.rmSync(path.join(next, "templates", "other.md"));

  const { outcome, lines } = await installDirect(next, project, { transport: "b" });
  assert.equal(outcome.refused, null, outcome.stderr.join("\n"));
  const byRel = new Map(outcome.files.map((o) => [o.rel, o]));
  assert.deepEqual(byRel.get("capsules/a/agent/murmur.yaml"), { rel: "capsules/a/agent/murmur.yaml", action: "removed", when: "transport is a", fromDisk: true });
  assert.deepEqual(byRel.get("capsules/a/agent/sub/x.md"), { rel: "capsules/a/agent/sub/x.md", action: "removed", when: "transport is a", fromDisk: true });
  assert.deepEqual(byRel.get("capsules/a/agent/notes.md"), { rel: "capsules/a/agent/notes.md", action: "removed", when: "transport is a", fromDisk: false });
  assert.deepEqual(byRel.get("capsules/a/agent/murmur.lock"), {
    rel: "capsules/a/agent/murmur.lock",
    action: "left",
    when: "transport is a",
    why: "changed since the last install",
  });
  assert.deepEqual(byRel.get("templates/other.md"), { rel: "templates/other.md", action: "left" });
  for (const p of SET_B) assert.equal(byRel.get(p)?.action, "wrote", p);
  assert.equal(byRel.has("extra-b.md"), true);
  assert.equal(byRel.has("proving/cards/one.toml"), false);

  // Exact rows.
  assert.ok(lines.includes("  removed   capsules/a/agent/murmur.yaml (placed only when transport is a; deleted: it was as the last install wrote it)"), lines.join("\n"));
  assert.ok(lines.includes("  removed   capsules/a/agent/notes.md (placed only when transport is a; already gone from disk, no longer recorded)"), lines.join("\n"));
  assert.ok(
    lines.includes("  left      capsules/a/agent/murmur.lock (placed only when transport is a; changed since the last install, so it stays on disk, no longer recorded)"),
    lines.join("\n"),
  );
  assert.ok(lines.includes("  left      templates/other.md (no longer in the package; still on disk, no longer recorded)"), lines.join("\n"));
  assert.ok(lines.includes("  not placed capsules/a/ (4 files): placed only when transport is a"), lines.join("\n"));

  // On disk: the edited file untouched with no .new beside it; the unrecorded file untouched; folders kept.
  assert.deepEqual(fs.readFileSync(transit(project, "capsules", "a", "agent", "murmur.lock")), edited);
  assert.equal(fs.existsSync(transit(project, "capsules", "a", "agent", "murmur.lock.new")), false);
  assert.equal(fs.existsSync(transit(project, "capsules", "a", "agent", "murmur.yaml")), false);
  assert.equal(fs.existsSync(transit(project, "capsules", "a", "agent", "sub", "x.md")), false);
  assert.ok(fs.statSync(transit(project, "capsules", "a", "agent", "sub")).isDirectory(), "an emptied folder stays");
  assert.equal(fs.readFileSync(transit(project, "proving", "cards", "one.toml"), "utf8"), "mine, never recorded\n");
  assert.ok(fs.existsSync(transit(project, "templates", "other.md")));

  // The record: none of the dropped paths; the new set.
  const files = Object.keys(record(project).files).sort();
  assert.deepEqual(files, ["extra-b.md", "preset.yaml", "rosters/agent/roster.yaml", "templates/briefing.md", ...SET_B].sort());
  assert.deepEqual(record(project).values, { transport: "b", proving: false, repo: "acme/tool" });
});

test("switching: a recorded left-out file behind a symlinked folder or replaced by a folder is left, never followed", async () => {
  const pkg = makePackage(demoFiles());
  const project = freshDir("project");
  assert.equal((await install(pkg, project)).code, 0);
  // capsules/a/agent/sub becomes a symlink to a folder holding the same bytes.
  const elsewhere = freshDir("elsewhere");
  fs.copyFileSync(transit(project, "capsules", "a", "agent", "sub", "x.md"), path.join(elsewhere, "x.md"));
  fs.rmSync(transit(project, "capsules", "a", "agent", "sub"), { recursive: true });
  fs.symlinkSync(elsewhere, transit(project, "capsules", "a", "agent", "sub"));
  // notes.md becomes a folder.
  fs.rmSync(transit(project, "capsules", "a", "agent", "notes.md"));
  fs.mkdirSync(transit(project, "capsules", "a", "agent", "notes.md"));

  const { outcome } = await installDirect(pkg, project, { transport: "b" });
  const byRel = new Map(outcome.files.map((o) => [o.rel, o]));
  assert.deepEqual(byRel.get("capsules/a/agent/sub/x.md"), {
    rel: "capsules/a/agent/sub/x.md",
    action: "left",
    when: "transport is a",
    why: "capsules/a/agent/sub is a symlink or not a folder",
  });
  assert.deepEqual(byRel.get("capsules/a/agent/notes.md"), { rel: "capsules/a/agent/notes.md", action: "left", when: "transport is a", why: "it is not a regular file" });
  assert.ok(fs.existsSync(path.join(elsewhere, "x.md")), "nothing is deleted through a symlink");
  assert.ok(fs.statSync(transit(project, "capsules", "a", "agent", "notes.md")).isDirectory());
  assert.equal(
    formatPlaceOutcome(byRel.get("capsules/a/agent/notes.md")!),
    "left      capsules/a/agent/notes.md (placed only when transport is a; changed since the last install, so it stays on disk, no longer recorded)",
  );
});

// ── 7. Verify --package ─────────────────────────────────────────────────────

test("verify --package: left-out files are neither missing nor compared; flipping the choice with --set shows them", async () => {
  const pkg = makePackage(demoFiles());
  const project = freshDir("project");
  assert.equal((await install(pkg, project)).code, 0);
  const same = await verify(project, "--package", pkg);
  assert.equal(same.code, 0, same.out);
  assert.deepEqual(rowsOf(section(same.out, /^package /), "missing"), []);
  assert.equal(lastLine(same.out), `matches: ${ALWAYS.length + SET_A.length} files as installed and as in the package`);

  const flipped = await verify(project, "--package", pkg, "--set", "transport=b");
  assert.equal(flipped.code, 1, flipped.out);
  const p = section(flipped.out, /^package /);
  assert.deepEqual(rowsOf(p, "missing"), [...SET_B, "extra-b.md"].sort());
  assert.deepEqual(rowsOf(p, "not in package"), SET_A);
  // The roster names the manifest set, so it renders differently.
  assert.deepEqual(rowsOf(p, "differs"), ["rosters/agent/roster.yaml"]);
  assert.deepEqual(rowsOf(p, "same"), ["preset.yaml", "templates/briefing.md", "templates/other.md"]);
});

// ── 8. Prove copies everything ──────────────────────────────────────────────

test("prove: renderPackageSource returns every package file, whatever the values", async () => {
  const pkg = readPackage(makePackage(demoFiles()));
  const all = listPackageFiles(pkg.dir).files.map((f) => f.rel);
  for (const sets of [new Map<string, string>(), new Map([["transport", "b"], ["proving", "true"]])]) {
    const r = await renderPackageSource(pkg, sets, { projectDir: TMP });
    assert.ok(r.ok, r.ok ? "" : r.lines.join("\n"));
    assert.deepEqual(r.files.map((f) => f.rel), all);
  }
});

// ── 9. No package.yaml ──────────────────────────────────────────────────────

test("a folder with no package.yaml and a proving/ folder installs every file and prints no not placed line", async () => {
  // With no package.yaml nothing can require the mur a roster stage needs: this preset runs no capsule.
  const pkg = makePackage({
    "preset.yaml": PRESET.replace(/  - name: Work\n[\s\S]*?advance_on: executor_success\n/, ""),
    "capsules/agent/murmur.yaml": manifest("x").replace('repo: "{{ param.repo }}"', "repo: acme/tool"),
    "templates/briefing.md": "# Briefing\n\n{{ card }}\n",
    "proving/cards/one.toml": 'id = "one"\n',
  });
  const project = freshDir("project");
  const r = await install(pkg, project);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.doesNotMatch(r.out, /not placed/);
  assert.deepEqual(Object.keys(record(project).files).sort(), ["capsules/agent/murmur.yaml", "preset.yaml", "proving/cards/one.toml", "templates/briefing.md"]);
});

// ── ec4ba9a4 S8: a file the preset names that conditional_files leaves out ─────────────────

const WORKER = `name: worker
version: "0.1.0"
runtime: capsule
artifacts: []
`;

/** A one member roster beside its lead's manifest. */
const WORKER_ROSTER = "roster_version: 1\nmembers:\n  - name: lead\n    source: .\n    entry: true\n";

function extrasPackage(opts: { parameters?: string; when?: string; roster?: string; template?: string; files?: Record<string, string> } = {}): string {
  const parameters = opts.parameters ?? `  - { name: extra, type: boolean, question: "Extras?", default: false }\n`;
  const when = opts.when ?? "{ extra: true }";
  return makePackage({
    "package.yaml": `format: 1
name: extras
version: "0.1.0"
parameters:
${parameters}requires: { mur: ">=0.18.0" }
conditional_files:
  - path: extras/
    when: ${when}
`,
    "preset.yaml": `version: 2
name: "Extras"
stages:
  - name: Backlog
    executor: null
    advance_on: manual
  - name: Work
    executor:
      type: roster
      roster: { path: ${opts.roster ?? "extras/worker"} }
      template: ${opts.template ?? "templates/briefing.md"}
    advance_on: executor_success
  - name: Done
    executor: null
    advance_on: manual
`,
    "templates/briefing.md": "# Briefing\n\n{{ card }}\n",
    "extras/worker/murmur.yaml": WORKER,
    "extras/worker/murmur.lock": "lock_version: 3\nartifacts: []\n",
    "extras/worker/roster.yaml": WORKER_ROSTER,
    "extras/briefing.md": "# Extra briefing\n\n{{ card }}\n",
    "always/worker/murmur.yaml": WORKER,
    "always/worker/roster.yaml": WORKER_ROSTER,
    ...(opts.files ?? {}),
  });
}

test("S8: a roster the default leaves out is refused naming the parameter, nothing written; --set extra=true installs", async () => {
  const pkg = extrasPackage();
  const want =
    'the preset names extras/worker (stage "Work", roster), which package.yaml places only when extra is true; to place it give --set extra=true, or change the value that makes the preset name it';

  const project = freshDir("project");
  const direct = await installDirect(pkg, project);
  assert.deepEqual(direct.outcome.refused, [want], direct.lines.join("\n"));
  assert.deepEqual(direct.outcome.files, []);
  assert.deepEqual(direct.outcome.stderr, [`nexus transit preset install: ${want}`, "nothing was written"]);
  assert.equal(fs.existsSync(path.join(project, ".nexus")), false);

  const viaCli = freshDir("project");
  const r = await install(pkg, viaCli);
  assert.equal(r.code, 1, `${r.out}\n${r.err}`);
  assert.equal(r.err, `nexus transit preset install: ${want}\nnothing was written\n`);
  assert.deepEqual(r.out.trimEnd().split("\n"), [`nexus transit preset install: extras 0.1.0 into ${transit(viaCli)} (first install)`]);
  assert.equal(fs.existsSync(path.join(viaCli, ".nexus")), false);

  const placed = await install(pkg, viaCli, ["--set", "extra=true"]);
  assert.equal(placed.code, 0, `${placed.out}\n${placed.err}`);
  assert.ok(fs.existsSync(transit(viaCli, "extras", "worker", "murmur.yaml")));
});

test("S8: a briefing template under the left-out folder is named as the template", async () => {
  const pkg = extrasPackage({ roster: "always/worker", template: "extras/briefing.md" });
  const project = freshDir("project");
  const r = await install(pkg, project);
  assert.equal(r.code, 1, `${r.out}\n${r.err}`);
  assert.equal(
    r.err,
    'nexus transit preset install: the preset names extras/briefing.md (stage "Work", template), which package.yaml places only when extra is true; to place it give --set extra=true, or change the value that makes the preset name it\nnothing was written\n',
  );
  assert.equal(fs.existsSync(path.join(project, ".nexus")), false);
});

test("S8: a two-parameter when names both values and both --set flags", async () => {
  const pkg = extrasPackage({
    parameters: `  - { name: a, type: text, pattern: '^(x|y)$', question: "A?", default: y }\n  - { name: b, type: boolean, question: "B?", default: false }\n`,
    when: "{ a: x, b: true }",
  });
  const project = freshDir("project");
  const r = await install(pkg, project, ["--set", "a=x"]);
  assert.equal(r.code, 1, `${r.out}\n${r.err}`);
  assert.equal(
    r.err,
    'nexus transit preset install: the preset names extras/worker (stage "Work", roster), which package.yaml places only when a is x and b is true; to place it give --set a=x --set b=true, or change the value that makes the preset name it\nnothing was written\n',
  );
  const placed = await install(pkg, project, ["--set", "a=x", "--set", "b=true"]);
  assert.equal(placed.code, 0, `${placed.out}\n${placed.err}`);
});

test("S8: a roster naming a file absent from the package and covered by no entry keeps the load error", async () => {
  const pkg = extrasPackage({ roster: "missing/worker" });
  const project = freshDir("project");
  const r = await install(pkg, project, ["--set", "extra=true"]);
  assert.equal(r.code, 1, `${r.out}\n${r.err}`);
  assert.doesNotMatch(r.err, /the preset names/);
  assert.match(r.err, /the preset preset\.yaml does not load once its parameters are filled in\nnothing was written\n$/);
  // Left out by default too: still the load error, since no entry leaves the named file out.
  const r2 = await install(pkg, freshDir("project"));
  assert.equal(r2.code, 1);
  assert.doesNotMatch(r2.err, /the preset names/);
  assert.match(r2.err, /does not load once its parameters are filled in/);
});

test("S8: leftOutReferenceProblems groups by entry, counts distinct files, and is empty when nothing is left out", () => {
  const ref = (rel: string, stage: string | null, track: string | null = null, field: "roster" | "template" = "roster"): NamedReference => ({ stage, track, field, rel });
  const set: NotPlaced = { path: "capsules/s/", when: { install_s: true }, files: 10 };
  const kit: NotPlaced = { path: "kit/", when: { kit: true, mode: "full" }, files: 3 };

  assert.deepEqual(leftOutReferenceProblems([ref("capsules/s/a/murmur.yaml", "Plan")], []), []);
  assert.deepEqual(leftOutReferenceProblems([ref("capsules/t/a/murmur.yaml", "Plan")], [set]), []);

  // Five files under one entry, one of them named by two tracks: 4 more, them.
  const refs = [
    ref("capsules/s/planner/murmur.yaml", "Plan"),
    ref("capsules/s/builder/murmur.yaml", "Build"),
    ref("capsules/s/reviewer/murmur.yaml", "Review", "standard"),
    ref("capsules/s/reviewer/murmur.yaml", "Review", "careful"),
    ref("capsules/s/verifier/murmur.yaml", "Verify"),
    ref("capsules/s/shipper/murmur.yaml", "Ship", "rescue"),
    ref("templates/one.md", "Plan", null, "template"),
  ];
  assert.deepEqual(leftOutReferenceProblems(refs, [set]), [
    'the preset names capsules/s/planner/murmur.yaml (stage "Plan", roster) and 4 more files under capsules/s/, which package.yaml places only when install_s is true; to place them give --set install_s=true, or change the value that makes the preset name them',
  ]);

  // One other file: "1 more file"; a track in the parenthesis; a null stage shows the field alone.
  assert.deepEqual(
    leftOutReferenceProblems([ref("capsules/s/a.yaml", "Review", "careful"), ref("capsules/s/b.md", "Review", "careful", "template")], [set]),
    [
      'the preset names capsules/s/a.yaml (stage "Review", track "careful", roster) and 1 more file under capsules/s/, which package.yaml places only when install_s is true; to place them give --set install_s=true, or change the value that makes the preset name them',
    ],
  );
  assert.deepEqual(leftOutReferenceProblems([ref("capsules/s/a.yaml", null, null, "template")], [set]), [
    "the preset names capsules/s/a.yaml (template), which package.yaml places only when install_s is true; to place it give --set install_s=true, or change the value that makes the preset name it",
  ]);

  // A roster folder that holds the left-out entry belongs to it; entries print in notPlaced order.
  assert.deepEqual(leftOutReferenceProblems([ref("capsules/s/a.yaml", "Plan"), ref("kit", "Prove")], [kit, set]), [
    'the preset names kit (stage "Prove", roster), which package.yaml places only when kit is true and mode is full; to place it give --set kit=true --set mode=full, or change the value that makes the preset name it',
    'the preset names capsules/s/a.yaml (stage "Plan", roster), which package.yaml places only when install_s is true; to place it give --set install_s=true, or change the value that makes the preset name it',
  ]);
  assert.deepEqual(leftOutReferenceProblems([ref("capsules", "Team")], [set]).length, 1);
});
