// `rebase_on_start`: a stage key, a boolean, default false. The preset refuses
// it where it cannot work: a stage where nothing runs, a run that does not work
// in a git-clone workspace, a fan_out stage, a git-clone with fetch: every_run,
// and on a track (it is not a track key). A valid preset sets it on its stage only.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { formatIssue, loadPresetText, PresetLoadError, type PresetIssue } from "../src/transit/preset/index.js";

const DIR = realpathSync(mkdtempSync(path.join(tmpdir(), "nexus-preset-rebase-")));
after(() => rmSync(DIR, { recursive: true, force: true }));
const FILE = path.join(DIR, "preset.yaml");

const SCRIPT = '    executor: { type: script, apply: "true", reverse: "true" }\n    advance_on: executor_success\n';
const TRACK = (name: string, extra = "") => `      - name: ${name}\n        executor: { type: script, apply: "true", reverse: "true" }\n${extra}`;
const CLONE = "workspace_provider:\n  type: git-clone\n  config: { start_point: main, fetch: true }\n";
const TMPDIR = "workspace_provider: { type: tmpdir }\n";

function preset(top: string, stages: string): string {
  return `version: 2\nname: "Rebase"\n${top}stages:\n  - name: Intake\n    executor: null\n    advance_on: manual\n${stages}  - name: Done\n    executor: null\n    advance_on: manual\n`;
}

const load = (text: string) => loadPresetText(text, { file: FILE, baseDir: DIR });

async function issues(text: string): Promise<readonly PresetIssue[]> {
  try {
    await load(text);
  } catch (error) {
    assert.ok(error instanceof PresetLoadError, String(error));
    return error.issues;
  }
  assert.fail("the preset loaded");
}

type Want = { stage?: string; track?: string; field: string; message: string };

async function all(text: string, want: Want[]): Promise<void> {
  const got = (await issues(text)).map((i) => ({ stage: i.stage, track: i.track, field: i.field, message: i.message }));
  assert.deepEqual(got, want, got.map((g) => formatIssue(g as PresetIssue)).join("\n"));
}

const NOT_CLONE = (type: string, track: string | null = null) =>
  `rebase_on_start rebases a run's git-clone workspace onto start_point, and this stage${track === null ? "" : `'s track "${track}"`} works in a ${type} workspace`;

test("S10: a valid preset sets rebaseOnStart on its stage only", async () => {
  const { preset: p, warnings } = await load(
    preset(CLONE, `  - name: Plan\n    rebase_on_start: true\n${SCRIPT}  - name: Build\n    rebase_on_start: false\n${SCRIPT}  - name: Prove\n${SCRIPT}`),
  );
  assert.deepEqual(warnings, []);
  const by = (name: string) => p.stages.find((s) => s.name === name)!;
  assert.equal(by("Plan").rebaseOnStart, true);
  assert.equal(by("Build").rebaseOnStart, false);
  assert.equal(by("Prove").rebaseOnStart, false);
  assert.equal(by("Intake").rebaseOnStart, false);
  assert.equal(by("Done").rebaseOnStart, false);
});

test("S10 (a): a value that is not a boolean is the standard boolean error", async () => {
  const got = await issues(preset(CLONE, `  - name: Build\n    rebase_on_start: yes please\n${SCRIPT}`));
  assert.equal(got.length, 1, got.map(formatIssue).join("\n"));
  assert.equal(got[0]!.stage, "Build");
  assert.equal(got[0]!.field, "rebase_on_start");
  assert.match(got[0]!.message, /true or false|boolean/);
});

test("S10 (b): a stage where nothing runs is refused", async () => {
  await all(preset(CLONE, "  - name: Hold\n    rebase_on_start: true\n    executor: null\n    advance_on: manual\n"), [
    { stage: "Hold", track: undefined, field: "rebase_on_start", message: "rebase_on_start is only for a stage that runs something" },
  ]);
});

test("S10 (c): a run in a tmpdir workspace, the board's or the stage's own, or a track's, is refused once per offending run", async () => {
  await all(preset(TMPDIR, `  - name: Build\n    rebase_on_start: true\n${SCRIPT}`), [
    { stage: "Build", track: undefined, field: "rebase_on_start", message: NOT_CLONE("tmpdir") },
  ]);
  await all(preset(CLONE, `  - name: Build\n    rebase_on_start: true\n    workspace_provider: { type: tmpdir }\n${SCRIPT}`), [
    { stage: "Build", track: undefined, field: "rebase_on_start", message: NOT_CLONE("tmpdir") },
  ]);
  const tracks =
    "  - name: Build\n    rebase_on_start: true\n    mode: branch\n    default_track: a\n    advance_on: executor_success\n    tracks:\n" +
    TRACK("a") +
    TRACK("b", "        workspace_provider: { type: tmpdir }\n") +
    TRACK("c", "        workspace_provider: { type: tmpdir }\n");
  await all(preset(CLONE, tracks), [
    { stage: "Build", track: undefined, field: "rebase_on_start", message: NOT_CLONE("tmpdir", "b") },
    { stage: "Build", track: undefined, field: "rebase_on_start", message: NOT_CLONE("tmpdir", "c") },
  ]);
  // Branch tracks that all work in the git-clone load.
  const ok = "  - name: Build\n    rebase_on_start: true\n    mode: branch\n    default_track: a\n    advance_on: executor_success\n    tracks:\n" + TRACK("a") + TRACK("b");
  const { preset: p } = await load(preset(CLONE, ok));
  assert.equal(p.stages.find((s) => s.name === "Build")!.rebaseOnStart, true);
});

test("S10 (d): a fan_out stage is refused", async () => {
  const fanOut =
    "  - name: Build\n    rebase_on_start: true\n    mode: fan_out\n    advance_on: executor_success\n    tracks:\n" +
    TRACK("a") +
    TRACK("b") +
    "  - name: Gather\n    executor: null\n    join: all\n    advance_on: manual\n";
  await all(preset(CLONE, fanOut), [
    {
      stage: "Build",
      track: undefined,
      field: "rebase_on_start",
      message: "rebase_on_start rebases the card's one clone before a run, and a fan_out stage runs all its tracks at once in it",
    },
  ]);
});

test("S10 (e): a git-clone with fetch: every_run is refused", async () => {
  const every = "    workspace_provider: { type: git-clone, config: { start_point: main, fetch: every_run } }\n";
  await all(preset("", `  - name: Observe\n    rebase_on_start: true\n${every}${SCRIPT}`), [
    {
      stage: "Observe",
      track: undefined,
      field: "rebase_on_start",
      message: "fetch: every_run already starts every run from a new clone of start_point, so rebase_on_start has nothing to do; drop one",
    },
  ]);
});

test("S10: rebase_on_start on a track is an unknown track key", async () => {
  const tracks =
    "  - name: Build\n    mode: branch\n    default_track: a\n    advance_on: executor_success\n    tracks:\n" +
    TRACK("a", "        rebase_on_start: true\n") +
    TRACK("b");
  const got = await issues(preset(CLONE, tracks));
  assert.equal(got.length, 1, got.map(formatIssue).join("\n"));
  assert.equal(got[0]!.stage, "Build");
  assert.equal(got[0]!.track, "a");
  assert.match(got[0]!.field ?? "", /rebase_on_start/);
  assert.match(got[0]!.message, /unknown/i);
});
