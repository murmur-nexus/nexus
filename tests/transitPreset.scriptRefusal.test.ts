// A script stage's refusal exit (`on_outcome.rejected.return_to`): the preset loads it,
// refuses every other outcome and exit form with one placed issue, and a capped refusal
// exit is listed with the board's other capped exits.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { formatIssue, loadPresetText, PresetLoadError, SCRIPT_REFUSAL_EXIT, type PresetIssue } from "../src/transit/preset/index.js";
import { cappedExits } from "../src/transit/run/rounds.js";

const DIR = realpathSync(mkdtempSync(path.join(tmpdir(), "nexus-preset-refusal-")));
after(() => rmSync(DIR, { recursive: true, force: true }));
const FILE = path.join(DIR, "preset.yaml");

const ONLY_REJECTED = "a script stage routes only rejected, its refusal (exit 99); its success follows advance_on and any other end stalls the card";
const RETURN_ONLY = "a script's refusal sends the card back: write rejected: { return_to: <earlier stage> }";
const NO_REPORT = "a script executor files no task report";

/** Backlog, a branch Build of two script tracks, a script Verify carrying `verify`, Done. */
function preset(verify: string): string {
  return (
    'version: 2\nname: "Refusal"\nstages:\n' +
    "  - name: Backlog\n    executor: null\n    advance_on: manual\n" +
    "  - name: Build\n    mode: branch\n    default_track: fast\n    tracks:\n" +
    '      - name: fast\n        executor: { type: script, apply: "true", reverse: "true" }\n' +
    '      - name: slow\n        executor: { type: script, apply: "true", reverse: "true" }\n' +
    "    advance_on: executor_success\n" +
    '  - name: Verify\n    executor: { type: script, apply: "exit 99", reverse: "true" }\n    advance_on: executor_success\n' +
    verify +
    "  - name: Done\n    executor: null\n    advance_on: manual\n"
  );
}

function load(text: string) {
  return loadPresetText(text, { file: FILE, baseDir: DIR });
}

async function issuesOf(text: string): Promise<readonly PresetIssue[]> {
  try {
    await load(text);
  } catch (error) {
    assert.ok(error instanceof PresetLoadError, String(error));
    return error.issues;
  }
  assert.fail("the preset loaded");
}

async function only(text: string, want: { stage: string; field: string; message: string }): Promise<void> {
  const all = await issuesOf(text);
  assert.equal(all.length, 1, all.map(formatIssue).join("\n"));
  assert.deepEqual({ stage: all[0].stage, field: all[0].field, message: all[0].message }, want);
}

test("the refusal exit is 99, and the messages are built from it", () => {
  assert.equal(SCRIPT_REFUSAL_EXIT, 99);
  assert.ok(ONLY_REJECTED.includes(`(exit ${SCRIPT_REFUSAL_EXIT})`));
});

test("S1: a script stage's rejected: { return_to } loads as a back route", async () => {
  const { preset: p } = await load(preset("    on_outcome: { rejected: { return_to: Build } }\n"));
  const verify = p.stages.find((s) => s.name === "Verify")!;
  assert.deepEqual(Object.keys(verify.onOutcome), ["rejected"]);
  const exit = verify.onOutcome.rejected!;
  assert.ok(exit.kind === "route");
  assert.equal(exit.to.stage, "Build");
  assert.equal(exit.direction, "back");
  assert.equal(exit.written, "return_to");
  assert.equal(exit.keepTrack, false);
  assert.equal(exit.maxRounds, null);
  assert.equal(exit.owner, "Verify");
});

test("S1: max_rounds and keep_track on a return to a branch stage load", async () => {
  const { preset: p } = await load(preset("    on_outcome: { rejected: { return_to: Build, keep_track: true, max_rounds: 2 } }\n"));
  const exit = p.stages.find((s) => s.name === "Verify")!.onOutcome.rejected!;
  assert.ok(exit.kind === "route");
  assert.deepEqual([exit.to.stage, exit.keepTrack, exit.maxRounds], ["Build", true, 2]);
  assert.deepEqual(
    cappedExits(p).map((c) => ({ owner: c.owner, stage: c.stage, track: c.track, outcome: c.outcome, to: c.to.stage, maxRounds: c.maxRounds })),
    [{ owner: "Verify", stage: "Verify", track: null, outcome: "rejected", to: "Build", maxRounds: 2 }],
  );
});

test("S2: an outcome other than rejected is refused at its key", async () => {
  for (const outcome of ["success", "blocked", "failed"]) {
    await only(preset(`    on_outcome: { ${outcome}: { to: Done } }\n`), { stage: "Verify", field: `on_outcome.${outcome}`, message: ONLY_REJECTED });
  }
});

test("S2: rejected with a form other than return_to is refused at the form", async () => {
  await only(preset("    on_outcome: { rejected: { to: Backlog } }\n"), { stage: "Verify", field: "on_outcome.rejected.to", message: RETURN_ONLY });
  await only(preset("    on_outcome: { rejected: { stall: true } }\n"), { stage: "Verify", field: "on_outcome.rejected.stall", message: RETURN_ONLY });
  await only(preset("    on_outcome: { rejected: { to_chosen: { by: plan, allowed: [Build] } } }\n"), {
    stage: "Verify",
    field: "on_outcome.rejected.to_chosen",
    message: RETURN_ONLY,
  });
});

test("S2: return_to keeps its earlier-stage rule and the other exit rules", async () => {
  await only(preset("    on_outcome: { rejected: { return_to: Done } }\n"), {
    stage: "Verify",
    field: "on_outcome.rejected.return_to",
    message: 'return_to names an earlier stage; "Done" is not earlier than "Verify", use to:',
  });
  await only(preset("    on_outcome: { rejected: { return_to: Verify } }\n"), {
    stage: "Verify",
    field: "on_outcome.rejected.return_to",
    message: 'return_to names an earlier stage; "Verify" is not earlier than "Verify", use to:',
  });
  await only(preset("    on_outcome: { rejected: { return_to: Backlog, keep_track: true } }\n"), {
    stage: "Verify",
    field: "on_outcome.rejected.return_to",
    message: 'keep_track is for a branch stage; "Backlog" is not one',
  });
  await only(preset("    on_outcome: { refused: { return_to: Build } }\n"), {
    stage: "Verify",
    field: "on_outcome.refused",
    message: 'unknown outcome "refused" (outcomes: success, rejected, blocked, failed)',
  });
});

test("unchanged: require_report on a script stage, and on_outcome on a script track or on a stage with one", async () => {
  await only(preset("    require_report: true\n"), { stage: "Verify", field: "require_report", message: NO_REPORT });
  const trackExit = preset("").replace(
    '      - name: slow\n        executor: { type: script, apply: "true", reverse: "true" }\n',
    '      - name: slow\n        executor: { type: script, apply: "true", reverse: "true" }\n        on_outcome: { rejected: { return_to: Backlog } }\n',
  );
  const all = await issuesOf(trackExit);
  assert.ok(
    all.some((i) => i.stage === "Build" && i.track === "slow" && i.field === "on_outcome" && i.message === NO_REPORT),
    all.map(formatIssue).join("\n"),
  );
  const stageExit = preset("").replace("    default_track: fast\n", "    default_track: fast\n    on_outcome: { rejected: { return_to: Backlog } }\n");
  const onStage = await issuesOf(stageExit);
  assert.ok(
    onStage.some((i) => i.stage === "Build" && i.field === "on_outcome" && i.message === `on_outcome applies to every track, and track "fast" runs a script: ${NO_REPORT}`),
    onStage.map(formatIssue).join("\n"),
  );
});
