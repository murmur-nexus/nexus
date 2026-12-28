// 0b5fdb5f S4, S5: `nexus transit operator init` takes the grant from the
// preset's `operator:` block and writes it into all three files; the stages a
// person gates stay protected whatever the block says; a manifest a person
// changed stays only while it holds the preset's grant, and init refuses before
// any mur call when it does not.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse, stringify } from "yaml";

import { openBoard } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import { OPERATOR_RECORD } from "../src/transit/operator/files.js";
import { describeGrant, grantFromManifest, operatorGrantOf, referenceGrant, sameGrant } from "../src/transit/operator/grant.js";
import { loadPreset } from "../src/transit/preset/index.js";
import { NO_EFFECTS } from "./support/intervene.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { makeProject } from "./support/transitBoard.js";
import { seedCards } from "./support/transitRun.js";
import { FAKE_VERSIONS } from "./fixtures/operatorCapsule/values.js";

const ORIGINAL_TMP = os.tmpdir();
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(ORIGINAL_TMP, "nexus-op-preset-")));
process.env.TMPDIR = TMP;
const MACHINE_FILE = path.join(TMP, "machine", "machine.sqlite");

const DRIVER = "murmur/driver-anthropic";
const HOOK = "murmur/hook-compact";
const RELAY = "murmur/tool-transit-board-relay";

const stubs: InstalledMurStub[] = [];
after(() => {
  for (const s of stubs) s.restore();
  process.env.TMPDIR = ORIGINAL_TMP;
  fs.rmSync(TMP, { recursive: true, force: true });
});

function stub(): InstalledMurStub {
  const s = installMurStub();
  stubs.push(s);
  for (const ref of [DRIVER, HOOK, RELAY]) s.setInstall(ref, { name: ref, version: FAKE_VERSIONS[ref], runtime: ref.split("/")[1].split("-")[0] });
  return s;
}

function done(s: InstalledMurStub): void {
  s.restore();
  stubs.splice(stubs.indexOf(s), 1);
}

const WIDE = ["read", "retry", "rerun", "park", "resolve", "restart", "add", "dep", "log add"];

/** Intake (manual) → Plan → Review (manual) → Ship (external_confirmation) → Done. */
const STAGES: Record<string, unknown>[] = [
  { name: "Intake", executor: null, advance_on: "manual" },
  { name: "Plan", executor: { type: "script", apply: "true", reverse: "true" }, advance_on: "executor_success" },
  { name: "Review", executor: null, advance_on: "manual" },
  {
    name: "Ship",
    executor: { type: "script", apply: "true", reverse: "true" },
    advance_on: "external_confirmation",
    confirmed_by: "merged",
    confirm_check: { command: "exit 1" },
  },
  { name: "Done", executor: null, advance_on: "manual" },
];

interface Project {
  dir: string;
  presetFile: string;
  ops: string;
  manifest: string;
}

async function project(operator: Record<string, unknown> | undefined): Promise<Project> {
  const dir = makeProject("op-preset");
  const presetFile = path.join(dir, ".nexus", "transit", "preset.yaml");
  fs.mkdirSync(path.dirname(presetFile), { recursive: true });
  const p: Project = { dir, presetFile, ops: path.join(dir, ".nexus", "transit", "operators", "ops"), manifest: "" };
  p.manifest = path.join(p.ops, "murmur.yaml");
  setOperator(p, operator);
  const board = await openBoard({ projectDir: dir });
  try {
    await seedCards(board, [{ title: "first", stage: "Plan" }]);
  } finally {
    await board.close();
  }
  return p;
}

function setOperator(p: Project, operator: Record<string, unknown> | undefined): void {
  const doc: Record<string, unknown> = { version: 2, name: "Preset grant", mode: "transit", workspace_provider: { type: "none" }, stages: STAGES };
  if (operator !== undefined) doc.operator = operator;
  fs.writeFileSync(p.presetFile, stringify(doc));
}

async function init(p: Project): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(["operator", "init", "--name", "ops", "--project", p.dir], {
    cwd: p.dir,
    stdout,
    stderr,
    interactive: false,
    machineFile: MACHINE_FILE,
    interventions: NO_EFFECTS,
  });
  return { code, out, err };
}

async function initOk(p: Project): Promise<{ out: string; lines: string[] }> {
  const s = stub();
  try {
    const r = await init(p);
    assert.equal(r.code, 0, r.err);
    return { out: r.out, lines: r.out.split("\n") };
  } finally {
    done(s);
  }
}

interface RelayConfig {
  board: string;
  verbs: string[];
  protect: string[];
}

function relayConfig(file: string): RelayConfig {
  const doc = parse(fs.readFileSync(file, "utf8")) as { artifacts: { name: string; config?: RelayConfig }[] };
  return doc.artifacts.find((a) => a.name === RELAY)!.config!;
}

function editRelay(p: Project, config: Partial<RelayConfig>, extra?: (doc: Record<string, unknown>) => void): void {
  const doc = parse(fs.readFileSync(p.manifest, "utf8")) as { artifacts: { name: string; config?: RelayConfig }[] } & Record<string, unknown>;
  const relay = doc.artifacts.find((a) => a.name === RELAY)!;
  relay.config = { ...relay.config!, ...config };
  extra?.(doc);
  fs.writeFileSync(p.manifest, stringify(doc));
}

/** Every file in `dir` with its bytes. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(dir)) out[name] = fs.readFileSync(path.join(dir, name), "base64");
  return out;
}

test("S4: init writes the preset's grant into murmur.yaml, the instructions and stdout; the stages a person gates stay protected", async () => {
  const p = await project({ verbs: WIDE, protect: ["Plan"] });
  const { lines } = await initOk(p);
  const text = fs.readFileSync(p.manifest, "utf8");
  assert.match(text, /^ {6}verbs: \[read, retry, rerun, park, resolve, restart, add, dep, "log add"\]$/m);
  assert.match(text, /^ {6}protect: \["Intake", "Plan", "Review", "Ship"\]$/m);
  assert.deepEqual(relayConfig(p.manifest).protect, ["Intake", "Plan", "Review", "Ship"]);

  const preset = (await loadPreset(p.presetFile)).preset;
  const fromPreset = operatorGrantOf(preset)!;
  const read = grantFromManifest(text);
  assert.ok(read.ok);
  assert.deepEqual(read.grant.verbs, fromPreset.verbs);
  assert.ok(fromPreset.verbs.includes("restart") && fromPreset.verbs.includes("status"));
  assert.ok(sameGrant(read.grant, fromPreset));

  assert.ok(lines.includes(`grant: the preset's operator: block in ${p.presetFile}`), lines.join("\n"));
  assert.ok(lines.includes(`verbs: ${fromPreset.verbs.join(", ")}`));
  assert.ok(lines.includes("protected stages: Intake, Plan, Review, Ship"));
  assert.ok(!lines.some((l) => l.startsWith("changed since") || l.startsWith("unchanged since")), "a new operator has no change line");
  const order = ["grant: ", "verbs: ", "protected stages: ", "nothing was started"].map((pre) => lines.findIndex((l) => l.startsWith(pre)));
  assert.deepEqual([...order].sort((a, b) => a - b), order);

  const instructions = fs.readFileSync(path.join(p.ops, "instructions.md"), "utf8");
  for (const verb of ["restart", "add", "dep"]) assert.match(instructions, new RegExp(`^- \`${verb}\`: `, "m"), verb);
  assert.match(instructions, /A person gates these stages: `Intake`, `Plan`, `Review` and `Ship`\. You hold `restart` and `add`/);
  assert.match(fs.readFileSync(path.join(p.ops, "README.md"), "utf8"), /restart/);
});

test("S4: protect: [] still writes every stage a person gates; no verbs means the reference verbs", async () => {
  const p = await project({ protect: [] });
  const { lines } = await initOk(p);
  const config = relayConfig(p.manifest);
  assert.deepEqual(config.protect, ["Intake", "Review", "Ship"]);
  assert.deepEqual(config.verbs, [...referenceGrant([]).written]);
  assert.ok(lines.includes(`grant: the preset's operator: block in ${p.presetFile}`));
  assert.ok(lines.includes("protected stages: Intake, Review, Ship"));
});

test("the preset's guidance is written into the instructions as the board's rules; a blank one fails the preset", async () => {
  const p = await project({ verbs: WIDE, guidance: "Every card lands.\nAfter you change code, restart the card at Build." });
  await initOk(p);
  const instructions = fs.readFileSync(path.join(p.ops, "instructions.md"), "utf8");
  assert.match(instructions, /## Rules for this board\n\nThe preset states these rules for you\. They come before your own judgment\.\n\nEvery card lands\.\nAfter you change code, restart the card at Build\.\n\n## Your shell/);

  const none = await project({ verbs: WIDE });
  await initOk(none);
  assert.doesNotMatch(fs.readFileSync(path.join(none.ops, "instructions.md"), "utf8"), /Rules for this board/);

  const blank = await project({ verbs: WIDE, guidance: "   " });
  await assert.rejects(loadPreset(blank.presetFile), /operator\.guidance|guidance must be a non-blank string/);
});

function readmeSection(readme: string, heading: string): string {
  const start = readme.indexOf(`## ${heading}\n`);
  assert.ok(start >= 0, `no ${heading} section`);
  const end = readme.indexOf("\n## ", start + 1);
  return readme.slice(start, end < 0 ? undefined : end);
}

test("S4: with the block, the README sends the reader to the preset's operator: block, not to murmur.yaml", async () => {
  const p = await project({ verbs: WIDE });
  await initOk(p);
  const readme = fs.readFileSync(path.join(p.ops, "README.md"), "utf8");
  const authority = readmeSection(readme, "Change its authority");
  assert.match(authority, /Edit the `operator:` block in the preset `([^`]+)`/);
  assert.ok(authority.includes(`the preset \`${p.presetFile}\``), authority);
  assert.match(authority, /every stage a person gates stays protected whatever the block says/);
  assert.ok(!authority.includes("config.verbs"), authority);
  assert.ok(!readme.includes("The grant is always read from murmur.yaml"));
  const refresh = readmeSection(readme, "Refresh");
  assert.ok(refresh.includes(`The grant is read from the \`operator:\` block in the preset \`${p.presetFile}\``), refresh);
  assert.match(refresh, /otherwise init refuses and writes nothing/);

  setOperator(p, undefined);
  fs.rmSync(p.ops, { recursive: true });
  await initOk(p);
  const plain = fs.readFileSync(path.join(p.ops, "README.md"), "utf8");
  assert.match(readmeSection(plain, "Change its authority"), /Edit `config\.verbs` and `config\.protect`/);
  assert.ok(plain.includes("The grant is always read from murmur.yaml"));
  assert.ok(!plain.includes("operator:` block"));
});

test("S5.1: the previous init's file is refreshed with the preset's grant, and the change line names the difference", async () => {
  const p = await project(undefined);
  const first = await initOk(p);
  assert.ok(first.lines.includes("grant: the reference grant (a new operator)"));
  setOperator(p, { verbs: WIDE });
  const second = await initOk(p);
  assert.equal(second.lines[0], `refreshed ${p.manifest}`);
  assert.ok(second.lines.includes(`grant: the preset's operator: block in ${p.presetFile}`));
  assert.ok(second.lines.includes("changed since the last init: verbs added restart, add, dep"), second.out);
  assert.deepEqual(relayConfig(p.manifest).verbs, WIDE);
  // The block removed again: the file init owns now holds the preset's grant, which init reads back.
  setOperator(p, undefined);
  const third = await initOk(p);
  assert.ok(third.lines.includes(`grant: read from ${p.manifest}`));
  assert.ok(third.lines.includes("unchanged since the last init"));
});

test("S5.2: a file a person edited that holds the preset's grant is kept; the instructions and README follow the same grant", async () => {
  const p = await project({ verbs: WIDE, protect: ["Plan"] });
  await initOk(p);
  // A widened shell, and the same grant written as a different but equal list.
  editRelay(p, { verbs: [...WIDE].reverse(), protect: ["Ship", "Review", "Plan", "Intake"] }, (doc) => {
    const caps = doc.capabilities as { shell: { allow: string[] } };
    caps.shell.allow.push("make");
  });
  const edited = fs.readFileSync(p.manifest, "utf8");
  assert.match(edited, /- make$/m);
  const instructionsBefore = fs.readFileSync(path.join(p.ops, "instructions.md"), "utf8");
  const second = await initOk(p);
  assert.match(second.lines[0], new RegExp(`^kept {6}${p.manifest.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} `));
  assert.equal(fs.readFileSync(p.manifest, "utf8"), edited);
  assert.ok(fs.existsSync(`${p.manifest}.new`));
  assert.deepEqual(relayConfig(`${p.manifest}.new`).verbs, WIDE);
  assert.ok(second.lines.includes(`unchanged ${path.join(p.ops, "instructions.md")}`));
  assert.equal(fs.readFileSync(path.join(p.ops, "instructions.md"), "utf8"), instructionsBefore);
  assert.ok(second.lines.includes(`grant: the preset's operator: block in ${p.presetFile}`));
  assert.ok(second.lines.includes("unchanged since the last init"));
});

test("S5.3: a file a person edited that holds another grant is refused before any mur call; nothing is written", async () => {
  const p = await project(undefined);
  await initOk(p);
  editRelay(p, { verbs: ["read", "retry"] });
  setOperator(p, { verbs: WIDE, protect: ["Plan"] });
  const before = tree(p.ops);
  assert.ok(Object.hasOwn(before, OPERATOR_RECORD));
  const s = stub();
  let r;
  try {
    r = await init(p);
    assert.deepEqual(s.calls(), [], "init called mur");
  } finally {
    done(s);
  }
  assert.equal(r.code, 1);
  assert.equal(r.out, "");
  assert.equal(
    r.err,
    [
      `nexus transit operator: ${p.manifest} was changed since operator init wrote it, and the grant it holds is not the preset's operator: block`,
      "  murmur.yaml: verbs read, retry; protect Intake, Review, Ship",
      "  preset:      verbs read, retry, rerun, park, resolve, restart, add, dep, log add; protect Intake, Plan, Review, Ship",
      `make them the same (the relay's config: in murmur.yaml, or operator: in ${p.presetFile}), or move murmur.yaml away to write it from the preset`,
      "nothing was written",
      "",
    ].join("\n"),
  );
  assert.deepEqual(tree(p.ops), before);
});

test("S5.3: an edited file whose grant init cannot read, with the block, is refused naming the preset", async () => {
  const p = await project({ verbs: WIDE });
  await initOk(p);
  fs.writeFileSync(p.manifest, "artifacts: 3\n");
  const before = tree(p.ops);
  const s = stub();
  let r;
  try {
    r = await init(p);
    assert.deepEqual(s.calls(), []);
  } finally {
    done(s);
  }
  assert.equal(r.code, 1);
  assert.equal(r.err, `nexus transit operator: ${p.manifest} has no artifacts: list\nfix it, or move it away to write it from the preset\nnothing was written\n`);
  assert.deepEqual(tree(p.ops), before);
});

test("S5.4: without the block, init chooses its grant as before", async () => {
  const p = await project(undefined);
  const first = await initOk(p);
  assert.ok(first.lines.includes("grant: the reference grant (a new operator)"));
  editRelay(p, { verbs: ["read", "retry"] });
  const second = await initOk(p);
  assert.ok(second.lines.includes(`grant: read from ${p.manifest}`));
  assert.ok(second.lines.includes("changed since the last init: verbs removed rerun, park, resolve, log add"), second.out);
});

test("describeGrant and sameGrant: sets, not order", () => {
  const a = referenceGrant(["Intake", "Review"]);
  const b = { ...a, verbs: [...a.verbs].reverse(), protect: ["Review", "Intake"] };
  assert.ok(sameGrant(a, b));
  assert.ok(!sameGrant(a, { ...a, protect: ["Intake"] }));
  assert.equal(describeGrant(a), "verbs read, retry, rerun, park, resolve, log add; protect Intake, Review");
  assert.equal(describeGrant({ ...a, protect: [] }), "verbs read, retry, rerun, park, resolve, log add; protect none");
});
