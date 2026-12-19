// The eight admission rules (spec §7C) against facts held in memory: each rule
// alone refuses with its own reason, every pair reports the earlier rule, and
// all of them together report requires.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stringify } from "yaml";

import {
  ADMISSION_RULES,
  admit,
  checkRule,
  dependentsOf,
  formatWait,
  holdingOf,
  isFinished,
  isTerminalStage,
  moveInFacts,
  providerKey,
  skipRuleHolds,
  withHolding,
  type AdmissionDecision,
  type AdmissionFacts,
  type AdmissionPoint,
  type AdmissionRequest,
  type AdmissionRule,
  type CardHolding,
  type WorkspaceCount,
} from "../src/transit/admission/index.js";
import type { Card, Lease } from "../src/transit/board/index.js";
import { loadPresetText, type Preset, type Stage } from "../src/transit/preset/index.js";
import { AGENT_MANIFEST, TEMPLATE } from "./support/transitRun.js";

// ── The preset: Backlog (none) → Build → Check → Review → Done (none) ──────
// Build produces a specification and Check a check-record; nothing requires
// either, nor a field, unless a test's knobs say so.

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-admission-rules-")));
fs.mkdirSync(path.join(DIR, "capsule"));
fs.writeFileSync(path.join(DIR, "capsule", "murmur.yaml"), AGENT_MANIFEST);
fs.writeFileSync(path.join(DIR, "brief.md"), TEMPLATE);
const ROOT = path.join(DIR, "workspaces");

interface PresetKnobs {
  /** Stage fields by stage name, in YAML form. */
  stages?: Record<string, Record<string, unknown>>;
  maxConcurrentCapsules?: number;
  /** The board provider's budget. */
  boardBudget?: number;
  /** The preset's `touch_lock:` block, as written. */
  touchLock?: Record<string, unknown>;
}

async function preset(knobs: PresetKnobs = {}): Promise<Preset> {
  const working = (name: string) => ({
    name,
    executor: { type: "roster", roster: { manifest: "capsule/murmur.yaml" }, template: "brief.md", stage_intent: name },
    advance_on: "executor_success",
  });
  const idle = (name: string) => ({ name, executor: null, advance_on: "manual" });
  const produces: Record<string, string[]> = { Build: ["specification"], Check: ["check-record"] };
  const stages = [idle("Backlog"), working("Build"), working("Check"), working("Review"), idle("Done")].map((s) => ({
    ...s,
    ...(produces[s.name] ? { produces: produces[s.name] } : {}),
    ...(knobs.stages?.[s.name] ?? {}),
  }));
  const doc: Record<string, unknown> = {
    version: 2,
    name: "Admission rules",
    mode: "transit",
    deliverable_kinds: [{ name: "specification" }, { name: "check-record" }],
    card_fields: [
      { name: "commit_type", type: "text" },
      { name: "source_doc", type: "text" },
    ],
    workspace_provider: { type: "tmpdir", ...(knobs.boardBudget === undefined ? {} : { budget: knobs.boardBudget }), config: { root: ROOT } },
    stages,
  };
  if (knobs.maxConcurrentCapsules !== undefined) doc.max_concurrent_capsules = knobs.maxConcurrentCapsules;
  if (knobs.touchLock !== undefined) doc.touch_lock = knobs.touchLock;
  const file = path.join(DIR, "preset.yaml");
  return (await loadPresetText(stringify(doc), { file, baseDir: DIR })).preset;
}

function stage(p: Preset, name: string): Stage {
  const found = p.stages.find((s) => s.name === name);
  assert.ok(found, `no stage ${name}`);
  return found;
}

// ── Cards and leases in memory ──────────────────────────────────────────

function card(number: number, title: string, stageName: string, overrides: Partial<Card> = {}): Card {
  return {
    cardId: `crd_${number}`,
    boardId: "brd_test",
    number,
    title,
    stage: stageName,
    status: "idle",
    position: number,
    epic: null,
    legacyId: null,
    archivedAt: null,
    createdAt: 0,
    updatedAt: 0,
    dependsOn: [],
    touches: [],
    running: false,
    ...overrides,
  };
}

function lease(cardId: string, track: string, capsules = 1): Lease {
  return { cardId, track, daemonId: "dmn_x", fence: 1, acquiredAt: 0, expiresAt: 1e15, sessionId: null, formationId: null, scriptId: null, capsules, seized: false, memoryExpectedBytes: null, coresExpectedMilli: null, memoryCurrentBytes: null };
}

function facts(p: Preset, cards: Card[], extra: Partial<AdmissionFacts> = {}): AdmissionFacts {
  return { preset: p, cards, live: [], machine: null, workspaces: new Map(), holdings: new Map(), host: null, ...extra };
}

/** The decision, after checking that it is the first non-null `checkRule` in order. */
function decide(req: AdmissionRequest, f: AdmissionFacts): AdmissionDecision {
  const decision = admit(req, f);
  let first: AdmissionDecision = { admitted: true };
  for (const rule of ADMISSION_RULES) {
    const wait = checkRule(rule, req, f);
    if (wait !== null) {
      first = { admitted: false, wait };
      break;
    }
  }
  assert.deepEqual(decision, first, "admit is the first refusal in ADMISSION_RULES order");
  return decision;
}

function refusedBy(decision: AdmissionDecision): AdmissionRule | null {
  return decision.admitted ? null : decision.wait.rule;
}

function line(decision: AdmissionDecision): string {
  assert.equal(decision.admitted, false, "expected a refusal");
  return formatWait((decision as { wait: Parameters<typeof formatWait>[0] }).wait);
}

// ── The table: card C in Check, and one knob per rule ───────────────────

type Knob = AdmissionRule;

const SINGLE_LINES: Record<Knob, string> = {
  requires: 'requires: Check requires a deliverable kind the card does not hold: "specification"; released when a run of Build attaches one',
  "requires-fields": 'requires-fields: Check requires a field that is empty on the card: "commit_type"; released when it is set on the card',
  dependencies: 'dependencies: 1 of 1 dependencies has not cleared Check; held by #1 "Dep" (Build); released when each has moved past Check',
  "epic-slots":
    'epic-slots: epic "E" has 1 of 1 slots taken in Check or a later stage; held by #2 "Epic mate" (Review); released when one of them reaches a terminal stage or is archived',
  "touch-lock":
    'touch-lock: the card\'s paths overlap 1 card holding the touch lock (Check to Done): "src/a.rs"; held by #6 "Lock holder" (Review); released when each reaches Done or a terminal stage, is archived, or moves back before Check',
  "stage-slots": 'stage-slots: Check holds 1 of 1 cards (stage_slots); held by #3 "Resident" (Check); released when a card leaves Check',
  "workspace-budget":
    'workspace-budget: the tmpdir workspace provider holds 1 of 1 workspaces (budget); held by #4 "Holder" (Build); released when one of those workspaces is torn down',
  capacity: 'capacity: Check is running 1 of 1 cards (concurrency); held by #5 "Runner" (Check); released when a run in Check ends',
};

/**
 * C at `dispatch` sits idle in Check; at `enter` it has finished Build and is
 * `complete` there. Check always requires a specification and commit_type; C
 * holds both unless the `requires` or `requires-fields` knob is on.
 */
async function scenario(knobs: Knob[], point: AdmissionPoint): Promise<{ req: AdmissionRequest; facts: AdmissionFacts }> {
  const check: Record<string, unknown> = { requires: ["specification"], requires_fields: ["commit_type"] };
  if (knobs.includes("epic-slots")) check.epic_slots = 1;
  if (knobs.includes("stage-slots")) check.stage_slots = 1;
  if (knobs.includes("workspace-budget")) check.workspace_provider = { type: "tmpdir", budget: 1, config: { root: ROOT } };
  if (knobs.includes("capacity")) check.concurrency = 1;
  const p = await preset({ stages: { Check: check }, ...(knobs.includes("touch-lock") ? { touchLock: { from: "Check", until: "Done" } } : {}) });

  const c = card(10, "Card C", point === "dispatch" ? "Check" : "Build", {
    status: point === "dispatch" ? "idle" : "complete",
    epic: knobs.includes("epic-slots") ? "E" : null,
    touches: knobs.includes("touch-lock") ? ["src/a.rs"] : [],
  });
  const cards: Card[] = [c];
  const live: Lease[] = [];
  const workspaces = new Map<string, WorkspaceCount>();
  if (knobs.includes("dependencies")) {
    cards.push(card(1, "Dep", "Build"));
    c.dependsOn = ["crd_1"];
  }
  if (knobs.includes("epic-slots")) cards.push(card(2, "Epic mate", "Review", { epic: "E" }));
  if (knobs.includes("touch-lock")) cards.push(card(6, "Lock holder", "Review", { touches: ["src/a.rs"] }));
  if (knobs.includes("stage-slots")) cards.push(card(3, "Resident", "Check", { position: 0 }));
  if (knobs.includes("workspace-budget")) {
    cards.push(card(4, "Holder", "Build"));
    workspaces.set(providerKey(stage(p, "Check").effectiveWorkspaceProvider), { holders: new Set(["crd_4"]) });
  }
  if (knobs.includes("capacity")) {
    cards.push(card(5, "Runner", "Check", { position: 0, running: true }));
    live.push(lease("crd_5", "Check"));
  }
  const holding = holdingOf(knobs.includes("requires") ? [] : [{ kind: "specification", name: "specification.md", uri: "specification.md", producedBy: "Build", supersededAt: null }], [
    { name: "commit_type", type: "text", value: knobs.includes("requires-fields") ? null : "feat" },
  ]);
  return {
    req: { card: c, destination: stage(p, "Check"), point, capsules: point === "dispatch" ? 1 : 0 },
    facts: facts(p, cards, { live, workspaces, holdings: new Map([[c.cardId, holding]]) }),
  };
}

const KNOBS: Knob[] = [...ADMISSION_RULES];

/** The points at which every rule in `knobs` applies. */
function pointsFor(knobs: Knob[]): AdmissionPoint[] {
  const slots = knobs.includes("stage-slots");
  const cap = knobs.includes("capacity");
  if (slots && cap) return [];
  if (slots) return ["enter"];
  if (cap) return ["dispatch"];
  return ["dispatch", "enter"];
}

test("the base fixture is admitted at both points", async () => {
  for (const point of ["dispatch", "enter"] as const) {
    const { req, facts: f } = await scenario([], point);
    assert.deepEqual(decide(req, f), { admitted: true });
  }
});

for (const knob of KNOBS) {
  test(`alone: ${knob} refuses with its own reason`, async () => {
    for (const point of pointsFor([knob])) {
      const { req, facts: f } = await scenario([knob], point);
      const decision = decide(req, f);
      assert.equal(refusedBy(decision), knob, `at ${point}`);
      assert.equal(line(decision), SINGLE_LINES[knob], `at ${point}`);
    }
  });
}

for (let i = 0; i < KNOBS.length; i++) {
  for (let j = i + 1; j < KNOBS.length; j++) {
    const pair = [KNOBS[i], KNOBS[j]];
    const points = pointsFor(pair);
    if (points.length === 0) continue; // stage slots apply only at enter, capacity only at dispatch
    test(`pair: ${pair.join(" + ")} reports ${KNOBS[i]}`, async () => {
      for (const point of points) {
        const { req, facts: f } = await scenario(pair, point);
        const decision = decide(req, f);
        assert.equal(refusedBy(decision), KNOBS[i], `at ${point}`);
        assert.equal(line(decision), SINGLE_LINES[KNOBS[i]], `at ${point}`);
      }
    });
  }
}

test("all rules at once report requires, at both points", async () => {
  for (const point of ["dispatch", "enter"] as const) {
    const { req, facts: f } = await scenario(KNOBS, point);
    const decision = decide(req, f);
    assert.equal(refusedBy(decision), "requires", `at ${point}`);
    assert.equal(line(decision), SINGLE_LINES.requires);
  }
});

test("ADMISSION_RULES is the eight rules in order", () => {
  assert.deepEqual(
    [...ADMISSION_RULES],
    ["requires", "requires-fields", "dependencies", "epic-slots", "touch-lock", "stage-slots", "workspace-budget", "capacity"],
  );
});

// ── Requires and required fields ────────────────────────────────────────

/** C at `point` for Check (or `dest`), holding `holding`; the preset's stages take `stages`. */
async function needsCase(
  stages: PresetKnobs["stages"],
  holding: CardHolding | undefined,
  point: AdmissionPoint = "enter",
  dest = "Check",
): Promise<{ req: AdmissionRequest; facts: AdmissionFacts }> {
  const p = await preset({ stages });
  const before = p.stages[stage(p, dest).index - 1].name;
  const c = card(10, "Card C", point === "dispatch" ? dest : before, { status: point === "dispatch" ? "idle" : "complete" });
  const holdings = new Map<string, CardHolding>(holding === undefined ? [] : [[c.cardId, holding]]);
  return { req: { card: c, destination: stage(p, dest), point, capsules: point === "dispatch" ? 1 : 0 }, facts: facts(p, [c], { holdings }) };
}

const NEEDS_BOTH = { Check: { requires: ["specification"], requires_fields: ["commit_type"] } };

test("requires: each rule admits once the kind and the field are held, at both points", async () => {
  for (const point of ["dispatch", "enter"] as const) {
    const held = holdingOf([{ kind: "specification", name: "specification.md", uri: "specification.md", producedBy: "Build", supersededAt: null }], [{ name: "commit_type", type: "text", value: "feat" }]);
    const { req, facts: f } = await needsCase(NEEDS_BOTH, held, point);
    assert.deepEqual(decide(req, f), { admitted: true }, `at ${point}`);
    assert.equal(checkRule("requires", req, f), null);
    assert.equal(checkRule("requires-fields", req, f), null);
  }
});

test("requires: two missing kinds name every earlier stage that produces one", async () => {
  const stages = { Review: { requires: ["specification", "check-record"] } };
  const { req, facts: f } = await needsCase(stages, holdingOf([], []), "enter", "Review");
  assert.equal(
    line(decide(req, f)),
    'requires: Review requires 2 deliverable kinds the card does not hold: "specification", "check-record"; released when a run of Build or Check attaches one of each',
  );
});

test("requires: of two kinds, only the missing one is named", async () => {
  const stages = { Review: { requires: ["specification", "check-record"] } };
  const { req, facts: f } = await needsCase(stages, holdingOf([{ kind: "specification", name: "specification.md", uri: "specification.md", producedBy: "Build", supersededAt: null }], []), "enter", "Review");
  assert.equal(
    line(decide(req, f)),
    'requires: Review requires a deliverable kind the card does not hold: "check-record"; released when a run of Check attaches one',
  );
});

test("requires: a superseded deliverable does not count as held", async () => {
  const stages = { Review: { requires: ["specification", "check-record"] } };
  const holding = holdingOf(
    [
      { kind: "specification", name: "specification.md", uri: "specification.md", producedBy: "Build", supersededAt: null },
      { kind: "check-record", name: "check-record.md", uri: "check-record.md", producedBy: "Build", supersededAt: 1_700_000_000_000 },
    ],
    [],
  );
  assert.deepEqual([...holding.kinds], ["specification"]);
  const { req, facts: f } = await needsCase(stages, holding, "enter", "Review");
  assert.equal(
    line(decide(req, f)),
    'requires: Review requires a deliverable kind the card does not hold: "check-record"; released when a run of Check attaches one',
  );
});

test("requires: with no earlier producer in the facts, the release names the card", async () => {
  const { req, facts: f } = await needsCase({ Check: { requires: ["specification"] } }, holdingOf([], []));
  const noProducer = { ...req, destination: { ...req.destination, index: 0 } };
  assert.equal(
    line(decide(noProducer, f)),
    'requires: Check requires a deliverable kind the card does not hold: "specification"; released when the card holds one',
  );
});

test("requires-fields: null, blank and a missing row each count as empty", async () => {
  const stages = { Check: { requires_fields: ["commit_type", "source_doc"] } };
  const empties: { name: string; type: "text"; value: string | null }[][] = [
    [{ name: "commit_type", type: "text", value: null }, { name: "source_doc", type: "text", value: "  " }],
    [{ name: "source_doc", type: "text", value: "\t" }],
    [],
  ];
  for (const fields of empties) {
    const { req, facts: f } = await needsCase(stages, holdingOf([], fields));
    assert.equal(
      line(decide(req, f)),
      'requires-fields: Check requires 2 fields that are empty on the card: "commit_type", "source_doc"; released when each is set on the card',
      JSON.stringify(fields),
    );
  }
  const one = await needsCase(stages, holdingOf([], [{ name: "source_doc", type: "text", value: " docs/a.md " }]));
  assert.equal(
    line(decide(one.req, one.facts)),
    'requires-fields: Check requires a field that is empty on the card: "commit_type"; released when it is set on the card',
  );
});

test("requires: a holding the facts lack refuses on each rule", async () => {
  const kinds = await needsCase({ Check: { requires: ["specification"] } }, undefined);
  assert.equal(
    line(decide(kinds.req, kinds.facts)),
    "requires: Check requires deliverable kinds \"specification\", and the card's deliverables were not read; released when they can be read",
  );
  const fields = await needsCase({ Check: { requires_fields: ["commit_type"] } }, undefined);
  assert.equal(
    line(decide(fields.req, fields.facts)),
    "requires-fields: Check requires fields \"commit_type\", and the card's fields were not read; released when they can be read",
  );
  // A stage with neither key never reads the holding.
  const neither = await needsCase({}, undefined);
  assert.deepEqual(decide(neither.req, neither.facts), { admitted: true });
});

test("requires: a person's move is not exempt from either rule", async () => {
  const kinds = await needsCase(NEEDS_BOTH, holdingOf([], [{ name: "commit_type", type: "text", value: "feat" }]));
  assert.equal(refusedBy(decide({ ...kinds.req, manual: true }, kinds.facts)), "requires");
  const fields = await needsCase(NEEDS_BOTH, holdingOf([{ kind: "specification", name: "specification.md", uri: "specification.md", producedBy: "Build", supersededAt: null }], []));
  assert.equal(refusedBy(decide({ ...fields.req, manual: true }, fields.facts)), "requires-fields");
});

test("withHolding replaces one card's holding and leaves the facts it copies alone", async () => {
  const { req, facts: f } = await needsCase(NEEDS_BOTH, holdingOf([], []));
  const held = withHolding(f, req.card.cardId, holdingOf([{ kind: "specification", name: "specification.md", uri: "specification.md", producedBy: "Build", supersededAt: null }], [{ name: "commit_type", type: "text", value: "x" }]));
  assert.deepEqual(decide(req, held), { admitted: true });
  assert.equal(refusedBy(decide(req, f)), "requires");
});

// ── Capacity's own order: stage, then project, then machine ─────────────

test("capacity: stage concurrency is reported before the project ceiling", async () => {
  const p = await preset({ stages: { Check: { concurrency: 1 } }, maxConcurrentCapsules: 1 });
  const c = card(10, "Card C", "Check");
  const f = facts(p, [c, card(5, "Runner", "Check", { running: true })], { live: [lease("crd_5", "Check")] });
  const decision = decide({ card: c, destination: stage(p, "Check"), point: "dispatch", capsules: 1 }, f);
  assert.equal(!decision.admitted && decision.wait.ceiling, "stage");
});

test("capacity: the project ceiling is reported before the machine's", async () => {
  const p = await preset({ maxConcurrentCapsules: 1 });
  const c = card(10, "Card C", "Check");
  const f = facts(p, [c, card(5, "Runner", "Build", { running: true })], {
    live: [lease("crd_5", "Build")],
    machine: { inUse: 1, max: 1, boards: 1 },
  });
  const decision = decide({ card: c, destination: stage(p, "Check"), point: "dispatch", capsules: 1 }, f);
  assert.equal(!decision.admitted && decision.wait.ceiling, "project");
  assert.equal(
    line(decision),
    'capacity: the project has 1 of 1 capsules in use (max_concurrent_capsules) and this run needs 1; held by #5 "Runner" (Build); released when runs on this board end',
  );
});

test("capacity: the machine ceiling, full, counted across boards", async () => {
  const p = await preset();
  const c = card(10, "Card C", "Check");
  const req: AdmissionRequest = { card: c, destination: stage(p, "Check"), point: "dispatch", capsules: 1 };
  const one = decide(req, facts(p, [c], { machine: { inUse: 1, max: 1, boards: 1 } }));
  assert.equal(!one.admitted && one.wait.ceiling, "machine");
  assert.deepEqual(!one.admitted && one.wait.heldBy, [], "the runs in the way may be on other boards");
  assert.equal(line(one), "capacity: machine capacity: --max-capsules 1 in use across 1 board; released when a run on this machine ends");
  assert.equal(
    line(decide(req, facts(p, [c], { machine: { inUse: 3, max: 2, boards: 2 } }))),
    "capacity: machine capacity: --max-capsules 2 in use across 2 boards; released when a run on this machine ends",
  );
});

test("capacity: the machine ceiling, partly full", async () => {
  const p = await preset();
  const c = card(10, "Card C", "Check");
  const req: AdmissionRequest = { card: c, destination: stage(p, "Check"), point: "dispatch", capsules: 2 };
  assert.equal(
    line(decide(req, facts(p, [c], { machine: { inUse: 2, max: 3, boards: 2 } }))),
    "capacity: machine capacity: 2 of --max-capsules 3 in use across 2 boards and this run needs 2; released when a run on this machine ends",
  );
  assert.ok(decide(req, facts(p, [c], { machine: { inUse: 1, max: 3, boards: 1 } })).admitted);
});

test("capacity: a reservation above a ceiling can only be released by raising it", async () => {
  const p = await preset({ maxConcurrentCapsules: 2 });
  const c = card(10, "Card C", "Check");
  const req: AdmissionRequest = { card: c, destination: stage(p, "Check"), point: "dispatch", capsules: 3 };
  assert.equal(
    line(decide(req, facts(p, [c]))),
    "capacity: this run needs 3 capsules, more than max_concurrent_capsules 2; released only if max_concurrent_capsules is raised to 3 or more",
  );
  const unbounded = await preset();
  assert.equal(
    line(decide({ ...req, destination: stage(unbounded, "Check") }, facts(unbounded, [c], { machine: { inUse: 0, max: 2, boards: 0 } }))),
    "capacity: this run needs 3 capsules, more than --max-capsules 2; released only if --max-capsules is raised to 3 or more",
  );
});

test("capacity: the card's own lease on another track does not count against its stage", async () => {
  const p = await preset({ stages: { Check: { concurrency: 1 } } });
  const c = card(10, "Card C", "Check");
  const f = facts(p, [c], { live: [lease("crd_10", "Check.a")] });
  assert.deepEqual(decide({ card: c, destination: stage(p, "Check"), point: "dispatch", capsules: 1 }, f), { admitted: true });
  // Another card's track lease on the stage does count, once per card.
  const other = facts(p, [c, card(5, "Runner", "Check")], { live: [lease("crd_5", "Check.a"), lease("crd_5", "Check.b")] });
  assert.equal(
    line(decide({ card: c, destination: stage(p, "Check"), point: "dispatch", capsules: 1 }, other)),
    SINGLE_LINES.capacity,
  );
});

// ── Points and manual moves ─────────────────────────────────────────────

test("points: capacity does not apply at enter, nor stage slots at dispatch", async () => {
  const cap = await scenario(["capacity"], "enter");
  assert.deepEqual(decide(cap.req, cap.facts), { admitted: true });
  const slots = await scenario(["stage-slots"], "dispatch");
  assert.deepEqual(decide(slots.req, slots.facts), { admitted: true });
});

test("manual: a person's move overrides stage slots, and nothing else", async () => {
  const slots = await scenario(["stage-slots"], "enter");
  assert.deepEqual(decide({ ...slots.req, manual: true }, slots.facts), { admitted: true });
  const deps = await scenario(["dependencies"], "enter");
  assert.equal(refusedBy(decide({ ...deps.req, manual: true }, deps.facts)), "dependencies");
});

// ── Dependencies ────────────────────────────────────────────────────────

async function depCase(dep: Partial<Card> & { stage: string }, knobs: PresetKnobs = {}): Promise<AdmissionDecision> {
  const p = await preset(knobs);
  const d = card(1, "Dep", dep.stage, dep);
  const c = card(10, "Card C", "Check", { dependsOn: ["crd_1"] });
  return decide({ card: c, destination: stage(p, "Check"), point: "dispatch", capsules: 1 }, facts(p, [c, d]));
}

test("dependencies: a dependency in the same stage holds the card, whatever its status", async () => {
  for (const status of ["idle", "complete", "awaiting", "stalled"] as const) {
    assert.equal(refusedBy(await depCase({ stage: "Check", status })), "dependencies", status);
  }
});

test("dependencies: a dependency at a later stage has cleared this one", async () => {
  assert.deepEqual(await depCase({ stage: "Review" }), { admitted: true });
});

test("dependencies: deps_must_reach_terminal wants a terminal stage", async () => {
  const knobs = { stages: { Check: { deps_must_reach_terminal: true } } };
  assert.equal(
    line(await depCase({ stage: "Review" }, knobs)),
    'dependencies: 1 of 1 dependencies has not reached a terminal stage (deps_must_reach_terminal); held by #1 "Dep" (Review); released when each reaches a terminal stage or is archived',
  );
  assert.deepEqual(await depCase({ stage: "Done" }, knobs), { admitted: true });
  assert.deepEqual(await depCase({ stage: "Build", archivedAt: 5 }, knobs), { admitted: true });
});

test("S1: a waiting stage (deps_must_reach_terminal) admits at enter and holds at dispatch until every dependency is finished", async () => {
  const knobs = { stages: { Check: { deps_must_reach_terminal: true } } };
  const p = await preset(knobs);
  const check = stage(p, "Check");
  const dep = card(1, "Dep", "Review");
  const entering = card(10, "Card C", "Build", { status: "complete", dependsOn: ["crd_1"] });
  for (const manual of [false, true]) {
    assert.deepEqual(decide({ card: entering, destination: check, point: "enter", capsules: 0, manual }, facts(p, [entering, dep])), { admitted: true }, `manual ${manual}`);
  }
  // Resident in Check, idle: dispatch holds it with the terminal wording.
  const resident = { ...entering, stage: "Check", status: "idle" as const };
  assert.equal(
    line(decide({ card: resident, destination: check, point: "dispatch", capsules: 1 }, facts(p, [resident, dep]))),
    'dependencies: 1 of 1 dependencies has not reached a terminal stage (deps_must_reach_terminal); held by #1 "Dep" (Review); released when each reaches a terminal stage or is archived',
  );
  assert.deepEqual(decide({ card: resident, destination: check, point: "dispatch", capsules: 1 }, facts(p, [resident, { ...dep, stage: "Done" }])), { admitted: true });
  assert.deepEqual(decide({ card: resident, destination: check, point: "dispatch", capsules: 1 }, facts(p, [resident, { ...dep, archivedAt: 5 }])), { admitted: true });
  // Without the flag, enter still refuses on dependencies, for a person's move too.
  const plain = await preset();
  const dependOnBuild = card(1, "Dep", "Build");
  for (const manual of [false, true]) {
    assert.equal(
      refusedBy(decide({ card: entering, destination: stage(plain, "Check"), point: "enter", capsules: 0, manual }, facts(plain, [entering, dependOnBuild]))),
      "dependencies",
      `manual ${manual}`,
    );
  }
});

test("dependencies: terminal Done, archived, and a stage the preset does not have", async () => {
  assert.deepEqual(await depCase({ stage: "Done" }), { admitted: true });
  assert.deepEqual(await depCase({ stage: "Build", archivedAt: 5 }), { admitted: true });
  assert.equal(refusedBy(await depCase({ stage: "Gone" })), "dependencies");
  assert.deepEqual(await depCase({ stage: "Gone", archivedAt: 5 }), { admitted: true });
});

test("dependencies: counts agree in number and name every unfinished one by number", async () => {
  const p = await preset();
  const c = card(10, "Card C", "Check", { dependsOn: ["crd_3", "crd_1", "crd_2"] });
  const f = facts(p, [c, card(3, "Three", "Build"), card(1, "One", "Check"), card(2, "Two", "Done")]);
  assert.equal(
    line(decide({ card: c, destination: stage(p, "Check"), point: "dispatch", capsules: 1 }, f)),
    'dependencies: 2 of 3 dependencies have not cleared Check; held by #1 "One" (Check), #3 "Three" (Build); released when each has moved past Check',
  );
});

// ── Epic slots ──────────────────────────────────────────────────────────

test("epic slots: of two idle residents only the one first in order is admitted", async () => {
  const p = await preset({ stages: { Check: { epic_slots: 1 } } });
  const first = card(10, "First", "Check", { epic: "E", position: 1 });
  const second = card(11, "Second", "Check", { epic: "E", position: 2 });
  const f = facts(p, [first, second]);
  const check = stage(p, "Check");
  assert.deepEqual(decide({ card: first, destination: check, point: "dispatch", capsules: 1 }, f), { admitted: true });
  assert.equal(
    line(decide({ card: second, destination: check, point: "dispatch", capsules: 1 }, f)),
    'epic-slots: epic "E" has 1 of 1 slots taken in Check or a later stage; held by #10 "First" (Check); released when one of them reaches a terminal stage or is archived',
  );
  // A card later in order that is already running, or no longer idle, is ahead.
  const running = facts(p, [first, second], { live: [lease("crd_11", "Check")] });
  assert.equal(refusedBy(decide({ card: first, destination: check, point: "dispatch", capsules: 1 }, running)), "epic-slots");
  const settled = facts(p, [first, { ...second, status: "complete" }]);
  assert.equal(refusedBy(decide({ card: first, destination: check, point: "dispatch", capsules: 1 }, settled)), "epic-slots");
  // At enter, everyone already in the stage is ahead.
  const entering = card(12, "Third", "Build", { epic: "E", status: "complete" });
  assert.equal(refusedBy(decide({ card: entering, destination: check, point: "enter", capsules: 0 }, facts(p, [entering, second]))), "epic-slots");
});

test("epic slots: whoever is furthest along never waits on an earlier card", async () => {
  const p = await preset({ stages: { Check: { epic_slots: 1 }, Review: { epic_slots: 1 } } });
  const ahead = card(10, "Ahead", "Review", { epic: "E" });
  const behind = card(11, "Behind", "Check", { epic: "E" });
  const f = facts(p, [ahead, behind]);
  assert.deepEqual(decide({ card: ahead, destination: stage(p, "Review"), point: "dispatch", capsules: 1 }, f), { admitted: true });
  assert.equal(refusedBy(decide({ card: behind, destination: stage(p, "Check"), point: "dispatch", capsules: 1 }, f)), "epic-slots");
});

test("epic slots: finished cards do not count, and a card with no epic passes", async () => {
  const p = await preset({ stages: { Check: { epic_slots: 1 } } });
  const c = card(10, "Card C", "Check", { epic: "E" });
  const req: AdmissionRequest = { card: c, destination: stage(p, "Check"), point: "dispatch", capsules: 1 };
  assert.deepEqual(decide(req, facts(p, [c, card(2, "Done", "Done", { epic: "E" })])), { admitted: true });
  assert.deepEqual(decide(req, facts(p, [c, card(2, "Archived", "Review", { epic: "E", archivedAt: 1 })])), { admitted: true });
  assert.deepEqual(decide(req, facts(p, [c, card(2, "Other epic", "Review", { epic: "F" })])), { admitted: true });
  const noEpic = card(10, "Card C", "Check");
  assert.deepEqual(decide({ ...req, card: noEpic }, facts(p, [noEpic, card(2, "Mate", "Review", { epic: "E" })])), { admitted: true });
});

test("S6: dependentsOf is every direct and transitive dependent, cycle-safe, without the card itself", () => {
  const a = card(1, "A", "Build");
  const b = card(2, "B", "Build", { dependsOn: ["crd_1"] });
  const c = card(3, "C", "Build", { dependsOn: ["crd_2"] });
  const unrelated = card(4, "U", "Build");
  assert.deepEqual([...dependentsOf([a, b, c, unrelated], "crd_1")].sort(), ["crd_2", "crd_3"]);
  assert.deepEqual([...dependentsOf([a, b, c, unrelated], "crd_3")], []);
  // A cycle through the card itself: 1 → 3 → 2 → 1.
  const looped = [{ ...a, dependsOn: ["crd_3"] }, b, c, unrelated];
  assert.deepEqual([...dependentsOf(looped, "crd_1")].sort(), ["crd_2", "crd_3"]);
  assert.deepEqual([...dependentsOf(looped, "crd_2")].sort(), ["crd_1", "crd_3"]);
});

test("S6: a dependent, direct or through a chain of two, never holds an epic or stage slot against its dependency", async () => {
  const p = await preset({ stages: { Check: { epic_slots: 1, stage_slots: 1 } } });
  const check = stage(p, "Check");
  // B (#10) is the dependency; it enters Check, or sits idle there behind a dependent.
  const enteringB = card(10, "B", "Build", { epic: "E", status: "complete" });
  const residentB = card(10, "B", "Check", { epic: "E", position: 5 });
  const direct = card(1, "Direct", "Check", { epic: "E", position: 1, dependsOn: ["crd_10"] });
  const middle = card(2, "Middle", "Build", { epic: "F", dependsOn: ["crd_10"] });
  const chained = card(3, "Chained", "Check", { epic: "E", position: 1, dependsOn: ["crd_2"] });
  for (const holder of [direct, chained]) {
    const extra = holder === chained ? [middle] : [];
    assert.deepEqual(decide({ card: enteringB, destination: check, point: "enter", capsules: 0 }, facts(p, [enteringB, holder, ...extra])), { admitted: true }, holder.title);
    assert.deepEqual(decide({ card: residentB, destination: check, point: "dispatch", capsules: 1 }, facts(p, [residentB, holder, ...extra])), { admitted: true }, holder.title);
    assert.equal(checkRule("epic-slots", { card: enteringB, destination: check, point: "enter", capsules: 0 }, facts(p, [enteringB, holder, ...extra])), null);
    assert.equal(checkRule("stage-slots", { card: enteringB, destination: check, point: "enter", capsules: 0 }, facts(p, [enteringB, holder, ...extra])), null);
  }
  // An unrelated card in the same place still counts, against both rules.
  const unrelated = card(4, "Unrelated", "Check", { epic: "E", position: 1 });
  assert.equal(refusedBy(decide({ card: enteringB, destination: check, point: "enter", capsules: 0 }, facts(p, [enteringB, unrelated]))), "epic-slots");
  assert.equal(refusedBy(decide({ card: residentB, destination: check, point: "dispatch", capsules: 1 }, facts(p, [residentB, unrelated]))), "epic-slots");
  assert.equal(
    checkRule("stage-slots", { card: enteringB, destination: check, point: "enter", capsules: 0 }, facts(p, [enteringB, { ...unrelated, epic: null }]))?.rule,
    "stage-slots",
  );
});

// ── Workspace budget ────────────────────────────────────────────────────

test("workspace budget: a card already holding a workspace is admitted", async () => {
  const p = await preset({ boardBudget: 1 });
  const c = card(10, "Card C", "Check");
  const key = providerKey(stage(p, "Check").effectiveWorkspaceProvider);
  const f = facts(p, [c], { workspaces: new Map([[key, { holders: new Set(["crd_10"]) }]]) });
  assert.deepEqual(decide({ card: c, destination: stage(p, "Check"), point: "dispatch", capsules: 1 }, f), { admitted: true });
});

test("workspace budget: not applied entering a stage with no work", async () => {
  const p = await preset({ boardBudget: 1 });
  const c = card(10, "Card C", "Review", { status: "complete" });
  assert.deepEqual(decide({ card: c, destination: stage(p, "Done"), point: "enter", capsules: 0 }, facts(p, [c])), { admitted: true });
});

test("workspace budget: a count that failed, or was never made, refuses", async () => {
  const p = await preset({ boardBudget: 1 });
  const c = card(10, "Card C", "Check");
  const req: AdmissionRequest = { card: c, destination: stage(p, "Check"), point: "dispatch", capsules: 1 };
  const key = providerKey(stage(p, "Check").effectiveWorkspaceProvider);
  assert.equal(
    line(decide(req, facts(p, [c], { workspaces: new Map([[key, { problem: "the root is not readable" }]]) }))),
    "workspace-budget: the tmpdir workspace provider's budget cannot be counted: the root is not readable; released when the provider can be read again",
  );
  assert.equal(
    line(decide(req, facts(p, [c]))),
    "workspace-budget: the tmpdir workspace provider's budget cannot be counted: holders were not counted; released when the provider can be read again",
  );
});

test("workspace budget: stages sharing a provider share one count; the key ignores budget and key order", async () => {
  const p = await preset({ boardBudget: 1 });
  assert.equal(providerKey(stage(p, "Build").effectiveWorkspaceProvider), providerKey(stage(p, "Check").effectiveWorkspaceProvider));
  assert.equal(
    providerKey({ type: "tmpdir", config: { b: 1, a: { d: 1, c: [{ z: 1, y: 2 }] } } }),
    providerKey({ type: "tmpdir", config: { a: { c: [{ y: 2, z: 1 }], d: 1 }, b: 1 } }),
  );
  assert.notEqual(providerKey({ type: "tmpdir", config: {} }), providerKey({ type: "git-worktree", config: {} }));
  const key = providerKey(stage(p, "Build").effectiveWorkspaceProvider);
  const holder = card(4, "Holder", "Build");
  const c = card(10, "Card C", "Build");
  const f = facts(p, [c, holder], { workspaces: new Map([[key, { holders: new Set(["crd_4"]) }]]) });
  for (const name of ["Build", "Check"]) {
    const req: AdmissionRequest = { card: { ...c, stage: name }, destination: stage(p, name), point: "dispatch", capsules: 1 };
    assert.equal(refusedBy(decide(req, f)), "workspace-budget", name);
  }
});

// ── Definitions and helpers ─────────────────────────────────────────────

test("terminal stages, finished cards, and moveInFacts", async () => {
  const p = await preset();
  assert.deepEqual(
    p.stages.map((s) => isTerminalStage(p, s.name)),
    [false, false, false, false, true],
  );
  assert.equal(isTerminalStage(p, "Gone"), false);
  assert.equal(isFinished(p, { stage: "Done", status: "idle", archivedAt: null }), true);
  assert.equal(isFinished(p, { stage: "Build", status: "complete", archivedAt: null }), false);
  assert.equal(isFinished(p, { stage: "Gone", status: "idle", archivedAt: 1 }), true);
  const f = facts(p, [card(1, "One", "Build", { status: "complete" })]);
  const moved = moveInFacts(f, "crd_1", "Check");
  assert.deepEqual([moved.cards[0].stage, moved.cards[0].status], ["Check", "idle"]);
  assert.equal(f.cards[0].stage, "Build");
});

test("formatWait names at most five cards", () => {
  const heldBy = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ cardId: `crd_${n}`, number: n, title: `T${n}`, stage: "Check" }));
  assert.equal(
    formatWait({ rule: "stage-slots", summary: "Check holds 7 of 7 cards (stage_slots)", heldBy, release: "when a card leaves Check" }),
    'stage-slots: Check holds 7 of 7 cards (stage_slots); held by #1 "T1" (Check), #2 "T2" (Check), #3 "T3" (Check), #4 "T4" (Check), #5 "T5" (Check), and 2 more; released when a card leaves Check',
  );
});

test("workspace budget: a track's own provider is counted when the request names it", async () => {
  const p = await preset();
  const c = card(10, "Card C", "Check");
  const track = { type: "tmpdir" as const, budget: 1, config: { root: path.join(DIR, "track-workspaces") } };
  const f = facts(p, [c, card(4, "Holder", "Build")], { workspaces: new Map([[providerKey(track), { holders: new Set(["crd_4"]) }]]) });
  const req: AdmissionRequest = { card: c, destination: stage(p, "Check"), point: "dispatch", capsules: 1 };
  assert.deepEqual(decide(req, f), { admitted: true }, "the stage's own provider has no budget");
  assert.equal(refusedBy(decide({ ...req, provider: track }, f)), "workspace-budget");
});

// ── requires: a deliverable whose file is gone ──────────────────────────────

test("requires: a gone file's kind is not held, and the wait names the deliverable, its producer and the path", async () => {
  const goneSpec = { kind: "specification", name: "spec.md", uri: "spec.md", producedBy: "Build", supersededAt: null };
  const holding = holdingOf([goneSpec], [], (d) => (d.name === "spec.md" ? "/abs/spec.md" : null));
  assert.deepEqual([...holding.kinds], []);
  assert.deepEqual(holding.gone, [{ kind: "specification", name: "spec.md", producedBy: "Build", path: "/abs/spec.md" }]);
  const { req, facts: f } = await needsCase({ Review: { requires: ["specification"] } }, holding, "enter", "Review");
  assert.equal(
    line(decide(req, f)),
    'requires: Review requires a deliverable kind the card does not hold: "specification"; its specification "spec.md" from Build is gone: /abs/spec.md does not exist; released when the file is put back or a run of Build attaches one again',
  );
  const dispatch = await needsCase({ Review: { requires: ["specification"] } }, holding, "dispatch", "Review");
  assert.equal(line(decide(dispatch.req, dispatch.facts)), line(decide(req, f)));
  // Without gonePath nothing is checked: the record alone is held.
  assert.deepEqual([...holdingOf([goneSpec], []).kinds], ["specification"]);
  assert.deepEqual(holdingOf([goneSpec], []).gone, []);
});

test("requires: one kind gone and one never held name both kinds and the one gone file", async () => {
  const holding = holdingOf(
    [{ kind: "specification", name: "spec.md", uri: "spec.md", producedBy: "Build", supersededAt: null }],
    [],
    () => "/abs/spec.md",
  );
  const { req, facts: f } = await needsCase({ Review: { requires: ["specification", "check-record"] } }, holding, "enter", "Review");
  assert.equal(
    line(decide(req, f)),
    'requires: Review requires 2 deliverable kinds the card does not hold: "specification", "check-record"; its specification "spec.md" from Build is gone: /abs/spec.md does not exist; released when the file is put back or a run of Build or Check attaches one of each again',
  );
});

test("requires: two gone files of one kind are each named; a present one of the kind does not make it held", async () => {
  const d = (name: string) => ({ kind: "specification", name, uri: name, producedBy: "Build", supersededAt: null });
  const holding = holdingOf([d("a.md"), d("here.md"), d("b.md")], [], (x) => (x.name === "here.md" ? null : `/abs/${x.name}`));
  assert.deepEqual([...holding.kinds], []);
  const { req, facts: f } = await needsCase({ Review: { requires: ["specification"] } }, holding, "enter", "Review");
  assert.equal(
    line(decide(req, f)),
    'requires: Review requires a deliverable kind the card does not hold: "specification"; ' +
      'its specification "a.md" from Build is gone: /abs/a.md does not exist; its specification "b.md" from Build is gone: /abs/b.md does not exist; ' +
      "released when the files are put back or a run of Build attaches one again",
  );
});

test("requires: a gone file with no producer stage before the destination", async () => {
  const holding = holdingOf([{ kind: "specification", name: "s.md", uri: "s.md", producedBy: "Elsewhere", supersededAt: null }], [], () => "/abs/s.md");
  const loaded = await needsCase({ Review: { requires: ["specification"] } }, holding, "enter", "Review");
  // A loaded preset always has a producer; the rule still words the case where none is found.
  const f = { ...loaded.facts, preset: { ...loaded.facts.preset, stages: loaded.facts.preset.stages.map((st) => ({ ...st, produces: [] })) } };
  const req = loaded.req;
  assert.match(line(decide(req, f)), /from Elsewhere is gone: \/abs\/s\.md does not exist; released when the file is put back or the card holds one again$/);
});

test("S11: at a releasing script stage, a gone required file is held at dispatch and still refused at enter; elsewhere refused at both", async () => {
  const gone = holdingOf(
    [{ kind: "specification", name: "spec.md", uri: "spec.md", producedBy: "Build", supersededAt: null }],
    [],
    () => "/abs/spec.md",
  );
  const releasing = {
    Review: {
      executor: { type: "script", apply: "true", reverse: "true" },
      workspace_provider: { type: "tmpdir", config: { root: path.join(DIR, "observe") } },
      release_workspace: true,
      requires: ["specification"],
    },
  };
  const GONE_LINE =
    'requires: Review requires a deliverable kind the card does not hold: "specification"; its specification "spec.md" from Build is gone: /abs/spec.md does not exist; released when the file is put back or a run of Build attaches one again';

  const atDispatch = await needsCase(releasing, gone, "dispatch", "Review");
  assert.equal(atDispatch.req.destination.releaseWorkspace, true);
  assert.equal(checkRule("requires", atDispatch.req, atDispatch.facts), null);
  const atEnter = await needsCase(releasing, gone, "enter", "Review");
  assert.equal(line(decide(atEnter.req, atEnter.facts)), GONE_LINE);
  // A kind never held is still refused at dispatch: only a gone file is taken as given back.
  const never = await needsCase(releasing, holdingOf([], []), "dispatch", "Review");
  assert.equal(refusedBy(decide(never.req, never.facts)), "requires");

  // The same script stage without release_workspace refuses at both points.
  const plain = { Review: { ...releasing.Review, release_workspace: false } };
  for (const point of ["dispatch", "enter"] as const) {
    const { req, facts: f } = await needsCase(plain, gone, point, "Review");
    assert.equal(line(decide(req, f)), GONE_LINE, point);
  }
});

// ── Archived holders (a054c905) ─────────────────────────────────────────────

test("S11: formatWait marks an archived holder, and a non-archived holder's entry has only its four keys", async () => {
  assert.equal(
    formatWait({
      rule: "workspace-budget",
      summary: "the tmpdir workspace provider holds 2 of 2 workspaces (budget)",
      heldBy: [
        { cardId: "crd_1", number: 1, title: "a", stage: "Done", archived: true },
        { cardId: "crd_2", number: 2, title: "b", stage: "Build" },
      ],
      release: "when one of those workspaces is torn down",
    }),
    'workspace-budget: the tmpdir workspace provider holds 2 of 2 workspaces (budget); held by #1 "a" (Done, archived), #2 "b" (Build); released when one of those workspaces is torn down',
  );

  const p = await preset({ boardBudget: 2 });
  const c = card(10, "Card C", "Check");
  const archived = card(1, "a", "Done", { archivedAt: 5 });
  const holder = card(2, "b", "Build");
  const key = providerKey(stage(p, "Check").effectiveWorkspaceProvider);
  const f = facts(p, [c, archived, holder], { workspaces: new Map([[key, { holders: new Set(["crd_1", "crd_2"]) }]]) });
  const decision = decide({ card: c, destination: stage(p, "Check"), point: "dispatch", capsules: 1 }, f);
  assert.equal(decision.admitted, false);
  const heldBy = decision.admitted ? [] : decision.wait.heldBy;
  assert.deepEqual(heldBy, [
    { cardId: "crd_1", number: 1, title: "a", stage: "Done", archived: true },
    { cardId: "crd_2", number: 2, title: "b", stage: "Build" },
  ]);
  assert.deepEqual(Object.keys(heldBy[1]).sort(), ["cardId", "number", "stage", "title"]);
  assert.match(line(decision), /held by #1 "a" \(Done, archived\), #2 "b" \(Build\)/);
});

// ── A destination's skip_if waives its own requires and requires_fields ──

const SKIPPING = {
  Check: { requires: ["specification"], requires_fields: ["source_doc"], skip_if: { fields: { commit_type: ["docs", "chore"] } } },
};

test("skip_if: requires and requires-fields pass into a stage whose rule holds for the card, at both points", async () => {
  for (const point of ["enter", "dispatch"] as const) {
    const held = holdingOf([], [{ name: "commit_type", type: "text", value: " chore " }]);
    const { req, facts: f } = await needsCase(SKIPPING, held, point);
    assert.equal(checkRule("requires", req, f), null, `at ${point}`);
    assert.equal(checkRule("requires-fields", req, f), null, `at ${point}`);
    assert.deepEqual(decide(req, f), { admitted: true }, `at ${point}`);
  }
});

test("skip_if: when the rule does not hold, requires and requires-fields refuse with their usual text", async () => {
  for (const point of ["enter", "dispatch"] as const) {
    const { req, facts: f } = await needsCase(SKIPPING, holdingOf([], [{ name: "commit_type", type: "text", value: "feat" }]), point);
    assert.equal(
      line(decide(req, f)),
      'requires: Check requires a deliverable kind the card does not hold: "specification"; released when a run of Build attaches one',
      `at ${point}`,
    );
    const kinds = holdingOf([{ kind: "specification", name: "specification.md", uri: "specification.md", producedBy: "Build", supersededAt: null }], [
      { name: "commit_type", type: "text", value: "Docs" },
    ]);
    const fields = await needsCase(SKIPPING, kinds, point);
    assert.equal(
      line(decide(fields.req, fields.facts)),
      'requires-fields: Check requires a field that is empty on the card: "source_doc"; released when it is set on the card',
      `at ${point}`,
    );
  }
});

test("skip_if: with no holding read, requires still refuses that the deliverables were not read", async () => {
  const { req, facts: f } = await needsCase(SKIPPING, undefined);
  assert.equal(
    line(decide(req, f)),
    "requires: Check requires deliverable kinds \"specification\", and the card's deliverables were not read; released when they can be read",
  );
  assert.equal(
    formatWait(checkRule("requires-fields", req, f)!),
    "requires-fields: Check requires fields \"source_doc\", and the card's fields were not read; released when they can be read",
  );
});

test("skip_if: every other rule into the skipped stage still applies", async () => {
  const p = await preset({ stages: SKIPPING });
  const dep = card(11, "Dep", "Backlog");
  const c = card(10, "Card C", "Build", { status: "complete", dependsOn: [dep.cardId] });
  const holdings = new Map<string, CardHolding>([[c.cardId, holdingOf([], [{ name: "commit_type", type: "text", value: "docs" }])]]);
  const decision = decide({ card: c, destination: stage(p, "Check"), point: "enter", capsules: 0 }, facts(p, [c, dep], { holdings }));
  assert.equal(refusedBy(decision), "dependencies");
});

test("skipRuleHolds: every field is one of its values, every has kind is held, no lacks kind is", () => {
  const rule = { fields: [{ name: "change", values: ["proofs", "docs"] }], has: ["proof-plan"], lacks: ["code-plan"], track: null };
  const d = (kind: string, supersededAt: number | null = null) => ({ kind, name: `${kind}.md`, uri: `/nowhere/${kind}.md`, producedBy: "Plan", supersededAt });
  const change = (value: string | null) => [{ name: "change", type: "text" as const, value }];
  assert.equal(skipRuleHolds(rule, holdingOf([d("proof-plan")], change("docs"))), true);
  assert.equal(skipRuleHolds(rule, holdingOf([d("proof-plan")], change(" proofs "))), true, "the value is trimmed");
  assert.equal(skipRuleHolds(rule, holdingOf([d("proof-plan")], change("Proofs"))), false, "exact and case-sensitive");
  assert.equal(skipRuleHolds(rule, holdingOf([d("proof-plan")], change(null))), false, "no value matches nothing");
  assert.equal(skipRuleHolds(rule, holdingOf([d("proof-plan")], [])), false);
  assert.equal(skipRuleHolds(rule, holdingOf([], change("docs"))), false, "lacks the has kind");
  assert.equal(skipRuleHolds(rule, holdingOf([d("proof-plan"), d("code-plan")], change("docs"))), false, "holds a lacks kind");
  assert.equal(skipRuleHolds(rule, holdingOf([d("proof-plan"), d("code-plan", 1)], change("docs"))), true, "a superseded row is not held");
  // A deliverable whose file is gone is not held, for has as for lacks.
  const gone = (x: { kind: string }) => (x.kind === "proof-plan" ? "/nowhere/proof-plan.md" : null);
  assert.equal(skipRuleHolds(rule, holdingOf([d("proof-plan")], change("docs"), gone)), false);
  const goneCode = (x: { kind: string }) => (x.kind === "code-plan" ? "/nowhere/code-plan.md" : null);
  assert.equal(skipRuleHolds(rule, holdingOf([d("proof-plan"), d("code-plan")], change("docs"), goneCode)), true);
  assert.equal(skipRuleHolds({ fields: [], has: [], lacks: ["code-plan"], track: null }, holdingOf([], [])), true);
});

test("holdingOf: values maps each non-blank field to its trimmed value", () => {
  const holding = holdingOf([], [
    { name: "commit_type", type: "text", value: "  feat " },
    { name: "source_doc", type: "text", value: "  " },
    { name: "size", type: "number", value: null },
  ]);
  assert.deepEqual([...holding.values], [["commit_type", "feat"]]);
  assert.deepEqual([...holding.filled], ["commit_type"]);
});
