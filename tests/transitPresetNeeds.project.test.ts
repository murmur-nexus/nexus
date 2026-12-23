// 4ae98ed1: `nexus transit preset needs --project` and `--repo` report what a project's
// install record makes `target provision` install, and provision shows the values it took
// from the repository it cloned. Every repository is a local one read with the test's own
// git config, the daemon is fake and the mur is a stub.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";

import { runTransitCli } from "../src/transit/cli.js";
import type { TransitCliIo } from "../src/transit/command.js";
import { INSTALL_RECORD, MACHINE_INSTALL_RECORD, type PresetNeedsDocument } from "../src/transit/presetPackage/index.js";
import { TRANSIT_USAGE_HINT } from "../src/transit/usage.js";
import { writeRecord } from "../src/transit/workspace/records.js";
import { cid } from "./support/cardFiles.js";
import { makeRepo } from "./support/gitRepo.js";
import { installMurStub } from "./support/murStub.js";
import { fakeDaemon, filesHolding, runTarget, treeFingerprint, writePackage, type PackageFiles } from "./support/targetLibrary.js";

// The repository is there for its environment, which keeps the user's git config out.
const SRC = makeRepo("needs-project");
const TMP = SRC.parent;
const ENV = SRC.env;
const ORIGINAL = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, machine: process.env.NEXUS_TRANSIT_MACHINE_FILE };
const stub = installMurStub({ murVersion: "99.0.0" });
process.env.HOME = ENV.HOME;
const MACHINE_FILE = path.join(TMP, "machine", "machine.sqlite");
fs.mkdirSync(path.dirname(MACHINE_FILE));
process.env.NEXUS_TRANSIT_MACHINE_FILE = MACHINE_FILE;
/** Where the command makes its temporary folders: empty whenever none is running. */
const SCRATCH = path.join(TMP, "scratch");
fs.mkdirSync(SCRATCH);
process.env.TMPDIR = SCRATCH;

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
after(() => {
  stub.restore();
  restore("HOME", ORIGINAL.HOME);
  restore("TMPDIR", ORIGINAL.TMPDIR);
  restore("NEXUS_TRANSIT_MACHINE_FILE", ORIGINAL.machine);
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ── The package ─────────────────────────────────────────────────────────────

const LIBRARY = path.join(TMP, "lib");
const MANIFEST = (driver: string, transport: string, gateway = ""): string =>
  `name: local/agent\nversion: "0.1.0"\nruntime: capsule\nartifacts:\n  - name: murmur/${driver}\n    runtime: driver\n    version: "1.0.0"\n${gateway}` +
  `inference:\n  transport: ${transport}\n  model: stub\n  driver: { artifact: murmur/${driver} }\n`;

/** One stage, whose roster's member is the manifest `transport` names; an extra script capsule under `extra` and `level`. */
const PACKAGE: PackageFiles = {
  "package.yaml": `format: 1
name: shop
version: "1.2.0"
parameters:
  - { name: transport, type: text, question: "Transport?", pattern: "set1-process|set2-http", default: set1-process }
  - { name: extra, type: boolean, question: "Extra?", default: false }
  - { name: level, type: integer, question: "Level?", default: 1 }
  - { name: label, type: text, question: "Label?", default: plain }
  - { name: tools, type: path, question: "Tools?", default: ~/tools }
credentials:
  - { name: github, default: GITHUB_TOKEN }
conditional_files:
  - path: capsules/extra/
    when: { extra: true }
  - path: capsules/level/
    when: { level: 3 }
script_capsules: [capsules/extra/murmur.yaml, capsules/level/murmur.yaml]
requires: { mur: ">=0.18.0" }
`,
  "preset.yaml": `version: 2
name: "Shop"
mode: transit
workspace_provider: { type: none }
stages:
  - name: Backlog
    executor: null
    advance_on: manual
  - name: Work
    executor:
      type: roster
      roster: { path: rosters/work }
      template: templates/brief.md
      stage_intent: "Do the work."
    advance_on: executor_success
  - name: Done
    executor: null
    advance_on: manual
`,
  "rosters/work/roster.yaml": "roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsules/{{ param.transport }}\n    entry: true\n",
  "capsules/set1-process/murmur.yaml": MANIFEST("driver-claude-code", "process"),
  "capsules/set2-http/murmur.yaml": MANIFEST("driver-anthropic", "http", "    gateway:\n      endpoint: https://api.anthropic.com\n      api_key: ${ANTHROPIC_API_KEY}\n"),
  "capsules/extra/murmur.yaml": 'name: local/extra\nversion: "0.1.0"\nruntime: capsule\n',
  "capsules/level/murmur.yaml": 'name: local/level\nversion: "0.1.0"\nruntime: capsule\n',
  "templates/brief.md": "# Brief\n\n{{ card }}\n",
  "notes.txt": "{{ param.label }} in {{ param.tools }}\n",
};
const PKG = writePackage(LIBRARY, "shop", PACKAGE);

// ── Projects ────────────────────────────────────────────────────────────────

const RECORD_PATH = `.nexus/transit/${INSTALL_RECORD}`;
let counter = 0;

/** A record as `preset install` writes one, with `over` on top; a key given as undefined is left out. */
function recordText(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    presetInstall: 1,
    package: { name: "shop", version: "1.2.0" },
    preset: "preset.yaml",
    values: { transport: "set2-http" },
    credentials: { github: "GITHUB_TOKEN" },
    files: {},
    machineParameters: ["tools"],
    machineFiles: [],
    ...over,
  });
}

/** A repository with `files` committed, and its `file://` url. */
function repoWith(files: Record<string, string>): { dir: string; url: string } {
  const dir = path.join(TMP, `p${++counter}`);
  SRC.git(["init", "-q", "-b", "main", dir], TMP);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  SRC.git(["add", "-f", "."], dir);
  SRC.git(["commit", "-q", "--allow-empty", "-m", "project"], dir);
  return { dir, url: `file://${dir}` };
}
const recorded = (over: Record<string, unknown> = {}) => repoWith({ [RECORD_PATH]: recordText(over) });

// ── Running the commands ────────────────────────────────────────────────────

const PREFIX = "nexus transit preset needs: ";

async function cli(args: string[], io: Partial<TransitCliIo> = {}): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(["preset", "needs", ...args, "--json"], { cwd: TMP, stdout, stderr, interactive: false, presetLibrary: LIBRARY, presetNeeds: { env: ENV }, ...io });
  assert.deepEqual(fs.readdirSync(SCRATCH), [], "the temporary folder is gone");
  return { code, out, err };
}

/** The bytes printed for `args`; asserts exit 0 and an empty stderr. */
async function printed(args: string[], io: Partial<TransitCliIo> = {}): Promise<string> {
  const r = await cli([PKG, ...args], io);
  assert.equal(r.err, "");
  assert.equal(r.code, 0);
  return r.out;
}

/** The one line of a refusal, without the prefix; asserts exit 1 and an empty stdout. */
async function refusal(args: string[], io: Partial<TransitCliIo> = {}): Promise<string> {
  const r = await cli([PKG, ...args], io);
  assert.equal(r.out, "");
  assert.equal(r.code, 1, r.err);
  assert.ok(r.err.startsWith(PREFIX) && r.err.endsWith("\n"), r.err);
  const line = r.err.slice(PREFIX.length, -1);
  assert.ok(!line.includes("\n"), r.err);
  return line;
}

/** `<manifests> <credentials> <harness logins>`, with `-` for an empty list. */
function brief(text: string): string {
  const doc = JSON.parse(text) as PresetNeedsDocument;
  const list = (names: (string | null)[]) => names.join() || "-";
  return [list(doc.capsules.map((c) => c.manifest!.split("/")[1])), list(doc.credentials.map((c) => c.name)), list(doc.harnessLogins.map((l) => l.harness))].join(" ");
}
const HTTP = "set2-http ANTHROPIC_API_KEY,GITHUB_TOKEN -";
const PROCESS = "set1-process GITHUB_TOKEN claude-code";

/** An executable script standing in for git. */
function fakeGit(body: string): string {
  const file = path.join(TMP, `git-${++counter}`);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

// ── preset needs ────────────────────────────────────────────────────────────

test("S1, S2, S3: the recorded value decides the report, --set wins, and --project and --repo print the same bytes", async () => {
  const p = recorded();
  const byFolder = await printed(["--project", p.dir]);
  assert.equal(brief(byFolder), HTTP);
  assert.equal(await printed(["--repo", p.url]), byFolder);
  assert.equal(await printed(["--repo", p.dir]), byFolder);
  assert.equal(await printed(["--project", path.basename(p.dir)]), byFolder, "a relative --project is under the working directory");
  assert.equal(await printed(["--repo", `~/${path.relative(ENV.HOME!, p.dir)}`]), byFolder, "~/ is git's own HOME");
  assert.equal(brief(await printed([])), PROCESS);
  for (const flag of [["--project", p.dir], ["--repo", p.url]]) assert.equal(brief(await printed([...flag, "--set", "transport=set1-process"])), PROCESS);
  for (const own of [TMP, "/home/none"]) assert.ok(!byFolder.includes(own), own);
});

test("S4: --repo reads the commit and --project the folder", async () => {
  const p = recorded();
  fs.writeFileSync(path.join(p.dir, RECORD_PATH), recordText({ values: { transport: "set1-process" } }));
  assert.equal(brief(await printed(["--project", p.dir])), PROCESS);
  assert.equal(brief(await printed(["--repo", p.dir])), HTTP);
});

test("S5: nothing on disk changes, and --project starts no process", async () => {
  const p = recorded();
  const before = [p.dir, PKG, ENV.HOME!].map(treeFingerprint);
  const marker = path.join(TMP, `ran-${++counter}`);
  const PATH = process.env.PATH;
  process.env.PATH = "";
  try {
    await printed(["--project", p.dir], { presetNeeds: { env: ENV, gitBinary: fakeGit(`: > '${marker}'`) } });
  } finally {
    process.env.PATH = PATH;
  }
  assert.ok(!fs.existsSync(marker));
  await printed(["--repo", p.dir]);
  assert.deepEqual([p.dir, PKG, ENV.HOME!].map(treeFingerprint), before);
});

test("S7: the recorded credential variable is the one reported", async () => {
  const p = recorded({ credentials: { github: "TEAM_GH" } });
  for (const flag of [["--project", p.dir], ["--repo", p.url]]) {
    const doc = JSON.parse(await printed(flag)) as PresetNeedsDocument;
    assert.deepEqual(doc.credentials.map((c) => [c.name, c.declaredAs]), [["ANTHROPIC_API_KEY", []], ["TEAM_GH", ["github"]]]);
  }
});

test("S8: no record, an empty repository or a record that does not read gives the package's defaults", async () => {
  const defaults = await printed([]);
  const none = repoWith({ "a.txt": "a\n" });
  const empty = path.join(TMP, "empty.git");
  SRC.git(["init", "-q", "--bare", empty], TMP);
  const broken = repoWith({ [RECORD_PATH]: "{ not json" });
  for (const args of [["--project", none.dir], ["--repo", none.url], ["--repo", `file://${empty}`], ["--project", broken.dir], ["--repo", broken.url]]) {
    assert.equal(await printed(args), defaults, args.join(" "));
  }
});

test("a recorded boolean and integer decide conditional_files entries", async () => {
  const p = recorded({ values: { extra: true, level: 3 } });
  for (const flag of [["--project", p.dir], ["--repo", p.url]]) {
    assert.equal(brief(await printed(flag)), "set1-process,extra,level GITHUB_TOKEN claude-code");
    assert.equal(brief(await printed([...flag, "--set", "extra=false", "--set", "level=2"])), PROCESS);
  }
});

test("a recorded path, an undeclared name and the machine's own record change nothing", async () => {
  const expected = await printed(["--project", recorded().dir]);
  const legacy = recorded({ values: { transport: "set2-http", tools: "/opt/somewhere" }, home: "/home/someone", machineParameters: undefined });
  const undeclared = recorded({ values: { transport: "set2-http", gone: "x", constructor: "y" }, credentials: { github: "GITHUB_TOKEN", old: "OLD_TOKEN" } });
  const local = repoWith({
    [RECORD_PATH]: recordText(),
    [`.nexus/transit/${MACHINE_INSTALL_RECORD}`]: JSON.stringify({ presetInstallLocal: 1, package: { name: "shop", version: "1.2.0" }, source: PKG, home: "/home/someone", values: { transport: "set1-process", tools: "/opt/x" }, files: {} }),
  });
  for (const p of [legacy, undeclared, local]) {
    assert.equal(await printed(["--project", p.dir]), expected);
    assert.equal(await printed(["--repo", p.url]), expected);
  }
});

test("S9: a record the install would refuse is refused in its words", async () => {
  const wrong = recorded({ values: { transport: "set3" } });
  const wrongLine = 'parameter transport: "set3" from the recorded value does not match the pattern set1-process|set2-http; give another with --set transport=<value>';
  const other = recorded({ package: { name: "other", version: "1.0.0" } });
  const otherLine = (at: string, file: string) => `other 1.0.0 is installed in ${at}, and shop is another package; to install shop anyway, remove ${file} first`;
  const newer = recorded({ package: { name: "shop", version: "99.0.0" } });
  const newerLine = "shop 99.0.0 is installed; 1.2.0 is older";
  assert.equal(await refusal(["--project", wrong.dir]), wrongLine);
  assert.equal(await refusal(["--repo", wrong.url]), wrongLine);
  assert.equal(brief(await printed(["--project", wrong.dir, "--set", "transport=set2-http"])), HTTP);
  assert.equal(await refusal(["--project", other.dir]), otherLine(path.join(other.dir, ".nexus/transit"), path.join(other.dir, RECORD_PATH)));
  assert.equal(await refusal(["--repo", other.url]), otherLine(`.nexus/transit of ${other.url}`, RECORD_PATH));
  assert.equal(await refusal(["--project", newer.dir]), newerLine);
  assert.equal(await refusal(["--repo", newer.url]), newerLine);

  const older = recorded({ package: { name: "shop", version: "1.0.0" } });
  assert.equal(brief(await printed(["--project", older.dir])), HTTP, "an older record is an upgrade");
});

test("S9: a folder that is not there, a file and a card's workspace are refused", async () => {
  const gone = path.join(TMP, "gone");
  assert.equal(await refusal(["--project", gone]), `no project folder at ${gone}`);
  const file = path.join(PKG, "notes.txt");
  assert.equal(await refusal(["--project", file]), `no project folder at ${file}`);

  const base = path.join(TMP, "p-clones");
  const dir = path.join(base, cid(1));
  fs.mkdirSync(path.join(base, ".nexus-transit"), { recursive: true });
  fs.mkdirSync(dir);
  writeRecord(base, { version: 1, kind: "git-clone", cardId: cid(1), path: dir, provisionedBy: "Design", provisionedAt: 1, detail: {} });
  assert.equal(await refusal(["--project", dir]), `${dir} is card ${cid(1)}'s workspace, not a board's project; run nexus transit from the project whose board made it`);
});

test("S10: a repository that cannot be read is refused with git's reason", async () => {
  const url = `file://${TMP}/nothere`;
  const line = await refusal(["--repo", url]);
  assert.ok(line.startsWith(`the repository ${url} could not be read: fatal: `), line);
  assert.equal(await refusal(["--repo", url], { presetNeeds: { env: ENV, gitBinary: fakeGit("exit 7") } }), `the repository ${url} could not be read: git exited 7 and printed no error line`);
  const missing = path.join(TMP, "no-git");
  assert.equal(await refusal(["--repo", url], { presetNeeds: { env: ENV, gitBinary: missing } }), `the repository ${url} could not be read: git was not found (looked for \`${missing}\`)`);
});

test("S10: a git that runs past the limit is stopped, in the clone or in a later command", async () => {
  const p = recorded();
  const started = Date.now();
  // The sleep is a child of the script and holds its output, as git's own helpers do.
  const slow = fakeGit("sleep 30");
  assert.equal(await refusal(["--repo", p.url], { presetNeeds: { env: ENV, gitBinary: slow, timeoutMs: 200 } }), `the repository ${p.url} could not be read: it ran past 0 s`);
  const slowLater = fakeGit('case " $* " in *" clone "*) exec git "$@" ;; esac\nsleep 30');
  assert.equal(await refusal(["--repo", p.url], { presetNeeds: { env: ENV, gitBinary: slowLater, timeoutMs: 1500 } }), `the repository ${p.url} could not be read: it ran past 2 s`);
  assert.ok(Date.now() - started < 10_000, "the helper is killed too, and the commands share one limit");
});

test("S10: no user name or password of a URL is printed", async () => {
  const says = fakeGit("echo \"fatal: could not read Password for 'https://someone@example.invalid'\" >&2\nexit 128");
  assert.equal(
    await refusal(["--repo", "https://someone@example.invalid/a/b.git"], { presetNeeds: { env: ENV, gitBinary: says } }),
    "the repository https://***@example.invalid/a/b.git could not be read: fatal: could not read Password for 'https://***@example.invalid'",
  );
  const p = recorded({ values: { transport: "https://someone:secret@example.invalid/x" } });
  assert.match(await refusal(["--repo", p.url]), /^parameter transport: "https:\/\/\*\*\*@example\.invalid\/x" from the recorded value /);
});

test("S10: a committed record that is a link or a folder is refused", async () => {
  const linked = repoWith({ "real.json": recordText() });
  fs.mkdirSync(path.join(linked.dir, ".nexus/transit"), { recursive: true });
  fs.symlinkSync("../../real.json", path.join(linked.dir, RECORD_PATH));
  SRC.git(["add", "-f", "."], linked.dir);
  SRC.git(["commit", "-q", "-m", "link"], linked.dir);
  const folder = repoWith({ [`${RECORD_PATH}/x`]: "x\n" });
  for (const p of [linked, folder]) assert.equal(await refusal(["--repo", p.url]), `the repository ${p.url}'s ${RECORD_PATH} is not a regular file`);
});

test("a wrong package is refused before git starts", async () => {
  const marker = path.join(TMP, `ran-${++counter}`);
  const r = await cli([path.join(TMP, "no-package"), "--repo", recorded().url], { presetNeeds: { env: ENV, gitBinary: fakeGit(`: > '${marker}'\nexit 1`) } });
  assert.equal(r.code, 1);
  assert.equal(r.out, "");
  assert.match(r.err, /no-package/);
  assert.doesNotMatch(r.err, /the repository/);
  assert.ok(!fs.existsSync(marker));
});

test("S11: wrong usage exits 2 and starts nothing", async () => {
  const p = recorded();
  const cases: [string[], string][] = [
    [["--project", p.dir, "--repo", p.dir], "give --project or --repo, not both"],
    [["--repo", "relative/path"], '--repo takes a git url or an absolute or ~/ path, got the relative path "relative/path"'],
    [["--repo", "https://u:secret@h/x"], "a git url may not carry a password; the target host's own git credentials are used"],
    [["--repo", ""], "--repo takes a git url or an absolute path, got an empty value"],
  ];
  for (const [args, why] of cases) {
    const r = await cli([PKG, ...args], { presetNeeds: { env: ENV, gitBinary: path.join(TMP, "no-git") } });
    assert.deepEqual(r, { code: 2, out: "", err: `${PREFIX}${why}\n${TRANSIT_USAGE_HINT}\n` });
  }
});

// ── target provision ────────────────────────────────────────────────────────

const daemon = fakeDaemon(6100);
const targetIo: Partial<TransitCliIo> = {
  cwd: TMP,
  machineFile: MACHINE_FILE,
  presetLibrary: LIBRARY,
  hostName: "host-n",
  presetInstall: { run: async () => ({ exit: 0, stdout: "", stderr: "" }) },
  target: { ...daemon.io, env: ENV, allowedScopes: async () => "*" },
};
const BOARDS = path.join(path.dirname(MACHINE_FILE), "boards");
const provision = async (board: string, ...args: string[]) => {
  const r = await runTarget(["provision", "local", "--board", board, "--preset", "shop", ...args], targetIo);
  assert.equal(r.code, 0, r.out + r.err);
  return r;
};
const entry = (doc: any, name: string) => doc.parameters.find((p: any) => p.name === name);
const installedRecord = (board: string) => JSON.parse(fs.readFileSync(path.join(BOARDS, board, RECORD_PATH), "utf8"));
const installedRoster = (board: string) => fs.readFileSync(path.join(BOARDS, board, ".nexus/transit/rosters/work/roster.yaml"), "utf8");
const targetFile = (board: string) => path.join(BOARDS, board, ".nexus/transit/board/target.json");

test("S12, S13: provision installs what needs --repo reported, and shows the values it took from the repository", async () => {
  const p = recorded({ values: { transport: "set2-http", extra: true, level: 3, label: "https://someone:secret@example.invalid/x", tools: "/opt/tools" }, machineParameters: undefined });
  const doc = JSON.parse(await printed(["--repo", p.url])) as PresetNeedsDocument;
  assert.equal(doc.schema, 3);
  assert.equal(doc.capsules[0].manifest, "capsules/set2-http/murmur.yaml");
  assert.equal(brief(JSON.stringify(doc)), "set2-http,extra,level ANTHROPIC_API_KEY,GITHUB_TOKEN -");

  const first = await provision("n1", "--repo", p.url);
  assert.equal(installedRecord("n1").values.transport, "set2-http");
  assert.match(installedRoster("n1"), /source: \.\.\/\.\.\/capsules\/set2-http$/m);
  const expected = [
    { name: "transport", source: "recorded", value: "set2-http" },
    { name: "extra", source: "recorded", value: true },
    { name: "level", source: "recorded", value: 3 },
    { name: "label", source: "recorded", value: "https://***@example.invalid/x" },
    { name: "tools", source: "recorded" },
  ];
  assert.equal(first.doc.schema, 1);
  assert.deepEqual(first.doc.parameters, expected);
  assert.deepEqual(JSON.parse(fs.readFileSync(targetFile("n1"), "utf8")).parameters, expected);
  assert.deepEqual((await provision("n1", "--repo", p.url)).doc.parameters, expected, "a repeat provision");
  const status = await runTarget(["status", "local", "--board", "n1"], targetIo);
  assert.deepEqual(status.doc.parameters, expected);
});

test("S12, S13: --set wins in both, and no --set or default value is shown", async () => {
  const p = recorded();
  const sets = ["--set", "transport=set1-process", "--set", "label=only-on-the-command-line"];
  assert.equal(brief(await printed(["--repo", p.url, ...sets])), PROCESS);
  const r = await provision("n2", "--repo", p.url, ...sets);
  assert.equal(installedRecord("n2").values.transport, "set1-process");
  assert.match(installedRoster("n2"), /source: \.\.\/\.\.\/capsules\/set1-process$/m);
  assert.deepEqual(entry(r.doc, "transport"), { name: "transport", source: "set" });
  assert.deepEqual(entry(r.doc, "label"), { name: "label", source: "set" });
  assert.deepEqual(entry(r.doc, "extra"), { name: "extra", source: "default" });
  assert.ok(!(r.out + r.err).includes("only-on-the-command-line"));
  assert.deepEqual(filesHolding(path.dirname(targetFile("n2")), "only-on-the-command-line"), []);
});

test("S13: a recorded value in a folder this provision did not clone is not shown", async () => {
  const p = recorded();
  fs.mkdirSync(BOARDS, { recursive: true });
  const dir = path.join(BOARDS, "n3");
  SRC.git(["clone", "-q", p.url, dir], TMP);
  // As `preset install --set` leaves it: in the folder, never committed.
  fs.writeFileSync(path.join(dir, RECORD_PATH), recordText({ values: { transport: "set2-http", label: "never-committed" } }));
  const r = await provision("n3", "--repo", p.url);
  assert.deepEqual(entry(r.doc, "transport"), { name: "transport", source: "recorded" });
  assert.deepEqual(entry(r.doc, "label"), { name: "label", source: "recorded" });
  assert.ok(!(r.out + r.err).includes("never-committed"));
  assert.deepEqual(filesHolding(path.dirname(targetFile("n3")), "never-committed"), []);
});
