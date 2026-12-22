// A stage's model (ADR 0022): the capsule's manifest holds the default (`inference.model`) and
// a roster member overrides it in roster.yaml (`members[].model`). `executor.model` is refused
// on every executor, at its field with the stage and track it is on, all collected before the
// load fails. `effort` and `thinking` are tests/transitPreset.effort.test.ts's.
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
import { memberSettings, readRoster } from "../src/transit/preset/rosterMembers.js";

const DIR = realpathSync(mkdtempSync(path.join(tmpdir(), "nexus-preset-model-")));
after(() => rmSync(DIR, { recursive: true, force: true }));
const FILE = path.join(DIR, "preset.yaml");
mkdirSync(path.join(DIR, "capsule"));
writeFileSync(path.join(DIR, "capsule", "murmur.yaml"), "name: local/a\nversion: 0.1.0\ninference:\n  model: sonnet\n");
writeFileSync(path.join(DIR, "brief.md"), "{{card}}\n");

/** A roster folder `rosters/<name>` with one `source:` member, `lead`, over `capsule/`, plus `extra` member lines. */
function rosterFolder(name: string, extra = ""): string {
  const dir = path.join(DIR, "rosters", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "roster.yaml"), `roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsule\n    entry: true\n${extra}`);
  return dir;
}
rosterFolder("plain");
rosterFolder("haiku", "    model: \"  haiku  \"\n");

function roster(folder: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "roster", roster: { path: `rosters/${folder}` }, template: "brief.md", ...extra };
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

const REMOVED =
  "executor.model is removed (ADR 0022): the capsule's manifest holds the default (inference.model), " +
  "and a member overrides it in roster.yaml (members[].model)";

const NOT_ID = (id: string) =>
  `model "${id}" is not a model id: use letters, digits and . _ - : / @ + [ ], start with a letter or digit, and keep it to 200 characters`;

test("S1: a stage's model is its roster's: the manifest's inference.model, or the member's model in roster.yaml, trimmed", async () => {
  const { preset } = await load(presetText([single("Plan", roster("plain")), single("Quick", roster("haiku"))]));
  const lead = (stage: number) => {
    const work = preset.stages[stage].work;
    assert.equal(work.kind, "single");
    const executor = (work.kind === "single" ? work.executor : null) as RosterExecutor;
    assert.equal("model" in executor, false, "a roster executor carries no model of its own");
    return memberSettings(readRoster(executor.roster.file).entry);
  };
  assert.deepEqual([lead(1).model, lead(1).modelFrom], ["sonnet", "manifest"]);
  assert.deepEqual([lead(2).model, lead(2).modelFrom], ["haiku", "roster"]);
});

test("S1: isModelId takes the ids drivers name and refuses what cannot be one", () => {
  for (const id of ["haiku", "claude-sonnet-4-5", "gpt-4.1", "openai/gpt-oss:20b", "gemma4:e2b", "model@2025-01-01", "a+b", "llama[8b]", "4o", "x".repeat(MODEL_ID_MAX)]) {
    assert.equal(isModelId(id), true, id);
  }
  for (const id of ["", "opus 4", "-opus", ".opus", "{{ param.prove_model }}", "op\tus", "opus;rm", "é", "x".repeat(MODEL_ID_MAX + 1)]) {
    assert.equal(isModelId(id), false, id);
  }
});

test("S2: a member model that is not a model id is refused at executor.roster.path, naming the roster file and the member", async () => {
  const dir = rosterFolder("spaced", "    model: opus 4\n");
  const issues = await issuesOf(presetText([single("Plan", roster("spaced"))]));
  assert.deepEqual(issues.map(shape), [
    { stage: "Plan", track: undefined, field: "executor.roster.path", message: `${path.join(dir, "roster.yaml")}: member lead: ${NOT_ID("opus 4")}` },
  ]);
});

test("S3: executor.model is refused on a stage's and each track's roster executor and on a script, with what to write instead", async () => {
  const issues = await issuesOf(
    presetText(
      [
        single("Plan", roster("plain", { model: "haiku" })),
        tracks("Prove", [
          { name: "careful", executor: roster("plain", { model: "opus" }) },
          { name: "quick", executor: { type: "script", apply: "true", reverse: "true", model: "haiku" } },
        ]),
      ],
      { workspace_provider: { type: "none" } },
    ),
  );
  assert.deepEqual(issues.map(shape), [
    { stage: "Plan", track: undefined, field: "executor.model", message: REMOVED },
    { stage: "Prove", track: "careful", field: "executor.model", message: REMOVED },
    { stage: "Prove", track: "quick", field: "executor.model", message: REMOVED },
  ]);
});

test("S3: an unknown key on a roster or a script executor; no stage-level model or top-level models", async () => {
  const issues = await issuesOf(
    presetText(
      [
        single("Plan", roster("plain", { reasoning_effort: "high" })),
        single("Script", { type: "script", apply: "true", reverse: "true", reasoning_effort: "high" }),
        { ...single("Stage", roster("plain")), model: "opus" },
      ],
      { models: { "Stage": "opus" } },
    ),
  );
  const got = issues.map(shape);
  const find = (stage: string | undefined, field: string) => got.find((i) => i.stage === stage && i.field === field);
  assert.equal(
    find("Plan", "executor.reasoning_effort")?.message,
    'unknown key "reasoning_effort" (allowed: type, roster, template, stage_intent, config, timeout_secs)',
  );
  assert.match(find("Script", "executor.reasoning_effort")?.message ?? "", /^unknown key "reasoning_effort" \(allowed: type, apply, reverse, timeout_secs\)$/);
  assert.match(find("Stage", "model")?.message ?? "", /^unknown key "model"/);
  assert.match(find(undefined, "models")?.message ?? "", /^unknown key "models"/);
});
