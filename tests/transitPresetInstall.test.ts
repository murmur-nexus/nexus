// 607c272b: `nexus transit preset install` against stub mur. Tests build their own
// packages in temporary folders; readiness asks the stub mur on PATH, and the artifact
// pins are recorded through `io.presetInstall.run`. S1 happy path, S2 a preset that works
// after install with no edits (and one that names a path outside itself), S4 every
// refusal before anything is written, S5 upgrades keep values and asking, S6 by name.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse as parseYaml } from "yaml";

import { runTransitCli } from "../src/transit/cli.js";
import { TRANSIT_USAGE, TRANSIT_USAGE_HINT } from "../src/transit/usage.js";
import type { TransitCliIo } from "../src/transit/command.js";
import { loadPreset } from "../src/transit/preset/index.js";
import { defaultPresetLibrary, resolveSource, INSTALL_RECORD, MACHINE_INSTALL_RECORD, type InstallRecord } from "../src/transit/presetPackage/index.js";
import { REFUSED_MISSING_ARTIFACT } from "./fixtures/murDoctorJson.js";
import { installMurStub } from "./support/murStub.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-install-test-")));
const ORIGINAL_HOME = process.env.HOME;
// `~` expands against this, and nothing a test does reaches the user's own home.
process.env.HOME = path.join(TMP, "home");
fs.mkdirSync(process.env.HOME);
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  process.env.HOME = ORIGINAL_HOME;
});

const REPO = path.resolve(import.meta.dirname, "..");
let counter = 0;

function freshDir(name: string): string {
  const dir = path.join(TMP, `${name}-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

type FileSpec = string | { text: string; mode: number };

/** A package folder holding `files` (path → text, or text and mode). */
function makePackage(files: Record<string, FileSpec>, name = "pkg"): string {
  const dir = freshDir(name);
  writeFiles(dir, files);
  return dir;
}

function writeFiles(dir: string, files: Record<string, FileSpec>): void {
  for (const [rel, spec] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = typeof spec === "string" ? spec : spec.text;
    fs.writeFileSync(file, text);
    if (typeof spec !== "string") fs.chmodSync(file, spec.mode);
  }
}

function makeProjectDir(): string {
  return freshDir("project");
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

const MANIFEST = `name: agent
version: "0.1.0"
runtime: capsule
artifacts:
  - name: murmur/tool-github
    runtime: tool
    version: "0.6.0"
    config:
      repo: "{{ param.repo }}"
      allow_merge: "{{ param.merge }}"
      mode: "{{ param.mode }}"
      data: "{{ param.data_dir }}"
`;

const LOCK = "lock_version: 3\nartifacts: []\n";

/** The one member roster PRESET binds, whose lead is capsules/agent. */
const ROSTER = "roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsules/agent\n    entry: true\n";

/** A roster stage's lead takes --workdir/--context, which mur has from 0.18.0. */
const REQUIRES = 'requires: { mur: ">=0.18.0" }\n';

/** S1's package: a path, a text, a boolean and a select parameter. */
function s1Package(dataDir: string): Record<string, FileSpec> {
  return {
    "package.yaml": `format: 1
name: demo
version: "0.1.0"
parameters:
  - name: data_dir
    type: path
    question: "Where is the data?"
    default: ${dataDir}
    exists: directory
  - name: repo
    type: text
    question: "Which repository (owner/name)?"
    pattern: '^[a-z]+/[a-z]+$'
  - name: merge
    type: boolean
    question: "May the board merge?"
    default: true
  - name: mode
    type: select
    question: "Who merges?"
    options: [auto, owner]
    default: auto
after_install:
  - "store a token for {{ param.repo }}"
${REQUIRES}`,
    "preset.yaml": PRESET,
    "rosters/agent/roster.yaml": ROSTER,
    "capsules/agent/murmur.yaml": MANIFEST,
    "capsules/agent/murmur.lock": LOCK,
    "templates/briefing.md": "# Briefing\n\n{{ card }}\n\nRepository: {{ param.repo }}\n",
    "scripts/go.sh": { text: "#!/bin/sh\necho {{ param.repo }}\n", mode: 0o755 },
  };
}

interface Ran {
  code: number;
  out: string;
  err: string;
  runs: { argv: string[]; cwd: string | undefined }[];
}

async function cli(argv: string[], io: Partial<TransitCliIo> = {}, runExit = 0): Promise<Ran> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const runs: Ran["runs"] = [];
  const code = await runTransitCli(argv, {
    cwd: TMP,
    stdout,
    stderr,
    interactive: false,
    hostName: "test-host",
    presetInstall: {
      run: async (cmd, cwd) => {
        runs.push({ argv: cmd, cwd });
        return runExit === 0 ? { exit: 0, stdout: "", stderr: "" } : { exit: runExit, stdout: "", stderr: "warming up\nerror[E-REG-001]: no such artifact\n" };
      },
    },
    ...io,
  });
  return { code, out, err, runs };
}

function install(pkg: string, project: string, extra: string[] = [], io: Partial<TransitCliIo> = {}): Promise<Ran> {
  return cli(["preset", "install", pkg, "--project", project, ...extra], io);
}

function transit(project: string, ...rel: string[]): string {
  return path.join(project, ".nexus", "transit", ...rel);
}

function record(project: string): InstallRecord {
  return JSON.parse(fs.readFileSync(transit(project, INSTALL_RECORD), "utf8")) as InstallRecord;
}

/** Every file under `dir`, relative, sorted. */
function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else out.push(r);
    }
  };
  walk(dir, "");
  return out.sort();
}

/** Asserts a refusal before writing: exit 1, each pattern on stderr, `nothing was written`, and no `.nexus/transit/`. */
function assertRefusedBeforeWriting(r: Ran, project: string, ...patterns: RegExp[]): void {
  assert.equal(r.code, 1, `${r.out}\n${r.err}`);
  for (const p of patterns) assert.match(r.err, p);
  assert.match(r.err, /nothing was written/);
  assert.equal(fs.existsSync(transit(project)), false, "no .nexus/transit/ is made");
  assert.deepEqual(r.runs, [], "no install command ran");
}

test("S1: a package with a path, a text, a boolean and a select parameter installs, renders, pins and reports", async () => {
  const data = freshDir("data");
  const pkg = makePackage(s1Package(data));
  const project = makeProjectDir();
  const r = await install(pkg, project, ["--yes", "--set", "repo=o/n"]);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);

  // Every package file but package.yaml, every parameter replaced, other placeholders kept.
  assert.deepEqual(
    filesUnder(transit(project)).filter((f) => f !== INSTALL_RECORD && f !== MACHINE_INSTALL_RECORD),
    ["capsules/agent/murmur.lock", "capsules/agent/murmur.yaml", "preset.yaml", "rosters/agent/roster.yaml", "scripts/go.sh", "templates/briefing.md"],
  );
  for (const f of filesUnder(transit(project))) assert.doesNotMatch(fs.readFileSync(transit(project, f), "utf8"), /\{\{\s*param\./, f);
  const briefing = fs.readFileSync(transit(project, "templates", "briefing.md"), "utf8");
  assert.match(briefing, /\{\{ card \}\}/);
  assert.match(briefing, /Repository: o\/n/);
  const manifest = parseYaml(fs.readFileSync(transit(project, "capsules", "agent", "murmur.yaml"), "utf8"));
  assert.deepEqual(manifest.artifacts[0].config, { repo: "o/n", allow_merge: true, mode: "auto", data });
  assert.equal(fs.readFileSync(transit(project, "scripts", "go.sh"), "utf8"), "#!/bin/sh\necho o/n\n");
  assert.notEqual(fs.statSync(transit(project, "scripts", "go.sh")).mode & 0o111, 0, "go.sh stays executable");

  // The artifact pin, run in the roster member's folder.
  assert.deepEqual(r.runs, [{ argv: ["mur", "install", "--frozen"], cwd: transit(project, "capsules", "agent") }]);

  // The records: the tracked one holds no path value and no source; the machine one does.
  const rec = record(project);
  assert.equal(rec.presetInstall, 1);
  assert.deepEqual(rec.package, { name: "demo", version: "0.1.0" });
  assert.equal(Object.hasOwn(rec, "source"), false);
  assert.equal(Object.hasOwn(rec, "home"), false);
  assert.equal(rec.preset, "preset.yaml");
  assert.deepEqual(rec.values, { repo: "o/n", merge: true, mode: "auto" });
  assert.deepEqual(Object.keys(rec.files).sort(), ["capsules/agent/murmur.lock", "preset.yaml", "rosters/agent/roster.yaml", "scripts/go.sh", "templates/briefing.md"]);
  for (const h of Object.values(rec.files)) assert.match(h, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(rec.machineParameters, ["data_dir"]);
  assert.deepEqual(rec.machineFiles, ["capsules/agent/murmur.yaml"]);
  const local = JSON.parse(fs.readFileSync(transit(project, MACHINE_INSTALL_RECORD), "utf8"));
  assert.equal(local.source, pkg);
  assert.deepEqual(local.values, { data_dir: data });
  assert.deepEqual(Object.keys(local.files), ["capsules/agent/murmur.yaml"]);

  // The output: the headline, then the six headings in order.
  const lines = r.out.split("\n");
  assert.match(lines[0], /^nexus transit preset install: demo 0\.1\.0 into .+\.nexus\/transit \(first install\)$/);
  const headings = lines.filter((l) => /^[a-z][a-z ]+$/.test(l));
  assert.deepEqual(headings, ["parameters", "files", "git", "artifacts", "readiness", "left to do"]);
  assert.match(r.out, /^ {2}data_dir +\S+ +default · this machine$/m);
  assert.match(r.out, /^ {2}repo +o\/n +--set$/m);
  assert.match(r.out, /^ {2}merge +true +default$/m);
  assert.match(r.out, /^ {2}wrote +preset\.yaml$/m);
  assert.match(r.out, /^ {2}done +roster \.nexus\/transit\/rosters\/agent: mur install --frozen in \.\.\/\.\.\/capsules\/agent$/m);
  assert.match(r.out, /1 ready, 0 refused, 0 unchecked of 1 capsule stages and tracks on test-host/);
  assert.match(r.out, /^ {2}- store a token for o\/n$/m);

  // No board.
  assert.equal(fs.existsSync(transit(project, "board")), false);
});

test("S1: a failed pin and a refused readiness exit 1 after placing; --no-install skips the pins", async () => {
  const data = freshDir("data");
  const pkg = makePackage(s1Package(data));
  const project = makeProjectDir();
  const failed = await cli(["preset", "install", pkg, "--project", project, "--yes", "--set", "repo=o/n"], {}, 2);
  assert.equal(failed.code, 1);
  assert.match(failed.out, /^ {2}failed +roster \.nexus\/transit\/rosters\/agent: mur install --frozen in \.\.\/\.\.\/capsules\/agent: error\[E-REG-001\]: no such artifact$/m);
  assert.ok(fs.existsSync(transit(project, INSTALL_RECORD)), "the files and the record are placed before the pins");

  const skipped = await install(pkg, project, ["--yes", "--no-install"]);
  assert.equal(skipped.code, 0, skipped.err);
  assert.deepEqual(skipped.runs, []);
  assert.match(skipped.out, /skipped \(--no-install\)/);

  const other = makeProjectDir();
  stub.setDoctor(transit(other, "rosters", "agent"), { stdout: REFUSED_MISSING_ARTIFACT, exit: 1 });
  const refused = await install(pkg, other, ["--yes", "--no-install", "--set", "repo=o/n"]);
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, /^ {2}Work {2}refused {2}roster/m);
  assert.match(refused.out, /^ {2}- mur install murmur\/tool-git@0\.3\.0$/m, "a readiness refusal's fix is left to do");
});

test("S2: research installs from the repo by path and loads with no issue and no warning; its record has its version", async () => {
  const project = makeProjectDir();
  execFileSync("git", ["init", "-q", "-b", "main", project]);
  const r = await install(path.join(REPO, "presets", "transit", "research"), project, ["--yes", "--no-install"]);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  const { warnings } = await loadPreset(transit(project, "preset.yaml"));
  assert.deepEqual(warnings, []);
  assert.deepEqual(record(project).package, { name: "research", version: "0.1.0" });
});

test("S2: a stage naming a roster outside the package is refused before writing, naming the stage and the path", async () => {
  const root = freshDir("outside-root");
  writeFiles(root, { "outside/roster.yaml": ROSTER.replace("../../capsules/agent", "agent"), "outside/agent/murmur.yaml": "name: agent\nversion: \"0.1.0\"\n" });
  const pkg = path.join(root, "pkg");
  writeFiles(pkg, {
    "package.yaml": `format: 1\nname: demo\nversion: "0.1.0"\n${REQUIRES}`,
    "preset.yaml": PRESET.replace("rosters/agent", "../outside"),
    "templates/briefing.md": "{{ card }}\n",
  });
  const project = makeProjectDir();
  const r = await install(pkg, project, ["--yes"]);
  assertRefusedBeforeWriting(r, project, /stage "Work": roster \.\.\/outside .*lies outside the package/);
  assert.match(r.err, new RegExp(path.join(root, "outside").replaceAll("/", "\\/")));
});

test("S2: a roster member whose source lies outside the package is refused before writing, naming the roster and the member", async () => {
  const root = freshDir("outside-source-root");
  writeFiles(root, { "outside/murmur.yaml": "name: agent\nversion: \"0.1.0\"\n" });
  const pkg = path.join(root, "pkg");
  writeFiles(pkg, {
    "package.yaml": `format: 1\nname: demo\nversion: "0.1.0"\n${REQUIRES}`,
    "preset.yaml": PRESET,
    "rosters/agent/roster.yaml": ROSTER.replace("../../capsules/agent", "../../../outside"),
    "templates/briefing.md": "{{ card }}\n",
  });
  const project = makeProjectDir();
  const r = await install(pkg, project, ["--yes"]);
  assertRefusedBeforeWriting(r, project, /rosters\/agent\/roster\.yaml: member lead: source \.\.\/\.\.\/\.\.\/outside lies outside the package/);
});

test("S2: a file source installs its folder: package.yaml, or the preset file itself when there is none", async () => {
  // With no package.yaml nothing can require the mur a roster stage needs: this preset runs no capsule.
  const manualOnly = PRESET.replace(/  - name: Work\n[\s\S]*?advance_on: executor_success\n/, "");
  const pkg = makePackage({ "flow.yaml": manualOnly, "templates/briefing.md": "{{ card }}\n" }, "flows");
  const project = makeProjectDir();
  const r = await install(path.join(pkg, "flow.yaml"), project, ["--yes", "--no-install"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(record(project).preset, "flow.yaml");
  assert.match(r.out, /the drivers read \.nexus\/transit\/preset\.yaml by default: give them --preset \.nexus\/transit\/flow\.yaml/);
});

/** A package with one parameter of each kind S4 needs, every other file plain. */
function oneParam(paramYaml: string, extraFiles: Record<string, FileSpec> = {}): string {
  return makePackage({
    "package.yaml": `format: 1\nname: demo\nversion: "0.1.0"\nparameters:\n${paramYaml}${REQUIRES}`,
    "preset.yaml": PRESET,
    "rosters/agent/roster.yaml": ROSTER,
    "capsules/agent/murmur.yaml": "name: agent\nversion: \"0.1.0\"\n",
    "templates/briefing.md": "{{ card }}\n",
    ...extraFiles,
  });
}

test("S4: a missing or wrong value is reported at install, naming the parameter, and nothing is written", async () => {
  const cases: { params: string; args: string[]; expect: RegExp[]; env?: Record<string, string> }[] = [
    {
      params: `  - { name: token_dir, type: text, question: "Where?" }\n`,
      args: [],
      expect: [/parameter token_dir: has no value and no default; give it with --set token_dir=<value>/],
    },
    {
      params: `  - { name: home_dir, type: path, question: "Where?", exists: directory }\n`,
      args: ["--set", `home_dir=${path.join(TMP, "no-such-folder")}`],
      expect: [/parameter home_dir: .* from --set is not an existing directory/],
    },
    {
      params: `  - { name: rustup, type: path, question: "Where?", exists: directory, contains: [toolchains] }\n`,
      args: ["--set", `rustup=${TMP}`],
      expect: [/parameter rustup: .* from --set does not contain toolchains/],
    },
    {
      params: `  - { name: rel, type: path, question: "Where?" }\n`,
      args: ["--set", "rel=some/where"],
      expect: [/parameter rel: "some\/where" from --set is a relative path/],
    },
    {
      params: `  - { name: who, type: select, question: "Who?", options: [auto, owner] }\n`,
      args: ["--set", "who=me"],
      expect: [/parameter who: "me" from --set is not one of the options: auto, owner/],
    },
    {
      params: `  - { name: repo, type: text, question: "Repo?", pattern: '^[a-z]+/[a-z]+$' }\n`,
      args: ["--set", "repo=Not A Repo"],
      expect: [/parameter repo: "Not A Repo" from --set does not match the pattern \^\[a-z\]\+\/\[a-z\]\+\$/],
    },
    {
      params: `  - { name: flag, type: boolean, question: "Flag?" }\n`,
      args: ["--set", "flag=maybe"],
      expect: [/parameter flag: "maybe" from --set is not true or false/],
    },
    {
      params: `  - { name: a, type: text, question: "A?", default: x }\n  - { name: b, type: text, question: "B?", default: y }\n`,
      args: ["--set", "nope=1"],
      expect: [/parameter nope: the package declares no parameter nope; it declares a, b/],
    },
    {
      params: `  - { name: one, type: text, question: "One?" }\n  - { name: two, type: boolean, question: "Two?" }\n`,
      args: ["--set", "two=maybe"],
      expect: [/parameter one: has no value and no default/, /parameter two: "maybe" from --set is not true or false/],
    },
    {
      params: `  - { name: from_env, type: path, question: "Where?", default_from: "env:NEXUS_PRESET_TEST_DIR", exists: directory }\n`,
      args: [],
      env: { NEXUS_PRESET_TEST_DIR: path.join(TMP, "env-missing") },
      expect: [/parameter from_env: .* from \$NEXUS_PRESET_TEST_DIR is not an existing directory/],
    },
  ];
  for (const c of cases) {
    for (const [k, v] of Object.entries(c.env ?? {})) process.env[k] = v;
    try {
      const project = makeProjectDir();
      const r = await install(oneParam(c.params), project, c.args);
      assertRefusedBeforeWriting(r, project, ...c.expect);
    } finally {
      for (const k of Object.keys(c.env ?? {})) delete process.env[k];
    }
  }
});

test("S4: package errors are refused before writing: unknown parameter, a placeholder in a key, a symlink, the board's own paths", async () => {
  const param = `  - { name: x, type: text, question: "X?", default: v }\n`;
  const typo = oneParam(param, { "notes.md": "line one\nuses {{ param.typo }}\n" });
  let project = makeProjectDir();
  assertRefusedBeforeWriting(await install(typo, project, ["--yes"]), project, /notes\.md line 2: \{\{ param\.typo \}\} names no parameter the package declares/);

  const key = oneParam(param, { "conf.yaml": `a: 1\n"{{ param.x }}": 2\n` });
  project = makeProjectDir();
  assertRefusedBeforeWriting(await install(key, project, ["--yes"]), project, /conf\.yaml line 2: \{\{ param\.x \}\} stands in a mapping key; a parameter may stand only in a value/);

  const linked = oneParam(param);
  fs.symlinkSync("/etc/hostname", path.join(linked, "link.txt"));
  project = makeProjectDir();
  assertRefusedBeforeWriting(await install(linked, project, ["--yes"]), project, /link\.txt is a symlink/);

  for (const rel of ["board/x", "docs/x", "operators/x", "scripts/crd_1/x", ".preset-install.json", ".operator-init.json"]) {
    const reserved = oneParam(param, { [rel]: "x\n" });
    project = makeProjectDir();
    assertRefusedBeforeWriting(await install(reserved, project, ["--yes"]), project, new RegExp(`${rel.replaceAll(".", "\\.").replaceAll("/", "\\/")} .*a package may not hold it`));
  }
});

test("S4: package.yaml is checked whole: unknown keys, bad versions, missing questions, options, contains, create", async () => {
  const head = 'format: 1\nname: demo\nversion: "0.1.0"\n';
  const cases: [string, RegExp][] = [
    [`${head}colour: blue\n`, /package\.yaml line 4: colour: unknown key/],
    ["format: 1\nname: demo\nversion: 0.2\n", /package\.yaml line 3: version: must be a quoted MAJOR\.MINOR\.PATCH string/],
    ['format: 1\nname: demo\nversion: "01.0.0"\n', /version: must be MAJOR\.MINOR\.PATCH with no leading zeros/],
    [`${head}parameters:\n  - { name: a, type: text }\n`, /parameters\[0\]: question is required/],
    [`${head}parameters:\n  - { name: a, type: select, question: "A?" }\n`, /parameters\[0\]: options is required for a select parameter/],
    [`${head}parameters:\n  - { name: a, type: path, question: "A?", contains: [x] }\n`, /parameters\[0\]\.contains: needs exists: directory/],
    [`${head}parameters:\n  - { name: a, type: path, question: "A?", exists: file, create: true }\n`, /parameters\[0\]\.create: cannot be true with exists: file/],
    [`${head}parameters:\n  - { name: a, type: text, question: "A?", bogus: 1 }\n`, /parameters\[0\]\.bogus: unknown key/],
  ];
  for (const [yaml, expect] of cases) {
    const pkg = makePackage({ "package.yaml": yaml, "preset.yaml": PRESET, "rosters/agent/roster.yaml": ROSTER, "capsules/agent/murmur.yaml": "name: a\n", "templates/briefing.md": "{{ card }}\n" });
    const project = makeProjectDir();
    assertRefusedBeforeWriting(await install(pkg, project, ["--yes"]), project, expect);
  }
  // Every problem at once.
  const many = makePackage({ "package.yaml": "format: 2\nname: Demo\nversion: 0.2\n", "preset.yaml": PRESET });
  const project = makeProjectDir();
  const r = await install(many, project, ["--yes"]);
  assertRefusedBeforeWriting(r, project, /format: must be 1/, /name: must be lower-case/, /version: must be a quoted/);
});

test("S4: --set without = is a usage error (exit 2 with the usage hint); no source is one too", async () => {
  const project = makeProjectDir();
  const r = await install(oneParam(`  - { name: x, type: text, question: "X?" }\n`), project, ["--set", "x"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /--set takes <name>=<value>, got "x"/);
  assert.ok(r.err.includes(TRANSIT_USAGE_HINT));
  assert.equal(fs.existsSync(transit(project)), false);
  const none = await cli(["preset", "install"]);
  assert.equal(none.code, 2);
  const unknown = await cli(["preset", "uninstall", "x"]);
  assert.equal(unknown.code, 2);
});

test("S4: --help prints the usage, which has a paragraph for preset install", async () => {
  const r = await cli(["preset", "install", "--help"]);
  assert.equal(r.code, 0);
  assert.equal(r.out, TRANSIT_USAGE);
  assert.match(TRANSIT_USAGE, /\$ nexus transit preset install <source> \[--project <dir>\] \[--set <name>=<value>\]\.\.\. \[--credential <name>=<VARIABLE>\]\.\.\. \[--yes\] \[--no-install\]/);
  assert.match(TRANSIT_USAGE, /^ {4}preset install {2}Install a preset package/m);
});

/** S5's two versions. */
function s5Version(version: "0.1.0" | "0.2.0", extraParam = ""): Record<string, FileSpec> {
  const common = { "preset.yaml": PRESET, "rosters/agent/roster.yaml": ROSTER, "capsules/agent/murmur.yaml": "name: agent\nversion: \"0.1.0\"\n", "templates/briefing.md": "{{ card }}\n" };
  if (version === "0.1.0") {
    return {
      ...common,
      "package.yaml": `format: 1\nname: demo\nversion: "0.1.0"\nparameters:\n  - { name: a, type: text, question: "A?" }\n  - { name: b, type: text, question: "B?" }\n${extraParam}${REQUIRES}`,
      "t.md": "a={{ param.a }} b={{ param.b }}\n",
      "old.md": "old\n",
      "edited.md": "edit me\n",
    };
  }
  return {
    ...common,
    "package.yaml": `format: 1\nname: demo\nversion: "0.2.0"\nparameters:\n  - { name: a, type: text, question: "A?" }\n  - { name: c, type: text, question: "C?", default: see }\n${extraParam}${REQUIRES}`,
    "t.md": "a={{ param.a }} c={{ param.c }} (0.2.0)\n",
    "edited.md": "edit me\n",
  };
}

test("S5: a newer version keeps the values given, defaults the new one, forgets the dropped one, and keeps edits", async () => {
  const v1 = makePackage(s5Version("0.1.0"), "demo-v1");
  const v2 = makePackage(s5Version("0.2.0"), "demo-v2");
  const project = makeProjectDir();
  const first = await install(v1, project, ["--set", "a=1", "--set", "b=2", "--no-install"]);
  assert.equal(first.code, 0, first.err);
  fs.writeFileSync(transit(project, "edited.md"), "a person's edit\n");

  const up = await install(v2, project, ["--yes", "--no-install"]);
  assert.equal(up.code, 0, `${up.out}\n${up.err}`);
  assert.match(up.out, /\(upgrade from 0\.1\.0\)/);
  assert.match(up.out, /^ {2}a +1 +recorded$/m);
  assert.match(up.out, /^ {2}c +see +default$/m);
  assert.match(up.out, /^ {2}forgotten b\b/m);
  assert.match(up.out, /^ {2}refreshed t\.md$/m);
  assert.match(up.out, /^ {2}kept +edited\.md \(changed since the last install\); the fresh copy is edited\.md\.new — compare with diff$/m);
  assert.match(up.out, /^ {2}left +old\.md\b/m);
  assert.equal(fs.readFileSync(transit(project, "t.md"), "utf8"), "a=1 c=see (0.2.0)\n");
  assert.equal(fs.readFileSync(transit(project, "edited.md"), "utf8"), "a person's edit\n");
  assert.equal(fs.readFileSync(transit(project, "edited.md.new"), "utf8"), "edit me\n");
  assert.ok(fs.existsSync(transit(project, "old.md")), "nothing is deleted");
  const rec = record(project);
  assert.deepEqual(rec.package, { name: "demo", version: "0.2.0" });
  assert.deepEqual(rec.values, { a: "1", c: "see" });
  assert.equal(rec.files["old.md"], undefined);
  assert.equal(rec.files["edited.md"], `sha256:${createHash("sha256").update("edit me\n").digest("hex")}`, "a kept file keeps its earlier recorded hash");

  // An older version is refused, naming both.
  const before = filesUnder(transit(project));
  const down = await install(v1, project, ["--yes", "--no-install"]);
  assert.equal(down.code, 1);
  assert.match(down.err, /demo 0\.2\.0 is installed; 0\.1\.0 is older\. nothing was written/);
  assert.deepEqual(filesUnder(transit(project)), before);

  // Another package is refused, naming both and the record to remove.
  const other = makePackage({ ...s5Version("0.2.0"), "package.yaml": `format: 1\nname: other\nversion: "1.0.0"\n${REQUIRES}` }, "other");
  const q = await install(other, project, ["--yes", "--no-install"]);
  assert.equal(q.code, 1);
  assert.match(q.err, /demo 0\.2\.0 is installed in .*, and other is another package; to install other anyway, remove .*\.nexus\/transit\/\.preset-install\.json first/);
  assert.match(q.err, /nothing was written/);
  assert.deepEqual(filesUnder(transit(project)), before);
});

test("S5: a reinstall keeps recorded values and --set changes one; a recorded value the new version refuses is named", async () => {
  const v1 = makePackage(s5Version("0.1.0"), "demo-v1");
  const project = makeProjectDir();
  assert.equal((await install(v1, project, ["--set", "a=1", "--set", "b=2", "--no-install"])).code, 0);
  const again = await install(v1, project, ["--set", "b=3", "--no-install"]);
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /\(reinstall\)/);
  assert.match(again.out, /^ {2}unchanged old\.md$/m);
  assert.deepEqual(record(project).values, { a: "1", b: "3" });

  // 0.2.0 now holds a pattern a's recorded value fails.
  const strict = makePackage(
    {
      ...s5Version("0.2.0"),
      "package.yaml": `format: 1\nname: demo\nversion: "0.2.0"\nparameters:\n  - { name: a, type: text, question: "A?", pattern: "[a-z]+" }\n  - { name: c, type: text, question: "C?", default: see }\n${REQUIRES}`,
    },
    "demo-strict",
  );
  const before = filesUnder(transit(project));
  const r = await install(strict, project, ["--yes", "--no-install"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /parameter a: "1" from the recorded value does not match the pattern \[a-z\]\+; give another with --set a=<value>/);
  assert.match(r.err, /nothing was written/);
  assert.deepEqual(filesUnder(transit(project)), before);
});

test("S5: at a terminal an upgrade asks only for the new parameter; a first install asks for each without --set", async () => {
  const v1 = makePackage(s5Version("0.1.0"), "demo-v1");
  const v2 = makePackage(s5Version("0.2.0"), "demo-v2");
  const project = makeProjectDir();
  const asked: string[] = [];
  const answers = ["1", "2"];
  const first = await install(v1, project, ["--no-install"], { interactive: true, ask: async (p) => (asked.push(p), answers.shift() ?? null) });
  assert.equal(first.code, 0, first.err);
  assert.deepEqual(asked, ["A? ", "B? "]);
  assert.match(first.out, /^ {2}a +1 +answer$/m);

  asked.length = 0;
  const up = await install(v2, project, ["--no-install"], { interactive: true, ask: async (p) => (asked.push(p), "") });
  assert.equal(up.code, 0, up.err);
  assert.deepEqual(asked, ["C? [see] "], "only the new parameter, its default in brackets");
  assert.match(up.out, /^ {2}c +see +default$/m, "an empty answer takes the default");
});

test("S5: a wrong answer is reported and asked again, and fails after three tries naming the parameter", async () => {
  const pkg = oneParam(`  - { name: flag, type: boolean, question: "Merge?", default: false }\n  - { name: who, type: select, question: "Who?", options: [auto, owner] }\n`);
  const project = makeProjectDir();
  const asked: string[] = [];
  const answers = ["y", "me", "you", "them"];
  const r = await install(pkg, project, [], { interactive: true, ask: async (p) => (asked.push(p), answers.shift() ?? null) });
  assert.deepEqual(asked, ["Merge? (yes/no) [no] ", "Who? (auto/owner) ", "Who? (auto/owner) ", "Who? (auto/owner) "]);
  assert.match(r.out, /"me" is not one of the options: auto, owner/);
  assertRefusedBeforeWriting(r, project, /parameter who: no right answer in 3 tries; the last: "them" is not one of the options/);
});

test("S5: installing over a hand-copied folder keeps every differing file with a .new beside it", async () => {
  const pkg = makePackage(s5Version("0.1.0"), "demo-v1");
  const project = makeProjectDir();
  writeFiles(transit(project), { "preset.yaml": PRESET, "t.md": "my own\n", "old.md": "old\n" });
  const r = await install(pkg, project, ["--yes", "--set", "a=1", "--set", "b=2", "--no-install"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^ {2}unchanged preset\.yaml$/m);
  assert.match(r.out, /^ {2}kept +t\.md \(differs from the package\); the fresh copy is t\.md\.new/m);
  assert.match(r.out, /no record of an earlier install: every file that differs from the package was kept/);
  assert.equal(fs.readFileSync(transit(project, "t.md"), "utf8"), "my own\n");
});

test("S5: an unreadable or malformed record counts as none", async () => {
  const pkg = makePackage(s5Version("0.1.0"), "demo-v1");
  const project = makeProjectDir();
  writeFiles(transit(project), { [INSTALL_RECORD]: "{not json", "t.md": "mine\n" });
  const r = await install(pkg, project, ["--yes", "--set", "a=1", "--set", "b=2", "--no-install"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\(first install\)/);
  assert.match(r.out, /no record of an earlier install/);
});

test("S6: by name and version from the library", async () => {
  const library = freshDir("library");
  writeFiles(path.join(library, "demo"), {
    "package.yaml": `format: 1\nname: demo\nversion: "1.2.3"\n${REQUIRES}`,
    "preset.yaml": PRESET,
    "rosters/agent/roster.yaml": ROSTER,
    "capsules/agent/murmur.yaml": "name: agent\nversion: \"0.1.0\"\n",
    "templates/briefing.md": "{{ card }}\n",
  });
  writeFiles(path.join(library, "plain"), { "preset.yaml": PRESET });
  for (const source of ["demo", "demo@1.2.3"]) {
    const project = makeProjectDir();
    const r = await install(source, project, ["--yes", "--no-install"], { presetLibrary: library });
    assert.equal(r.code, 0, `${source}: ${r.err}`);
    assert.deepEqual(record(project).package, { name: "demo", version: "1.2.3" });
  }
  let project = makeProjectDir();
  assertRefusedBeforeWriting(await install("demo@9.9.9", project, ["--yes"], { presetLibrary: library }), project, /the library holds demo 1\.2\.3, not 9\.9\.9/);
  project = makeProjectDir();
  assertRefusedBeforeWriting(await install("nothere", project, ["--yes"], { presetLibrary: library }), project, /holds no package nothere; it holds demo, plain/);

  // A library folder whose package.yaml names another package is refused.
  writeFiles(path.join(library, "misnamed"), { "package.yaml": 'format: 1\nname: something\nversion: "1.0.0"\n', "preset.yaml": PRESET });
  project = makeProjectDir();
  assertRefusedBeforeWriting(await install("misnamed", project, ["--yes"], { presetLibrary: library }), project, /names the package something, but the library folder is misnamed/);
});

test("a nexus without presets refuses a name and says where to get them", () => {
  assert.equal(defaultPresetLibrary("/opt/node/lib/node_modules/@murmur-nexus/nexus-cli/dist/index.js"), null);
  const r = resolveSource("research", REPO, null);
  assert.ok(!r.ok);
  assert.match(r.message, /^research is not a file or a folder, and this nexus comes without presets: clone https:\/\/github\.com\/murmur-nexus\/nexus /);
});

test("S6: from source, the default library is the repo's presets/transit", () => {
  assert.equal(defaultPresetLibrary(), path.join(REPO, "presets", "transit"));
});

test("a project that is not a folder, or a card's workspace, is refused before writing", async () => {
  const pkg = oneParam(`  - { name: x, type: text, question: "X?", default: v }\n`);
  const r = await install(pkg, path.join(TMP, "missing-project"), ["--yes"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /no project folder at/);
  assert.match(r.err, /nothing was written/);
});

test("create: true makes an absent directory only once everything else holds, and reports it", async () => {
  const target = path.join(TMP, "made-by-install", "vendor");
  const pkg = oneParam(`  - { name: vendor, type: path, question: "Vendor?", default: ${target}, create: true }\n  - { name: must, type: text, question: "Must?" }\n`, {
    "notes.md": "vendor at {{ param.vendor }}\n",
  });
  const project = makeProjectDir();
  const refused = await install(pkg, project, ["--yes"]);
  assertRefusedBeforeWriting(refused, project, /parameter must: has no value/);
  assert.equal(fs.existsSync(target), false, "a refused install makes no folder");
  const r = await install(pkg, project, ["--yes", "--set", "must=x", "--no-install"]);
  assert.equal(r.code, 0, r.err);
  assert.ok(fs.statSync(target).isDirectory());
  assert.match(r.out, new RegExp(`^ {2}created +${target.replaceAll("/", "\\/")}$`, "m"));
});

test("~ expands against the installing user's home", async () => {
  fs.mkdirSync(path.join(process.env.HOME!, ".tool"), { recursive: true });
  const pkg = oneParam(`  - { name: tool, type: path, question: "Tool?", default: ~/.tool, exists: directory }\n`, { "notes.md": "at {{ param.tool }}\n" });
  const project = makeProjectDir();
  const r = await install(pkg, project, ["--yes", "--no-install"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.readFileSync(transit(project, "notes.md"), "utf8"), `at ${path.join(process.env.HOME!, ".tool")}\n`);
});

test("default_from git: the origin's github repository, origin's HEAD branch and user.email", async () => {
  const project = makeProjectDir();
  const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "git@github.com:example/tally.git");
  git("config", "user.email", "me@example.invalid");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  const pkg = oneParam(
    [
      `  - { name: repo, type: text, question: "Repo?", default_from: "git:origin-github-repo" }`,
      `  - { name: trunk, type: text, question: "Trunk?", default: main, default_from: "git:origin-head-branch" }`,
      `  - { name: email, type: text, question: "Email?", default_from: "git:user-email" }`,
      "",
    ].join("\n"),
  );
  const r = await install(pkg, project, ["--yes", "--no-install"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(record(project).values, { repo: "example/tally", trunk: "trunk", email: "me@example.invalid" });
  assert.match(r.out, /^ {2}repo +example\/tally +from origin$/m);
});
