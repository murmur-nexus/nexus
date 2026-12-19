// The preset's touch_lock block and a stage's touches_from key: the parsed
// values, and every refusal, each naming the key path a person fixes.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stringify } from "yaml";

import { formatIssue, loadPresetText, PresetLoadError, type Preset, type PresetIssue } from "../src/transit/preset/index.js";

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-touch-")));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const FILE = path.join(dir, "preset.yaml");

const script = { type: "script", apply: "true", reverse: "true" };
const STAGES = [
  { name: "Backlog", executor: null, advance_on: "manual" },
  { name: "Plan", executor: script, advance_on: "executor_success", produces: ["touch-list"] },
  { name: "Build", executor: script, advance_on: "executor_success" },
  { name: "Done", executor: null, advance_on: "manual" },
];

function text(top: Record<string, unknown>, stages: Record<string, unknown>[] = STAGES): string {
  return stringify({ version: 2, name: "Touch", deliverable_kinds: [{ name: "touch-list" }, { name: "spec" }], ...top, stages });
}

async function load(top: Record<string, unknown>, stages?: Record<string, unknown>[]): Promise<Preset> {
  return (await loadPresetText(text(top, stages), { file: FILE, baseDir: dir })).preset;
}

async function issues(top: Record<string, unknown>, stages?: Record<string, unknown>[]): Promise<PresetIssue[]> {
  try {
    await load(top, stages);
  } catch (err) {
    assert.ok(err instanceof PresetLoadError, String(err));
    return [...err.issues];
  }
  assert.fail("expected the preset to be refused");
}

/** `[field, message]` of each issue on `field` (or under it). */
async function on(field: string, top: Record<string, unknown>, stages?: Record<string, unknown>[]): Promise<[string, string][]> {
  return (await issues(top, stages)).filter((i) => i.field === field || i.field.startsWith(`${field}.`)).map((i) => [i.field, i.message]);
}

function withStage(name: string, extra: Record<string, unknown>): Record<string, unknown>[] {
  return STAGES.map((s) => (s.name === name ? { ...s, ...extra } : s));
}

// ── touch_lock ────────────────────────────────────────────────────────────

test("touch_lock: parsed with and without until; absent is null", async () => {
  assert.deepEqual((await load({ touch_lock: { from: "Build", until: "Done" } })).touchLock, { from: "Build", until: "Done" });
  assert.deepEqual((await load({ touch_lock: { from: "Plan" } })).touchLock, { from: "Plan", until: null });
  assert.deepEqual((await load({ touch_lock: { from: "Plan", until: null } })).touchLock, { from: "Plan", until: null });
  assert.equal((await load({})).touchLock, null);
  assert.equal((await load({ touch_lock: null })).touchLock, null);
});

test("touch_lock: a non-mapping value is refused", async () => {
  assert.deepEqual(await on("touch_lock", { touch_lock: "Build" }), [
    ["touch_lock", 'touch_lock must be a mapping { from: <stage>, until?: <later stage> }; got "Build"'],
  ]);
  assert.deepEqual(await on("touch_lock", { touch_lock: ["Build"] }), [
    ["touch_lock", "touch_lock must be a mapping { from: <stage>, until?: <later stage> }; got a list"],
  ]);
});

test("touch_lock: from is required and must name a stage", async () => {
  assert.deepEqual(await on("touch_lock", { touch_lock: { until: "Done" } }), [
    ["touch_lock.from", "touch_lock needs from: the first stage where a card's touch declaration holds a lock"],
  ]);
  assert.deepEqual(await on("touch_lock", { touch_lock: { from: "Ship" } }), [
    ["touch_lock.from", '"Ship" is not a stage of this preset; the stages are Backlog, Plan, Build, Done'],
  ]);
  assert.deepEqual(await on("touch_lock", { touch_lock: { from: 3 } }), [["touch_lock.from", "from must name a stage; got 3"]]);
});

test("touch_lock: until must name a later stage", async () => {
  assert.deepEqual(await on("touch_lock", { touch_lock: { from: "Build", until: "Nope" } }), [
    ["touch_lock.until", '"Nope" is not a stage of this preset; the stages are Backlog, Plan, Build, Done'],
  ]);
  assert.deepEqual(await on("touch_lock", { touch_lock: { from: "Build", until: "Build" } }), [
    ["touch_lock.until", 'until must be a stage after from ("Build"); "Build" is the same stage'],
  ]);
  assert.deepEqual(await on("touch_lock", { touch_lock: { from: "Build", until: "Plan" } }), [
    ["touch_lock.until", 'until must be a stage after from ("Build"); "Plan" is before it'],
  ]);
});

test("touch_lock: an unknown key is refused", async () => {
  const found = await on("touch_lock", { touch_lock: { from: "Build", to: "Done" } });
  assert.equal(found.length, 1);
  assert.equal(found[0]![0], "touch_lock.to");
});

test("each refusal names the key path in its printed form", async () => {
  const [issue] = await issues({ touch_lock: { from: "Build", until: "Plan" } });
  assert.match(formatIssue(issue!), /preset\.yaml:\d+: touch_lock\.until: until must be a stage after from/);
  const [stageIssue] = await issues({}, withStage("Build", { touches_from: "touch-list" }));
  assert.match(formatIssue(stageIssue!), /preset\.yaml:\d+: stage "Build", touches_from: /);
});

// ── touches_from ──────────────────────────────────────────────────────────

test("touches_from: parsed on a stage that runs and produces the kind; null elsewhere", async () => {
  const p = await load({}, withStage("Plan", { touches_from: "touch-list" }));
  assert.equal(p.stages.find((s) => s.name === "Plan")!.touchesFrom, "touch-list");
  assert.equal(p.stages.find((s) => s.name === "Build")!.touchesFrom, null);
});

test("touches_from: on tracks it is a stage key, read where the stage produces the kind", async () => {
  const p = await load({}, [
    STAGES[0]!,
    {
      name: "Plan",
      mode: "fan_out",
      tracks: [
        { name: "api", executor: script },
        { name: "web", executor: script },
      ],
      advance_on: "executor_success",
      produces: ["touch-list"],
      touches_from: "touch-list",
    },
    { name: "Gather", join: "all", executor: null, advance_on: "manual" },
    STAGES[3]!,
  ]);
  assert.equal(p.stages.find((s) => s.name === "Plan")!.touchesFrom, "touch-list");
});

test("touches_from: refused where nothing runs, for an undeclared kind, a kind the stage does not produce, or a non-string", async () => {
  assert.deepEqual(await on("touches_from", {}, withStage("Backlog", { touches_from: "touch-list" })), [
    ["touches_from", "touches_from is only for a stage that runs something: it reads a file a run attached"],
  ]);
  assert.deepEqual(await on("touches_from", {}, withStage("Plan", { touches_from: "paths" })), [
    ["touches_from", '"paths" is not a declared deliverable kind (deliverable_kinds: touch-list, spec)'],
  ]);
  assert.deepEqual(await on("touches_from", {}, withStage("Build", { touches_from: "touch-list" })), [
    ["touches_from", "\"touch-list\" is not in this stage's produces; add it there so a run attaches it"],
  ]);
  assert.deepEqual(await on("touches_from", {}, withStage("Plan", { touches_from: ["touch-list"] })), [
    ["touches_from", "touches_from must name a deliverable kind; got a list"],
  ]);
  const stages = (await issues({}, withStage("Build", { touches_from: "touch-list" }))).map((i) => i.stage);
  assert.deepEqual(stages, ["Build"], "the issue names its stage");
});

test("touches_from on a track is refused: it is a stage key", async () => {
  const found = await issues({}, [
    STAGES[0]!,
    {
      name: "Plan",
      mode: "fan_out",
      tracks: [{ name: "api", executor: script, touches_from: "touch-list" }],
      advance_on: "executor_success",
      produces: ["touch-list"],
    },
    { name: "Gather", join: "all", executor: null, advance_on: "manual" },
    STAGES[3]!,
  ]);
  assert.ok(found.some((i) => i.track === "api" && i.field === "touches_from"), JSON.stringify(found));
});
