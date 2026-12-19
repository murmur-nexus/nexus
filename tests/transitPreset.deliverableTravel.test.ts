// A stage that produces deliverables in a git-clone workspace, and that nothing
// in the preset commits, is a preset-load warning (`deliverableTravelWarnings`):
// per stage, per git-clone track, none with `commit_deliverables: true`, none
// for other workspaces or a stage without `produces`. The warning reaches a
// driver command's stderr. `commit_deliverables` is checked like any field.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stringify } from "yaml";

import { deliverableTravelWarnings, formatIssue, loadPreset, loadPresetText, PresetLoadError, type PresetIssue } from "../src/transit/preset/index.js";
import { makeRepo } from "./support/gitRepo.js";
import { cli } from "./support/intervene.js";
import { makeRunProject } from "./support/transitRun.js";

// Every git in this process, the provider's and the test's, runs without the user's own config.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-travel-git-")));
fs.writeFileSync(path.join(GIT_HOME, "gitconfig"), "");
Object.assign(process.env, { GIT_CONFIG_GLOBAL: path.join(GIT_HOME, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" });
const made: string[] = [GIT_HOME];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const repo = makeRepo("travel");
made.push(repo.parent);
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-travel-")));
made.push(dir);

const GIT_CLONE = { type: "git-clone", config: { repo: repo.dir } };
const script = { type: "script", apply: "true", reverse: "true" };

function presetText(stages: Record<string, unknown>[], provider: Record<string, unknown> = GIT_CLONE): string {
  return stringify({
    version: 2,
    name: "Travel",
    mode: "transit",
    deliverable_kinds: [{ name: "spec" }, { name: "notes" }],
    workspace_provider: provider,
    stages: [...stages, { name: "Done", executor: null, advance_on: "manual" }],
  });
}

async function warnings(stages: Record<string, unknown>[], provider?: Record<string, unknown>): Promise<PresetIssue[]> {
  const file = path.join(dir, "preset.yaml");
  return (await loadPresetText(presetText(stages, provider), { file, baseDir: dir })).warnings;
}

async function issues(stages: Record<string, unknown>[], provider?: Record<string, unknown>): Promise<PresetIssue[]> {
  try {
    await warnings(stages, provider);
  } catch (err) {
    assert.ok(err instanceof PresetLoadError, String(err));
    return [...err.issues];
  }
  assert.fail("expected the preset to be refused");
}

const MESSAGE =
  "nothing in the preset commits these deliverables (spec, notes): unless the stage's capsule or script commits each file, it stays in this host's clone " +
  "and does not travel with the card's branch; set commit_deliverables: true to have nexus commit them after each run";

// ── S12: the warning ────────────────────────────────────────────────────────

test("S12: a producing stage in a git-clone workspace warns, naming the stage, its kinds and the produces line", async () => {
  const found = await warnings([{ name: "Build", executor: script, advance_on: "executor_success", produces: ["spec", "notes"] }]);
  assert.equal(found.length, 1);
  const [w] = found;
  assert.deepEqual({ ...w, line: undefined }, { file: path.join(dir, "preset.yaml"), stage: "Build", field: "produces", message: MESSAGE, line: undefined });
  assert.equal(typeof w!.line, "number");
  assert.equal(formatIssue(w!), `${path.join(dir, "preset.yaml")}:${w!.line}: stage "Build", produces: ${MESSAGE}`);
});

test("S12: a tracks stage warns once per git-clone track, with the track named", async () => {
  const found = await warnings([
    {
      name: "Build",
      mode: "fan_out",
      tracks: [
        { name: "api", executor: script },
        { name: "web", executor: script, workspace_provider: { type: "tmpdir", config: { root: path.join(dir, "tmp") } } },
        { name: "cli", executor: script },
      ],
      advance_on: "executor_success",
      produces: ["spec"],
    },
    { name: "Gather", join: "all", executor: null, advance_on: "manual" },
  ]);
  assert.deepEqual(
    found.map((w) => [w.stage, w.track, w.field]),
    [
      ["Build", "api", "produces"],
      ["Build", "cli", "produces"],
    ],
  );
});

test("S12: no warning with commit_deliverables, for tmpdir, git-worktree or none, or without produces", async () => {
  assert.deepEqual(await warnings([{ name: "Build", executor: script, advance_on: "executor_success", produces: ["spec"], commit_deliverables: true }]), []);
  for (const provider of [
    { type: "tmpdir", config: { root: path.join(dir, "tmp") } },
    { type: "git-worktree", config: { repo: repo.dir } },
    { type: "none" },
  ]) {
    assert.deepEqual(await warnings([{ name: "Build", executor: script, advance_on: "executor_success", produces: ["spec"] }], provider), [], provider.type);
  }
  assert.deepEqual(await warnings([{ name: "Build", executor: script, advance_on: "executor_success" }]), []);
});

test("S12: deliverableTravelWarnings is pure and reads only the preset", async () => {
  const file = path.join(dir, "preset.yaml");
  const { preset } = await loadPresetText(
    presetText([{ name: "Build", executor: script, advance_on: "executor_success", produces: ["spec", "notes"] }]),
    { file, baseDir: dir },
  );
  assert.deepEqual(deliverableTravelWarnings(preset), [{ file, stage: "Build", field: "produces", message: MESSAGE }]);
});

test("S12 CLI: nexus transit tick prints the warning on stderr", async () => {
  const p = makeRunProject({
    stages: [{ name: "Build", script: true, produces: ["spec"] }, { name: "Done", roster: null }],
    deliverableKinds: ["spec"],
    gitClone: { repo: repo.dir, base: path.join(repo.parent, "clones") },
  });
  made.push(p.dir, p.workspaceRoot);
  const run = await cli(p.dir, ["tick"]);
  assert.equal(run.code, 0, run.err);
  assert.match(run.err, /^warning: .*preset\.yaml:\d+: stage "Build", produces: nothing in the preset commits these deliverables \(spec\): /m);
  // The same preset loads, with the warning, through loadPreset.
  const loaded = await loadPreset(p.presetFile);
  assert.equal(loaded.warnings.length, 1);
});

// ── S13: validation ─────────────────────────────────────────────────────────

test("S13: commit_deliverables must be a boolean, on a stage that runs something, in a git-clone workspace", async () => {
  const at = (found: PresetIssue[]) => found.filter((i) => i.field === "commit_deliverables").map((i) => [i.stage, i.message]);
  assert.deepEqual(
    at(await issues([{ name: "Build", executor: script, advance_on: "executor_success", commit_deliverables: "yes" }])),
    [["Build", 'must be true or false; got "yes"']],
  );
  assert.deepEqual(
    at(await issues([{ name: "Hold", executor: null, advance_on: "manual", commit_deliverables: true }])),
    [["Hold", "commit_deliverables is only for a stage that runs something"]],
  );
  assert.deepEqual(
    at(await issues([{ name: "Build", executor: script, advance_on: "executor_success", commit_deliverables: true }], { type: "tmpdir", config: { root: path.join(dir, "tmp") } })),
    [["Build", "commit_deliverables commits a run's deliverables in its git-clone workspace, and this stage works in a tmpdir workspace"]],
  );
  assert.deepEqual(
    at(
      await issues([
        {
          name: "Build",
          mode: "fan_out",
          tracks: [
            { name: "api", executor: script },
            { name: "web", executor: script, workspace_provider: { type: "none" } },
          ],
          advance_on: "executor_success",
          commit_deliverables: true,
        },
        { name: "Gather", join: "all", executor: null, advance_on: "manual" },
      ]),
    ),
    [["Build", `commit_deliverables commits a run's deliverables in its git-clone workspace, and this stage's track "web" works in a none workspace`]],
  );
  // A track cannot set it: it is a stage key.
  const onTrack = await issues([
    {
      name: "Build",
      mode: "fan_out",
      tracks: [{ name: "api", executor: script, commit_deliverables: true }],
      advance_on: "executor_success",
    },
    { name: "Gather", join: "all", executor: null, advance_on: "manual" },
  ]);
  assert.ok(onTrack.some((i) => i.track === "api" || /commit_deliverables/.test(i.field + i.message)), onTrack.map(formatIssue).join("\n"));
  // Valid: true on a git-clone stage loads and reads back.
  const file = path.join(dir, "preset.yaml");
  const { preset } = await loadPresetText(
    presetText([{ name: "Build", executor: script, advance_on: "executor_success", commit_deliverables: true }]),
    { file, baseDir: dir },
  );
  assert.equal(preset.stages[0]!.commitDeliverables, true);
  assert.equal(preset.stages[1]!.commitDeliverables, false);
});
