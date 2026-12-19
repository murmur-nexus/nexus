// Tracks, exits and addresses (T1, and ADR 0017 d inside a track): each rule is shown by the
// tracks fixture with one edit, and where the rule has a way to satisfy it, that loads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadPresetText, PresetLoadError, type PresetIssue } from "../src/transit/preset/index.js";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "transit", "presets", "tracks");
const FILE = path.join(DIR, "preset.yaml");
const TEXT = readFileSync(FILE, "utf8");

/** The fixture with each `[from, to]` replaced once; every `from` must be there. */
function edit(...changes: [string, string][]): string {
  let text = TEXT;
  for (const [from, to] of changes) {
    assert.ok(text.includes(from), `the fixture holds ${JSON.stringify(from)}`);
    text = text.replace(from, to);
  }
  return text;
}

function load(text: string) {
  return loadPresetText(text, { file: FILE, baseDir: DIR });
}

async function issues(text: string): Promise<readonly PresetIssue[]> {
  try {
    await load(text);
  } catch (error) {
    assert.ok(error instanceof PresetLoadError, String(error));
    return error.issues;
  }
  assert.fail("the edited preset loaded");
}

/** The one issue on `field` of `stage` (and `track`). */
async function issueOn(text: string, where: { stage: string; track?: string; field: string }): Promise<PresetIssue> {
  const all = await issues(text);
  const found = all.filter((i) => i.stage === where.stage && i.track === where.track && i.field === where.field);
  assert.equal(found.length, 1, `one issue on ${JSON.stringify(where)} among:\n${all.map((i) => JSON.stringify(i)).join("\n")}`);
  return found[0];
}

const MEASURE_SUCCESS = "      success: { to: Settle.keep }\n";
const KEEP_SUCCESS = "          success: { to: Panel }\n";
const PROPOSE_BLOCKED = "      blocked: { to: Close }\n";
const PANEL_PROVIDER = "    workspace_provider: { type: none }\n";

test("control: the tracks fixture as shipped loads", async () => {
  const { preset } = await load(TEXT);
  assert.equal(preset.stages.length, 7);
});

test("an exit naming a track the stage does not have", async () => {
  const issue = await issueOn(edit([MEASURE_SUCCESS, "      success: { to: Settle.kept }\n"]), {
    stage: "Measure",
    field: "on_outcome.success.to",
  });
  assert.equal(issue.message, '"Settle.kept": stage "Settle" has no track "kept" (tracks: "keep", "revert")');
});

test("an exit naming one track of a fan_out stage", async () => {
  const issue = await issueOn(edit([KEEP_SUCCESS, "          success: { to: Panel.security }\n"]), {
    stage: "Settle",
    track: "keep",
    field: "on_outcome.success.to",
  });
  assert.equal(issue.message, "a fan_out stage runs every track; address the stage, not one track");
});

test("no join on the stage after a fan_out stage", async () => {
  const issue = await issueOn(edit(["    join: all\n", ""]), { stage: "Merge", field: "join" });
  assert.equal(issue.message, 'stage "Panel" fans out, so this stage joins its tracks and needs join: all or join: any');
});

test("join on a stage that does not follow a fan_out stage", async () => {
  const issue = await issueOn(edit(["  - name: Close\n", "  - name: Close\n    join: any\n"]), { stage: "Close", field: "join" });
  assert.equal(issue.message, "join is only for the stage right after a fan_out stage");
});

test("a fan_out stage that is last", async () => {
  const text = edit([PROPOSE_BLOCKED, "      blocked: { stall: true }\n"]);
  const cut = text.slice(0, text.indexOf("  - name: Merge"));
  const all = await issues(cut);
  assert.equal(all.length, 1, JSON.stringify(all));
  assert.deepEqual([all[0].stage, all[0].field, all[0].message], ["Panel", "mode", "a fan_out stage needs a following stage to join its tracks"]);
});

test("a branch stage entered by a plain advance needs default_track; with default_track it loads", async () => {
  const text = edit([MEASURE_SUCCESS, ""]);
  const issue = await issueOn(text, { stage: "Settle", field: "default_track" });
  assert.equal(
    issue.message,
    'stage "Measure" advances into this stage without naming a track (it routes no on_outcome.success), and a branch stage needs default_track to know which track the card takes',
  );

  const fixed = edit([MEASURE_SUCCESS, ""], ["    mode: branch\n", "    mode: branch\n    default_track: keep\n"]);
  const { preset } = await load(fixed);
  const settle = preset.stages[3];
  assert.ok(settle.work.kind === "tracks");
  assert.equal(settle.work.defaultTrack, "keep");
});

test("the first stage a branch stage with no default_track", async () => {
  const branch =
    "  - name: Prepare\n    mode: branch\n    tracks:\n" +
    '      - name: quick\n        executor: { type: script, apply: "true", reverse: "true" }\n' +
    '      - name: full\n        executor: { type: script, apply: "true", reverse: "true" }\n' +
    "    advance_on: executor_success\n";
  const all = await issues(edit(["  - name: Prepare\n    executor: null\n    advance_on: manual\n", branch]));
  assert.equal(all.length, 1, JSON.stringify(all));
  assert.deepEqual([all[0].stage, all[0].field], ["Prepare", "default_track"]);
  assert.equal(all[0].message, "new cards enter the first stage, and a branch stage needs default_track to know which track the card takes");
});

test("return_to naming a later stage", async () => {
  const issue = await issueOn(edit([PROPOSE_BLOCKED, "      blocked: { return_to: Close }\n"]), {
    stage: "Propose",
    field: "on_outcome.blocked.return_to",
  });
  assert.equal(issue.message, 'return_to names an earlier stage; "Close" is not earlier than "Propose", use to:');
});

test("return_to naming its own stage", async () => {
  const issue = await issueOn(edit([PROPOSE_BLOCKED, "      blocked: { return_to: Propose }\n"]), {
    stage: "Propose",
    field: "on_outcome.blocked.return_to",
  });
  assert.equal(issue.message, 'return_to names an earlier stage; "Propose" is not earlier than "Propose", use to:');
});

test("a stage number as an address", async () => {
  const issue = await issueOn(edit([PROPOSE_BLOCKED, "      blocked: { to: 7 }\n"]), { stage: "Propose", field: "on_outcome.blocked.to" });
  assert.ok(
    issue.message.endsWith("stage numbers are not accepted in a preset; name the stage, because numbers change when stages are reordered"),
    issue.message,
  );
});

test("an address that differs from a stage only in case", async () => {
  const issue = await issueOn(edit([PROPOSE_BLOCKED, "      blocked: { to: close }\n"]), { stage: "Propose", field: "on_outcome.blocked.to" });
  assert.ok(issue.message.startsWith('"close" is not a stage or track in this preset (stages: "Prepare", "Propose", '), issue.message);
  assert.ok(issue.message.endsWith('; did you mean "Close"?'), issue.message);
});

test("success routed on a stage that advances by hand", async () => {
  const text = edit(["    advance_on: executor_success\n    requires: [proposal]\n", "    advance_on: manual\n    requires: [proposal]\n"]);
  const issue = await issueOn(text, { stage: "Measure", field: "on_outcome.success.to" });
  assert.equal(issue.message, "success is routed only on a stage that advances on executor_success; this one has advance_on: manual");
});

test("success routed on a fan_out stage", async () => {
  const issue = await issueOn(edit(["      failed: { stall: true }\n", "      success: { to: Close }\n      failed: { stall: true }\n"]), {
    stage: "Panel",
    field: "on_outcome.success.to",
  });
  assert.equal(issue.message, "a fan_out stage's success goes to the join on the next stage, so it cannot be routed");
});

test("success cannot stall", async () => {
  const issue = await issueOn(edit([MEASURE_SUCCESS, "      success: { stall: true }\n"]), { stage: "Measure", field: "on_outcome.success.stall" });
  assert.ok(issue.message.includes("it cannot stall"), issue.message);
});

test("on_outcome on a track of a fan_out stage", async () => {
  const text = edit([
    '          stage_intent: "Review the change for style."\n',
    '          stage_intent: "Review the change for style."\n        on_outcome:\n          rejected: { stall: true }\n',
  ]);
  const issue = await issueOn(text, { stage: "Panel", track: "style", field: "on_outcome" });
  assert.equal(issue.message, "on_outcome on a track is only for a branch stage; a fan_out stage's tracks all go to the join");
});

test("on_outcome on a script track", async () => {
  const roster =
    "        executor:\n          type: roster\n          roster: { manifest: capsules/proposer/murmur.yaml }\n" +
    '          template: templates/brief.md\n          stage_intent: "Keep the change."\n';
  const all = await issues(edit([roster, '        executor: { type: script, apply: "git push", reverse: "git revert HEAD" }\n']));
  assert.equal(all.length, 1, JSON.stringify(all));
  assert.deepEqual([all[0].stage, all[0].track, all[0].field, all[0].message], ["Settle", "keep", "on_outcome", "a script executor files no task report"]);
});

test("a stage with one track", async () => {
  const style =
    "      - name: style\n        executor:\n          type: roster\n          roster: { manifest: capsules/proposer/murmur.yaml }\n" +
    '          template: templates/brief.md\n          stage_intent: "Review the change for style."\n';
  const issue = await issueOn(edit([style, ""]), { stage: "Panel", field: "tracks" });
  assert.equal(issue.message, "a stage with one track is a stage; drop tracks: and give it an executor");
});

test("mode on a stage without tracks", async () => {
  const issue = await issueOn(edit(["    join: all\n", "    join: all\n    mode: branch\n"]), { stage: "Merge", field: "mode" });
  assert.equal(issue.message, "mode belongs with tracks:, and this stage has none");
});

test("a stage with both executor and tracks", async () => {
  const issue = await issueOn(edit(["    mode: branch\n", "    mode: branch\n    executor: null\n"]), { stage: "Settle", field: "tracks" });
  assert.equal(issue.message, "a stage holds either executor or tracks, not both");
});

test("a stage with neither executor nor tracks", async () => {
  const issue = await issueOn(edit(["  - name: Close\n    executor: null\n", "  - name: Close\n"]), { stage: "Close", field: "executor" });
  assert.equal(issue.message, "a stage needs executor or tracks; write executor: null for a stage where nothing runs");
});

test("a mur roster on a fan_out track that would get a workspace; with workspace_provider none on the track it loads", async () => {
  const issue = await issueOn(edit([PANEL_PROVIDER, ""]), { stage: "Panel", track: "security", field: "executor.roster" });
  assert.ok(issue.message.startsWith("a mur roster launches with mur run --roster, which refuses --workdir"), issue.message);
  assert.ok(issue.message.includes("This track would get a tmpdir workspace (workspace_provider set at board level)."), issue.message);
  assert.ok(issue.message.endsWith("(ADR 0017 d)"));

  const fixed = edit([PANEL_PROVIDER, ""], ["      - name: security\n", "      - name: security\n        workspace_provider: { type: none }\n"]);
  const { preset } = await load(fixed);
  const panel = preset.stages[4];
  assert.ok(panel.work.kind === "tracks");
  assert.equal(panel.effectiveWorkspaceProvider.type, "tmpdir");
  assert.deepEqual(
    panel.work.tracks.map((t) => [t.name, t.effectiveWorkspaceProvider.type]),
    [
      ["security", "none"],
      ["style", "tmpdir"],
    ],
  );
});

test("a mur roster's workspace set on the stage and on the track is named as such", async () => {
  const onStage = await issueOn(edit([PANEL_PROVIDER, "    workspace_provider: { type: object-prefix }\n"]), {
    stage: "Panel",
    track: "security",
    field: "executor.roster",
  });
  assert.ok(onStage.message.includes("would get an object-prefix workspace (workspace_provider set on the stage)"), onStage.message);
  const onTrack = await issueOn(edit(["      - name: security\n", "      - name: security\n        workspace_provider: { type: tmpdir }\n"]), {
    stage: "Panel",
    track: "security",
    field: "executor.roster",
  });
  assert.ok(onTrack.message.includes("(workspace_provider set on the track)"), onTrack.message);
});

// ── max_rounds on a branch track's own entry and a fan_out stage's exits ────

test("max_rounds on a branch track's own entry is owned by the track; an inherited entry stays the stage's", async () => {
  const { preset } = await load(
    edit(
      ["          success: { return_to: Propose }\n", "          success: { return_to: Propose }\n          rejected: { return_to: Propose, max_rounds: 2 }\n"],
      ["    advance_on: executor_success\n\n  - name: Panel", "    advance_on: executor_success\n    on_outcome:\n      failed: { return_to: Measure, max_rounds: 4 }\n\n  - name: Panel"],
    ),
  );
  const settle = preset.stages.find((s) => s.name === "Settle")!;
  assert.ok(settle.work.kind === "tracks");
  const [keep, revert] = settle.work.tracks;
  const own = revert.onOutcome.rejected;
  assert.deepEqual(own?.kind === "route" && [own.owner, own.maxRounds, own.direction], ["Settle.revert", 2, "back"]);
  assert.equal(keep.onOutcome.rejected, undefined);
  const inherited = keep.onOutcome.failed;
  assert.deepEqual(inherited?.kind === "route" && [inherited.owner, inherited.maxRounds], ["Settle", 4]);
  assert.equal(inherited, settle.onOutcome.failed, "an inherited entry is the stage's own object");
});

test("max_rounds on a fan_out stage's stage-level exit loads; a forward one on a track is refused at the track", async () => {
  const { preset } = await load(edit(["      failed: { stall: true }\n", "      failed: { return_to: Measure, max_rounds: 2 }\n"]));
  const panel = preset.stages.find((s) => s.name === "Panel")!;
  const failed = panel.onOutcome.failed;
  assert.deepEqual(failed?.kind === "route" && [failed.owner, failed.maxRounds, failed.direction], ["Panel", 2, "back"]);
  const issue = await issueOn(edit(["          success: { to: Panel }\n", "          success: { to: Panel }\n          rejected: { to: Merge, max_rounds: 2 }\n"]), {
    stage: "Settle",
    track: "keep",
    field: "on_outcome.rejected.max_rounds",
  });
  assert.equal(
    issue.message,
    'max_rounds caps an exit that sends the card back or to its own stage; this one sends it forward to "Merge", so it never loops (use max_visits on a stage the loop enters)',
  );
});
