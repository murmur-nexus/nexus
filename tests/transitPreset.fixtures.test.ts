// The preset fixtures: seven-stages and tracks load, and each failure fixture fails
// with exactly its one problem. A stub mur is first on $PATH throughout, so nothing reaches
// the developer's own mur, and what it was asked is checked.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadPreset, PresetLoadError, type Exit, type Preset, type Stage } from "../src/transit/preset/index.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "transit", "presets");
const fixture = (name: string) => path.join(FIXTURES, name, "preset.yaml");

let stubs: InstalledMurStub[] = [];
afterEach(() => {
  for (const s of stubs.splice(0).reverse()) s.restore();
});
function stub(): InstalledMurStub {
  const s = installMurStub();
  stubs.push(s);
  return s;
}

/** The 1-based line of the first line of `file` that contains `text`. */
function lineOf(file: string, text: string): number {
  const at = readFileSync(file, "utf8").split("\n").findIndex((l) => l.includes(text));
  assert.notEqual(at, -1, `${text} is in ${file}`);
  return at + 1;
}

/** The 1-based line of the first line containing `text` after the line containing `anchor`. */
function lineAfter(file: string, anchor: string, text: string): number {
  const lines = readFileSync(file, "utf8").split("\n");
  const from = lines.findIndex((l) => l.includes(anchor));
  const at = lines.findIndex((l, i) => i > from && l.includes(text));
  assert.ok(from !== -1 && at !== -1, `${text} after ${anchor} in ${file}`);
  return at + 1;
}

async function rejection(file: string): Promise<PresetLoadError> {
  try {
    await loadPreset(file);
  } catch (error) {
    assert.ok(error instanceof PresetLoadError, `a PresetLoadError, not ${String(error)}`);
    return error;
  }
  assert.fail(`${file} loaded`);
}

function stage(preset: Preset, name: string): Stage {
  const found = preset.stages.find((s) => s.name === name);
  assert.ok(found, `stage ${name}`);
  return found;
}

function route(exit: Exit | undefined): { address: string; direction: string; written: string } {
  assert.ok(exit !== undefined && exit.kind === "route", "a route");
  return { address: exit.to.address, direction: exit.direction, written: exit.written };
}

test("seven-stages: the document chain and the Review to Work loop load, and mur is never run", async () => {
  const s = stub();
  const { preset, warnings } = await loadPreset(fixture("seven-stages"));
  assert.deepEqual(warnings, []);
  assert.equal(preset.version, 2);
  assert.equal(preset.name, "Seven stages");
  assert.deepEqual(
    preset.stages.map((st) => st.name),
    ["Backlog", "Design", "Work", "Review", "Test", "Done", "Archive"],
  );
  assert.deepEqual(
    preset.stages.map((st) => st.work.kind),
    ["none", "single", "single", "single", "single", "none", "none"],
  );

  const review = stage(preset, "Review");
  assert.deepEqual(route(review.onOutcome.rejected), { address: "Work", direction: "back", written: "return_to" });
  assert.deepEqual(review.onOutcome.blocked, { kind: "stall" });
  assert.deepEqual(review.preflight, ["network"]);

  const testStage = stage(preset, "Test");
  assert.equal(testStage.advanceOn, "external_confirmation");
  assert.equal(testStage.confirmedBy, "pr-merged");
  assert.equal(testStage.confirmationTimeoutSecs, 604800);
  assert.ok(testStage.work.kind === "single" && testStage.work.executor.type === "script");

  assert.equal(stage(preset, "Design").effectiveWorkspaceProvider.type, "none");
  assert.equal(stage(preset, "Work").effectiveWorkspaceProvider.type, "git-worktree");
  assert.deepEqual(stage(preset, "Design").produces, ["specification", "brief", "release-note"]);
  assert.equal(stage(preset, "Done").newCardPosition, "top");

  for (const name of ["Design", "Work", "Review"]) {
    const work = stage(preset, name).work;
    assert.ok(work.kind === "single" && work.executor.type === "roster", `${name} runs a roster`);
    assert.ok(work.executor.template.text.trim().length > 0, `${name}'s template text`);
    assert.equal(work.executor.template.path, path.join(FIXTURES, "seven-stages", "templates", `${name.toLowerCase()}.md`));
    assert.equal(work.executor.roster.kind, "manifest");
  }
  assert.deepEqual(s.calls(), [], "no mur was run");
});

test("dangling-exit: one problem, on Review's return_to, at its line, naming the missing stage", async () => {
  const file = fixture("dangling-exit");
  const error = await rejection(file);
  assert.equal(error.issues.length, 1, error.message);
  const [issue] = error.issues;
  assert.equal(issue.file, file);
  assert.equal(issue.stage, "Review");
  assert.equal(issue.track, undefined);
  assert.equal(issue.field, "on_outcome.rejected.return_to");
  assert.equal(issue.line, lineOf(file, "return_to: Rework"));
  assert.ok(issue.message.startsWith('"Rework" is not a stage or track in this preset'), issue.message);
  assert.ok(error.message.startsWith(`Preset ${file} did not load: 1 problem\n`), error.message);
});

test("missing-template: one problem, on Design's executor.template, saying there is no fallback", async () => {
  const file = fixture("missing-template");
  const error = await rejection(file);
  assert.equal(error.issues.length, 1, error.message);
  const [issue] = error.issues;
  assert.equal(issue.stage, "Design");
  assert.equal(issue.field, "executor.template");
  assert.equal(issue.message, "a roster stage must name a briefing template file; there is no fallback prompt");
  assert.equal(issue.line, lineAfter(file, "name: Design", "executor:"), "the line of Design's executor: mapping");
});

test("multi-member-workspace: one problem, the ADR 0017 d refusal, and mur doctor is never run", async () => {
  const s = stub();
  const error = await rejection(fixture("multi-member-workspace"));
  assert.equal(error.issues.length, 1, error.message);
  const [issue] = error.issues;
  assert.equal(issue.stage, "Panel");
  assert.equal(issue.field, "executor.roster");
  for (const part of ["mur run --roster", "refuses --workdir", "git-worktree", "at board level", "ADR 0017 d"]) {
    assert.ok(issue.message.includes(part), `${part} in: ${issue.message}`);
  }
  assert.equal(issue.line, lineOf(fixture("multi-member-workspace"), "roster: { path: rosters/panel }"));
  assert.deepEqual(s.doctorRuns(), []);
  assert.deepEqual(s.calls(), []);
});

test("tracks: branch and fan_out stages, their exits and join load, running no mur", async () => {
  const s = stub();
  const panelDir = path.join(FIXTURES, "tracks", "rosters", "panel");

  const { preset, warnings } = await loadPreset(fixture("tracks"));
  assert.deepEqual(warnings, []);

  const measure = stage(preset, "Measure");
  assert.deepEqual(route(measure.onOutcome.success), { address: "Settle.keep", direction: "forward", written: "to" });
  assert.deepEqual(route(measure.onOutcome.rejected), { address: "Settle.revert", direction: "forward", written: "to" });
  assert.ok(measure.work.kind === "single" && measure.work.executor.type === "roster");
  assert.deepEqual(measure.work.executor.roster, { kind: "installed", capsule: "local/judge", version: "0.1.0" });

  const settle = stage(preset, "Settle");
  assert.ok(settle.work.kind === "tracks");
  assert.equal(settle.work.mode, "branch");
  assert.equal(settle.work.defaultTrack, null);
  const revert = settle.work.tracks.find((t) => t.name === "revert");
  assert.ok(revert);
  assert.equal(revert.address, "Settle.revert");
  assert.deepEqual(route(revert.onOutcome.success), { address: "Propose", direction: "back", written: "return_to" });
  const keep = settle.work.tracks.find((t) => t.name === "keep");
  assert.deepEqual(route(keep?.onOutcome.success), { address: "Panel", direction: "forward", written: "to" });

  const panel = stage(preset, "Panel");
  assert.ok(panel.work.kind === "tracks");
  assert.equal(panel.work.mode, "fan_out");
  assert.deepEqual(
    panel.work.tracks.map((t) => [t.name, t.effectiveWorkspaceProvider.type]),
    [
      ["security", "none"],
      ["style", "none"],
    ],
  );
  const security = panel.work.tracks[0];
  assert.ok(security.executor.type === "roster");
  assert.deepEqual(security.executor.roster, { kind: "roster", dir: panelDir, file: path.join(panelDir, "roster.yaml") });
  assert.deepEqual(security.onOutcome, { failed: { kind: "stall" } }, "a fan_out track carries the stage's exits");
  assert.equal(stage(preset, "Merge").join, "all");
  assert.equal(stage(preset, "Propose").effectiveWorkspaceProvider.type, "tmpdir");

  assert.deepEqual(s.doctorRuns(), []);
  assert.deepEqual(s.calls(), [], "the preset load runs no mur");
});
