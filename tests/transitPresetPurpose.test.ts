// 14b746ae: a script executor's `purpose` (src/transit/presetPackage/purpose.ts). The rule, its
// refusals by `preset pack` and `preset verify`, and what does not ask for one: loading and
// installing a preset. Uses the stub mur and a scratch HOME.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { runTransitCli } from "../src/transit/cli.js";
import { loadPreset, PresetLoadError } from "../src/transit/preset/index.js";
import { PURPOSE_MAX, purposeProblems } from "../src/transit/presetPackage/purpose.js";
import { installMurStub } from "./support/murStub.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-purpose-test-")));
const ORIGINAL_HOME = process.env.HOME;
process.env.HOME = path.join(TMP, "home");
fs.mkdirSync(process.env.HOME);
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  process.env.HOME = ORIGINAL_HOME;
  fs.rmSync(TMP, { recursive: true, force: true });
});

let counter = 0;
function freshDir(name: string): string {
  const dir = path.join(TMP, `${name}-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** A preset whose stage Ship runs a script with `purpose` as its YAML value; null leaves the key out. */
function presetWith(purpose: string | null): string {
  return `version: 2
name: "Demo"
mode: transit
workspace_provider: { type: none }
stages:
  - { name: Backlog, executor: null, advance_on: manual }
  - name: Ship
    executor:
      type: script
${purpose === null ? "" : `      purpose: ${purpose}\n`}      apply: "true"
      reverse: "true"
    advance_on: executor_success
  - name: Check
    mode: branch
    default_track: script
    tracks:
      - { name: script, executor: { type: script, purpose: "Checks it", apply: "true", reverse: "true" } }
      - { name: again, executor: { type: script, purpose: "Checks it again", apply: "true", reverse: "true" } }
    advance_on: executor_success
  - { name: Done, executor: null, advance_on: manual }
`;
}

const GOOD = presetWith("Ships it");
const RULE = "write one line, at most 120 characters, that says what the script does";
const shipProblem = (why: string) => `preset.yaml: stage "Ship": executor.purpose ${why}; ${RULE}`;

/** Each wrong purpose as YAML, and what is said of it. */
const WRONG: [what: string, yaml: string | null, why: string][] = [
  ["missing", null, "is missing"],
  ["empty", "", "is missing"],
  ["blank", '"   "', "is blank"],
  ["two-line", '"one\\ntwo"', "holds a line break"],
  ["121-character", "x".repeat(121), "is 121 characters long"],
  ["non-text", "12", "is not text"],
];

test("the rule: one line of text, at most 120 characters, counted as code points", () => {
  assert.equal(PURPOSE_MAX, 120);
  assert.deepEqual(purposeProblems(GOOD, "preset.yaml"), []);
  for (const [what, yaml, why] of WRONG) assert.deepEqual(purposeProblems(presetWith(yaml), "preset.yaml"), [shipProblem(why)], what);
  assert.deepEqual(purposeProblems(presetWith("x".repeat(120)), "preset.yaml"), []);
  assert.deepEqual(purposeProblems(presetWith("\u{1F6A2}".repeat(120)), "preset.yaml"), [], "120 characters outside the BMP");
  assert.deepEqual(purposeProblems(presetWith("\u{1F6A2}".repeat(121)), "preset.yaml"), [shipProblem("is 121 characters long")]);
});

test("the rule: every script stage and track is named, in preset order, and nothing else is asked", () => {
  const text = `stages:
  - { name: Plan, executor: { type: roster, roster: { path: rosters/plan } } }
  - { name: Ship, executor: { type: script } }
  - name: Check
    tracks:
      - { name: model, executor: { type: roster, roster: { path: rosters/plan } } }
      - { name: script, executor: { type: script } }
  - { executor: { type: script } }
  - { name: Done, executor: null }
`;
  assert.deepEqual(purposeProblems(text, "sub/board.yaml"), [
    `sub/board.yaml: stage "Ship": executor.purpose is missing; ${RULE}`,
    `sub/board.yaml: stage "Check", track "script": executor.purpose is missing; ${RULE}`,
    `sub/board.yaml: stages[3]: executor.purpose is missing; ${RULE}`,
  ]);
  for (const unread of ["", "- a list\n", "stages: [\n", "name: no stages\n"]) assert.deepEqual(purposeProblems(unread, "preset.yaml"), [], unread);
});

/** A package folder with `preset` as its preset. */
function makePackage(preset: string): string {
  const dir = freshDir("pkg");
  fs.writeFileSync(path.join(dir, "package.yaml"), 'format: 1\nname: preset-demo\nversion: "1.0.0"\n');
  fs.writeFileSync(path.join(dir, "preset.yaml"), preset);
  return dir;
}

async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(argv, { cwd: TMP, stdout, stderr, interactive: false, hostName: "test-host" });
  return { code, out, err };
}

/** A project with the package `pkg` installed. */
async function board(pkg: string): Promise<string> {
  const project = freshDir("project");
  const r = await cli("preset", "install", pkg, "--project", project, "--yes", "--no-install");
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  return project;
}

test("a merge_queue executor needs no purpose, but one that is written follows the same rule", () => {
  const queue = (purpose: string | null) => `version: 2
name: "Demo"
mode: transit
workspace_provider: { type: git-clone }
stages:
  - { name: Backlog, executor: null, advance_on: manual }
  - name: Land
    executor:
      type: merge_queue
      target: main
      check: "true"
${purpose === null ? "" : `      purpose: ${purpose}\n`}    advance_on: executor_success
  - { name: Done, executor: null, advance_on: manual }
`;
  assert.deepEqual(purposeProblems(queue(null), "preset.yaml"), []);
  assert.deepEqual(purposeProblems(queue("Lands each card on the trunk"), "preset.yaml"), []);
  assert.deepEqual(purposeProblems(queue('"one\\ntwo"'), "preset.yaml"), [
    'preset.yaml: stage "Land": executor.purpose holds a line break; write one line, at most 120 characters, that says what the queue does',
  ]);
  assert.deepEqual(purposeProblems(queue("x".repeat(121)), "preset.yaml").length, 1);
});

test("preset pack refuses each wrong purpose and writes nothing, and packs a right one", async () => {
  for (const [what, yaml, why] of WRONG) {
    const out = freshDir("out");
    const r = await cli("preset", "pack", makePackage(presetWith(yaml)), "--out", out);
    assert.deepEqual(r, { code: 1, out: "", err: `nexus transit preset pack: ${shipProblem(why)}\nnothing was written\n` }, what);
    assert.deepEqual(fs.readdirSync(out), []);
  }
  const out = freshDir("out");
  const r = await cli("preset", "pack", makePackage(presetWith("x".repeat(120))), "--out", out);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(fs.readdirSync(out), ["preset-demo-1.0.0.mur.zip"]);
});

test("preset verify lists an installed preset's scripts without a purpose after its files, and exits 1", async () => {
  const good = await board(makePackage(GOOD));
  assert.match((await cli("preset", "verify", "--project", good)).out, /\nmatches: 1 files as installed\n$/);

  const bad = await board(makePackage(presetWith(null)));
  const r = await cli("preset", "verify", "--project", bad);
  assert.equal(r.code, 1);
  assert.equal(r.err, "");
  assert.deepEqual(r.out.trimEnd().split("\n").slice(1), [
    "files",
    "  same      preset.yaml",
    "preset",
    `  refused   ${shipProblem("is missing")}`,
    "differs: 1 script without a purpose",
  ]);
  const j = await cli("preset", "verify", "--project", bad, "--json");
  assert.equal(j.code, 1);
  const doc = JSON.parse(j.out);
  assert.deepEqual([doc.presetProblems, doc.matches, doc.exitCode], [[shipProblem("is missing")], false, 1]);
  assert.deepEqual(doc.files, { same: ["preset.yaml"], changed: [], missing: [], extra: [] });

  // Two scripts, a changed file, and a package that differs: the scripts are counted last.
  const presetFile = path.join(bad, ".nexus", "transit", "preset.yaml");
  fs.writeFileSync(presetFile, presetWith(null).replace('purpose: "Checks it", ', ""));
  assert.match((await cli("preset", "verify", "--project", bad)).out, /\ndiffers: 1 changed, 2 scripts without a purpose\n$/);
  const against = await cli("preset", "verify", "--project", bad, "--package", makePackage(GOOD));
  assert.equal(against.code, 1);
  assert.match(against.out, /\npreset\n(?: {2}refused .*\n){2}package /);
  assert.match(against.out, /\ndiffers: 1 changed; against the package 1 differs; 2 scripts without a purpose\n$/);

  // A preset file that is gone is missing in the file list, and says nothing of a purpose.
  fs.rmSync(presetFile);
  const gone = await cli("preset", "verify", "--project", bad);
  assert.equal(gone.code, 1);
  assert.doesNotMatch(gone.out, /without a purpose|refused/);
  assert.match(gone.out, /\ndiffers: 1 missing\n$/);
});

test("preset verify --package refuses a package whose script has no purpose: bad-package, exit 3, no file listed", async () => {
  const project = await board(makePackage(GOOD));
  const pkg = makePackage(presetWith(null).replace('purpose: "Checks it", ', ""));
  const problems = [shipProblem("is missing"), shipProblem("is missing").replace('"Ship"', '"Check", track "script"')];
  const r = await cli("preset", "verify", "--project", project, "--package", pkg);
  assert.deepEqual(r, { code: 3, out: "", err: problems.map((p) => `nexus transit preset verify: ${p}\n`).join("") });
  const j = await cli("preset", "verify", "--project", project, "--package", pkg, "--json");
  assert.equal(j.code, 3);
  assert.deepEqual(JSON.parse(j.out).error, { code: "bad-package", message: problems.join("\n") });
});

test("a preset loads without a purpose and with a long one; only a purpose that is not text is refused", async () => {
  const load = (yaml: string | null) => loadPreset(path.join(makePackage(presetWith(yaml)), "preset.yaml"));
  for (const yaml of [null, "Ships it", "x".repeat(121)]) await load(yaml);
  await assert.rejects(load("12"), (err: unknown) => {
    assert.ok(err instanceof PresetLoadError);
    assert.deepEqual(err.issues.map((i) => [i.stage, i.field, i.message]), [["Ship", "executor.purpose", "must be a string; got 12"]]);
    return true;
  });
});
