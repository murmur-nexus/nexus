// `uncommitted_deliverables`: a preset marks declared deliverable kinds that
// nothing commits on purpose. A marked kind is left out of the
// `commit_deliverables` warning (`deliverableTravelWarnings`), the marks load
// onto `Preset.uncommittedDeliverables` with the reason trimmed, a bad mark is
// refused at load naming the entry, and `uncommittedDeliverableLines` is what
// `nexus transit doctor` prints for them.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stringify } from "yaml";

import {
  deliverableTravelWarnings,
  loadPresetText,
  PresetLoadError,
  uncommittedDeliverableLines,
  type Preset,
  type PresetIssue,
} from "../src/transit/preset/index.js";
import { makeRepo } from "./support/gitRepo.js";

// Every git in this process, the provider's and the test's, runs without the user's own config.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-uncommitted-git-")));
fs.writeFileSync(path.join(GIT_HOME, "gitconfig"), "");
Object.assign(process.env, { GIT_CONFIG_GLOBAL: path.join(GIT_HOME, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" });
const made: string[] = [GIT_HOME];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const repo = makeRepo("uncommitted");
made.push(repo.parent);
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-uncommitted-")));
made.push(dir);
const file = path.join(dir, "preset.yaml");

const GIT_CLONE = { type: "git-clone", config: { repo: repo.dir } };
const script = { type: "script", apply: "true", reverse: "true" };
const KINDS = [{ name: "spec" }, { name: "notes" }];

const BUILD_AND_DRAFT = [
  { name: "Build", executor: script, advance_on: "executor_success", produces: ["spec", "notes"] },
  { name: "Draft", executor: script, advance_on: "executor_success", produces: ["spec"] },
];

interface Top {
  kinds?: Record<string, unknown>[] | null;
  marks?: unknown;
}

function presetText(stages: Record<string, unknown>[], top: Top = {}): string {
  const doc: Record<string, unknown> = { version: 2, name: "Uncommitted", mode: "transit" };
  if (top.kinds !== null) doc.deliverable_kinds = top.kinds ?? KINDS;
  if (top.marks !== undefined) doc.uncommitted_deliverables = top.marks;
  doc.workspace_provider = GIT_CLONE;
  doc.stages = [...stages, { name: "Done", executor: null, advance_on: "manual" }];
  return stringify(doc);
}

async function load(stages: Record<string, unknown>[], top?: Top): Promise<{ preset: Preset; warnings: PresetIssue[] }> {
  return loadPresetText(presetText(stages, top), { file, baseDir: dir });
}

async function refused(top: Top, stages: Record<string, unknown>[] = BUILD_AND_DRAFT): Promise<PresetIssue[]> {
  try {
    await load(stages, top);
  } catch (err) {
    assert.ok(err instanceof PresetLoadError, String(err));
    return [...err.issues];
  }
  assert.fail("expected the preset to be refused");
}

/** The single issue at `field`, with a line. */
function only(found: PresetIssue[], field: string): PresetIssue {
  const at = found.filter((i) => i.field.startsWith("uncommitted_deliverables"));
  assert.equal(at.length, 1, at.map((i) => `${i.field}: ${i.message}`).join("\n"));
  assert.equal(at[0]!.field, field);
  assert.equal(typeof at[0]!.line, "number");
  return at[0]!;
}

function message(kinds: string): string {
  return (
    `nothing in the preset commits these deliverables (${kinds}): unless the stage's capsule or script commits each file, it stays in this host's clone ` +
    "and does not travel with the card's branch; set commit_deliverables: true to have nexus commit them after each run"
  );
}

const SPEC_MARK = { kind: "spec", reason: "kept in .transit/ on purpose" };

// ── S1: the warning leaves marked kinds out ─────────────────────────────────

test("S1: a marked kind is left out of the warning; a stage producing only marked kinds gets none", async () => {
  const { warnings } = await load(BUILD_AND_DRAFT, { marks: [SPEC_MARK] });
  const produces = warnings.filter((w) => w.field === "produces");
  assert.equal(produces.length, 1);
  const [w] = produces;
  assert.deepEqual({ ...w, line: undefined }, { file, stage: "Build", field: "produces", message: message("notes"), line: undefined });
  assert.equal(typeof w!.line, "number");
});

test("S1: without the key both stages warn, as before", async () => {
  const { warnings } = await load(BUILD_AND_DRAFT);
  assert.deepEqual(
    warnings.filter((w) => w.field === "produces").map((w) => [w.stage, w.message]),
    [
      ["Build", message("spec, notes")],
      ["Draft", message("spec")],
    ],
  );
});

test("S1: a fan_out stage whose git-clone tracks produce only a marked kind gets no warning", async () => {
  const stages = [
    {
      name: "Build",
      mode: "fan_out",
      tracks: [
        { name: "api", executor: script },
        { name: "cli", executor: script },
      ],
      advance_on: "executor_success",
      produces: ["spec"],
    },
    { name: "Gather", join: "all", executor: null, advance_on: "manual" },
  ];
  assert.deepEqual((await load(stages, { marks: [SPEC_MARK] })).warnings.filter((w) => w.field === "produces"), []);
  assert.deepEqual(
    (await load(stages)).warnings.filter((w) => w.field === "produces").map((w) => [w.stage, w.track]),
    [
      ["Build", "api"],
      ["Build", "cli"],
    ],
  );
});

test("S1: deliverableTravelWarnings reads the marks off the preset", async () => {
  const { preset } = await load(BUILD_AND_DRAFT, { marks: [SPEC_MARK] });
  assert.deepEqual(deliverableTravelWarnings(preset), [{ file, stage: "Build", field: "produces", message: message("notes") }]);
  assert.equal(deliverableTravelWarnings({ ...preset, uncommittedDeliverables: [] }).length, 2);
});

test("S1: a marked kind still loads on a commit_deliverables stage, which still commits it", async () => {
  const { preset, warnings } = await load(
    [{ name: "Build", executor: script, advance_on: "executor_success", produces: ["spec"], commit_deliverables: true }],
    { marks: [SPEC_MARK] },
  );
  assert.equal(preset.stages[0]!.commitDeliverables, true);
  assert.deepEqual(warnings.filter((w) => w.field === "produces"), []);
});

// ── S2: the marks on the preset ─────────────────────────────────────────────

test("S2: the marks load in order with the reason trimmed; [] without the key or with null", async () => {
  const { preset } = await load(BUILD_AND_DRAFT, {
    marks: [
      { kind: "notes", reason: "  scratch notes, read in place  " },
      { kind: "spec", reason: "kept in .transit/ on purpose" },
    ],
  });
  assert.deepEqual(preset.uncommittedDeliverables, [
    { kind: "notes", reason: "scratch notes, read in place" },
    { kind: "spec", reason: "kept in .transit/ on purpose" },
  ]);
  assert.deepEqual((await load(BUILD_AND_DRAFT)).preset.uncommittedDeliverables, []);
  assert.deepEqual((await load(BUILD_AND_DRAFT, { marks: null })).preset.uncommittedDeliverables, []);
});

// ── S3: an undeclared kind ──────────────────────────────────────────────────

test("S3: a mark on an undeclared kind is refused at that entry's kind", async () => {
  const issue = only(await refused({ marks: [SPEC_MARK, { kind: "plan", reason: "x" }] }), "uncommitted_deliverables[1].kind");
  assert.equal(issue.message, '"plan" is not a declared deliverable kind (deliverable_kinds: spec, notes)');
});

test("S3: with no deliverable_kinds the refusal says none are declared", async () => {
  const issue = only(await refused({ kinds: null, marks: [{ kind: "plan", reason: "x" }] }, [{ name: "Build", executor: script, advance_on: "executor_success" }]), "uncommitted_deliverables[0].kind");
  assert.equal(issue.message, '"plan" is not a declared deliverable kind (none are declared)');
});

test("S3: a non-string or missing kind is described in place of a quoted name", async () => {
  assert.equal(
    only(await refused({ marks: [{ kind: 7, reason: "x" }] }), "uncommitted_deliverables[0].kind").message,
    "7 is not a declared deliverable kind (deliverable_kinds: spec, notes)",
  );
  assert.equal(
    only(await refused({ marks: [{ reason: "x" }] }), "uncommitted_deliverables[0].kind").message,
    "nothing is not a declared deliverable kind (deliverable_kinds: spec, notes)",
  );
});

// ── S4: every other rule ────────────────────────────────────────────────────

const ONE_LINE = "reason is one line of at most 200 characters";

test("S4: each refusal names the entry and says what is wrong", async () => {
  const cases: [string, unknown, string, string][] = [
    ["not a list", "spec", "uncommitted_deliverables", 'must be a list; got "spec"'],
    ["a string entry", ["spec"], "uncommitted_deliverables[0]", 'an uncommitted deliverable is a mapping { kind, reason }; got "spec"'],
    ["an extra key", [{ kind: "spec", reason: "x", why: "y" }], "uncommitted_deliverables[0].why", 'unknown key "why" (allowed: kind, reason)'],
    ["spec twice", [SPEC_MARK, { kind: "spec", reason: "again" }], "uncommitted_deliverables[1].kind", 'deliverable kind "spec" is marked uncommitted twice'],
    ["reason missing", [{ kind: "spec" }], "uncommitted_deliverables[0].reason", "an uncommitted deliverable needs a reason: one line saying why nothing commits it"],
    ["reason empty", [{ kind: "spec", reason: "" }], "uncommitted_deliverables[0].reason", "an uncommitted deliverable needs a reason: one line saying why nothing commits it"],
    ["reason blank", [{ kind: "spec", reason: "   " }], "uncommitted_deliverables[0].reason", "an uncommitted deliverable needs a reason: one line saying why nothing commits it"],
    ["reason not a string", [{ kind: "spec", reason: 3 }], "uncommitted_deliverables[0].reason", "an uncommitted deliverable needs a reason: one line saying why nothing commits it"],
    ["two-line reason", [{ kind: "spec", reason: "first\nsecond" }], "uncommitted_deliverables[0].reason", `${ONE_LINE}; got more than one line`],
    ["201 characters", [{ kind: "spec", reason: "r".repeat(201) }], "uncommitted_deliverables[0].reason", `${ONE_LINE}; got 201 characters`],
  ];
  for (const [label, marks, field, text] of cases) {
    const issue = only(await refused({ marks }), field);
    assert.equal(issue.message, text, label);
  }
});

test("S4: a 200-character reason loads; trailing whitespace around it is trimmed first", async () => {
  const reason = "r".repeat(200);
  const { preset } = await load(BUILD_AND_DRAFT, { marks: [{ kind: "spec", reason: `  ${reason}\n` }] });
  assert.deepEqual(preset.uncommittedDeliverables, [{ kind: "spec", reason }]);
});

// ── uncommittedDeliverableLines ─────────────────────────────────────────────

test("uncommittedDeliverableLines: none for no marks, else a header and one line per mark in order, control characters removed", async () => {
  const { preset } = await load(BUILD_AND_DRAFT);
  assert.deepEqual(uncommittedDeliverableLines(preset), []);
  const marked: Preset = {
    ...preset,
    uncommittedDeliverables: [
      { kind: "spec", reason: "kept in .transit/ on purpose" },
      { kind: "notes", reason: "read \u001b[31min\u001b[0m place\u0007" },
    ],
  };
  assert.deepEqual(uncommittedDeliverableLines(marked), [
    "deliverable kinds left uncommitted on purpose:",
    "  spec  kept in .transit/ on purpose",
    "  notes  read in place",
  ]);
});
