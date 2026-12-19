// A stage's `unblock` and a confirm check's `on_failure` (card 8cd17a6f): how
// they load, and every rule that refuses one, at its exact key. The fixture
// board tests/fixtures/transit-unblock/ is loaded here so it cannot rot.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { renderFile } from "../src/transit/presetPackage/substitute.js";
import { formatIssue, loadPreset, loadPresetText, PresetLoadError, UNBLOCK_SUGGESTIONS, type PresetIssue } from "../src/transit/preset/index.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "transit-unblock");
const PRESET = path.join(FIXTURE, "preset.yaml");
const PLAIN = path.join(FIXTURE, "plain.yaml");
const TEXT = readFileSync(PLAIN, "utf8");

function load(text: string) {
  return loadPresetText(text, { file: path.join(FIXTURE, "scratch.yaml"), baseDir: FIXTURE });
}

/** plain.yaml with `lines` added to stage `stage`, right under its name. */
function onStage(stage: string, lines: string): string {
  const at = `  - name: ${stage}\n`;
  assert.ok(TEXT.includes(at), stage);
  return TEXT.replace(at, `${at}${lines}`);
}

/** plain.yaml with Wait's confirm_check given `lines` after `every: 1s`. */
function onCheck(lines: string): string {
  const at = "      every: 1s\n";
  assert.ok(TEXT.includes(at));
  return TEXT.replace(at, `${at}${lines}`);
}

async function issues(text: string): Promise<readonly PresetIssue[]> {
  try {
    await load(text);
  } catch (error) {
    assert.ok(error instanceof PresetLoadError, String(error));
    return error.issues;
  }
  assert.fail("the preset loaded");
}

/** Exactly one issue, on stage `stage` at `field`; returns its message. */
async function refused(text: string, stage: string, field: string, includes?: string): Promise<string> {
  const all = await issues(text);
  assert.equal(all.length, 1, all.map(formatIssue).join("\n"));
  assert.equal(all[0].stage, stage, formatIssue(all[0]));
  assert.equal(all[0].field, field, formatIssue(all[0]));
  if (includes !== undefined) assert.ok(all[0].message.includes(includes), `${includes} in: ${all[0].message}`);
  return all[0].message;
}

test("S8: the fixture loads with its blocks; plain.yaml loads with none", async () => {
  const { preset } = await loadPreset(PRESET);
  const [intake, wait, host, done] = preset.stages;
  assert.equal(intake.unblock, null);
  assert.deepEqual(wait.unblock, { commands: ["nexus transit log --card {{ card.number }}"], hide: ["mv"] });
  assert.deepEqual(wait.confirmCheck?.onFailure, { commands: ["bash .nexus/transit/replan.sh {{ card.number }}"], hide: ["event"] });
  assert.deepEqual(host.unblock, { commands: ["nexus transit deliverables {{ card.number }} --kind handover"], hide: [] });
  assert.equal(done.unblock, null);
  assert.equal(done.work.kind, "single", "Done runs a script, so Host is not terminal");

  const plain = (await loadPreset(PLAIN)).preset;
  for (const stage of plain.stages) assert.equal(stage.unblock, null, stage.name);
  assert.equal(plain.stages[1].confirmCheck?.onFailure, null);
  // The two files differ by the blocks alone.
  assert.deepEqual(
    plain.stages.map((s) => [s.name, s.advanceOn, s.confirmedBy, s.confirmCheck?.command ?? null]),
    preset.stages.map((s) => [s.name, s.advanceOn, s.confirmedBy, s.confirmCheck?.command ?? null]),
  );
});

test("an absent key, null, or a block with both lists empty loads as null; hide keeps its order, each once", async () => {
  for (const block of ["null", "{}", "{ commands: [], hide: [] }", "{ commands: null, hide: null }"]) {
    const { preset } = await load(onStage("Host", `    unblock: ${block}\n`));
    assert.equal(preset.stages[2].unblock, null, block);
    const checked = await load(onCheck(`      on_failure: ${block}\n`));
    assert.equal(checked.preset.stages[1].confirmCheck?.onFailure, null, block);
  }
  const { preset } = await load(onStage("Wait", "    unblock: { commands: [x], hide: [park, mv, park, event, mv] }\n"));
  assert.deepEqual(preset.stages[1].unblock, { commands: ["x"], hide: ["park", "mv", "event"] });
  assert.deepEqual(UNBLOCK_SUGGESTIONS, ["event", "mv", "retry", "park", "resolve", "restart"]);
  // Placeholders with or without inner spaces, both names.
  const spaced = await load(onStage("Host", '    unblock: { commands: ["a {{card.number}} {{   card.id }}"] }\n'));
  assert.deepEqual(spaced.preset.stages[2].unblock?.commands, ["a {{card.number}} {{   card.id }}"]);
});

test("rule 1: a block that is not a mapping or null", async () => {
  await refused(onStage("Host", "    unblock: [x]\n"), "Host", "unblock", "unblock must be a mapping");
  await refused(onStage("Host", '    unblock: "nexus transit log"\n'), "Host", "unblock", "or null");
  await refused(onCheck("      on_failure: true\n"), "Wait", "confirm_check.on_failure", "on_failure must be a mapping");
});

test("rule 2: a key other than commands and hide", async () => {
  const message = await refused(onStage("Host", "    unblock: { commands: [x], colour: blue }\n"), "Host", "unblock.colour");
  assert.equal(message, 'unknown key "colour" (allowed: commands, hide)');
  await refused(onCheck("      on_failure: { command: x }\n"), "Wait", "confirm_check.on_failure.command", "allowed: commands, hide");
});

test("rule 3: commands not a list; an entry not a string, blank, or more than one line", async () => {
  await refused(onStage("Host", "    unblock: { commands: x }\n"), "Host", "unblock.commands", "must be a list");
  await refused(onStage("Host", "    unblock: { commands: [ok, 3] }\n"), "Host", "unblock.commands[1]", "a string");
  await refused(onStage("Host", '    unblock: { commands: [ok, "   "] }\n'), "Host", "unblock.commands[1]", "blank");
  await refused(onCheck('      on_failure: { commands: [ok, "a\\nb"] }\n'), "Wait", "confirm_check.on_failure.commands[1]", "line break");
  await refused(onCheck('      on_failure: { commands: ["a\\rb"] }\n'), "Wait", "confirm_check.on_failure.commands[0]", "line break");
});

test("rule 4: a placeholder other than card.number or card.id, or an unclosed {{", async () => {
  const message = await refused(onStage("Host", '    unblock: { commands: ["ok", "x {{ card.title }}"] }\n'), "Host", "unblock.commands[1]");
  assert.equal(message, "{{ card.title }} is not a placeholder here; the placeholders are {{ card.number }} and {{ card.id }}");
  await refused(onStage("Host", '    unblock: { commands: ["x {{ param.repo }}"] }\n'), "Host", "unblock.commands[0]", "{{ param.repo }} is not a placeholder");
  await refused(onCheck('      on_failure: { commands: ["x {{ card.number"] }\n'), "Wait", "confirm_check.on_failure.commands[0]", 'has no closing "}}"');
});

test("rule 5: hide not a list, or a name that is not a suggestion", async () => {
  await refused(onStage("Host", "    unblock: { commands: [x], hide: mv }\n"), "Host", "unblock.hide", "event, mv, retry, park, resolve, restart");
  const message = await refused(onCheck("      on_failure: { commands: [x], hide: [merge] }\n"), "Wait", "confirm_check.on_failure.hide[0]");
  assert.equal(message, 'must be one of event, mv, retry, park, resolve, restart; got "merge"');
});

test("4c1dcc69: hide: [restart] loads in a stage unblock and in a check's on_failure", async () => {
  const { preset } = await load(onStage("Host", "    unblock: { commands: [x], hide: [restart] }\n"));
  assert.deepEqual(preset.stages[2].unblock, { commands: ["x"], hide: ["restart"] });
  const checked = await load(onCheck("      on_failure: { commands: [x], hide: [restart, mv] }\n"));
  assert.deepEqual(checked.preset.stages[1].confirmCheck?.onFailure, { commands: ["x"], hide: ["restart", "mv"] });
  // An unknown name's issue lists all six.
  const message = await refused(onStage("Host", "    unblock: { commands: [x], hide: [restarts] }\n"), "Host", "unblock.hide[0]");
  assert.equal(message, 'must be one of event, mv, retry, park, resolve, restart; got "restarts"');
});

test("70fdc6e9 S7: hide: [clear] is refused in a stage unblock and in a check's on_failure; the frozen preset's [event, mv] loads", async () => {
  const OLD = 'must be one of event, mv, retry, park, resolve, restart; got "clear"';
  assert.equal(await refused(onStage("Host", "    unblock: { commands: [x], hide: [clear] }\n"), "Host", "unblock.hide[0]"), OLD);
  assert.equal(await refused(onCheck("      on_failure: { commands: [x], hide: [clear] }\n"), "Wait", "confirm_check.on_failure.hide[0]"), OLD);
  const { preset } = await load(onStage("Wait", "    unblock: { commands: [x], hide: [event, mv] }\n"));
  assert.deepEqual(preset.stages[1].unblock, { commands: ["x"], hide: ["event", "mv"] });
});

test("rule 6: hide event in a stage unblock off an external_confirmation stage", async () => {
  await refused(onStage("Host", "    unblock: { commands: [x], hide: [mv, event] }\n"), "Host", "unblock.hide[1]", "advance_on: manual");
  // Allowed where the stage confirms on an event.
  await load(onStage("Wait", "    unblock: { commands: [x], hide: [event] }\n"));
});

test("rule 7: a stage unblock that hides with no commands", async () => {
  await refused(onStage("Host", "    unblock: { hide: [mv] }\n"), "Host", "unblock.hide", "needs commands");
  await refused(onStage("Host", "    unblock: { commands: [], hide: [mv] }\n"), "Host", "unblock.hide", "never empty");
});

test("rule 8: an on_failure that hides while neither it nor the stage unblock has commands", async () => {
  await refused(onCheck("      on_failure: { hide: [event] }\n"), "Wait", "confirm_check.on_failure.hide", "never empty");
  // The stage's commands are enough.
  const { preset } = await load(onStage("Wait", "    unblock: { commands: [x] }\n").replace("      every: 1s\n", "      every: 1s\n      on_failure: { hide: [event, mv] }\n"));
  assert.deepEqual(preset.stages[1].confirmCheck?.onFailure, { commands: [], hide: ["event", "mv"] });
});

test("rule 9: unblock on a track is an unknown key", async () => {
  const tracked = (extra: string) =>
    TEXT.replace(
      '  - name: Wait\n    executor: { type: script, apply: "true", reverse: "true" }\n',
      "  - name: Wait\n    mode: branch\n    default_track: a\n    tracks:\n" +
        `      - name: a\n        executor: { type: script, apply: x, reverse: y }\n${extra}` +
        "      - name: b\n        executor: { type: script, apply: x, reverse: y }\n",
    );
  await load(tracked(""));
  const all = await issues(tracked("        unblock: { commands: [x] }\n"));
  assert.equal(all.length, 1, all.map(formatIssue).join("\n"));
  assert.deepEqual([all[0].stage, all[0].track, all[0].field], ["Wait", "a", "unblock"]);
  assert.ok(all[0].message.startsWith('unknown key "unblock"'), all[0].message);
});

test("unblock is accepted where nothing runs, and on_failure only inside an external_confirmation stage's check", async () => {
  await load(onStage("Intake", "    unblock: { commands: [x], hide: [mv] }\n"));
  const issue = (await issues(onStage("Host", "    confirm_check: { command: x, on_failure: { commands: [y] } }\n")))[0];
  assert.equal(issue.field, "confirm_check");
});

test("the issue line names the stage and the exact field", async () => {
  const bad = readFileSync(PRESET, "utf8").replace("hide: [event]", "hide: [merge]");
  const all = await issues(bad);
  assert.equal(all.length, 1);
  assert.match(formatIssue(all[0]), /:\d+: stage "Wait", confirm_check\.on_failure\.hide\[0\]: must be one of event, mv, retry, park, resolve, restart; got "merge"$/);
});

test("preset install's {{ param.<name> }} substitution leaves {{ card.number }} and {{ card.id }} as written", async () => {
  const text = readFileSync(PRESET, "utf8").replace("bash .nexus/transit/replan.sh {{ card.number }}", "bash {{ param.script }} {{ card.number }} {{card.id}}");
  const rendered = renderFile("preset.yaml", Buffer.from(text, "utf8"), new Map([["script", { value: "replan.sh", type: "text" as const }]]));
  assert.deepEqual([rendered.packageErrors, rendered.refusals], [[], []]);
  const out = rendered.bytes.toString("utf8");
  assert.ok(out.includes("bash replan.sh {{ card.number }} {{card.id}}"), out);
  const { preset } = await load(out);
  assert.deepEqual(preset.stages[1].confirmCheck?.onFailure?.commands, ["bash replan.sh {{ card.number }} {{card.id}}"]);
});
