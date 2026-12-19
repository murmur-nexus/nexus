// e7ecae34: a preset's `effect:` block and the stage key `measure_effect`.
// The block lists the measures a card may name and adds three card fields
// (effect_claim, effect_expected, effect_measure, a select of the measure
// names) after the preset's own; exactly one stage that runs something, not
// fan_out, sets measure_effect. A preset without the block reads exactly as
// before. The added fields go through import's field check and `add --field`.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";

import {
  DEFAULT_EFFECT_TIMEOUT_SECS,
  formatIssue,
  loadPresetCardFields,
  loadPresetText,
  PresetLoadError,
  type PresetIssue,
} from "../src/transit/preset/index.js";
import { cardsDir } from "../src/transit/cards/index.js";
import { openBoard } from "../src/transit/board/index.js";
import { cid, writeCardFile } from "./support/cardFiles.js";
import { cli } from "./support/intervene.js";
import { makeRunProject } from "./support/transitRun.js";

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-effect-")));
const made: string[] = [DIR];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});
const FILE = path.join(DIR, "preset.yaml");

type Obj = Record<string, unknown>;
const script = (): Obj => ({ type: "script", apply: "true", reverse: "true" });

const EFFECT: Obj = {
  measures: { "launch-p50": "scripts/measure-launch.sh", eval_gate: "mur eval diff --require baseline.json" },
};

/** Ship, Observe (measure_effect unless `observe` overrides it), Done; `top` merged at the top. */
function preset(top: Obj = { effect: EFFECT }, observe: Obj = { measure_effect: true }, more: { stages?: (s: Obj[]) => void } = {}): string {
  const stages: Obj[] = [
    { name: "Ship", executor: script(), advance_on: "executor_success" },
    { name: "Observe", executor: script(), advance_on: "executor_success", ...observe },
    { name: "Done", executor: null, advance_on: "manual" },
  ];
  more.stages?.(stages);
  return stringify({ version: 2, name: "effect", card_fields: [{ name: "ticket", type: "text" }], ...top, stages });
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
  assert.fail("the preset loaded");
}

async function only(text: string, want: { stage?: string; field: string; message: string | RegExp }): Promise<void> {
  const all = await issues(text);
  assert.equal(all.length, 1, all.map(formatIssue).join("\n"));
  const issue = all[0]!;
  assert.equal(issue.stage, want.stage, formatIssue(issue));
  assert.equal(issue.field, want.field, formatIssue(issue));
  if (typeof want.message === "string") assert.equal(issue.message, want.message);
  else assert.match(issue.message, want.message);
}

// ── A valid block ─────────────────────────────────────────────────────────

test("a valid block: measures in written order, the default timeout, no unblock; Observe measures, the others do not", async () => {
  const { preset: p } = await load(preset());
  assert.deepEqual(p.effect, {
    measures: [
      { name: "launch-p50", command: "scripts/measure-launch.sh" },
      { name: "eval_gate", command: "mur eval diff --require baseline.json" },
    ],
    timeoutSecs: DEFAULT_EFFECT_TIMEOUT_SECS,
    unblock: null,
  });
  assert.equal(DEFAULT_EFFECT_TIMEOUT_SECS, 300);
  assert.deepEqual(
    p.stages.map((s) => [s.name, s.measureEffect]),
    [
      ["Ship", false],
      ["Observe", true],
      ["Done", false],
    ],
  );
});

test("timeout_secs and unblock with hide: [resolve] beside a command are read", async () => {
  const { preset: p } = await load(
    preset({ effect: { ...EFFECT, timeout_secs: 600, unblock: { commands: ["nexus transit add 'Follow up {{ card.number }}' --stage Ship"], hide: ["resolve"] } } }),
  );
  assert.equal(p.effect!.timeoutSecs, 600);
  assert.deepEqual(p.effect!.unblock, { commands: ["nexus transit add 'Follow up {{ card.number }}' --stage Ship"], hide: ["resolve"] });
});

test("the three effect fields follow the preset's own card fields, in order, the measure a select of the measure names", async () => {
  const { preset: p } = await load(preset());
  assert.deepEqual(p.cardFields, [
    { name: "ticket", type: "text", options: null, label: null },
    { name: "effect_claim", type: "text", options: null, label: "Effect: the change this card should cause" },
    { name: "effect_expected", type: "text", options: null, label: "Effect: the value or range expected" },
    { name: "effect_measure", type: "select", options: ["launch-p50", "eval_gate"], label: "Effect: the measure that checks it" },
  ]);
  // `effect` is the record's kind, never a declared one.
  assert.deepEqual(p.deliverableKinds, []);
});

test("loadPresetCardFields includes the effect fields", async () => {
  fs.writeFileSync(FILE, preset());
  const loaded = await loadPresetCardFields(FILE);
  assert.deepEqual(
    loaded.cardFields.map((f) => f.name),
    ["ticket", "effect_claim", "effect_expected", "effect_measure"],
  );
});

test("a preset without effect: has no effect, no added fields, and no stage measures", async () => {
  const { preset: p } = await load(preset({}, {}));
  assert.equal(p.effect, null);
  assert.deepEqual(p.cardFields, [{ name: "ticket", type: "text", options: null, label: null }]);
  assert.ok(p.stages.every((s) => s.measureEffect === false));
  const { preset: n } = await load(preset({ effect: null }, {}));
  assert.equal(n.effect, null);
  assert.equal(n.cardFields.length, 1);
});

// ── Refusals: the block ───────────────────────────────────────────────────

test("effect must be a mapping", async () => {
  await only(preset({ effect: ["x"] }), { field: "effect", message: /^effect must be a mapping \{ measures: /u });
});

test("measures is required and non-empty", async () => {
  await only(preset({ effect: {} }), { field: "effect.measures", message: /^effect needs measures: a non-empty mapping of measure name to shell line; got nothing$/u });
  await only(preset({ effect: { measures: {} } }), { field: "effect.measures", message: /got a mapping$/u });
  await only(preset({ effect: { measures: ["a"] } }), { field: "effect.measures", message: /got a list$/u });
});

test("a measure name is checked, and a command must be a non-blank string", async () => {
  await only(preset({ effect: { measures: { "Bad Name": "true" } } }), {
    field: "effect.measures.Bad Name",
    message: 'a measure name is lowercase letters, digits, _ and -, starting with a letter, at most 64 characters; got "Bad Name"',
  });
  await only(preset({ effect: { measures: { [`m${"a".repeat(64)}`]: "true" } } }), {
    field: `effect.measures.m${"a".repeat(64)}`,
    message: /^a measure name is /u,
  });
  await only(preset({ effect: { measures: { good: "  " } } }), {
    field: "effect.measures.good",
    message: 'measure "good" needs a shell line (a non-blank string), run by /bin/sh -c; got "  "',
  });
  await only(preset({ effect: { measures: { good: 3 } } }), { field: "effect.measures.good", message: /got 3$/u });
});

test("unknown keys in effect are refused", async () => {
  await only(preset({ effect: { ...EFFECT, every: "5m" } }), { field: "effect.every", message: /^unknown key "every" \(allowed: measures, timeout_secs, unblock\)$/u });
});

test("timeout_secs is a positive integer", async () => {
  await only(preset({ effect: { ...EFFECT, timeout_secs: 0 } }), { field: "effect.timeout_secs", message: /^must be a positive integer/u });
});

test("unblock: hide names only resolve, and a hide needs a command", async () => {
  await only(preset({ effect: { ...EFFECT, unblock: { commands: ["echo {{ card.number }}"], hide: ["retry"] } } }), {
    field: "effect.unblock.hide[0]",
    message: 'the needs item of an effect offers only resolve among the built-in suggestions, so hide may name only resolve; got "retry"',
  });
  // 4c1dcc69: restart is a built-in suggestion too, so an effect's hide refuses it.
  await only(preset({ effect: { ...EFFECT, unblock: { commands: ["echo {{ card.number }}"], hide: ["restart"] } } }), {
    field: "effect.unblock.hide[0]",
    message: 'the needs item of an effect offers only resolve among the built-in suggestions, so hide may name only resolve; got "restart"',
  });
  await only(preset({ effect: { ...EFFECT, unblock: { hide: ["resolve"] } } }), {
    field: "effect.unblock.hide",
    message: "effect.unblock hides resolve, so it needs commands: [<shell line>, …] to offer instead; a needs list is never empty",
  });
  await only(preset({ effect: { ...EFFECT, unblock: { commands: ["echo {{ card.title }}"] } } }), {
    field: "effect.unblock.commands[0]",
    message: /^\{\{ card\.title \}\} is not a placeholder here/u,
  });
});

test("with effect:, card_fields may not declare an effect field, nor deliverable_kinds the effect kind", async () => {
  await only(preset({ effect: EFFECT, card_fields: [{ name: "effect_expected", type: "text" }] }), {
    field: "card_fields[0].name",
    message: '"effect_expected" is the effect\'s own field; drop it from card_fields',
  });
  await only(preset({ effect: EFFECT, deliverable_kinds: [{ name: "plan" }, { name: "effect" }] }), {
    field: "deliverable_kinds[1].name",
    message: '"effect" is the kind of the effect record nexus writes; drop it from deliverable_kinds',
  });
});

test("without effect:, a card field named effect_claim and a kind named effect are as any other", async () => {
  const { preset: p } = await load(preset({ card_fields: [{ name: "effect_claim", type: "text" }], deliverable_kinds: [{ name: "effect" }] }, {}));
  assert.deepEqual(p.cardFields.map((f) => f.name), ["effect_claim"]);
  assert.deepEqual(p.deliverableKinds.map((k) => k.name), ["effect"]);
});

// ── Refusals: measure_effect ──────────────────────────────────────────────

test("measure_effect is refused on a stage that runs nothing", async () => {
  await only(
    preset({ effect: EFFECT }, { measure_effect: true }, { stages: (s) => Object.assign(s[1], { executor: null, advance_on: "manual" }) }),
    { stage: "Observe", field: "measure_effect", message: "measure_effect measures a card's effect after a successful run of this stage, and nothing runs in this stage" },
  );
});

test("measure_effect is refused on a fan_out stage, allowed on a branch stage", async () => {
  const tracks = (mode: string) => (s: Obj[]) => {
    delete s[1].executor;
    Object.assign(s[1], { mode, tracks: [{ name: "a", executor: script() }, { name: "b", executor: script() }], ...(mode === "branch" ? { default_track: "a" } : {}) });
    if (mode === "fan_out") s[2].join = "all";
  };
  await only(preset({ effect: EFFECT }, { measure_effect: true }, { stages: tracks("fan_out") }), {
    stage: "Observe",
    field: "measure_effect",
    message: /^measure_effect is not for a fan_out stage/u,
  });
  const { preset: p } = await load(preset({ effect: EFFECT }, { measure_effect: true }, { stages: tracks("branch") }));
  assert.equal(p.stages[1].measureEffect, true);
});

test("measure_effect without an effect: block is refused", async () => {
  await only(preset({}, { measure_effect: true }), {
    stage: "Observe",
    field: "measure_effect",
    message: "measure_effect runs a card's measure from the preset's effect: block, and this preset has none",
  });
});

test("a second stage with measure_effect is refused, naming the first", async () => {
  await only(preset({ effect: EFFECT }, { measure_effect: true }, { stages: (s) => Object.assign(s[0], { measure_effect: true }) }), {
    stage: "Observe",
    field: "measure_effect",
    message: 'measure_effect is already set on stage "Ship"; a card\'s effect is measured at one stage only',
  });
});

test("an effect: block with no measuring stage is refused", async () => {
  await only(preset({ effect: EFFECT }, {}), { field: "effect", message: "no stage has measure_effect: true, so no card's effect is ever measured" });
});

test("measure_effect must be a boolean; any advance_on is allowed", async () => {
  const all = await issues(preset({ effect: EFFECT }, { measure_effect: "yes" }));
  assert.deepEqual(
    all.map((i) => [i.stage ?? "", i.field, i.message]).sort(),
    [
      ["", "effect", "no stage has measure_effect: true, so no card's effect is ever measured"],
      ["Observe", "measure_effect", 'must be true or false; got "yes"'],
    ],
  );
  const { preset: p } = await load(preset({ effect: EFFECT }, { measure_effect: true, advance_on: "manual" }));
  assert.equal(p.stages[1].measureEffect, true);
});

// ── The fields through import and add ────────────────────────────────────

function project(withEffect: boolean) {
  const p = makeRunProject({
    stages: [
      { name: "Ship", script: true },
      { name: "Observe", script: true, ...(withEffect ? { measureEffect: true } : {}) },
      { name: "Done", roster: null },
    ],
    workspace: "none",
    ...(withEffect ? { effect: { measures: { good: "true", slow: "exit 1" } } } : {}),
  });
  made.push(p.dir, p.workspaceRoot);
  return p;
}

function cardFile(n: number, fields: string): string {
  return `id = "${cid(n)}"\ntitle = "Card ${n}"\nstage = "Ship"\n[fields]\n${fields}\n`;
}

async function fieldsOf(dir: string, n: number) {
  const board = await openBoard({ projectDir: dir, mustExist: true });
  try {
    const card = (await board.findCard({ number: n }))!;
    return await board.getFields(card.cardId);
  } finally {
    await board.close();
  }
}

test("import: a valid effect is set; a measure that is not an option, and a plain string for the select, are refused", async () => {
  const p = project(true);
  const ok = writeCardFile(
    cardsDir(p.dir),
    cid(1),
    cardFile(1, ['effect_claim = "launch is faster"', 'effect_expected = "below 900 ms"', 'effect_measure = { type = "select", value = "good" }'].join("\n")),
  );
  const imported = await cli(p.dir, ["import", ok]);
  assert.equal(imported.code, 0, imported.err);
  assert.deepEqual(
    (await fieldsOf(p.dir, 1)).map((f) => [f.name, f.type, f.value]).sort(),
    [
      ["effect_claim", "text", "launch is faster"],
      ["effect_expected", "text", "below 900 ms"],
      ["effect_measure", "select", "good"],
    ],
  );

  const elsewhere = fs.mkdtempSync(path.join(p.dir, "files-"));
  const bad = writeCardFile(elsewhere, cid(2), cardFile(2, 'effect_measure = { type = "select", value = "fast" }'));
  const refused = await cli(p.dir, ["import", bad]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /field "effect_measure" is "fast", which is not one of its options in the preset's card_fields: good, slow/u);

  const plain = writeCardFile(elsewhere, cid(3), cardFile(3, 'effect_measure = "good"'));
  const mismatch = await cli(p.dir, ["import", plain]);
  assert.equal(mismatch.code, 1);
  assert.match(mismatch.err, /field "effect_measure" is declared as type "select" in the preset's card_fields, but the file gives it type "text"/u);
});

test("import: without effect:, the effect fields are undeclared", async () => {
  const p = project(false);
  const file = writeCardFile(cardsDir(p.dir), cid(4), cardFile(4, 'effect_claim = "faster"'));
  const refused = await cli(p.dir, ["import", file]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /field "effect_claim" is not declared in the preset's card_fields \(the preset declares none\)/u);
});

test("add --field sets the effect, and refuses a measure the preset does not allow", async () => {
  const p = project(true);
  const added = await cli(p.dir, ["add", "Faster", "--field", "effect_claim=launch is faster", "--field", "effect_expected=below 900 ms", "--field", "effect_measure=slow"]);
  assert.equal(added.code, 0, added.err);
  assert.deepEqual(
    (await fieldsOf(p.dir, 1)).find((f) => f.name === "effect_measure"),
    { name: "effect_measure", type: "select", value: "slow" },
  );
  const refused = await cli(p.dir, ["add", "Bad", "--field", "effect_measure=fast"]);
  assert.equal(refused.code, 1);
  assert.equal(refused.out, "");
  assert.match(refused.err, /field "effect_measure" is "fast", which is not one of its options in the preset's card_fields: good, slow/u);
});
