// 12b822cd S11: `remove_build_output`, a stage key, a boolean, default false. The preset refuses it on a stage
// where nothing runs, on a fan_out stage, and on a track (it is not a track key).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { formatIssue, loadPresetText, PresetLoadError, type PresetIssue } from "../src/transit/preset/index.js";

const DIR = realpathSync(mkdtempSync(path.join(tmpdir(), "nexus-preset-build-output-")));
after(() => rmSync(DIR, { recursive: true, force: true }));
const FILE = path.join(DIR, "preset.yaml");

const SCRIPT = '    executor: { type: script, apply: "true", reverse: "true" }\n    advance_on: executor_success\n';
const tracks = (mode: string, extra = "") =>
  `    mode: ${mode}\n${mode === "branch" ? "    default_track: a\n" : ""}    advance_on: executor_success\n    tracks:\n` +
  ["a", "b"].map((name) => `      - name: ${name}\n        executor: { type: script, apply: "true", reverse: "true" }\n${extra}`).join("");

const load = (stages: string, provider = "tmpdir") =>
  loadPresetText(
    `version: 2\nname: "Build output"\nworkspace_provider: { type: ${provider} }\nstages:\n  - name: Intake\n    executor: null\n    advance_on: manual\n${stages}  - name: Done\n    executor: null\n    advance_on: manual\n`,
    { file: FILE, baseDir: DIR },
  );

async function issues(stages: string): Promise<readonly PresetIssue[]> {
  try {
    await load(stages);
  } catch (error) {
    assert.ok(error instanceof PresetLoadError, String(error));
    return error.issues;
  }
  assert.fail("the preset loaded");
}

async function refused(stages: string, message: string | RegExp): Promise<void> {
  // Done also lacks the join: a fan_out stage before it asks for, which is not under test.
  const got = (await issues(stages)).filter((i) => i.field !== "join");
  assert.deepEqual(got.map((i) => [i.stage, i.field]), [["Verify", "remove_build_output"]], got.map(formatIssue).join("\n"));
  if (typeof message === "string") assert.equal(got[0].message, message);
  else assert.match(got[0].message, message);
}

test("S11: true and false load, and absent is false", async () => {
  const { preset, warnings } = await load(
    `  - name: Verify\n    remove_build_output: true\n${SCRIPT}  - name: Ship\n    remove_build_output: false\n${SCRIPT}  - name: Observe\n${SCRIPT}`,
  );
  assert.deepEqual(warnings, []);
  assert.deepEqual(preset.stages.map((s) => [s.name, s.removeBuildOutput]), [["Intake", false], ["Verify", true], ["Ship", false], ["Observe", false], ["Done", false]]);
});

test("S11: a branch stage, and a stage without a tmpdir workspace, may set it", async () => {
  assert.equal((await load(`  - name: Verify\n    remove_build_output: true\n${tracks("branch")}`)).preset.stages[1].removeBuildOutput, true);
  assert.equal((await load(`  - name: Verify\n    remove_build_output: true\n${SCRIPT}`, "none")).preset.stages[1].removeBuildOutput, true);
});

test("S11: a value that is not a boolean is refused", async () => {
  await refused(`  - name: Verify\n    remove_build_output: always\n${SCRIPT}`, /true or false|boolean/);
});

test("S11: a stage where nothing runs is refused", async () => {
  await refused("  - name: Verify\n    remove_build_output: true\n    executor: null\n    advance_on: manual\n", "remove_build_output is only for a stage that runs something");
});

test("S11: a fan_out stage is refused", async () => {
  await refused(
    `  - name: Verify\n    remove_build_output: true\n${tracks("fan_out")}`,
    "remove_build_output removes build output from the card's one workspace when a run ends, and a fan_out stage's other tracks may still be using it",
  );
});

test("S11: on a track it is an unknown key, refused there", async () => {
  const got = await issues(`  - name: Verify\n${tracks("branch", "        remove_build_output: true\n")}`);
  assert.equal(got.length, 2, got.map(formatIssue).join("\n"));
  for (const i of got) {
    assert.equal(i.stage, "Verify");
    assert.match(formatIssue(i), /remove_build_output/);
    assert.match(i.message, /unknown key/i);
  }
  assert.deepEqual(got.map((i) => i.track), ["a", "b"]);
});
