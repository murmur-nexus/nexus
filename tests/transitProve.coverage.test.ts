// computeCoverage: what a proving run exercised of its preset, from hand-built card
// records. Pure: no board, no engine.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import type { BoardEvent, Report, ReportOutcome, Transition, TransitionOutcome } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import { computeCoverage, type CardRecord, type Coverage, type WaitObservation } from "../src/transit/prove/coverage.js";
import { loadTestPreset, makeTracksProject, rosterExec } from "./support/transitRun.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

async function preset(stages: Record<string, unknown>[], top: Record<string, unknown> = {}): Promise<Preset> {
  const project = makeTracksProject({ manifests: ["s"], stages, top });
  made.push(project.dir, project.workspaceRoot);
  return loadTestPreset(project.presetFile);
}

let n = 0;
function t(fromStage: string | null, toStage: string | null, outcome: TransitionOutcome, opts: Partial<Transition> = {}): Transition {
  n++;
  return {
    transitionId: `trn_${n}`,
    cardId: "crd_1",
    fromStage,
    fromTrack: null,
    toStage,
    toTrack: null,
    outcome,
    exit: null,
    chosenBy: null,
    reportId: null,
    reportOutcome: null,
    sessionId: null,
    formationId: null,
    scriptId: null,
    resultSummary: null,
    actor: "test",
    at: n,
    ...opts,
  };
}

function r(stage: string, outcome: ReportOutcome, opts: Partial<Report> = {}): Report {
  n++;
  return { reportId: `rpt_${n}`, cardId: "crd_1", stage, sessionId: null, formationId: null, scriptId: null, outcome, summary: null, extra: null, track: null, visit: 1, at: n, ...opts };
}

function ev(kind: string, payload: unknown): BoardEvent {
  n++;
  return { eventId: `evt_${n}`, boardId: "brd_1", cardId: "crd_1", kind, name: null, payload, needsHuman: false, reason: null, at: n, actor: null, actorReason: null };
}

function card(over: Partial<CardRecord> = {}): CardRecord {
  return { canary: "c", kind: "steered", copy: 1, cardId: "crd_1", number: 1, createdStage: "Build", transitions: [], reports: [], events: [], waits: [], workspace: null, ...over };
}

function row<T extends { exercised: boolean }>(rows: readonly T[], pred: (r: T) => boolean): T {
  const found = rows.find(pred);
  assert.ok(found, "no such row");
  return found;
}

function gateRow(c: Coverage, stage: string | null, gate: string) {
  return row(c.gates, (g) => g.stage === stage && g.gate === gate);
}

test("a to_chosen back entry is a loop, exercised only by a routed transition with chosenBy landing on that address", async () => {
  const p = await preset(
    [
      { name: "Plan", executor: rosterExec("s"), advance_on: "executor_success" },
      { name: "Build", executor: rosterExec("s"), advance_on: "executor_success" },
      {
        name: "Review",
        executor: rosterExec("s"),
        produces: ["route"],
        advance_on: "executor_success",
        on_outcome: { rejected: { to_chosen: { by: "route", allowed: ["Plan", "Build"] } } },
      },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
    { deliverable_kinds: [{ name: "route" }] },
  );
  const none = computeCoverage(p, [card()]);
  assert.deepEqual(
    none.loops.map((l) => [l.owner, l.outcome, l.to, l.written, l.direction, l.exercised]),
    [
      ["Review", "rejected", "Plan", "to_chosen", "back", false],
      ["Review", "rejected", "Build", "to_chosen", "back", false],
    ],
  );
  assert.deepEqual(none.exits, []);
  assert.equal(row(none.outcomes, (o) => o.address === "Review" && o.outcome === "rejected").leadsTo, "→ chosen by route: Plan, Build");

  // A routed move to Build without chosenBy, and a manual move, take neither row.
  const unchosen = computeCoverage(p, [
    card({ transitions: [t("Review", "Build", "routed", { reportOutcome: "rejected" }), t("Review", "Plan", "manual")] }),
  ]);
  assert.deepEqual(unchosen.loops.map((l) => l.taken), [0, 0]);

  const chosen = computeCoverage(p, [card({ transitions: [t("Review", "Build", "routed", { reportOutcome: "rejected", chosenBy: "dlv_1", exit: "to" })] })]);
  assert.deepEqual(chosen.loops.map((l) => [l.to, l.taken, l.exercised]), [
    ["Plan", 0, false],
    ["Build", 1, true],
  ]);
  assert.deepEqual(chosen.totals.loops, { exercised: 1, of: 2 });
});

test("a max_rounds cap is reached from card-stalled cap.exit and cap.outcome, a max_visits cap from cap.stage", async () => {
  const p = await preset([
    { name: "Build", executor: rosterExec("s"), advance_on: "executor_success", max_visits: 4 },
    { name: "Review", executor: rosterExec("s"), advance_on: "executor_success", on_outcome: { rejected: { return_to: "Build", max_rounds: 2 } } },
    { name: "Done", executor: null, advance_on: "manual" },
  ]);
  const before = computeCoverage(p, [card({ events: [ev("card-stalled", { reason: "x" })] })]);
  assert.deepEqual(
    before.caps.map((c) => [c.kind, c.owner, c.outcome, c.limit, c.reached, c.exercised]),
    [
      ["max_visits", "Build", null, 4, 0, false],
      ["max_rounds", "Review", "rejected", 2, 0, false],
    ],
  );
  const rounds = computeCoverage(p, [card({ events: [ev("card-stalled", { reason: "x", cap: { exit: "Review", outcome: "rejected", rounds: 2, maxRounds: 2, to: "Build" } })] })]);
  assert.deepEqual(rounds.caps.map((c) => c.reached), [0, 1]);
  const visits = computeCoverage(p, [card({ events: [ev("card-stalled", { reason: "x", cap: { stage: "Build", visits: 4, maxVisits: 4, to: "Build" } })] })]);
  assert.deepEqual(visits.caps.map((c) => c.reached), [1, 0]);
  assert.deepEqual(visits.totals.caps, { exercised: 1, of: 2 });
});

test("a branch track's own on_outcome entry is its own row, and a fan_out track's outcomes lead to the join", async () => {
  const p = await preset([
    { name: "Build", executor: rosterExec("s"), advance_on: "executor_success" },
    {
      name: "Panel",
      mode: "fan_out",
      tracks: [
        { name: "a", executor: rosterExec("s") },
        { name: "b", executor: rosterExec("s") },
      ],
      advance_on: "executor_success",
      on_outcome: { failed: { return_to: "Build", max_rounds: 2 } },
    },
    {
      name: "Gate",
      join: "any",
      mode: "branch",
      default_track: "deep",
      tracks: [
        { name: "deep", executor: rosterExec("s"), on_outcome: { rejected: { return_to: "Build" } } },
        { name: "quick", executor: rosterExec("s") },
      ],
      advance_on: "executor_success",
      on_outcome: { rejected: { return_to: "Panel" } },
    },
    { name: "Done", executor: null, advance_on: "manual" },
  ]);
  const c = computeCoverage(p, [card()]);
  assert.deepEqual(
    c.loops.map((l) => [l.owner, l.outcome, l.to, l.written]),
    [
      ["Panel", "failed", "Build", "return_to"],
      ["Gate", "rejected", "Panel", "return_to"],
      ["Gate.deep", "rejected", "Build", "return_to"],
    ],
  );
  assert.deepEqual(
    c.outcomes.filter((o) => o.address.startsWith("Panel.")).map((o) => o.leadsTo),
    Array(8).fill("join (any)"),
  );
  assert.equal(row(c.outcomes, (o) => o.address === "Gate.deep" && o.outcome === "rejected").leadsTo, "→ Build (return_to, back)");
  assert.equal(row(c.outcomes, (o) => o.address === "Gate.quick" && o.outcome === "rejected").leadsTo, "→ Panel (return_to, back)");
  assert.deepEqual(
    c.stages.map((s) => s.address),
    ["Build", "Panel", "Panel.a", "Panel.b", "Gate", "Gate.deep", "Gate.quick", "Done"],
  );

  // Gate.deep's own exit is taken from the deep track only; Gate's from quick.
  const taken = computeCoverage(p, [
    card({
      transitions: [
        t("Gate", "Build", "routed", { fromTrack: "deep", reportOutcome: "rejected", exit: "return_to" }),
        t("Gate", "Panel", "routed", { fromTrack: "quick", reportOutcome: "rejected", exit: "return_to" }),
        t("Gate", "Panel", "routed", { fromTrack: "quick", reportOutcome: "rejected", exit: "return_to" }),
      ],
      reports: [r("Panel", "success", { track: "a" })],
    }),
  ]);
  assert.deepEqual(taken.loops.map((l) => [l.owner, l.taken]), [
    ["Panel", 0],
    ["Gate", 2],
    ["Gate.deep", 1],
  ]);
  assert.equal(row(taken.stages, (s) => s.address === "Panel.a").exercised, true, "a fan_out track that ran was entered");
  assert.equal(row(taken.stages, (s) => s.address === "Panel.b").exercised, false);
});

test("requires and requires_fields are held only by a waiting observation with their own rule", async () => {
  const p = await preset(
    [
      { name: "Build", executor: rosterExec("s"), advance_on: "executor_success", produces: ["spec"] },
      { name: "Review", executor: rosterExec("s"), advance_on: "executor_success", requires: ["spec"], requires_fields: ["owner"] },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
    { deliverable_kinds: [{ name: "spec" }], card_fields: [{ name: "owner", type: "text" }] },
  );
  const wait = (rule: WaitObservation["rule"], point: WaitObservation["point"]): WaitObservation =>
    point === "dispatch" ? { rule, point, address: "Review", to: null } : { rule, point, address: "Build", to: "Review" };
  const entered = t("Build", "Review", "advanced");
  const passed = computeCoverage(p, [card({ transitions: [entered], waits: [wait("capacity", "dispatch"), wait("dependencies", "enter")] })]);
  assert.deepEqual([gateRow(passed, "Review", "requires spec").held, gateRow(passed, "Review", "requires spec").passed], [0, 1]);
  assert.equal(gateRow(passed, "Review", "requires spec").exercised, false, "a gate that only passed is not exercised");
  assert.equal(gateRow(passed, "Review", "requires_fields owner").exercised, false);

  const requires = computeCoverage(p, [card({ waits: [wait("requires", "enter")] })]);
  assert.equal(gateRow(requires, "Review", "requires spec").held, 1);
  assert.equal(gateRow(requires, "Review", "requires_fields owner").held, 0);

  const fields = computeCoverage(p, [card({ waits: [wait("requires-fields", "dispatch"), wait("requires-fields", "dispatch")] })]);
  assert.equal(gateRow(fields, "Review", "requires spec").held, 0);
  assert.equal(gateRow(fields, "Review", "requires_fields owner").held, 1, "held counts cards, not observations");
  assert.equal(gateRow(fields, "Review", "requires_fields owner").exercised, true);
});

test("post_conditions are held by a report whose extra.postConditions.failures is not empty", async () => {
  const p = await preset(
    [
      { name: "Build", executor: rosterExec("s"), advance_on: "executor_success", produces: ["spec"], post_conditions: [{ deliverable_kind: "spec", non_empty: true }] },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
    { deliverable_kinds: [{ name: "spec" }] },
  );
  const c = computeCoverage(p, [
    card({
      reports: [
        r("Build", "success", { extra: { source: "report", postConditions: { failures: [] } } }),
        r("Build", "failed", { extra: { source: "report", postConditions: null } }),
      ],
    }),
  ]);
  assert.deepEqual([gateRow(c, "Build", "post_conditions").held, gateRow(c, "Build", "post_conditions").passed, gateRow(c, "Build", "post_conditions").exercised], [0, 1, false]);
  const held = computeCoverage(p, [card({ reports: [r("Build", "failed", { extra: { source: "report", postConditions: { failures: ["spec: empty"] } } })] })]);
  assert.deepEqual([gateRow(held, "Build", "post_conditions").held, gateRow(held, "Build", "post_conditions").exercised], [1, true]);
});

test("external_confirmation is held by card-awaiting, and passed by an advance carrying confirmedBy", async () => {
  const p = await preset([
    { name: "Build", executor: rosterExec("s"), advance_on: "external_confirmation", confirmed_by: "pr-merged" },
    { name: "Done", executor: null, advance_on: "manual" },
  ]);
  const quiet = computeCoverage(p, [card({ events: [ev("card-advanced", { from: "Build", to: "Done" })] })]);
  assert.deepEqual([gateRow(quiet, "Build", "external_confirmation pr-merged").held, gateRow(quiet, "Build", "external_confirmation pr-merged").passed], [0, 0]);
  const c = computeCoverage(p, [
    card({
      events: [
        ev("card-awaiting", { confirmedBy: "pr-merged", confirmationTimeoutSecs: null, track: "Build", fence: 1 }),
        ev("card-advanced", { from: "Build", to: "Done", confirmedBy: "pr-merged", confirmationEventId: "evt_x" }),
      ],
    }),
  ]);
  const g = gateRow(c, "Build", "external_confirmation pr-merged");
  assert.deepEqual([g.held, g.passed, g.exercised], [1, 1, true]);
  assert.equal(row(c.outcomes, (o) => o.address === "Build" && o.outcome === "success").leadsTo, "await pr-merged");
});

test("every manual stage but the last is a gate; the last stage never is", async () => {
  const p = await preset([
    { name: "Inbox", executor: null, advance_on: "manual" },
    { name: "Build", executor: rosterExec("s"), advance_on: "manual" },
    { name: "Done", executor: null, advance_on: "manual" },
  ]);
  const c = computeCoverage(p, [
    card({
      createdStage: "Inbox",
      transitions: [t("Inbox", "Build", "manual"), t("Build", "Done", "manual")],
      events: [ev("card-held", { stage: "Build" })],
    }),
  ]);
  assert.deepEqual(
    c.gates.map((g) => [g.stage, g.gate, g.held, g.passed, g.exercised]),
    [
      ["Inbox", "manual", 1, 1, true],
      ["Build", "manual", 1, 1, true],
    ],
  );
  assert.equal(row(c.outcomes, (o) => o.address === "Build" && o.outcome === "success").leadsTo, "hold for a person");
  assert.deepEqual(c.totals.stages, { exercised: 3, of: 3 });
});
