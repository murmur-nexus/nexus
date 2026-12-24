// 20c52f1a: `nexus transit preset verify` against stub mur. Packages are built in temporary
// folders and installed with `preset install` (artifact pins faked through
// `io.presetInstall.run`); verify then reads the board's files and the install record.
// V1–V13 are the card's scenarios; the unit tests pin `isBoardOwnPath` and `blockingFolder`.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { BOARD_GITIGNORE_TEXT } from "../src/transit/board/gitignore.js";
import { runTransitCli } from "../src/transit/cli.js";
import { TRANSIT_USAGE, TRANSIT_USAGE_HINT } from "../src/transit/usage.js";
import type { TransitCliIo } from "../src/transit/command.js";
import { blockingFolder, INSTALL_RECORD, installSource, isBoardOwnPath, type InstallRecord } from "../src/transit/presetPackage/index.js";
import { recordPath } from "../src/transit/workspace/records.js";
import { installMurStub } from "./support/murStub.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-verify-test-")));
const ORIGINAL_HOME = process.env.HOME;
process.env.HOME = path.join(TMP, "home");
fs.mkdirSync(process.env.HOME);
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  process.env.HOME = ORIGINAL_HOME;
  fs.rmSync(TMP, { recursive: true, force: true });
});

/** An empty library, so a source that is not a path never reaches nexus's own presets. */
const LIBRARY = path.join(TMP, "library");
fs.mkdirSync(LIBRARY);

let counter = 0;
function freshDir(name: string): string {
  const dir = path.join(TMP, `${name}-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

type FileSpec = string | { text: string; mode: number };

function writeFiles(dir: string, files: Record<string, FileSpec>): void {
  for (const [rel, spec] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof spec === "string" ? spec : spec.text);
    if (typeof spec !== "string") fs.chmodSync(file, spec.mode);
  }
}

function makePackage(files: Record<string, FileSpec>, name = "pkg"): string {
  const dir = freshDir(name);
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

const MANIFEST = `name: agent
version: "0.1.0"
runtime: capsule
artifacts:
  - name: murmur/tool-github
    runtime: tool
    version: "0.6.0"
    gateway:
      endpoint: https://api.github.com
      api_key: \${{{ credential.github }}}
    config:
      repo: "{{ param.repo }}"
      allow_merge: "{{ param.merge }}"
`;

function packageYaml(version = "0.1.0", extraParameters = ""): string {
  return `format: 1
name: demo
version: "${version}"
parameters:
  - { name: repo, type: text, question: "Repo?" }
  - { name: merge, type: boolean, question: "Merge?", default: true }
${extraParameters}credentials:
  - name: github
    default: GITHUB_TOKEN
requires: { mur: ">=0.18.0" }
`;
}

/** A parameter in a YAML file and in text files, a boolean, a credential, a manifest with a lock, a template and an executable script. */
function demoFiles(): Record<string, FileSpec> {
  return {
    "package.yaml": packageYaml(),
    "preset.yaml": PRESET,
    "rosters/agent/roster.yaml": "roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsules/agent\n    entry: true\n",
    "capsules/agent/murmur.yaml": MANIFEST,
    "capsules/agent/murmur.lock": "lock_version: 3\nartifacts: []\n",
    "templates/briefing.md": "# Briefing\n\n{{ card }}\n\nRepository: {{ param.repo }}\n",
    "templates/other.md": "# Other\n",
    "scripts/go.sh": { text: "#!/bin/sh\necho {{ param.repo }}\n", mode: 0o755 },
    "scripts/lib.sh": "#!/bin/sh\n: lib\n",
  };
}

const RECORDED = [
  "capsules/agent/murmur.lock",
  "capsules/agent/murmur.yaml",
  "preset.yaml",
  "rosters/agent/roster.yaml",
  "scripts/go.sh",
  "scripts/lib.sh",
  "templates/briefing.md",
  "templates/other.md",
];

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

function transit(project: string, ...rel: string[]): string {
  return path.join(project, ".nexus", "transit", ...rel);
}

function record(project: string): InstallRecord {
  return JSON.parse(fs.readFileSync(transit(project, INSTALL_RECORD), "utf8")) as InstallRecord;
}

/** A project with the demo package installed with `repo=acme/tool` and `github=GH_TOKEN_X`. */
async function installedBoard(files: Record<string, FileSpec> = demoFiles()): Promise<{ pkg: string; project: string }> {
  const pkg = makePackage(files);
  const project = freshDir("project");
  const r = await install(pkg, project, ["--set", "repo=acme/tool", "--credential", "github=GH_TOKEN_X"]);
  assert.ok(fs.existsSync(transit(project, INSTALL_RECORD)), `${r.out}\n${r.err}`);
  return { pkg, project };
}

/** V2's changes: one recorded file edited, one deleted, one replaced by a symlink, and one new file. */
function applyV2(project: string): void {
  fs.appendFileSync(transit(project, "templates", "briefing.md"), "edited\n");
  fs.rmSync(transit(project, "scripts", "lib.sh"));
  const target = path.join(freshDir("elsewhere"), "go.sh");
  fs.copyFileSync(transit(project, "scripts", "go.sh"), target);
  fs.rmSync(transit(project, "scripts", "go.sh"));
  fs.symlinkSync(target, transit(project, "scripts", "go.sh"));
  fs.writeFileSync(transit(project, "notes.md"), "mine\n");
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

function lastLine(out: string): string {
  const lines = out.trimEnd().split("\n");
  return lines[lines.length - 1];
}

// ── Unit tests ──────────────────────────────────────────────────────────────

test("isBoardOwnPath: the board's own paths, and none of an install's", () => {
  const board = Buffer.from(BOARD_GITIGNORE_TEXT);
  for (const rel of [
    INSTALL_RECORD,
    ".preset-install.local.json",
    ".operator-init.json",
    "board/content.doltlite",
    "docs/card-1/plan.md",
    "operators/op/murmur.yaml",
    "scripts/crd_abc/log.txt",
    "cards/crd_x.toml",
    "workspace-locations.json",
    "capsules/agent/murmur.nexus-launch.yaml",
    "capsules/agent/murmur.nexus-chat.yaml",
    "capsules/agent/murmur.nexus-model-0123456789ab.yaml",
    "murmur.nexus-launch.yaml",
    "capsules/agent/.murmur/x",
    ".git/x",
    "capsules/.git/HEAD",
  ]) {
    assert.equal(isBoardOwnPath(rel, null), true, rel);
  }
  assert.equal(isBoardOwnPath(".gitignore", board), true);
  for (const rel of ["capsules/agent/murmur.yaml", "scripts/lib.sh", "cards.md", "capsules/agent/murmur.nexus-model-xyz.yaml", "templates/.gitignore"]) {
    assert.equal(isBoardOwnPath(rel, null), false, rel);
  }
  assert.equal(isBoardOwnPath(".gitignore", Buffer.from("node_modules/\n")), false);
  assert.equal(isBoardOwnPath(".gitignore", null), false);
  assert.equal(isBoardOwnPath("templates/.gitignore", board), false, "only the top-level .gitignore is the board's");
});

test("blockingFolder: absent parts do not block; a symlinked folder and a file in the way do; nothing is made", () => {
  const root = freshDir("block");
  assert.equal(blockingFolder(root, root), null);
  assert.equal(blockingFolder(root, path.join(root, "a", "b", "c")), null);
  assert.equal(fs.existsSync(path.join(root, "a")), false, "nothing is created");
  fs.mkdirSync(path.join(root, "real", "sub"), { recursive: true });
  assert.equal(blockingFolder(root, path.join(root, "real", "sub", "absent", "deeper")), null);
  fs.symlinkSync(path.join(root, "real"), path.join(root, "link"));
  assert.equal(blockingFolder(root, path.join(root, "link", "sub")), path.join(root, "link"));
  fs.writeFileSync(path.join(root, "real", "file"), "x");
  assert.equal(blockingFolder(root, path.join(root, "real", "file", "below")), path.join(root, "real", "file"));
  assert.deepEqual(fs.readdirSync(root).sort(), ["link", "real"]);
});

// ── Scenarios ───────────────────────────────────────────────────────────────

test("V1: a freshly installed board verifies: every recorded file same, exit 0", async () => {
  const { pkg, project } = await installedBoard();
  assert.deepEqual(Object.keys(record(project).files).sort(), RECORDED);
  const r = await verify(project);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.equal(r.err, "");
  const lines = r.out.trimEnd().split("\n");
  assert.equal(lines[0], `nexus transit preset verify: ${transit(project)}, installed from demo 0.1.0 (${pkg})`);
  assert.equal(lines[1], "files");
  const rows = section(r.out, /^files$/);
  assert.deepEqual(rows, RECORDED.map((p) => ["same", p]));
  assert.match(r.out, /^ {2}same {6}preset\.yaml$/m, "the word is padded to 9 characters and a space");
  assert.equal(lastLine(r.out), `matches: ${RECORDED.length} files as installed`);
});

test("V2: an edited, a deleted and a symlinked recorded file and a new file: changed ×2, missing, extra, exit 1", async () => {
  const { project } = await installedBoard();
  applyV2(project);
  const r = await verify(project);
  assert.equal(r.code, 1, `${r.out}\n${r.err}`);
  assert.equal(r.err, "");
  const rows = section(r.out, /^files$/);
  assert.deepEqual(rowsOf(rows, "changed"), ["scripts/go.sh", "templates/briefing.md"]);
  assert.deepEqual(rowsOf(rows, "missing"), ["scripts/lib.sh"]);
  assert.deepEqual(rowsOf(rows, "extra"), ["notes.md"]);
  assert.deepEqual(rowsOf(rows, "same"), ["capsules/agent/murmur.lock", "capsules/agent/murmur.yaml", "preset.yaml", "rosters/agent/roster.yaml", "templates/other.md"]);
  // Order: same, changed, missing, extra.
  assert.deepEqual(
    rows.map(([w]) => w),
    ["same", "same", "same", "same", "same", "changed", "changed", "missing", "extra"],
  );
  assert.equal(lastLine(r.out), "differs: 2 changed, 1 missing, 1 extra");
});

interface Entry {
  type: string;
  bytes?: string;
  link?: string;
  mode: number;
  mtimeMs: number;
}

/** Every path under `dir`: type, bytes (files), target (symlinks), mode and mtime. */
function snapshot(dir: string): Map<string, Entry> {
  const out = new Map<string, Entry>();
  const walk = (abs: string, rel: string) => {
    const st = fs.lstatSync(abs);
    const e: Entry = { type: st.isFile() ? "file" : st.isDirectory() ? "dir" : st.isSymbolicLink() ? "link" : "other", mode: st.mode, mtimeMs: st.mtimeMs };
    if (st.isFile()) e.bytes = fs.readFileSync(abs).toString("base64");
    if (st.isSymbolicLink()) e.link = fs.readlinkSync(abs);
    out.set(rel, e);
    if (st.isDirectory()) for (const name of fs.readdirSync(abs)) walk(path.join(abs, name), rel === "" ? name : `${rel}/${name}`);
  };
  walk(dir, "");
  return out;
}

test("V3: verify writes nothing: not under the project, not in the temporary folder", async () => {
  const { pkg, project } = await installedBoard();
  applyV2(project);
  const edited = makePackage({ ...demoFiles(), "templates/other.md": "# Other, edited\n" }, "pkg-edited");
  const tmpdir = freshDir("tmpdir");
  const before = snapshot(project);
  const originalTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = tmpdir;
  try {
    assert.equal(os.tmpdir(), tmpdir);
    for (const extra of [[], ["--json"], ["--package", pkg], ["--package", edited, "--json"], ["--package", pkg, "--set", "repo=x/y"]]) {
      const r = await verify(project, ...extra);
      assert.equal(r.code, 1, `${extra.join(" ")}: ${r.out}\n${r.err}`);
    }
  } finally {
    if (originalTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmpdir;
  }
  assert.deepEqual(snapshot(project), before);
  assert.deepEqual(fs.readdirSync(tmpdir), [], "nothing in the temporary folder");

  const bare = freshDir("bare");
  const r = await verify(bare);
  assert.equal(r.code, 3);
  const withPackage = await verify(bare, "--package", pkg);
  assert.equal(withPackage.code, 3);
  assert.equal(fs.existsSync(path.join(bare, ".nexus")), false, "a project with no .nexus/transit/ still has none");
});

test("V4: exit codes 0, 1, 3, each usage error 2 with the hint, --help 0", async () => {
  const { pkg, project } = await installedBoard();
  assert.equal((await verify(project)).code, 0);
  assert.equal((await verify(project, "--package", pkg)).code, 0);
  fs.writeFileSync(transit(project, "notes.md"), "mine\n");
  assert.equal((await verify(project)).code, 1);
  assert.equal((await verify(freshDir("empty"))).code, 3);

  const usages: [string[], RegExp][] = [
    [["--bogus"], /Unknown option '--bogus'/],
    [["stray"], /unexpected argument "stray"/],
    [["--package", pkg, "--set", "repo"], /--set takes <name>=<value>, got "repo"/],
    [["--package", pkg, "--set", "=x"], /--set takes <name>=<value>, got "=x"/],
    [["--package", pkg, "--set", "repo=a/b", "--set", "repo=c/d"], /--set repo is given twice/],
    [["--set", "repo=a/b"], /--set needs --package/],
  ];
  for (const [extra, pattern] of usages) {
    const r = await verify(project, ...extra);
    assert.equal(r.code, 2, `${extra.join(" ")}: ${r.err}`);
    assert.equal(r.out, "");
    const lines = r.err.trimEnd().split("\n");
    assert.match(lines[0], /^nexus transit preset verify: /);
    assert.match(lines[0], pattern);
    assert.equal(lines[1], TRANSIT_USAGE_HINT);
    const j = await verify(project, ...extra, "--json");
    assert.equal(j.code, 2);
    assert.equal(j.err, "");
    assert.equal(JSON.parse(j.out).error.code, "usage");
  }

  for (const h of ["--help", "-h"]) {
    const help = await cli(["preset", "verify", h]);
    assert.equal(help.code, 0);
    assert.equal(help.out, TRANSIT_USAGE);
  }
  const none = await cli(["preset"]);
  assert.equal(none.code, 2);
  assert.match(none.err, /nexus transit preset: name a subcommand: install, verify, needs or pack\n/);
  const unknown = await cli(["preset", "check"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /unknown subcommand "check"; subcommands: install, verify, needs, pack\n/);
});

test("V5: --json prints one document whose lists equal the text output's", async () => {
  for (const changed of [false, true]) {
    const { pkg, project } = await installedBoard();
    if (changed) applyV2(project);
    for (const extra of [[], ["--package", pkg]]) {
      const text = await verify(project, ...extra);
      const j = await verify(project, ...extra, "--json");
      assert.equal(j.err, "");
      assert.equal(j.code, text.code);
      assert.equal(j.out.split("\n").length, 2, "one line");
      const doc = JSON.parse(j.out);
      assert.deepEqual(Object.keys(doc), ["transitDir", "installed", "machine", "files", "presetProblems", "package", "matches", "exitCode"]);
      assert.equal(doc.transitDir, transit(project));
      const rec = record(project);
      assert.deepEqual(doc.installed, { package: rec.package.name, version: rec.package.version, source: installSource(transit(project)) });
      assert.deepEqual(doc.presetProblems, []);
      assert.deepEqual(doc.machine, { recorded: true, parameters: rec.machineParameters, files: rec.machineFiles });
      const rows = section(text.out, /^files$/);
      assert.deepEqual(doc.files, { same: rowsOf(rows, "same"), changed: rowsOf(rows, "changed"), missing: rowsOf(rows, "missing"), extra: rowsOf(rows, "extra") });
      if (extra.length === 0) assert.equal(doc.package, null);
      else {
        const p = section(text.out, /^package /);
        assert.deepEqual(doc.package, {
          dir: pkg,
          name: "demo",
          version: "0.1.0",
          same: rowsOf(p, "same"),
          differs: rowsOf(p, "differs"),
          missing: rowsOf(p, "missing"),
          notInPackage: rowsOf(p, "not in package"),
        });
      }
      assert.equal(doc.matches, !changed);
      assert.equal(doc.exitCode, j.code);
      assert.equal(j.code, changed ? 1 : 0);
    }
  }
});

test("V6: the board's own files are never extra; another .gitignore is; a shipped .gitignore is recorded", async () => {
  const { project } = await installedBoard();
  // `ls` refuses a project with no board yet; `add` makes the board (board/ and .gitignore).
  const add = await cli(["add", "a card", "--project", project]);
  assert.equal(add.code, 0, add.err);
  assert.ok(fs.existsSync(transit(project, "board")), "the board command opened the board");
  assert.equal(fs.readFileSync(transit(project, ".gitignore"), "utf8"), BOARD_GITIGNORE_TEXT);
  writeFiles(transit(project), {
    "cards/crd_x.toml": "x",
    "docs/card-1/plan.md": "x",
    "operators/op/murmur.yaml": "x",
    ".operator-init.json": "{}",
    "scripts/crd_abc/log.txt": "x",
    "capsules/agent/murmur.nexus-launch.yaml": "x",
    "capsules/agent/murmur.nexus-chat.yaml": "x",
    "capsules/agent/murmur.nexus-model-0123456789ab.yaml": "x",
    "workspace-locations.json": "{}",
    "capsules/agent/.murmur/x": "x",
    ".git/x": "x",
  });
  const r = await verify(project);
  assert.equal(r.code, 0, r.out);
  assert.equal(lastLine(r.out), `matches: ${RECORDED.length} files as installed`);

  fs.writeFileSync(transit(project, ".gitignore"), "node_modules/\n");
  const other = await verify(project);
  assert.equal(other.code, 1);
  assert.deepEqual(rowsOf(section(other.out, /^files$/), "extra"), [".gitignore"]);

  const shipped = await installedBoard({ ...demoFiles(), ".gitignore": "*.log\n" });
  assert.ok(Object.hasOwn(record(shipped.project).files, ".gitignore"));
  assert.equal((await verify(shipped.project)).code, 0);
  fs.writeFileSync(transit(shipped.project, ".gitignore"), BOARD_GITIGNORE_TEXT);
  const changed = await verify(shipped.project);
  assert.equal(changed.code, 1);
  assert.deepEqual(rowsOf(section(changed.out, /^files$/), "changed"), [".gitignore"], "a recorded .gitignore is judged like any file");
});

test("V7: the .new a reinstall writes beside an edited file is extra, marked as the fresh copy", async () => {
  const { pkg, project } = await installedBoard();
  fs.appendFileSync(transit(project, "scripts", "lib.sh"), "# mine\n");
  const re = await install(pkg, project);
  assert.match(re.out, /^ {2}kept +scripts\/lib\.sh/m);
  assert.ok(fs.existsSync(transit(project, "scripts", "lib.sh.new")));
  const r = await verify(project);
  assert.equal(r.code, 1);
  assert.deepEqual(rowsOf(section(r.out, /^files$/), "changed"), ["scripts/lib.sh"]);
  assert.match(r.out, /^ {2}extra {5}scripts\/lib\.sh\.new \(the fresh copy preset install wrote beside a changed file\)$/m);
  assert.equal(lastLine(r.out), "differs: 1 changed, 1 extra");
  const j = JSON.parse((await verify(project, "--json")).out);
  assert.deepEqual(j.files.extra, ["scripts/lib.sh.new"], "extra holds plain paths");
});

const CARD_ID = "crd_0123456789ab7abc80123456789abcde";

test("V8: nothing to compare with: exit 3, the message on stderr, no file listed", async () => {
  const noTransit = freshDir("no-transit");
  const handCopied = freshDir("hand-copied");
  writeFiles(transit(handCopied), { "preset.yaml": PRESET });
  const notJson = freshDir("not-json");
  writeFiles(transit(notJson), { "preset.yaml": PRESET, [INSTALL_RECORD]: "{not json" });
  const aFile = path.join(freshDir("file-holder"), "file.txt");
  fs.writeFileSync(aFile, "x");
  const root = freshDir("workspaces");
  const workspace = path.join(root, CARD_ID);
  fs.mkdirSync(workspace);
  fs.mkdirSync(path.dirname(recordPath(root, CARD_ID)), { recursive: true });
  fs.writeFileSync(recordPath(root, CARD_ID), "{}");

  const cases: [string, string, string][] = [
    [
      noTransit,
      "no-install-record",
      `no install record at ${transit(noTransit, INSTALL_RECORD)}: these files were not placed by nexus transit preset install, so there is nothing to compare them with`,
    ],
    [
      handCopied,
      "no-install-record",
      `no install record at ${transit(handCopied, INSTALL_RECORD)}: these files were not placed by nexus transit preset install, so there is nothing to compare them with`,
    ],
    [notJson, "bad-install-record", `the install record ${transit(notJson, INSTALL_RECORD)} does not read`],
    [aFile, "no-install-record", `no project folder at ${aFile}`],
    [workspace, "workspace-project", `${workspace} is card ${CARD_ID}'s workspace, not a board's project; run nexus transit from the project whose board made it`],
  ];
  for (const [project, code, message] of cases) {
    const r = await verify(project);
    assert.equal(r.code, 3, `${project}: ${r.out}${r.err}`);
    assert.equal(r.out, "", "no file line");
    assert.equal(r.err, `nexus transit preset verify: ${message}\n`);
    const j = await verify(project, "--json");
    assert.equal(j.code, 3);
    assert.equal(j.err, "");
    assert.deepEqual(JSON.parse(j.out), { error: { code, message } });
  }
  const withPackage = await verify(noTransit, "--package", "somewhere");
  assert.match(withPackage.err, /so there is nothing to compare them with, and no recorded values to render somewhere with$/m);
});

test("V9: --package on an edited copy: differs, missing, not in package; the original matches", async () => {
  const { pkg, project } = await installedBoard();
  const plain = await verify(project);
  const copy = freshDir("pkg-next");
  fs.cpSync(pkg, copy, { recursive: true });
  fs.writeFileSync(path.join(copy, "package.yaml"), packageYaml("0.2.0"));
  fs.appendFileSync(path.join(copy, "templates", "other.md"), "more\n");
  fs.writeFileSync(path.join(copy, "scripts", "probe.sh"), "#!/bin/sh\n");
  fs.rmSync(path.join(copy, "scripts", "lib.sh"));

  const r = await verify(project, "--package", copy);
  assert.equal(r.code, 1, `${r.out}\n${r.err}`);
  assert.deepEqual(section(r.out, /^files$/), section(plain.out, /^files$/), "the files section is unchanged");
  assert.match(r.out, new RegExp(`^package ${copy.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(demo 0\\.2\\.0\\)$`, "m"));
  const p = section(r.out, /^package /);
  assert.deepEqual(rowsOf(p, "differs"), ["templates/other.md"]);
  assert.deepEqual(rowsOf(p, "missing"), ["scripts/probe.sh"]);
  assert.deepEqual(rowsOf(p, "not in package"), ["scripts/lib.sh"]);
  assert.match(r.out, /^ {2}not in package scripts\/lib\.sh$/m);
  assert.deepEqual(
    p.map(([w]) => w),
    ["same", "same", "same", "same", "same", "same", "differs", "missing", "not in package"],
  );
  assert.equal(lastLine(r.out), "differs: against the package 1 differs, 1 missing, 1 not in package");

  const original = await verify(project, "--package", pkg);
  assert.equal(original.code, 0, original.out);
  assert.equal(lastLine(original.out), `matches: ${RECORDED.length} files as installed and as in the package`);
});

test("V10: --package renders with the recorded values and credential variables; --set overrides one", async () => {
  const { pkg, project } = await installedBoard();
  const rec = record(project);
  assert.deepEqual(rec.values, { repo: "acme/tool", merge: true });
  assert.deepEqual(rec.credentials, { github: "GH_TOKEN_X" });
  assert.match(fs.readFileSync(transit(project, "capsules", "agent", "murmur.yaml"), "utf8"), /\$\{GH_TOKEN_X\}/);
  const same = await verify(project, "--package", pkg);
  assert.equal(same.code, 0, same.out);
  const other = await verify(project, "--package", pkg, "--set", "repo=other/name");
  assert.equal(other.code, 1, other.out);
  assert.deepEqual(section(other.out, /^files$/), RECORDED.map((p) => ["same", p]));
  const p = section(other.out, /^package /);
  assert.deepEqual(rowsOf(p, "differs"), ["capsules/agent/murmur.yaml", "scripts/go.sh", "templates/briefing.md"]);
  assert.deepEqual(rowsOf(p, "same"), ["capsules/agent/murmur.lock", "preset.yaml", "rosters/agent/roster.yaml", "scripts/lib.sh", "templates/other.md"]);
});

test("V11: a --package that does not read or render, or no record, exits 3 with no file section", async () => {
  const { pkg, project } = await installedBoard();
  const broken = makePackage({ ...demoFiles(), "package.yaml": "format: 99\nname: demo\n" }, "pkg-broken");
  const needs = makePackage({ ...demoFiles(), "package.yaml": packageYaml("0.2.0", '  - { name: owner, type: text, question: "Owner?" }\n') }, "pkg-needs");
  const missingPath = path.join(TMP, "no-such-package");
  const bare = freshDir("bare");
  const cases: [string, string[], string, RegExp][] = [
    [project, ["--package", missingPath], "bad-package", /./],
    [project, ["--package", broken], "bad-package", /format/],
    [project, ["--package", needs], "bad-package", /^nexus transit preset verify: parameter owner: has no value and no default; give it with --set owner=<value>$/m],
    [bare, ["--package", pkg], "no-install-record", /no install record at/],
  ];
  for (const [p, extra, code, pattern] of cases) {
    const r = await verify(p, ...extra);
    assert.equal(r.code, 3, `${extra.join(" ")}: ${r.out}${r.err}`);
    assert.equal(r.out, "");
    assert.match(r.err, pattern);
    for (const l of r.err.trimEnd().split("\n")) assert.match(l, /^nexus transit preset verify: /);
    const j = await verify(p, ...extra, "--json");
    assert.equal(j.code, 3);
    assert.equal(j.err, "");
    assert.equal(JSON.parse(j.out).error.code, code);
  }
});

/** Each `files` line of an install's output: path → action. */
function installActions(out: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const l of out.split("\n")) {
    const r = /^ {2}(wrote|unchanged|refreshed|kept|left|blocked) +([^ :]+)/.exec(l);
    if (r !== null) m.set(r[2], r[1]);
  }
  return m;
}

function copyProject(src: string): string {
  const dst = path.join(TMP, `copy-${++counter}`);
  fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
  return dst;
}

test("V12: verify agrees with what a reinstall would do, for every recorded path", async () => {
  const { pkg, project } = await installedBoard();
  applyV2(project);
  // A recorded file whose folder on the way is now a symlink.
  const moved = path.join(freshDir("moved"), "agent");
  fs.cpSync(transit(project, "capsules", "agent"), moved, { recursive: true });
  fs.rmSync(transit(project, "capsules", "agent"), { recursive: true });
  fs.symlinkSync(moved, transit(project, "capsules", "agent"));

  const doc = JSON.parse((await verify(project, "--json")).out);
  assert.deepEqual(doc.files.changed, ["capsules/agent/murmur.lock", "capsules/agent/murmur.yaml", "scripts/go.sh", "templates/briefing.md"]);
  const copy = copyProject(project);
  const re = await install(installSource(transit(project)), copy);
  const actions = installActions(re.out);
  const allowed: Record<string, string[]> = { same: ["unchanged", "refreshed"], changed: ["kept", "blocked"], missing: ["wrote"] };
  for (const rel of Object.keys(record(project).files)) {
    const verdict = (["same", "changed", "missing"] as const).find((k) => doc.files[k].includes(rel))!;
    assert.ok(allowed[verdict].includes(actions.get(rel)!), `${rel}: verify ${verdict}, install ${actions.get(rel)}\n${re.out}`);
  }
  assert.equal(actions.get("capsules/agent/murmur.yaml"), "blocked");
  assert.equal(actions.get("scripts/go.sh"), "kept");

  // Against an edited copy of the package: one same file edited (refreshed), one added (wrote), one removed (left).
  const edited = freshDir("pkg-edited");
  fs.cpSync(pkg, edited, { recursive: true });
  fs.writeFileSync(path.join(edited, "package.yaml"), packageYaml("0.2.0"));
  fs.appendFileSync(path.join(edited, "templates", "other.md"), "more\n");
  fs.writeFileSync(path.join(edited, "templates", "added.md"), "# Added\n");
  fs.rmSync(path.join(edited, "scripts", "lib.sh"));
  const pdoc = JSON.parse((await verify(project, "--package", edited, "--json")).out);
  const copy2 = copyProject(project);
  const re2 = await install(edited, copy2);
  const actions2 = installActions(re2.out);
  const allowed2: Record<string, string[]> = { same: ["unchanged"], differs: ["refreshed", "kept", "blocked"], missing: ["wrote"], notInPackage: ["left"] };
  let seen = 0;
  for (const verdict of ["same", "differs", "missing", "notInPackage"] as const) {
    for (const rel of pdoc.package[verdict] as string[]) {
      seen++;
      assert.ok(allowed2[verdict].includes(actions2.get(rel)!), `${rel}: verify ${verdict}, install ${actions2.get(rel)}\n${re2.out}`);
    }
  }
  assert.equal(seen, actions2.size, "every install line has a verify verdict");
  assert.deepEqual(pdoc.package.same, ["preset.yaml", "rosters/agent/roster.yaml"]);
  assert.equal(actions2.get("templates/other.md"), "refreshed");
  assert.equal(actions2.get("templates/added.md"), "wrote");
  assert.equal(actions2.get("scripts/lib.sh"), "left");
});

test("V13: TRANSIT_USAGE has the preset verify line and paragraph", () => {
  assert.match(TRANSIT_USAGE, /^ {4}\$ nexus transit preset verify \[--project <dir>\] \[--package <source> \[--set <name>=<value>\]\.\.\.\] \[--json\]$/m);
  assert.match(TRANSIT_USAGE, /^ {4}preset verify {2}/m);
});

// ── 3ff5c639: machine files ────────────────────────────────────────────────

/** The demo package with a path parameter `data_dir` used in the manifest (a machine file) and the preset file. */
function machineFiles(dataDir: string): Record<string, FileSpec> {
  const files = demoFiles();
  files["package.yaml"] = packageYaml("0.1.0", `  - { name: data_dir, type: path, question: "Data?", default: ${dataDir}, exists: directory }\n`);
  files["capsules/agent/murmur.yaml"] = `${MANIFEST}      data: "{{ param.data_dir }}"\n`;
  files["preset.yaml"] = PRESET.replace("advance_on: executor_success", 'workspace_provider: { type: tmpdir, config: { root: "{{ param.data_dir }}/work" } }\n    advance_on: executor_success');
  return files;
}

test("V14: machine files are judged against this machine's record; the JSON names the machine block", async () => {
  const data = freshDir("data");
  const { pkg, project } = await installedBoard(machineFiles(data));
  const rec = record(project);
  assert.deepEqual(rec.machineFiles, ["capsules/agent/murmur.yaml"]);
  assert.ok(!Object.hasOwn(rec.files, "capsules/agent/murmur.yaml"));
  const ok = await verify(project, "--json");
  assert.equal(ok.code, 0, ok.out);
  const doc = JSON.parse(ok.out);
  assert.deepEqual(doc.machine, { recorded: true, parameters: ["data_dir"], files: ["capsules/agent/murmur.yaml"] });
  assert.equal(doc.installed.source, pkg);
  assert.ok(doc.files.same.includes("capsules/agent/murmur.yaml"));
  assert.ok(doc.files.same.includes("preset.yaml"));
  // Against the package: the preset with its placeholder, the manifest rendered for this machine.
  const withPackage = await verify(project, "--package", pkg, "--json");
  assert.equal(withPackage.code, 0, withPackage.out);
  assert.deepEqual(JSON.parse(withPackage.out).package.differs, []);

  // A hand edit of the machine file is changed.
  fs.appendFileSync(transit(project, "capsules", "agent", "murmur.yaml"), "# mine\n");
  const edited = JSON.parse((await verify(project, "--json")).out);
  assert.deepEqual(edited.files.changed, ["capsules/agent/murmur.yaml"]);
});

test("V15: no machine record (a fresh clone): a machine file present is changed, one absent is missing, and the text names the install", async () => {
  const data = freshDir("data");
  const { project } = await installedBoard(machineFiles(data));
  fs.rmSync(transit(project, ".preset-install.local.json"));
  const present = await verify(project);
  assert.equal(present.code, 1, present.out);
  assert.deepEqual(rowsOf(section(present.out, /^files$/), "changed"), ["capsules/agent/murmur.yaml"]);
  assert.match(present.out.split("\n")[1], new RegExp(`^this machine has no \\.preset-install\\.local\\.json, so its machine files are not installed here: run nexus transit preset install demo --project ${project}$`));
  fs.rmSync(transit(project, "capsules", "agent", "murmur.yaml"));
  const absent = await verify(project, "--json");
  assert.equal(absent.code, 1);
  const doc = JSON.parse(absent.out);
  assert.deepEqual(doc.files.missing, ["capsules/agent/murmur.yaml"]);
  assert.deepEqual(doc.machine, { recorded: false, parameters: ["data_dir"], files: ["capsules/agent/murmur.yaml"] });
  assert.equal(doc.installed.source, "");
});

test("V16: an old-layout record verifies as before: every file as recorded, its source, and no machine block", async () => {
  const data = freshDir("data");
  const { pkg, project } = await installedBoard(machineFiles(data));
  const tracked = record(project) as unknown as Record<string, any>;
  const local = JSON.parse(fs.readFileSync(transit(project, ".preset-install.local.json"), "utf8"));
  const fullPreset = fs.readFileSync(transit(project, "preset.yaml"), "utf8").replace("{{ param.data_dir }}", data);
  fs.writeFileSync(transit(project, "preset.yaml"), fullPreset);
  const { createHash } = await import("node:crypto");
  const old = {
    presetInstall: 1,
    package: tracked.package,
    source: local.source,
    preset: tracked.preset,
    values: { ...tracked.values, ...local.values },
    credentials: tracked.credentials,
    files: { ...tracked.files, ...local.files, "preset.yaml": `sha256:${createHash("sha256").update(fullPreset).digest("hex")}` },
  };
  fs.writeFileSync(transit(project, INSTALL_RECORD), `${JSON.stringify(old)}\n`);
  fs.rmSync(transit(project, ".preset-install.local.json"));
  const text = await verify(project);
  assert.equal(text.code, 0, text.out);
  assert.match(text.out, new RegExp(`installed from demo 0\\.1\\.0 \\(${pkg}\\)`));
  assert.doesNotMatch(text.out, /this machine has no/);
  const doc = JSON.parse((await verify(project, "--package", pkg, "--json")).out);
  assert.equal(doc.matches, true, JSON.stringify(doc));
  assert.deepEqual(doc.machine, { recorded: false, parameters: [], files: [] });
  assert.equal(doc.installed.source, pkg);
});
