// `executor.model` on a roster executor (d3497c63): where a preset may set it, the id rule,
// and every refusal, each at field executor.model with the stage and track it is on, all
// collected before the load fails. `effort` and `thinking` are tests/transitPreset.effort.test.ts's.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { stringify } from "yaml";

import {
  isModelId,
  loadPresetText,
  MODEL_ID_MAX,
  PresetLoadError,
  type PresetIssue,
  type RosterExecutor,
} from "../src/transit/preset/index.js";

const DIR = realpathSync(mkdtempSync(path.join(tmpdir(), "nexus-preset-model-")));
after(() => rmSync(DIR, { recursive: true, force: true }));
const FILE = path.join(DIR, "preset.yaml");
mkdirSync(path.join(DIR, "capsule"));
const AGENT = path.join(DIR, "capsule", "murmur.yaml");
const PLAIN = path.join(DIR, "capsule", "plain.yaml");
const SCALAR = path.join(DIR, "capsule", "scalar.yaml");
const LIST = path.join(DIR, "capsule", "list.yaml");
const BROKEN = path.join(DIR, "capsule", "broken.yaml");
writeFileSync(AGENT, "name: local/a\nversion: 0.1.0\ninference:\n  model: sonnet\n");
writeFileSync(PLAIN, "name: local/p\nversion: 0.1.0\n");
writeFileSync(SCALAR, "name: local/s\nversion: 0.1.0\ninference: sonnet\n");
writeFileSync(LIST, "- name: local/l\n");
writeFileSync(BROKEN, "name: local/b\ninference: { model: [\n");
writeFileSync(path.join(DIR, "brief.md"), "{{card}}\n");
mkdirSync(path.join(DIR, "panel"));
writeFileSync(path.join(DIR, "panel", "roster.yaml"), "roster_version: 1\nmembers:\n  - name: lead\n    capsule: local/lead\n    version: 0.1.0\n    entry: true\n");

function roster(manifest: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "roster", roster: { manifest: path.relative(DIR, manifest) }, template: "brief.md", ...extra };
}

/** A preset with Backlog, the given middle stages, and Done. */
function presetText(stages: Record<string, unknown>[], top: Record<string, unknown> = {}): string {
  return stringify({
    version: 2,
    name: "Model",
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

const NOT_ID = (id: string) =>
  `model "${id}" is not a model id: use letters, digits and . _ - : / @ + [ ], start with a letter or digit, and keep it to 200 characters`;

test("S1: model on a stage's executor and on each track's executor loads, trimmed; absent or null is null", async () => {
  const { preset } = await load(
    presetText([
      single("Plan", roster(AGENT, { model: "  haiku  " })),
      tracks("Prove", [
        { name: "careful", executor: roster(AGENT, { model: "opus" }) },
        { name: "quick", executor: roster(AGENT, { model: null }) },
        { name: "plain", executor: roster(AGENT) },
      ]),
    ]),
  );
  const plan = preset.stages[1].work;
  assert.equal(plan.kind, "single");
  assert.equal(plan.kind === "single" && (plan.executor as RosterExecutor).model, "haiku");
  const prove = preset.stages[2].work;
  assert.equal(prove.kind, "tracks");
  const models = prove.kind === "tracks" ? prove.tracks.map((t) => [t.name, (t.executor as RosterExecutor).model]) : [];
  assert.deepEqual(models, [
    ["careful", "opus"],
    ["quick", null],
    ["plain", null],
  ]);
});

test("S1: isModelId takes the ids drivers name and refuses what cannot be one", () => {
  for (const id of ["haiku", "claude-sonnet-4-5", "gpt-4.1", "openai/gpt-oss:20b", "gemma4:e2b", "model@2025-01-01", "a+b", "llama[8b]", "4o", "x".repeat(MODEL_ID_MAX)]) {
    assert.equal(isModelId(id), true, id);
  }
  for (const id of ["", "opus 4", "-opus", ".opus", "{{ param.prove_model }}", "op\tus", "opus;rm", "é", "x".repeat(MODEL_ID_MAX + 1)]) {
    assert.equal(isModelId(id), false, id);
  }
});

test("S2: a value that is not a model id is refused at executor.model, on a stage and on a track", async () => {
  const issues = await issuesOf(
    presetText([
      single("Plan", roster(AGENT, { model: "opus 4" })),
      single("Blank", roster(AGENT, { model: "   " })),
      single("Number", roster(AGENT, { model: 4 })),
      tracks("Prove", [
        { name: "careful", executor: roster(AGENT, { model: "{{ param.prove_model }}" }) },
        { name: "long", executor: roster(AGENT, { model: ` ${"m".repeat(MODEL_ID_MAX + 1)} ` }) },
        { name: "list", executor: roster(AGENT, { model: ["opus"] }) },
      ]),
    ]),
  );
  assert.deepEqual(issues.map(shape), [
    { stage: "Plan", track: undefined, field: "executor.model", message: NOT_ID("opus 4") },
    { stage: "Blank", track: undefined, field: "executor.model", message: 'model must be a model id, a non-empty string; got "   "' },
    { stage: "Number", track: undefined, field: "executor.model", message: "model must be a model id, a non-empty string; got 4" },
    { stage: "Prove", track: "careful", field: "executor.model", message: NOT_ID("{{ param.prove_model }}") },
    { stage: "Prove", track: "long", field: "executor.model", message: NOT_ID("m".repeat(MODEL_ID_MAX + 1)) },
    { stage: "Prove", track: "list", field: "executor.model", message: "model must be a model id, a non-empty string; got a list" },
  ]);
});

test("S2: model on a script, a mur roster or an installed capsule is refused, saying why", async () => {
  const issues = await issuesOf(
    presetText(
      [
        single("Script", { type: "script", apply: "true", reverse: "true", model: "haiku" }),
        single("Team", { type: "roster", roster: { path: "panel" }, template: "brief.md", model: "haiku" }),
        tracks("Ship", [
          { name: "rescue", executor: { type: "roster", roster: { capsule: "local/a", version: "0.1.0" }, template: "brief.md", model: "haiku" } },
          { name: "quick", executor: { type: "script", apply: "true", reverse: "true", model: "haiku" } },
        ]),
      ],
      { workspace_provider: { type: "none" } },
    ),
  );
  assert.deepEqual(issues.map(shape), [
    { stage: "Script", track: undefined, field: "executor.model", message: "a script executor runs no model; model is set only on a roster executor" },
    {
      stage: "Team",
      track: undefined,
      field: "executor.model",
      message: "a roster sets each member's model in roster.yaml (members[].model); executor.model is set only on a single capsule bound by roster: { manifest: … }",
    },
    {
      stage: "Ship",
      track: "rescue",
      field: "executor.model",
      message:
        "nexus cannot change the model of an installed capsule, whose manifest is inside the artifact; bind it by roster: { manifest: … } to set model",
    },
    { stage: "Ship", track: "quick", field: "executor.model", message: "a script executor runs no model; model is set only on a roster executor" },
  ]);
});

test("S2: model on a manifest with no inference: block, or one that is not YAML, is refused; a missing manifest is reported once", async () => {
  const missing = path.join(DIR, "capsule", "missing.yaml");
  const issues = await issuesOf(
    presetText([
      single("Plain", roster(PLAIN, { model: "opus" })),
      single("Scalar", roster(SCALAR, { model: "opus" })),
      single("List", roster(LIST, { model: "opus" })),
      tracks("Prove", [
        { name: "broken", executor: roster(BROKEN, { model: "opus" }) },
        { name: "fine", executor: roster(AGENT, { model: "opus" }) },
      ]),
      single("Missing", roster(missing, { model: "opus" })),
    ]),
  );
  const noInference = (m: string) => `model is set, but ${m} has no inference: block, so it runs no model`;
  const got = issues.map(shape);
  assert.deepEqual(got.slice(0, 3), [
    { stage: "Plain", track: undefined, field: "executor.model", message: noInference(PLAIN) },
    { stage: "Scalar", track: undefined, field: "executor.model", message: noInference(SCALAR) },
    { stage: "List", track: undefined, field: "executor.model", message: noInference(LIST) },
  ]);
  assert.equal(got[3].stage, "Prove");
  assert.equal(got[3].track, "broken");
  assert.equal(got[3].field, "executor.model");
  assert.ok(got[3].message.startsWith(`model is set, but ${BROKEN} cannot be read as YAML: `), got[3].message);
  assert.ok(!got[3].message.includes("\n"), "only the parser's first line");
  assert.deepEqual(got.slice(4), [{ stage: "Missing", track: undefined, field: "executor.roster.manifest", message: `no manifest file at "${missing}"` }]);
});

test("S2: an unknown key on a roster or a script executor; no stage-level model or top-level models", async () => {
  const issues = await issuesOf(
    presetText(
      [
        single("Plan", roster(AGENT, { reasoning_effort: "high" })),
        single("Script", { type: "script", apply: "true", reverse: "true", reasoning_effort: "high" }),
        { ...single("Stage", roster(AGENT)), model: "opus" },
      ],
      { models: { "Stage": "opus" } },
    ),
  );
  const got = issues.map(shape);
  const find = (stage: string | undefined, field: string) => got.find((i) => i.stage === stage && i.field === field);
  assert.equal(
    find("Plan", "executor.reasoning_effort")?.message,
    'unknown key "reasoning_effort" (allowed: type, roster, template, stage_intent, config, timeout_secs, model, effort, thinking)',
  );
  assert.match(find("Script", "executor.reasoning_effort")?.message ?? "", /^unknown key "reasoning_effort" \(allowed: type, apply, reverse, timeout_secs\)$/);
  assert.match(find("Stage", "model")?.message ?? "", /^unknown key "model"/);
  assert.match(find(undefined, "models")?.message ?? "", /^unknown key "models"/);
});

test("S2: every model problem in a preset is reported at once", async () => {
  const issues = await issuesOf(
    presetText(
      [
        single("Plan", roster(AGENT, { model: "opus 4" })),
        tracks("Prove", [
          { name: "careful", executor: roster(PLAIN, { model: "opus" }) },
          { name: "quick", executor: { type: "script", apply: "true", reverse: "true", model: "haiku" } },
        ]),
        single("Ship", { type: "roster", roster: { capsule: "local/a", version: "0.1.0" }, template: "brief.md", model: "haiku", effort: "high" }),
      ],
      { workspace_provider: { type: "none" } },
    ),
  );
  assert.deepEqual(
    issues.map((i) => [i.stage, i.track ?? null, i.field]),
    [
      ["Plan", null, "executor.model"],
      ["Prove", "careful", "executor.model"],
      ["Prove", "quick", "executor.model"],
      ["Ship", null, "executor.model"],
      ["Ship", null, "executor.effort"],
    ],
  );
});
