// preset-runtime-rust-sdlc 0.34.0 builds a card on the unmerged work of its dependencies and orders its queue for throughput:
// the installed preset's keys and stages, its settings, the packed summary, and no script or stage left that rebases.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse as parseYaml } from "yaml";

import { runTransitCli } from "../src/transit/cli.js";
import { loadPreset } from "../src/transit/preset/index.js";
import { readPackage } from "../src/transit/presetPackage/index.js";
import { readZip } from "../src/transit/presetPackage/zip.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { git, INSTALLED, PACKAGE, TMP } from "./support/rustSdlcBoard.js";

let mur: InstalledMurStub;
before(() => {
  mur = installMurStub({ murVersion: "99.0.0" });
});
after(() => mur.restore());

async function cli(argv: string[]): Promise<{ code: number; out: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (out += c));
  const code = await runTransitCli(argv, { cwd: TMP, stdout, stderr, interactive: false, hostName: "test-host", presetInstall: { env: {}, home: path.join(TMP, "home") } });
  return { code, out };
}

interface Stage {
  name: string;
  concurrency?: number;
  max_visits?: number;
  requires?: string[];
  merge_dependencies?: boolean;
  rebase_on_start?: boolean;
  deps_must_reach_terminal?: boolean;
  on_outcome?: Record<string, unknown>;
  executor?: { type: string; reverse?: string } | null;
  tracks?: { executor: { stage_intent: string } }[];
}
interface Doc {
  max_concurrent_capsules: number;
  queue_order: string;
  on_dropped_dependency: string;
  parent_reset: unknown;
  touch_lock: unknown;
  board_files: { from: string; to: string }[];
  stages: Stage[];
}
const read = (project: string): Doc => parseYaml(fs.readFileSync(path.join(project, ".nexus", "transit", "preset.yaml"), "utf8")) as Doc;
const stage = (doc: Doc, name: string): Stage => doc.stages.find((s) => s.name === name)!;

async function install(name: string, ...more: string[]) {
  const project = path.join(TMP, name);
  fs.mkdirSync(project);
  git(project, ["init", "-q", "-b", "main"]);
  const rustup = path.join(TMP, "rustup");
  const sets = [`rustup_home=${rustup}`, `cargo_home=${path.join(TMP, "cargo")}`, `vendor_dir=${path.join(TMP, "cache", "vendor")}`, `verify_dir=${path.join(TMP, "cache", "verify")}`, ...more];
  const r = await cli(["preset", "install", PACKAGE, "--project", project, "--yes", "--no-install", ...sets.flatMap((s) => ["--set", s])]);
  return { ...r, project };
}

test("the installed preset has each key and default, and Sync between Route and Build", async () => {
  const { project, code, out } = await install("defaults");
  assert.equal(code, 0, out);
  const { preset, warnings } = await loadPreset(path.join(project, ".nexus", "transit", "preset.yaml"));
  assert.deepEqual(warnings.filter((w) => w.field !== "produces"), []);
  assert.deepEqual(preset.stages.map((s) => s.name), ["Intake", "Plan", "Route", "Sync", "Build", "Review", "Host", "Guard", "Verify", "Ship", "Observe", "Done"]);
  const doc = read(project);
  assert.equal(doc.max_concurrent_capsules, 3);
  assert.equal(doc.queue_order, "longest_chain");
  assert.equal(doc.on_dropped_dependency, "rebuild");
  assert.deepEqual(doc.parent_reset, { max_resets: 5 });
  assert.deepEqual(doc.touch_lock, { from: "Sync", until: "Ship", pass_dependencies: true, stack: true });
  assert.deepEqual(doc.board_files.find((f) => f.from === "scripts/sync.sh"), { from: "scripts/sync.sh", to: ".transit/sync.sh" });
  assert.equal(stage(doc, "Plan").deps_must_reach_terminal, undefined);
  const sync = stage(doc, "Sync");
  assert.deepEqual([sync.executor!.type, sync.requires, sync.merge_dependencies, sync.on_outcome], ["script", ["seal"], undefined, { rejected: { return_to: "Plan", max_rounds: 3 } }]);
  const build = stage(doc, "Build");
  assert.deepEqual([build.concurrency, build.max_visits, build.merge_dependencies, build.rebase_on_start], [3, 6, true, undefined]);
  assert.equal(stage(doc, "Review").concurrency, 3);
  assert.deepEqual(stage(doc, "Review").on_outcome!.rejected, { return_to: "Build", max_rounds: 3 });
  assert.deepEqual([stage(doc, "Verify").concurrency, stage(doc, "Verify").max_visits], [3, 6]);
  assert.deepEqual(stage(doc, "Verify").on_outcome!.rejected, { to_chosen: { by: "verification", allowed: ["Build", "Plan"] } });
  assert.match(stage(doc, "Route").executor!.reverse!, /\$card_id\.tree/);
  for (const track of stage(doc, "Review").tracks!) assert.doesNotMatch(track.executor.stage_intent, /Track: (Build|Plan)/);
});

test("max_capsules and queue_order are settings: valid values reach the preset, others are refused", async () => {
  const byName = new Map(readPackage(PACKAGE).parameters.map((p) => [p.name, p]));
  const max = byName.get("max_capsules")!;
  assert.deepEqual([max.type, max.min, max.max, max.default], ["integer", 1, 64, 3]);
  assert.match(max.question!, /20 GB/);
  const order = byName.get("queue_order")!;
  assert.deepEqual([order.type, order.options, order.default], ["select", ["furthest", "longest_chain"], "longest_chain"]);

  for (const set of ["max_capsules=0", "max_capsules=65", "queue_order=oldest"]) {
    const r = await install(`refused-${set.replace(/\W/g, "-")}`, set);
    assert.notEqual(r.code, 0, set);
    assert.ok(r.out.includes(set.split("=")[0]!), r.out);
    assert.equal(fs.existsSync(path.join(r.project, ".nexus")), false, set);
  }
  for (const [n, value] of [[1, "furthest"], [64, "longest_chain"]] as const) {
    const r = await install(`set-${n}`, `max_capsules=${n}`, `queue_order=${value}`);
    assert.equal(r.code, 0, r.out);
    const doc = read(r.project);
    assert.deepEqual([doc.max_concurrent_capsules, doc.queue_order, stage(doc, "Build").concurrency, stage(doc, "Review").concurrency, stage(doc, "Verify").concurrency], [n, value, n, n, n]);
  }
});

test("max_resets is a setting from 1 to 20 with a default of 5", async () => {
  const max = readPackage(PACKAGE).parameters.find((p) => p.name === "max_resets")!;
  assert.deepEqual([max.type, max.min, max.max, max.default], ["integer", 1, 20, 5]);
  const template = parseYaml(fs.readFileSync(path.join(PACKAGE, "preset.yaml"), "utf8")) as { parent_reset: { max_resets: unknown } };
  assert.equal(template.parent_reset.max_resets, "{{ param.max_resets }}");

  for (const n of [0, 21]) {
    const r = await install(`resets-refused-${n}`, `max_resets=${n}`);
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, /max_resets/);
    assert.equal(fs.existsSync(path.join(r.project, ".nexus")), false, String(n));
  }
  for (const n of [1, 20]) {
    const r = await install(`resets-set-${n}`, `max_resets=${n}`);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(read(r.project).parent_reset, { max_resets: n });
    const { preset } = await loadPreset(path.join(r.project, ".nexus", "transit", "preset.yaml"));
    assert.equal(preset.parentReset!.maxResets, n);
  }
});

test("the packed summary lists Sync among the scripts and one merge queue, at Ship", async () => {
  const out = path.join(TMP, "packed");
  fs.mkdirSync(out);
  const r = await cli(["preset", "pack", PACKAGE, "--out", out]);
  assert.equal(r.code, 0, r.out);
  const zip = readZip(fs.readFileSync(path.join(out, fs.readdirSync(out)[0]!)));
  assert.ok(zip.ok);
  const summary = JSON.parse(zip.entries.find((e) => e.name === "murmur-summary.json")!.bytes.toString("utf8")) as { scripts: { stage: string }[]; merge_queues: { stage: string }[]; settings: { name: string; type: string; default?: unknown; min?: number; max?: number }[] };
  assert.equal(summary.scripts.filter((s) => s.stage === "Sync").length, 1);
  assert.deepEqual(summary.merge_queues.map((q) => q.stage), ["Ship"]);
  const resets = summary.settings.filter((s) => s.name === "max_resets");
  assert.deepEqual(resets.map((s) => [s.type, s.default, s.min, s.max]), [["integer", 5, 1, 20]]);
});

test("no script and no stage of the package rebases", () => {
  const scripts = path.join(PACKAGE, "scripts");
  const files = [...fs.readdirSync(scripts).map((f) => path.join(scripts, f)), path.join(PACKAGE, "preset.yaml")];
  for (const file of files) assert.doesNotMatch(fs.readFileSync(file, "utf8"), /git rebase|rs_rebase|rebase_on_start:/, file);
  assert.ok(fs.existsSync(path.join(INSTALLED, ".nexus", "transit", "scripts", "sync.sh")));
});
