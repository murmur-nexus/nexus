// bb852b35: `package.yaml` `requires`, the lowest mur and nexus a package installs with.
// The declaration's form, what counts as a version, reading `mur --version`, and
// `preset install` refusing a lower version before it writes anything, while
// `preset verify` compares none. Packages are built in temporary folders; `mur` is the stub
// or a small script first on $PATH.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { runTransitCli } from "../src/transit/cli.js";
import type { TransitCliIo } from "../src/transit/command.js";
import { PackageError, parseFoundVersion, parsePackageText, readMurVersion, readPackage, requirementProblems, type PackageRequires } from "../src/transit/presetPackage/index.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { treeFingerprint } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-package-requires-test-")));
const ORIGINAL_HOME = process.env.HOME;
process.env.HOME = path.join(TMP, "home");
fs.mkdirSync(process.env.HOME);
after(() => {
  process.env.HOME = ORIGINAL_HOME;
  fs.rmSync(TMP, { recursive: true, force: true });
});

let counter = 0;
function freshDir(name: string): string {
  const dir = path.join(TMP, `${name}-${++counter}`);
  fs.mkdirSync(dir);
  return dir;
}

// ── The declaration ─────────────────────────────────────────────────────────

const FILE = "/pkg/package.yaml";
const HEAD = 'format: 1\nname: demo\nversion: "0.1.0"\n';
const requiresOf = (yaml: string): PackageRequires => parsePackageText(`${HEAD}${yaml}`, FILE, "/pkg").requires;

function problemsOf(yaml: string): readonly string[] {
  try {
    requiresOf(yaml);
  } catch (err) {
    assert.ok(err instanceof PackageError, String(err));
    return err.problems;
  }
  assert.fail(`accepted: ${yaml}`);
}

test("requires is optional, as is each key in it, and is kept as written", () => {
  const none = { mur: null, nexus: null };
  assert.deepEqual(requiresOf(""), none);
  assert.deepEqual(requiresOf("requires: {}\n"), none);
  assert.deepEqual(requiresOf('requires: { mur: ">=0.16.0" }\n'), { mur: ">=0.16.0", nexus: null });
  assert.deepEqual(requiresOf('requires: { nexus: ">=0.2.0" }\n'), { mur: null, nexus: ">=0.2.0" });
  assert.deepEqual(requiresOf('requires:\n  mur: ">=10.0.12"\n  nexus: ">=1.2.3"\n'), { mur: ">=10.0.12", nexus: ">=1.2.3" });
  const bare = freshDir("bare");
  assert.deepEqual(readPackage(bare).requires, none, "a folder with no package.yaml needs nothing");
});

test("a requires that is not a mapping is refused at requires", () => {
  for (const yaml of ["requires:\n", 'requires: ">=0.16.0"\n', 'requires: [">=0.16.0"]\n']) {
    assert.deepEqual(problemsOf(yaml), [`${FILE} line 4: requires: must be a mapping (mur, nexus), such as requires: { mur: ">=1.2.0" }`], yaml);
  }
});

test("an unknown key under requires names the keys it takes", () => {
  assert.deepEqual(problemsOf('requires:\n  mru: ">=0.16.0"\n'), [`${FILE} line 5: requires.mru: unknown key; requires takes mur, nexus`]);
});

test(">= and MAJOR.MINOR.PATCH is the only form", () => {
  const refused: [written: string, got: string][] = [
    ["", "null"],
    ["16", "16"],
    ["0.16", "0.16"],
    ['"0.16.0"', '"0.16.0"'],
    ['"^0.16.0"', '"^0.16.0"'],
    ['">0.16.0"', '">0.16.0"'],
    ['">= 0.16.0"', '">= 0.16.0"'],
    ['">=0.16"', '">=0.16"'],
    ['">=0.16.0-dev"', '">=0.16.0-dev"'],
    ['">=00.16.0"', '">=00.16.0"'],
    ['">=0.16.0 <1.0.0"', '">=0.16.0 <1.0.0"'],
    ['">=0.16.0\\n"', '">=0.16.0\\n"'],
  ];
  for (const key of ["mur", "nexus"]) {
    for (const [written, got] of refused) {
      assert.deepEqual(
        problemsOf(`requires:\n  ${key}: ${written}\n`),
        [`${FILE} line 5: requires.${key}: must be ">=" followed by MAJOR.MINOR.PATCH, quoted, such as ">=1.2.0", got ${got}`],
        `${key}: ${written}`,
      );
    }
  }
});

test("every problem of a file is reported together; an unquoted value is a YAML error with its line", () => {
  const all = problemsOf('colour: blue\nrequires:\n  mru: ">=1.0.0"\n  mur: "1.0.0"\n  nexus: 2\n').map((p) => p.split(": ")[1]);
  assert.deepEqual(all, ["colour", "requires.mru", "requires.mur", "requires.nexus"]);
  const unquoted = problemsOf("requires:\n  mur: >=0.16.0\n");
  assert.match(unquoted[0], /^\/pkg\/package\.yaml line 5: does not parse as YAML: /);
});

// ── The version found ───────────────────────────────────────────────────────

test("parseFoundVersion: the first version that is a word of its own on the first line", () => {
  const read: [string, string, string][] = [
    ["murmur-cli " + "0.17.0-dev\n", "0.17.0-dev", "0.17.0"],
    ["0.2.0", "0.2.0", "0.2.0"],
    ["1.2.3+build.5 (linux)\nmore", "1.2.3+build.5", "1.2.3"],
    ["1.2.3-rc.1+abc\r\n", "1.2.3-rc.1+abc", "1.2.3"],
    ["tool 10.20.30 4.5.6", "10.20.30", "10.20.30"],
  ];
  for (const [text, shown, number] of read) assert.deepEqual(parseFoundVersion(text), { kind: "version", text: shown, number }, text);
  for (const text of ["", "unknown", "murmur-cli nexus-stub\n", "0.16", "0.16.0.1", "00.16.0", "x0.16.0", "0.16.0-", "warning\n0.16.0"]) {
    assert.deepEqual(parseFoundVersion(text), { kind: "unreadable" }, JSON.stringify(text));
  }
});

/** Runs `body` with $PATH set to `value`. */
async function withPath<T>(value: string, body: () => Promise<T>): Promise<T> {
  const before = process.env.PATH;
  process.env.PATH = value;
  try {
    return await body();
  } finally {
    process.env.PATH = before;
  }
}

/** A folder holding a `mur` shell script. */
function murScript(body: string): string {
  const dir = freshDir("mur");
  fs.writeFileSync(path.join(dir, "mur"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return dir;
}
const first = (dir: string) => `${dir}${path.delimiter}${process.env.PATH}`;

async function withStub<T>(murVersion: string | undefined, body: (stub: InstalledMurStub) => Promise<T>): Promise<T> {
  const stub = installMurStub(murVersion === undefined ? {} : { murVersion });
  try {
    return await body(stub);
  } finally {
    stub.restore();
  }
}

test("readMurVersion: a version, no mur, and every way it cannot be read", async () => {
  await withStub("0.17.0-dev", async (stub) => {
    assert.deepEqual(await readMurVersion(), { kind: "version", text: "0.17.0-dev", number: "0.17.0" });
    assert.deepEqual(stub.calls(), [["--version"]]);
  });
  await withStub(undefined, async () => assert.deepEqual(await readMurVersion(), { kind: "unreadable" }));
  assert.deepEqual(await withPath(first(murScript("echo 1.2.3; exit 1")), () => readMurVersion()), { kind: "unreadable" }, "a nonzero exit");
  const began = Date.now();
  // The shell's child keeps stdout open after the shell is killed; the wait ends all the same.
  assert.deepEqual(await withPath(first(murScript("echo 1.2.3; sleep 8")), () => readMurVersion(200)), { kind: "unreadable" }, "a timeout");
  assert.ok(Date.now() - began < 5_000, "it does not outlast its timeout");
  const notExecutable = freshDir("mur");
  fs.writeFileSync(path.join(notExecutable, "mur"), "#!/bin/sh\necho 1.2.3\n", { mode: 0o644 });
  assert.deepEqual(await withPath(notExecutable, () => readMurVersion()), { kind: "unreadable" }, "a mur that cannot be started");
  assert.deepEqual(await withPath(freshDir("empty"), () => readMurVersion()), { kind: "missing" });
});

test("requirementProblems asks for mur's version only when the package names one", async () => {
  let asked = 0;
  const murVersion = async () => {
    asked++;
    return { kind: "missing" } as const;
  };
  const pkg = { name: "demo", version: "0.1.0" };
  assert.deepEqual(await requirementProblems({ ...pkg, requires: { mur: null, nexus: null } }, { nexusVersion: "unknown", murVersion }), []);
  assert.deepEqual(await requirementProblems({ ...pkg, requires: { mur: null, nexus: ">=0.2.0" } }, { nexusVersion: "unknown", murVersion }), [
    "demo 0.1.0 needs nexus 0.2.0 or later and the version of this one could not be read.",
  ]);
  assert.equal(asked, 0);
  assert.equal((await requirementProblems({ ...pkg, requires: { mur: ">=0.2.0", nexus: null } }, { nexusVersion: "unknown", murVersion })).length, 1);
  assert.equal(asked, 1);
  // Numbers, not text: 0.10.0 is later than 0.9.0.
  assert.deepEqual(await requirementProblems({ ...pkg, requires: { mur: null, nexus: ">=0.9.0" } }, { nexusVersion: "0.10.0" }), []);
});

// ── Install and verify ──────────────────────────────────────────────────────

const PRESET = `version: 2
name: "Demo"
workspace_provider: { type: none }
stages:
  - name: Backlog
    executor: null
    advance_on: manual
  - name: Build
    executor: { type: script, purpose: "Does nothing", apply: "true", reverse: "true" }
    advance_on: executor_success
  - name: Done
    executor: null
    advance_on: manual
`;
const NEED = "0.16.0";
const NEXUS_NEED = "0.2.0";
const MUR_REQUIRED = `requires: { mur: ">=${NEED}" }\n`;

function makePackage(requires: string): string {
  const dir = freshDir("pkg");
  fs.writeFileSync(path.join(dir, "package.yaml"), `${HEAD}${requires}`);
  fs.writeFileSync(path.join(dir, "preset.yaml"), PRESET);
  return dir;
}

/** A project folder that already holds a file of its own. */
function makeProject(): string {
  const dir = freshDir("project");
  fs.writeFileSync(path.join(dir, "notes.txt"), "mine\n");
  return dir;
}

async function cli(argv: string[], io: Partial<TransitCliIo> = {}): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const run = async () => assert.fail("no artifact is installed");
  const code = await runTransitCli(argv, { cwd: TMP, stdout, stderr, interactive: false, hostName: "test-host", presetInstall: { run }, ...io });
  return { code, out, err };
}
const install = (pkg: string, project: string, io: Partial<TransitCliIo> = {}, ...extra: string[]) => cli(["preset", "install", pkg, "--project", project, ...extra], io);

/** The install of `pkg` refuses with exactly `sentences` and leaves the project as it was. */
async function refuses(pkg: string, sentences: string[], io: Partial<TransitCliIo> = {}, ...extra: string[]): Promise<void> {
  const project = makeProject();
  const before = treeFingerprint(project);
  const r = await install(pkg, project, io, ...extra);
  assert.equal(r.code, 1, r.out + r.err);
  assert.equal(r.err, [...sentences.map((s) => `nexus transit preset install: ${s}`), "nothing was written", ""].join("\n"));
  assert.equal(r.out, "");
  assert.deepEqual(treeFingerprint(project), before);
  assert.deepEqual(fs.readdirSync(project), ["notes.txt"], "no folder was made");
}

test("install goes on at the version the package needs, and at a later one with a suffix", async () => {
  const pkg = makePackage(`requires: { mur: ">=${NEED}", nexus: ">=${NEXUS_NEED}" }\n`);
  for (const [mur, nexus] of [[NEED, NEXUS_NEED], ["0.17.0-dev", "0.3.0-dev"], [`${NEED}-dev`, `${NEXUS_NEED}-dev`], ["1.0.0", "1.0.0"]]) {
    await withStub(mur, async () => {
      const project = makeProject();
      const r = await install(pkg, project, { nexusVersion: nexus });
      assert.equal(r.code, 0, `${mur}, ${nexus}: ${r.out}${r.err}`);
      assert.match(r.out, /^nexus transit preset install: demo 0\.1\.0 into .* \(first install\)\n/);
      assert.equal(r.err, "");
      assert.ok(fs.existsSync(path.join(project, ".nexus", "transit", "preset.yaml")));
    });
  }
});

test("install refuses a lower mur before it writes anything, with --no-install too", async () => {
  const sentence = (found: string) => `demo 0.1.0 needs mur ${NEED} or later and this one is ${found}.`;
  for (const found of ["0.15.0", "0.15.9-dev", "0.9.0"]) {
    await withStub(found, async () => {
      await refuses(makePackage(MUR_REQUIRED), [sentence(found)]);
      await refuses(makePackage(MUR_REQUIRED), [sentence(found)], {}, "--no-install");
    });
  }
});

test("install refuses a lower nexus, and names both when both are too low, mur first", async () => {
  const nexusSentence = `demo 0.1.0 needs nexus ${NEXUS_NEED} or later and this one is 0.1.9-dev.`;
  await withStub("0.15.0", async (stub) => {
    await refuses(makePackage(`requires: { nexus: ">=${NEXUS_NEED}" }\n`), [nexusSentence], { nexusVersion: "0.1.9-dev" });
    assert.deepEqual(stub.calls(), [], "mur is not asked when only nexus is named");
    await refuses(makePackage(`requires: { nexus: ">=${NEXUS_NEED}", mur: ">=${NEED}" }\n`), [`demo 0.1.0 needs mur ${NEED} or later and this one is 0.15.0.`, nexusSentence], { nexusVersion: "0.1.9-dev" });
  });
  await refuses(makePackage(`requires: { nexus: ">=${NEXUS_NEED}" }\n`), [`demo 0.1.0 needs nexus ${NEXUS_NEED} or later and the version of this one could not be read.`], { nexusVersion: "unknown" });
});

test("install compares the running nexus when no version is given", async () => {
  const pkg = makePackage('requires: { nexus: ">=9999.0.0" }\n');
  const r = await install(pkg, makeProject());
  assert.equal(r.code, 1);
  assert.match(r.err, /^nexus transit preset install: demo 0\.1\.0 needs nexus 9999\.0\.0 or later and this one is \d+\.\d+\.\d+\S*\.\nnothing was written\n$/);
});

test("install refuses a mur that is missing or whose version cannot be read", async () => {
  await withPath(freshDir("empty"), () => refuses(makePackage(MUR_REQUIRED), [`demo 0.1.0 needs mur ${NEED} or later and no mur was found on $PATH.`]));
  const unreadable = `demo 0.1.0 needs mur ${NEED} or later and the version of the one on $PATH could not be read.`;
  await withStub(undefined, () => refuses(makePackage(MUR_REQUIRED), [unreadable]));
  await withPath(first(murScript("exit 1")), () => refuses(makePackage(MUR_REQUIRED), [unreadable]));
});

test("a refused upgrade leaves the installed board as it was", async () => {
  const project = makeProject();
  await withStub("0.15.0", async () => {
    const r = await install(makePackage(""), project);
    assert.equal(r.code, 0, r.out + r.err);
    const before = treeFingerprint(project);
    const next = makePackage(MUR_REQUIRED);
    fs.writeFileSync(path.join(next, "package.yaml"), `${HEAD.replace("0.1.0", "0.2.0")}${MUR_REQUIRED}`);
    const refused = await install(next, project);
    assert.equal(refused.code, 1);
    assert.equal(refused.err, `nexus transit preset install: demo 0.2.0 needs mur ${NEED} or later and this one is 0.15.0.\nnothing was written\n`);
    assert.deepEqual(treeFingerprint(project), before);
  });
});

test("a package without requires installs with any mur and nexus, and asks for no mur version", async () => {
  await withStub(undefined, async (stub) => {
    const r = await install(makePackage(""), makeProject(), { nexusVersion: "unknown" });
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(stub.calls().filter((argv) => argv.includes("--version")), []);
  });
});

test("preset verify compares no version and starts no mur, and refuses a malformed requires", async () => {
  const pkg = makePackage(`requires: { mur: ">=${NEED}", nexus: ">=${NEXUS_NEED}" }\n`);
  const project = makeProject();
  await withStub(NEED, async () => assert.equal((await install(pkg, project, { nexusVersion: NEXUS_NEED })).code, 0));
  await withStub("0.15.0", async (stub) => {
    const low = { nexusVersion: "0.1.0" };
    const r = await cli(["preset", "verify", "--project", project, "--package", pkg], low);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /^matches: /m);
    const json = await cli(["preset", "verify", "--project", project, "--package", pkg, "--json"], low);
    assert.equal(json.code, 0);
    assert.ok(!json.out.includes('"requires"'), "the document does not carry the declaration");
    const bad = await cli(["preset", "verify", "--project", project, "--package", makePackage('requires: { mur: "0.16.0" }\n')], low);
    assert.equal(bad.code, 3, bad.out + bad.err);
    assert.match(bad.err, /package\.yaml line 4: requires\.mur: must be ">=" followed by MAJOR\.MINOR\.PATCH/);
    assert.deepEqual(stub.calls(), []);
  });
});
