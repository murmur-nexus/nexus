// A stage's `skip_if` as the preset loader reads it: declared card fields
// mapped to a value or a list of values (a select field's among its options),
// declared deliverable kinds under `has` and `lacks`, at least one condition,
// and only on a stage that runs something, advances on executor_success and is
// not the last. Each refusal is one issue at `skip_if…`; a valid rule is parsed
// into `Stage.skipIf`, and every stage without the key has `skipIf: null`.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { stringify } from "yaml";

import { formatIssue, loadPresetText, PresetLoadError, type PresetIssue } from "../src/transit/preset/index.js";

const DIR = realpathSync(mkdtempSync(path.join(tmpdir(), "nexus-preset-skipif-")));
after(() => rmSync(DIR, { recursive: true, force: true }));
const FILE = path.join(DIR, "preset.yaml");

type Obj = Record<string, unknown>;

const script = (apply = "true"): Obj => ({ type: "script", apply, reverse: "true" });

/** Plan, Build (with `build` merged in), Test, Done: script stages, a change select field, two kinds. */
function preset(build: Obj = {}, more: { stages?: (stages: Obj[]) => void; top?: Obj } = {}): string {
  const stages: Obj[] = [
    { name: "Plan", executor: script(), advance_on: "executor_success", produces: ["proof-plan", "code-plan"] },
    { name: "Build", executor: script(), advance_on: "executor_success", ...build },
    { name: "Test", executor: script(), advance_on: "executor_success" },
    { name: "Done", executor: null, advance_on: "manual" },
  ];
  more.stages?.(stages);
  return stringify({
    version: 2,
    name: "skip_if",
    card_fields: [
      { name: "change", type: "select", options: ["code", "proofs", "docs"] },
      { name: "ticket", type: "text" },
      { name: "size", type: "number" },
    ],
    deliverable_kinds: [{ name: "proof-plan" }, { name: "code-plan" }],
    ...more.top,
    stages,
  });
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

/** Exactly one issue, on `stage` at `field`, with `message`. */
async function only(text: string, want: { stage?: string; track?: string; field: string; message: string }): Promise<void> {
  const all = await issues(text);
  assert.equal(all.length, 1, all.map(formatIssue).join("\n"));
  const issue = all[0]!;
  assert.equal(issue.stage, want.stage ?? "Build", formatIssue(issue));
  assert.equal(issue.track, want.track, formatIssue(issue));
  assert.equal(issue.field, want.field, formatIssue(issue));
  assert.equal(issue.message, want.message);
}

// ── A valid rule ──────────────────────────────────────────────────────────

test("a valid rule is parsed in written order, values trimmed, a number held as its text; other stages have null", async () => {
  const { preset: p } = await load(
    preset({
      skip_if: { fields: { change: ["proofs", " docs "], size: 3, ticket: " T-1 " }, has: ["proof-plan"], lacks: ["code-plan"] },
    }),
  );
  const build = p.stages.find((s) => s.name === "Build")!;
  assert.deepEqual(build.skipIf, {
    fields: [
      { name: "change", values: ["proofs", "docs"] },
      { name: "size", values: ["3"] },
      { name: "ticket", values: ["T-1"] },
    ],
    has: ["proof-plan"],
    lacks: ["code-plan"],
    track: null,
  });
  for (const s of p.stages.filter((s) => s.name !== "Build")) assert.equal(s.skipIf, null, s.name);
});

test("a single value needs no list; has or lacks alone is a rule; skip_if: null is no rule", async () => {
  assert.deepEqual((await load(preset({ skip_if: { fields: { change: "proofs" } } }))).preset.stages[1]!.skipIf, {
    fields: [{ name: "change", values: ["proofs"] }],
    has: [],
    lacks: [],
    track: null,
  });
  assert.deepEqual((await load(preset({ skip_if: { lacks: ["code-plan"] } }))).preset.stages[1]!.skipIf, {
    fields: [],
    has: [],
    lacks: ["code-plan"],
    track: null,
  });
  assert.equal((await load(preset({ skip_if: null }))).preset.stages[1]!.skipIf, null);
});

test("a preset with no skip_if loads every stage with skipIf null", async () => {
  const { preset: p } = await load(preset());
  assert.deepEqual(
    p.stages.map((s) => s.skipIf),
    [null, null, null, null],
  );
});

// ── Shape ─────────────────────────────────────────────────────────────────

test("skip_if that is not a mapping is refused", async () => {
  await only(preset({ skip_if: ["proofs"] }), {
    field: "skip_if",
    message: "skip_if must be a mapping of fields, has and lacks; got a list",
  });
  await only(preset({ skip_if: "proofs" }), {
    field: "skip_if",
    message: 'skip_if must be a mapping of fields, has and lacks; got "proofs"',
  });
});

test("an unknown key under skip_if is refused", async () => {
  await only(preset({ skip_if: { has: ["proof-plan"], unless: ["x"] } }), {
    field: "skip_if.unless",
    message: 'unknown key "unless" (allowed: fields, has, lacks, track)',
  });
});

test("an empty rule is refused", async () => {
  const message = "skip_if needs at least one condition (fields, has or lacks); an empty rule would skip every card";
  await only(preset({ skip_if: {} }), { field: "skip_if", message });
  await only(preset({ skip_if: { fields: {}, has: [], lacks: [] } }), { field: "skip_if", message });
});

// ── Fields ────────────────────────────────────────────────────────────────

test("skip_if.fields that is not a mapping is refused", async () => {
  await only(preset({ skip_if: { fields: ["change"], has: ["proof-plan"] } }), {
    field: "skip_if.fields",
    message: "skip_if.fields must be a mapping of card field names to values; got a list",
  });
});

test("a field that is not a declared card field, or is a universal one, is refused", async () => {
  await only(preset({ skip_if: { fields: { colour: "red" } } }), {
    field: "skip_if.fields.colour",
    message: '"colour" is not a declared card field (card_fields: change, ticket, size)',
  });
  await only(preset({ skip_if: { fields: { title: "x" } } }), {
    field: "skip_if.fields.title",
    message: '"title" is a universal field every card has; skip_if names a card_fields entry',
  });
});

test("a select value that is not among its options is refused", async () => {
  await only(preset({ skip_if: { fields: { change: ["proofs", "Proofs"] } } }), {
    field: "skip_if.fields.change[1]",
    message: '"Proofs" is not an option of select field "change" (options: code, proofs, docs)',
  });
});

test("a field value that is blank, an empty list, or not a string or number is refused", async () => {
  await only(preset({ skip_if: { fields: { ticket: "  " } } }), {
    field: "skip_if.fields.ticket",
    message: 'a skip_if field value must not be blank; field "ticket"',
  });
  await only(preset({ skip_if: { fields: { ticket: [] } } }), {
    field: "skip_if.fields.ticket",
    message: "a skip_if field takes a value or a non-empty list of values (strings or numbers); got a list",
  });
  await only(preset({ skip_if: { fields: { ticket: true } } }), {
    field: "skip_if.fields.ticket",
    message: "a skip_if field takes a value or a non-empty list of values (strings or numbers); got true",
  });
  await only(preset({ skip_if: { fields: { ticket: ["a", { b: 1 }] } } }), {
    field: "skip_if.fields.ticket[1]",
    message: "a skip_if field value is a string or a number; got a mapping",
  });
});

// ── has / lacks ───────────────────────────────────────────────────────────

test("an undeclared kind under has or lacks is refused", async () => {
  await only(preset({ skip_if: { has: ["design"] } }), {
    field: "skip_if.has[0]",
    message: '"design" is not a declared deliverable kind (deliverable_kinds: proof-plan, code-plan)',
  });
  await only(preset({ skip_if: { lacks: ["proof-plan", "design"] } }), {
    field: "skip_if.lacks[1]",
    message: '"design" is not a declared deliverable kind (deliverable_kinds: proof-plan, code-plan)',
  });
});

test("a kind listed twice, or under both has and lacks, is refused", async () => {
  await only(preset({ skip_if: { has: ["proof-plan", "proof-plan"] } }), {
    field: "skip_if.has[1]",
    message: 'kind "proof-plan" is listed twice',
  });
  await only(preset({ skip_if: { has: ["proof-plan"], lacks: ["code-plan", "proof-plan"] } }), {
    field: "skip_if.lacks[1]",
    message: '"proof-plan" is under both has and lacks, so the rule never holds',
  });
});

// ── Where it may stand ────────────────────────────────────────────────────

test("skip_if on a stage where nothing runs is refused", async () => {
  await only(
    preset({}, { stages: (s) => s.splice(1, 0, { name: "Hold", executor: null, advance_on: "manual", skip_if: { has: ["proof-plan"] } }) }),
    {
      stage: "Hold",
      field: "skip_if",
      message: "skip_if is only for a stage that runs something; nothing runs at this stage, so there is nothing to skip",
    },
  );
});

test("skip_if on a manual or external_confirmation stage is refused", async () => {
  const message =
    "skip_if moves the card on as a successful run would, so it is only for advance_on: executor_success; " +
    "at a manual or external_confirmation stage a person or an outside event decides the move";
  await only(preset({ advance_on: "manual", skip_if: { has: ["proof-plan"] } }), { field: "skip_if", message });
  await only(preset({ advance_on: "external_confirmation", confirmed_by: "merged", skip_if: { has: ["proof-plan"] } }), {
    field: "skip_if",
    message,
  });
});

test("skip_if on the last stage is refused", async () => {
  await only(
    preset({}, {
      stages: (s) => {
        s.pop();
        s[2]!.skip_if = { has: ["proof-plan"] };
      },
    }),
    { stage: "Test", field: "skip_if", message: "skip_if is on the last stage, so a skipped card would have nowhere to go" },
  );
});

test("skip_if on a track is an unknown key", async () => {
  const all = await issues(
    preset({
      executor: undefined,
      mode: "branch",
      default_track: "a",
      tracks: [{ name: "a", executor: script(), skip_if: { has: ["proof-plan"] } }, { name: "b", executor: script() }],
    }),
  );
  assert.equal(all.length, 1, all.map(formatIssue).join("\n"));
  assert.equal(all[0]!.track, "a");
  assert.equal(all[0]!.field, "skip_if");
  assert.ok(all[0]!.message.startsWith('unknown key "skip_if" (allowed: name, executor, workspace_provider, on_outcome)'), all[0]!.message);
});
