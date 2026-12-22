// The preset's host-capacity fields (ADR 0018): max_concurrent_capsules auto,
// the top-level capacity mapping, and a stage's start_spacing_secs.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { formatIssue, loadPresetText, PresetLoadError, type PresetIssue } from "../src/transit/preset/index.js";

const DIR = realpathSync(mkdtempSync(path.join(tmpdir(), "nexus-preset-capacity-")));
after(() => rmSync(DIR, { recursive: true, force: true }));
const FILE = path.join(DIR, "preset.yaml");
mkdirSync(path.join(DIR, "capsule"));
writeFileSync(path.join(DIR, "capsule", "murmur.yaml"), "name: local/fixture\nversion: 0.1.0\n");
mkdirSync(path.join(DIR, "rosters", "fixture"), { recursive: true });
writeFileSync(path.join(DIR, "rosters", "fixture", "roster.yaml"), "roster_version: 1\nmembers:\n  - name: fixture\n    source: ../../capsule\n    entry: true\n");
writeFileSync(path.join(DIR, "brief.md"), "{{card}}\n{{stage_intent}}\n");

function preset(top = "", work = "", done = ""): string {
  return (
    `version: 2\nname: "Capacity"\n${top}stages:\n` +
    "  - name: Work\n    executor:\n      type: roster\n      roster: { path: rosters/fixture }\n" +
    `      template: brief.md\n      stage_intent: "Work."\n    advance_on: executor_success\n${work}` +
    '  - name: Ship\n    executor:\n      type: script\n      apply: "true"\n      reverse: "true"\n    advance_on: executor_success\n' +
    `  - name: Done\n    executor: null\n    advance_on: manual\n${done}`
  );
}

function load(text: string) {
  return loadPresetText(text, { file: FILE, baseDir: DIR });
}

async function issues(text: string): Promise<readonly PresetIssue[]> {
  try {
    await load(text);
  } catch (error) {
    assert.ok(error instanceof PresetLoadError, String(error));
    return error.issues;
  }
  assert.fail("the preset loaded");
}

async function onlyIssue(text: string): Promise<PresetIssue> {
  const all = await issues(text);
  assert.equal(all.length, 1, all.map(formatIssue).join("\n"));
  return all[0]!;
}

test("max_concurrent_capsules: auto and absent load as no count ceiling; a number is a ceiling", async () => {
  assert.equal((await load(preset("max_concurrent_capsules: auto\n"))).preset.maxConcurrentCapsules, null);
  assert.equal((await load(preset())).preset.maxConcurrentCapsules, null);
  assert.equal((await load(preset("max_concurrent_capsules: 3\n"))).preset.maxConcurrentCapsules, 3);
  for (const bad of ["0", "1.5", "lots", "Auto", "-2"]) {
    const issue = await onlyIssue(preset(`max_concurrent_capsules: ${bad}\n`));
    assert.equal(issue.field, "max_concurrent_capsules");
    assert.ok(issue.message.startsWith("must be a positive integer or auto; got"), issue.message);
  }
});

test("capacity defaults to a 1 GiB reserve and a CPU factor of 1.25", async () => {
  assert.deepEqual((await load(preset())).preset.capacity, { memoryReserveBytes: 2 ** 30, memoryReserveText: "1 GiB", cpuFactor: 1.25 });
  assert.deepEqual((await load(preset("capacity: {}\n"))).preset.capacity, { memoryReserveBytes: 2 ** 30, memoryReserveText: "1 GiB", cpuFactor: 1.25 });
});

test("capacity.memory_reserve takes a size and capacity.cpu_factor a number above 0", async () => {
  const cases: [string, number, string][] = [
    ["512MiB", 512 * 2 ** 20, "512 MiB"],
    ["2 GiB", 2 * 2 ** 30, "2 GiB"],
    ["1.5GB", 1.5e9, "1.5 GB"],
    ["0", 0, "0.0 GB"],
    ["1073741824", 2 ** 30, "1 GiB"],
  ];
  for (const [text, bytes, shown] of cases) {
    const { capacity } = (await load(preset(`capacity:\n  memory_reserve: ${JSON.stringify(text)}\n  cpu_factor: 2\n`))).preset;
    assert.deepEqual(capacity, { memoryReserveBytes: bytes, memoryReserveText: shown, cpuFactor: 2 }, text);
  }
  assert.equal((await load(preset("capacity:\n  memory_reserve: 1073741824\n"))).preset.capacity.memoryReserveBytes, 2 ** 30, "a bare YAML number");
  assert.equal((await load(preset("capacity:\n  cpu_factor: 0.5\n"))).preset.capacity.cpuFactor, 0.5);
});

test("capacity refuses what it does not read, with the validator's paths", async () => {
  const reserve = await onlyIssue(preset("capacity:\n  memory_reserve: lots\n"));
  assert.equal(reserve.field, "capacity.memory_reserve");
  assert.ok(reserve.message.startsWith("must be a size such as 1GiB"), reserve.message);
  assert.equal((await onlyIssue(preset("capacity:\n  memory_reserve: -1GiB\n"))).field, "capacity.memory_reserve");
  for (const bad of ["0", "-1", "fast"]) {
    const factor = await onlyIssue(preset(`capacity:\n  cpu_factor: ${bad}\n`));
    assert.equal(factor.field, "capacity.cpu_factor");
    assert.ok(factor.message.startsWith("must be a number above 0"), factor.message);
  }
  const unknown = await onlyIssue(preset("capacity:\n  swap: 1GiB\n"));
  assert.equal(unknown.field, "capacity.swap");
  assert.equal(unknown.message, 'unknown key "swap" (allowed: memory_reserve, cpu_factor)');
  assert.equal((await onlyIssue(preset("capacity: 4\n"))).field, "capacity");
});

test("start_spacing_secs: a non-negative integer on any stage with work, null when absent, refused where nothing runs", async () => {
  const { preset: loaded } = await load(preset("", "    start_spacing_secs: 45\n"));
  assert.equal(loaded.stages[0]!.startSpacingSecs, 45);
  assert.equal(loaded.stages[1]!.startSpacingSecs, null);
  assert.equal((await load(preset("", "    start_spacing_secs: 0\n"))).preset.stages[0]!.startSpacingSecs, 0);
  for (const bad of ["-1", "2.5", "soon"]) {
    const issue = await onlyIssue(preset("", `    start_spacing_secs: ${bad}\n`));
    assert.deepEqual([issue.stage, issue.field], ["Work", "start_spacing_secs"]);
    assert.ok(issue.message.startsWith("must be a non-negative integer or null"), issue.message);
  }
  const nothing = await onlyIssue(preset("", "", "    start_spacing_secs: 10\n"));
  assert.deepEqual([nothing.stage, nothing.field, nothing.message], ["Done", "start_spacing_secs", "nothing runs in this stage"]);
});

test("expected_memory: a size above 0 on any stage with work, null when absent, refused where nothing runs", async () => {
  const GiB = 2 ** 30;
  const { preset: loaded } = await load(preset("", "    expected_memory: 6GiB\n"));
  assert.equal(loaded.stages[0]!.expectedMemoryBytes, 6 * GiB);
  assert.equal(loaded.stages[1]!.expectedMemoryBytes, null, "absent");
  assert.equal((await load(preset("", "    expected_memory: 512 MiB\n"))).preset.stages[0]!.expectedMemoryBytes, 512 * 2 ** 20);
  assert.equal((await load(preset("", "    expected_memory: 2000000000\n"))).preset.stages[0]!.expectedMemoryBytes, 2e9);
  // Accepted on a script stage, where it has no effect.
  const script = preset("", "", "").replace('      reverse: "true"\n', '      reverse: "true"\n    expected_memory: 1GiB\n');
  assert.equal((await load(script)).preset.stages[1]!.expectedMemoryBytes, GiB);
  for (const bad of ["0", "-1GiB", "lots"]) {
    const issue = await onlyIssue(preset("", `    expected_memory: ${bad}\n`));
    assert.deepEqual([issue.stage, issue.field], ["Work", "expected_memory"], bad);
    assert.ok(issue.message.startsWith("must be a size above 0 such as 6GiB"), issue.message);
  }
  const nothing = await onlyIssue(preset("", "", "    expected_memory: 1GiB\n"));
  assert.deepEqual([nothing.stage, nothing.field, nothing.message], ["Done", "expected_memory", "nothing runs in this stage"]);
});
