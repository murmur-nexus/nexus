// A stage's effort and thinking (ADR 0022): the capsule's manifest holds the defaults
// (`inference.effort`, `inference.thinking`) and a roster member overrides each in roster.yaml.
// `executor.effort` and `executor.thinking` are refused on every executor, at their fields
// with the stage and track they are on, all collected before the load fails, and loading
// writes nothing. A word the driver will not take loads: `mur` judges it at launch.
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
import { memberSettings, readRoster } from "../src/transit/preset/rosterMembers.js";

const DIR = realpathSync(mkdtempSync(path.join(tmpdir(), "nexus-preset-effort-")));
after(() => rmSync(DIR, { recursive: true, force: true }));
const FILE = path.join(DIR, "preset.yaml");
mkdirSync(path.join(DIR, "capsule"));
writeFileSync(path.join(DIR, "capsule", "murmur.yaml"), "name: local/a\nversion: 0.1.0\ninference:\n  model: sonnet\n  effort: medium\n");
writeFileSync(path.join(DIR, "brief.md"), "{{card}}\n");

/** A roster folder `rosters/<name>` with one `source:` member, `lead`, over `capsule/`, plus `extra` member lines. */
function rosterFolder(name: string, extra = ""): string {
  const dir = path.join(DIR, "rosters", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "roster.yaml"), `roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsule\n    entry: true\n${extra}`);
  return dir;
}
rosterFolder("plain");
rosterFolder("careful", "    effort: \"  high  \"\n    thinking: \" enabled \"\n");
rosterFolder("turbo", "    effort: x_high-2\n    thinking: disabled\n");

function roster(folder: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "roster", roster: { path: `rosters/${folder}` }, template: "brief.md", ...extra };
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

const REMOVED = (key: string) =>
  `executor.${key} is removed (ADR 0022): the capsule's manifest holds the default (inference.${key}), ` +
  `and a member overrides it in roster.yaml (members[].${key})`;

const NOT_WORD = (word: string) =>
  `effort "${word}" is not one word: use letters, digits, - and _, start with a letter or digit, and keep it to 64 characters`;

test("S1: a stage's effort and thinking are its lead's: the manifest's, or roster.yaml's key by key, trimmed", async () => {
  const { preset } = await load(
    presetText([
      single("Draft", roster("plain")),
      tracks("Prove", [
        { name: "careful", executor: roster("careful") },
        { name: "turbo", executor: roster("turbo") },
      ]),
    ]),
  );
  const leadOf = (executor: RosterExecutor) => {
    const s = memberSettings(readRoster(executor.roster.file).entry);
    return [s.effort, s.effortFrom, s.thinking, s.thinkingFrom];
  };
  const draft = preset.stages[1].work;
  assert.ok(draft.kind === "single" && draft.executor.type === "roster");
  assert.deepEqual(leadOf(draft.executor), ["medium", "manifest", null, null]);
  const prove = preset.stages[2].work;
  assert.ok(prove.kind === "tracks");
  assert.deepEqual(
    prove.tracks.map((t) => [t.name, ...leadOf(t.executor as RosterExecutor)]),
    [
      ["careful", "high", "roster", "enabled", "roster"],
      ["turbo", "x_high-2", "roster", "disabled", "roster"],
    ],
    "a word the driver will not take loads: the word is the provider's, and mur judges it at launch",
  );
});

test("S1: isEffortWord takes one word of letters, digits, - and _, up to EFFORT_MAX; THINKING_SETTINGS is enabled and disabled", () => {
  for (const word of ["low", "medium", "xhigh", "max", "x_high", "high-2", "0", "A", "x".repeat(EFFORT_MAX)]) assert.equal(isEffortWord(word), true, word);
  for (const word of ["", "very high", "-low", "_low", "lo.w", "{{ param.effort }}", "é", "x".repeat(EFFORT_MAX + 1)]) assert.equal(isEffortWord(word), false, word);
  assert.deepEqual([...THINKING_SETTINGS], ["enabled", "disabled"]);
});

test("S2: a member effort that is not one word, or a thinking that is not enabled or disabled, is refused at executor.roster.path", async () => {
  const spaced = rosterFolder("spaced", "    effort: very high\n");
  const on = rosterFolder("on", "    thinking: \"on\"\n");
  const issues = await issuesOf(presetText([single("Spaced", roster("spaced")), single("On", roster("on"))]));
  assert.deepEqual(issues.map(shape), [
    { stage: "Spaced", track: undefined, field: "executor.roster.path", message: `${path.join(spaced, "roster.yaml")}: member lead: ${NOT_WORD("very high")}` },
    { stage: "On", track: undefined, field: "executor.roster.path", message: `${path.join(on, "roster.yaml")}: member lead: thinking must be enabled or disabled; got "on"` },
  ]);
});

test("S3: executor.effort and executor.thinking are refused on every executor, all at once, and loading writes nothing", async () => {
  const before = readdirSync(path.join(DIR, "capsule")).sort();
  const issues = await issuesOf(
    presetText(
      [
        single("Draft", roster("plain", { effort: "low" })),
        single("Check", roster("plain", { thinking: "enabled" })),
        single("Script", { type: "script", apply: "true", reverse: "true", effort: "low", thinking: "enabled" }),
        tracks("Ship", [
          { name: "rescue", executor: roster("careful", { effort: "low", thinking: "disabled" }) },
          { name: "quick", executor: { type: "script", apply: "true", reverse: "true", thinking: "disabled" } },
        ]),
      ],
      { workspace_provider: { type: "none" } },
    ),
  );
  assert.deepEqual(issues.map(shape), [
    { stage: "Draft", track: undefined, field: "executor.effort", message: REMOVED("effort") },
    { stage: "Check", track: undefined, field: "executor.thinking", message: REMOVED("thinking") },
    { stage: "Script", track: undefined, field: "executor.effort", message: REMOVED("effort") },
    { stage: "Script", track: undefined, field: "executor.thinking", message: REMOVED("thinking") },
    { stage: "Ship", track: "rescue", field: "executor.effort", message: REMOVED("effort") },
    { stage: "Ship", track: "rescue", field: "executor.thinking", message: REMOVED("thinking") },
    { stage: "Ship", track: "quick", field: "executor.thinking", message: REMOVED("thinking") },
  ]);
  assert.deepEqual(readdirSync(path.join(DIR, "capsule")).sort(), before);
});
