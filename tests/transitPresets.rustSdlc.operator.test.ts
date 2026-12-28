// The operator of a preset-runtime-rust-sdlc board: the preset's `operator:` block states its
// grant and rules, `nexus transit operator init` writes both into the capsule, and
// `board.sh operator setup` only runs that command, so no file init wrote is edited after it.
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { parse, stringify } from "yaml";

import { openBoard } from "../src/transit/board/index.js";
import { OPERATOR_RECORD } from "../src/transit/operator/files.js";
import { operatorGrantOf } from "../src/transit/operator/grant.js";
import { loadPreset, PresetLoadError } from "../src/transit/preset/index.js";
import { FAKE_VERSIONS } from "./fixtures/operatorCapsule/values.js";
import { BASE, HOME, install, newRepo, PACKAGE, stub, TMP, transit } from "./support/rustSdlcSets.js";

const DRIVER = "murmur/driver-claude-code";
const RELAY = "murmur/tool-transit-board-relay";
const FILES = ["murmur.yaml", "instructions.md", "README.md"];
const VERBS = ["read", "retry", "rerun", "park", "resolve", "restart", "mv", "dep", "log add"];
const HELD = ["status", "needs", "ls", "show", "deliverables", "logs", "log", "history", "mv", "restart", "retry", "rerun", "park", "resolve", "dep", "log add"];
const PROTECT = ["Intake", "Route", "Review", "Host", "Verify", "Ship"];

let project = "";
let guidance = "";
let env: NodeJS.ProcessEnv = {};

const presetFile = (): string => transit(project, "preset.yaml");
const op = (name = ""): string => transit(project, "operators", "operator", name);
const read = (file: string): string => fs.readFileSync(file, "utf8");
const sha256 = (file: string): string => `sha256:${createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`;

before(async () => {
  for (const ref of [DRIVER, RELAY]) stub.setInstall(ref, { name: ref, version: FAKE_VERSIONS[ref], runtime: ref.split("/")[1].split("-")[0] });
  const repo = newRepo("rsdlc-operator");
  project = repo.dir;
  // init names the clones' folder only for a project with an origin.
  repo.git(["remote", "add", "origin", path.join(repo.parent, "origin.git")]);
  const installed = await install(project, BASE);
  assert.equal(installed.code, 0, `${installed.out}\n${installed.err}`);
  await (await openBoard({ projectDir: project })).close();
  guidance = (await loadPreset(presetFile())).preset.operator!.guidance!;

  const bin = path.join(TMP, "bin");
  fs.mkdirSync(bin);
  const root = path.resolve(import.meta.dirname, "..");
  const words = [process.execPath, path.join(root, "node_modules", "tsx", "dist", "cli.mjs"), path.join(root, "src", "index.ts")];
  fs.writeFileSync(path.join(bin, "nexus"), `#!/bin/sh\nexec ${words.map((w) => `'${w}'`).join(" ")} "$@"\n`, { mode: 0o755 });
  env = { ...repo.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME, NEXUS_TRANSIT_MACHINE_FILE: path.join(TMP, "machine", "machine.sqlite") };
});

/** `board.sh operator setup`, as a person runs it: one run of the CLI. */
function setup(): { code: number | null; out: string; err: string } {
  const r = spawnSync("bash", [transit(project, "scripts", "board.sh"), "operator", "setup"], { cwd: project, env, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const fileLine = (out: string, name: string): string | undefined => out.split("\n").find((l) => l.split(/\s+/)[1] === op(name));
const action = (out: string, name: string): string | undefined => fileLine(out, name)?.split(/\s+/)[0];

test("the preset's operator: block loads and states the grant and the rules", async () => {
  const loaded = await loadPreset(presetFile());
  assert.deepEqual(loaded.warnings, []);
  const grant = operatorGrantOf(loaded.preset)!;
  assert.deepEqual(grant.verbs, HELD);
  assert.deepEqual(grant.protect, PROTECT);
  assert.equal(grant.guidance, guidance);
  assert.ok(guidance.startsWith("The aim: every card lands on the trunk."));
});

test("the rules fit the guidance limit and a board with no pull request and no CI", () => {
  assert.ok(guidance.length <= 8000, `${guidance.length} characters`);
  assert.doesNotMatch(guidance, /pull request/i);
  assert.doesNotMatch(guidance, /\bCI\b/);
});

test("setup runs init, which writes the rules and the grant; a second run changes nothing", () => {
  const first = setup();
  assert.equal(first.code, 0, first.err);
  for (const name of FILES) assert.equal(action(first.out, name), "wrote", first.out);
  assert.ok(first.out.includes(`4. mur run --workdir ${project}-clones\n`), first.out);

  const instructions = read(op("instructions.md"));
  assert.ok(instructions.includes(`## Rules for this board\n\nThe preset states these rules for you. They come before your own judgment.\n\n${guidance}\n\n## Your shell`));
  const manifest = parse(read(op("murmur.yaml"))) as { artifacts: { name: string; config?: { verbs: string[]; protect: string[] } }[] };
  const config = manifest.artifacts.find((a) => a.name === RELAY)!.config!;
  assert.deepEqual(config.verbs, VERBS);
  assert.deepEqual(config.protect, PROTECT);

  const record = JSON.parse(read(op(OPERATOR_RECORD))) as { files: Record<string, string> };
  for (const name of FILES) assert.equal(sha256(op(name)), record.files[name], name);

  const second = setup();
  assert.equal(second.code, 0, second.err);
  for (const name of FILES) assert.equal(action(second.out, name), "unchanged", second.out);
});

test("a changed rule in the installed preset refreshes the instructions", () => {
  const original = read(presetFile());
  fs.writeFileSync(presetFile(), original.replace("Never create a card.", "Never create a card, not even a small one."));
  const r = setup();
  fs.writeFileSync(presetFile(), original);
  assert.equal(r.code, 0, r.err);
  assert.equal(action(r.out, "instructions.md"), "refreshed", r.out);
  assert.match(read(op("instructions.md")), /Never create a card, not even a small one\./);
});

test("instructions an older setup appended to are kept; moved away, setup writes them", () => {
  const file = op("instructions.md");
  fs.appendFileSync(file, "\n## This board: runtime-rust-sdlc\n");
  const old = read(file);
  const kept = setup();
  assert.equal(kept.code, 0, kept.err);
  assert.equal(action(kept.out, "instructions.md"), "kept", kept.out);
  assert.equal(read(file), old);
  assert.ok(read(`${file}.new`).includes(guidance));

  fs.renameSync(file, `${file}.old`);
  const written = setup();
  assert.equal(written.code, 0, written.err);
  assert.equal(action(written.out, "instructions.md"), "wrote", written.out);
  assert.ok(read(file).includes(guidance));
});

test("an edited manifest is kept while it holds the preset's grant, and refused when it holds another", () => {
  const file = op("murmur.yaml");
  const doc = parse(read(file)) as { inference: Record<string, unknown> };
  doc.inference = { ...doc.inference, model: "claude-sonnet-5-6", effort: "medium" };
  fs.writeFileSync(file, stringify(doc));
  const edited = read(file);
  const kept = setup();
  assert.equal(kept.code, 0, kept.err);
  assert.equal(action(kept.out, "murmur.yaml"), "kept", kept.out);
  assert.equal(read(file), edited);

  const other = edited.replace(/^(\s+)- mv$/m, "$1- add");
  assert.notEqual(other, edited);
  fs.writeFileSync(file, other);
  const snapshot = (): string[] => fs.readdirSync(op()).sort().map((name) => `${name} ${sha256(op(name))}`);
  const before = snapshot();
  const refused = setup();
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.err, /murmur\.yaml: verbs .*restart, add, dep/);
  assert.match(refused.err, /preset: +verbs .*restart, mv, dep/);
  assert.deepEqual(snapshot(), before);
});

test("a stage the preset does not have, or too long a rule, fails the load and names why", async () => {
  const original = read(presetFile());
  const load = async (edit: (operator: { protect: string[]; guidance: string }) => void): Promise<string> => {
    const doc = parse(original) as { operator: { protect: string[]; guidance: string } };
    edit(doc.operator);
    fs.writeFileSync(presetFile(), stringify(doc));
    try {
      await loadPreset(presetFile());
    } catch (err) {
      assert.ok(err instanceof PresetLoadError, String(err));
      return err.issues.map((i) => i.message).join("\n");
    } finally {
      fs.writeFileSync(presetFile(), original);
    }
    return assert.fail("the preset loaded");
  };
  assert.match(await load((o) => o.protect.push("Merge")), /operator\.protect names "Merge", which is not a stage of this preset/);
  assert.match(await load((o) => (o.guidance = "x".repeat(8001))), /guidance is 8001 characters; keep it to 8000/);
});

test("the package carries no separate rules file, and board.sh appends none", () => {
  assert.ok(!fs.existsSync(path.join(PACKAGE, "capsules", "operator-rules.md")));
  assert.ok(!read(path.join(PACKAGE, "scripts", "board.sh")).includes("operator-rules"));
});
