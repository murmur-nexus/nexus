// A git-clone provider with `fetch: every_run` replaces the card's clone before
// every run, so the preset refuses one that would share that clone: between the
// tracks of a fan_out stage, and with a git-clone provider that keeps its clone
// at the same repo and base. MAP's shape, a board provider with `fetch: true`
// and `push: stage` beside an Observe stage with a base of its own, loads.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { formatIssue, loadPresetText, PresetLoadError, type PresetIssue } from "../src/transit/preset/index.js";

const DIR = realpathSync(mkdtempSync(path.join(tmpdir(), "nexus-preset-everyrun-")));
after(() => rmSync(DIR, { recursive: true, force: true }));
const FILE = path.join(DIR, "preset.yaml");
mkdirSync(path.join(DIR, "capsule"));
writeFileSync(path.join(DIR, "capsule", "murmur.yaml"), "name: local/fixture\nversion: 0.1.0\n");
writeFileSync(path.join(DIR, "brief.md"), "{{card}}\n{{stage_intent}}\n");

const SCRIPT = '    executor: { type: script, apply: "true", reverse: "true" }\n    advance_on: executor_success\n';
const TRACK = (name: string, extra = "") => `      - name: ${name}\n        executor: { type: script, apply: "true", reverse: "true" }\n${extra}`;
const BOARD = "workspace_provider:\n  type: git-clone\n  config: { depth: 50, start_point: main, fetch: true, push: stage }\n";
const OBSERVE_BASE = 'base: "<parent>/<repo-name>-observe", ';
const observe = (base: string) =>
  `  - name: Observe\n    workspace_provider:\n      type: git-clone\n      budget: 2\n      config: { ${base}depth: 50, start_point: main, fetch: every_run }\n${SCRIPT}`;

function preset(top: string, stages: string): string {
  return `version: 2\nname: "Every run"\n${top}stages:\n  - name: Intake\n    executor: null\n    advance_on: manual\n${stages}  - name: Done\n    executor: null\n    advance_on: manual\n`;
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

async function only(text: string, want: { stage?: string; track?: string; field: string; message: string }): Promise<void> {
  const all = await issues(text);
  assert.equal(all.length, 1, all.map(formatIssue).join("\n"));
  const [issue] = all;
  assert.deepEqual({ stage: issue.stage, track: issue.track, field: issue.field, message: issue.message }, want);
}

const FAN_OUT =
  "fetch: every_run makes a new clone before every run, and a fan_out stage runs all its tracks at once in the card's one clone; " +
  "give each track a workspace_provider with its own base, or drop every_run";
const shared = (where: string) =>
  `this git-clone provider has fetch: every_run and the same repo and base as the provider of ${where}, ` +
  "so the two would share each card's clone and every run here would remove the work there; give this one a base of its own";

// ── S6 ──────────────────────────────────────────────────────────────────────

test("S6: MAP's shape loads: board git-clone with fetch: true and push: stage, inherited, and Observe with every_run and its own base", async () => {
  const { preset: p, warnings } = await load(preset(BOARD, `  - name: Plan\n${SCRIPT}  - name: Work\n${SCRIPT}${observe(OBSERVE_BASE)}`));
  assert.deepEqual(warnings, []);
  const by = (name: string) => p.stages.find((s) => s.name === name)!;
  assert.equal(by("Work").effectiveWorkspaceProvider.config.fetch, true);
  assert.equal(by("Work").effectiveWorkspaceProvider.config.push, "stage");
  assert.deepEqual(by("Observe").effectiveWorkspaceProvider.config, {
    base: "<parent>/<repo-name>-observe",
    depth: 50,
    start_point: "main",
    fetch: "every_run",
  });
});

// ── S7: load-time refusals ──────────────────────────────────────────────────

test("S7 (b): an every-run Observe with no base of its own beside a board git-clone that keeps its clone is refused, naming the board", async () => {
  await only(preset(BOARD, `  - name: Work\n${SCRIPT}${observe("")}`), {
    stage: "Observe",
    track: undefined,
    field: "workspace_provider",
    message: shared("the board"),
  });
  // A base of its own clears it.
  await load(preset(BOARD, `  - name: Work\n${SCRIPT}${observe(OBSERVE_BASE)}`));
});

test("S7 (b): the other provider is named where it is written: a stage, a track; the every-run one where it is written, the board too", async () => {
  const keeps = "    workspace_provider: { type: git-clone, config: { base: /tmp/c, fetch: true } }\n";
  const every = "workspace_provider: { type: git-clone, config: { base: /tmp/c, fetch: every_run } }\n";
  await only(preset("", `  - name: Work\n${keeps}${SCRIPT}  - name: Observe\n    ${every}${SCRIPT}`), {
    stage: "Observe",
    track: undefined,
    field: "workspace_provider",
    message: shared('stage "Work"'),
  });
  await only(
    preset(
      "",
      `  - name: Build\n    mode: branch\n    default_track: a\n    tracks:\n${TRACK("a", `        ${keeps.trim()}\n`)}${TRACK("b")}    advance_on: executor_success\n` +
        `  - name: Observe\n    ${every}${SCRIPT}`,
    ),
    { stage: "Observe", track: undefined, field: "workspace_provider", message: shared('stage "Build", track "a"') },
  );
  await only(preset(every, `  - name: Work\n${keeps}${SCRIPT}`), { stage: undefined, track: undefined, field: "workspace_provider", message: shared('stage "Work"') });
  // Two every-run providers at one location, or two kept ones, are not this refusal.
  await load(preset("", `  - name: Work\n    ${every}${SCRIPT}  - name: Observe\n    ${every}${SCRIPT}`));
  await load(preset("", `  - name: Work\n${keeps}${SCRIPT}  - name: Observe\n${keeps}${SCRIPT}`));
});

test("S7 (a): every_run on a fan_out stage's tracks is refused where it is written: the track, the stage or the board", async () => {
  const fan = (stageLines: string, a = "", b = "") =>
    `  - name: Fork\n    mode: fan_out\n${stageLines}    tracks:\n${TRACK("a", a)}${TRACK("b", b)}    advance_on: executor_success\n` +
    `  - name: Join\n    join: all\n${SCRIPT}`;
  const own = (base: string) => `        workspace_provider: { type: git-clone, config: { base: ${base}, fetch: every_run } }\n`;
  await only(preset("", fan("", own("/tmp/a"))), { stage: "Fork", track: "a", field: "workspace_provider", message: FAN_OUT });
  await only(preset("", fan("    workspace_provider: { type: git-clone, config: { fetch: every_run } }\n")), {
    stage: "Fork",
    track: undefined,
    field: "workspace_provider",
    message: FAN_OUT,
  });
  await only(preset("workspace_provider: { type: git-clone, config: { fetch: every_run } }\n", fan("")), {
    stage: undefined,
    track: undefined,
    field: "workspace_provider",
    message: FAN_OUT,
  });
  // A branch stage runs one track at a time, so every_run is fine there.
  await load(
    preset(
      "workspace_provider: { type: git-clone, config: { fetch: every_run } }\n",
      `  - name: Build\n    mode: branch\n    default_track: a\n    tracks:\n${TRACK("a")}${TRACK("b")}    advance_on: executor_success\n`,
    ),
  );
});
