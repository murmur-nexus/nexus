// `executor.effort` and `executor.thinking` on a roster executor (6a489f68): where a preset
// may set them (where it may set `model`), the effort word rule, the two thinking values, and
// every refusal, each at its field with the stage and track it is on, all collected before
// the load fails. A word the driver will not take loads: `mur` judges it at launch.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { stringify } from "yaml";

import {
  EFFORT_MAX,
  isEffortWord,
  loadPresetText,
  PresetLoadError,
  THINKING_SETTINGS,
  type PresetIssue,
  type RosterExecutor,
} from "../src/transit/preset/index.js";

const DIR = realpathSync(mkdtempSync(path.join(tmpdir(), "nexus-preset-effort-")));
after(() => rmSync(DIR, { recursive: true, force: true }));
const FILE = path.join(DIR, "preset.yaml");
mkdirSync(path.join(DIR, "capsule"));
const AGENT = path.join(DIR, "capsule", "murmur.yaml");
const PLAIN = path.join(DIR, "capsule", "plain.yaml");
const BROKEN = path.join(DIR, "capsule", "broken.yaml");
writeFileSync(AGENT, "name: local/a\nversion: 0.1.0\ninference:\n  model: sonnet\n  effort: medium\n");
writeFileSync(PLAIN, "name: local/p\nversion: 0.1.0\n");
writeFileSync(BROKEN, "name: local/b\ninference: { model: [\n");
writeFileSync(path.join(DIR, "brief.md"), "{{card}}\n");
mkdirSync(path.join(DIR, "panel"));
writeFileSync(path.join(DIR, "panel", "roster.yaml"), "roster_version: 1\nmembers:\n  - name: lead\n    capsule: local/lead\n    version: 0.1.0\n    entry: true\n");

function roster(manifest: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "roster", roster: { manifest: path.relative(DIR, manifest) }, template: "brief.md", ...extra };
}

function presetText(stages: Record<string, unknown>[], top: Record<string, unknown> = {}): string {
  return stringify({
    version: 2,
    name: "Effort",
    ...top,
    stages: [{ name: "Backlog", executor: null, advance_on: "manual" }, ...stages, { name: "Done", executor: null, advance_on: "manual" }],
  });
}

async function load(text: string) {
  return loadPresetText(text, { file: FILE, baseDir: DIR });
}

async function issuesOf(text: string): Promise<PresetIssue[]> {
  try {
    await load(text);
  } catch (err) {
    if (err instanceof PresetLoadError) return [...err.issues];
    throw err;
  }
  assert.fail("the preset loaded");
}

function single(stage: string, executor: Record<string, unknown>): Record<string, unknown> {
  return { name: stage, executor, advance_on: "executor_success" };
}

function tracks(stage: string, list: { name: string; executor: Record<string, unknown> }[]): Record<string, unknown> {
  return { name: stage, mode: "branch", default_track: list[0].name, tracks: list, advance_on: "executor_success" };
}

const shape = (i: PresetIssue) => ({ stage: i.stage, track: i.track, field: i.field, message: i.message });

const NOT_WORD = (word: string) =>
  `effort "${word}" is not one word: use letters, digits, - and _, start with a letter or digit, and keep it to 64 characters`;

function executorOf(preset: Awaited<ReturnType<typeof load>>["preset"], stage: number): RosterExecutor {
  const work = preset.stages[stage].work;
  assert.equal(work.kind, "single");
  return (work.kind === "single" ? work.executor : null) as RosterExecutor;
}

test("S1: effort and thinking on a stage's and each track's executor load, trimmed; absent or null is null", async () => {
  const { preset } = await load(
    presetText([
      single("Draft", roster(AGENT, { effort: "  low  " })),
      single("Check", roster(AGENT, { model: "haiku", effort: "high", thinking: " enabled " })),
      tracks("Prove", [
        { name: "careful", executor: roster(AGENT, { effort: "max", thinking: "disabled" }) },
        { name: "quick", executor: roster(AGENT, { effort: null, thinking: null }) },
        { name: "plain", executor: roster(AGENT) },
      ]),
    ]),
  );
  const draft = executorOf(preset, 1);
  assert.deepEqual([draft.model, draft.effort, draft.thinking], [null, "low", null]);
  const check = executorOf(preset, 2);
  assert.deepEqual([check.model, check.effort, check.thinking], ["haiku", "high", "enabled"]);
  const prove = preset.stages[3].work;
  assert.equal(prove.kind, "tracks");
  const settings = prove.kind === "tracks" ? prove.tracks.map((t) => [t.name, (t.executor as RosterExecutor).effort, (t.executor as RosterExecutor).thinking]) : [];
  assert.deepEqual(settings, [
    ["careful", "max", "disabled"],
    ["quick", null, null],
    ["plain", null, null],
  ]);
});

test("S1: a word the driver will not take loads: the word is the provider's, and mur judges it at launch", async () => {
  const { preset } = await load(presetText([single("Draft", roster(AGENT, { effort: "turbo" })), single("Odd", roster(AGENT, { effort: "x_high-2" }))]));
  assert.equal(executorOf(preset, 1).effort, "turbo");
  assert.equal(executorOf(preset, 2).effort, "x_high-2");
});

test("S1: isEffortWord takes one word of letters, digits, - and _, up to EFFORT_MAX; THINKING_SETTINGS is enabled and disabled", () => {
  for (const word of ["low", "medium", "xhigh", "max", "x_high", "high-2", "0", "A", "x".repeat(EFFORT_MAX)]) assert.equal(isEffortWord(word), true, word);
  for (const word of ["", "very high", "-low", "_low", "lo.w", "{{ param.effort }}", "é", "x".repeat(EFFORT_MAX + 1)]) assert.equal(isEffortWord(word), false, word);
  assert.deepEqual([...THINKING_SETTINGS], ["enabled", "disabled"]);
});

test("S2: an effort that is not one word, and a thinking that is not enabled or disabled, are refused at their fields", async () => {
  const issues = await issuesOf(
    presetText([
      single("Spaced", roster(AGENT, { effort: "very high" })),
      single("Blank", roster(AGENT, { effort: "   " })),
      single("Number", roster(AGENT, { effort: 3 })),
      single("Long", roster(AGENT, { effort: "e".repeat(EFFORT_MAX + 1) })),
      single("True", roster(AGENT, { thinking: true })),
      single("False", roster(AGENT, { thinking: false })),
      single("Empty", roster(AGENT, { thinking: "" })),
      tracks("Prove", [
        { name: "on", executor: roster(AGENT, { thinking: "on" }) },
        { name: "list", executor: roster(AGENT, { effort: ["low"], thinking: { enabled: true } }) },
      ]),
    ]),
  );
  const thinkingMessage = (got: string) => `thinking must be enabled or disabled; got ${got}`;
  assert.deepEqual(issues.map(shape), [
    { stage: "Spaced", track: undefined, field: "executor.effort", message: NOT_WORD("very high") },
    { stage: "Blank", track: undefined, field: "executor.effort", message: 'effort must be one word, a non-empty string; got "   "' },
    { stage: "Number", track: undefined, field: "executor.effort", message: "effort must be one word, a non-empty string; got 3" },
    { stage: "Long", track: undefined, field: "executor.effort", message: NOT_WORD("e".repeat(EFFORT_MAX + 1)) },
    { stage: "True", track: undefined, field: "executor.thinking", message: thinkingMessage("true") },
    { stage: "False", track: undefined, field: "executor.thinking", message: thinkingMessage("false") },
    { stage: "Empty", track: undefined, field: "executor.thinking", message: thinkingMessage('""') },
    { stage: "Prove", track: "on", field: "executor.thinking", message: thinkingMessage('"on"') },
    { stage: "Prove", track: "list", field: "executor.effort", message: "effort must be one word, a non-empty string; got a list" },
    { stage: "Prove", track: "list", field: "executor.thinking", message: thinkingMessage("a mapping") },
  ]);
});

test("S2: effort and thinking on a script, a mur roster or an installed capsule are refused, saying why, as model is", async () => {
  const issues = await issuesOf(
    presetText(
      [
        single("Script", { type: "script", apply: "true", reverse: "true", effort: "low", thinking: "enabled" }),
        single("Team", { type: "roster", roster: { path: "panel" }, template: "brief.md", effort: "low", thinking: "enabled" }),
        tracks("Ship", [
          { name: "rescue", executor: { type: "roster", roster: { capsule: "local/a", version: "0.1.0" }, template: "brief.md", effort: "low", thinking: "disabled" } },
          { name: "quick", executor: { type: "script", apply: "true", reverse: "true", thinking: "disabled" } },
        ]),
      ],
      { workspace_provider: { type: "none" } },
    ),
  );
  const script = (key: string) => `a script executor runs no model; ${key} is set only on a roster executor`;
  const team = (key: string) =>
    `a roster sets each member's ${key} in roster.yaml (members[].${key}); executor.${key} is set only on a single capsule bound by roster: { manifest: … }`;
  const installed = (key: string) =>
    `nexus cannot change the ${key} of an installed capsule, whose manifest is inside the artifact; bind it by roster: { manifest: … } to set ${key}`;
  assert.deepEqual(issues.map(shape), [
    { stage: "Script", track: undefined, field: "executor.effort", message: script("effort") },
    { stage: "Script", track: undefined, field: "executor.thinking", message: script("thinking") },
    { stage: "Team", track: undefined, field: "executor.effort", message: team("effort") },
    { stage: "Team", track: undefined, field: "executor.thinking", message: team("thinking") },
    { stage: "Ship", track: "rescue", field: "executor.effort", message: installed("effort") },
    { stage: "Ship", track: "rescue", field: "executor.thinking", message: installed("thinking") },
    { stage: "Ship", track: "quick", field: "executor.thinking", message: script("thinking") },
  ]);
});

test("S2: effort or thinking on a manifest with no inference: block, or one that is not YAML, is refused once per set key", async () => {
  const issues = await issuesOf(
    presetText([
      single("Plain", roster(PLAIN, { effort: "low" })),
      single("Both", roster(PLAIN, { model: "haiku", effort: "low", thinking: "enabled" })),
      tracks("Prove", [
        { name: "broken", executor: roster(BROKEN, { thinking: "enabled" }) },
        { name: "fine", executor: roster(AGENT, { effort: "low", thinking: "enabled" }) },
      ]),
    ]),
  );
  const noInference = (key: string, m: string) => `${key} is set, but ${m} has no inference: block, so it runs no model`;
  const got = issues.map(shape);
  assert.deepEqual(got.slice(0, 4), [
    { stage: "Plain", track: undefined, field: "executor.effort", message: noInference("effort", PLAIN) },
    { stage: "Both", track: undefined, field: "executor.model", message: noInference("model", PLAIN) },
    { stage: "Both", track: undefined, field: "executor.effort", message: noInference("effort", PLAIN) },
    { stage: "Both", track: undefined, field: "executor.thinking", message: noInference("thinking", PLAIN) },
  ]);
  assert.equal(got.length, 5);
  assert.deepEqual([got[4].stage, got[4].track, got[4].field], ["Prove", "broken", "executor.thinking"]);
  assert.ok(got[4].message.startsWith(`thinking is set, but ${BROKEN} cannot be read as YAML: `), got[4].message);
  assert.ok(!got[4].message.includes("\n"), "only the parser's first line");
});

test("S2: every effort and thinking problem in a preset is reported at once, and loading writes no copy", async () => {
  const issues = await issuesOf(
    presetText(
      [
        single("Draft", roster(AGENT, { effort: "very high" })),
        single("Check", roster(AGENT, { thinking: true })),
        single("Script", { type: "script", apply: "true", reverse: "true", effort: "low" }),
        single("Team", { type: "roster", roster: { path: "panel" }, template: "brief.md", effort: "low" }),
        single("Ship", { type: "roster", roster: { capsule: "local/a", version: "0.1.0" }, template: "brief.md", thinking: "enabled" }),
        single("Plain", roster(PLAIN, { effort: "low" })),
      ],
      { workspace_provider: { type: "none" } },
    ),
  );
  assert.deepEqual(
    issues.map((i) => [i.stage, i.field]),
    [
      ["Draft", "executor.effort"],
      ["Check", "executor.thinking"],
      ["Script", "executor.effort"],
      ["Team", "executor.effort"],
      ["Ship", "executor.thinking"],
      ["Plain", "executor.effort"],
    ],
  );
  assert.deepEqual(
    readdirSync(path.join(DIR, "capsule")).filter((n) => n.includes(".nexus-model-")),
    [],
  );
});
