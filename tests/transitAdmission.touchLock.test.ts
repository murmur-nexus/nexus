// The touch-lock admission rule against facts held in memory: when a card's
// declared paths hold another back, at both points, every release point, the
// behind exemption, the dependents guard, a person's move, and its place after
// epic-slots.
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
  formatWait,
  inTouchSpan,
  waitsForTakenLock,
  type AdmissionDecision,
  type AdmissionFacts,
  type AdmissionPoint,
  type AdmissionRequest,
} from "../src/transit/admission/index.js";
import type { Card, Lease } from "../src/transit/board/index.js";
import { loadPresetText, type Preset, type Stage } from "../src/transit/preset/index.js";

// Backlog (none) → Plan → Build → Review → Ship → Done (none); the lock spans
// Build up to Ship unless a test says otherwise.

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-touch-lock-")));

async function preset(opts: { touchLock?: Record<string, unknown> | null; stages?: Record<string, Record<string, unknown>> } = {}): Promise<Preset> {
  const script = { type: "script", apply: "true", reverse: "true" };
  const working = (name: string) => ({ name, executor: script, advance_on: "executor_success", ...(opts.stages?.[name] ?? {}) });
  const idle = (name: string) => ({ name, executor: null, advance_on: "manual" });
  const doc: Record<string, unknown> = {
    version: 2,
    name: "Touch lock",
    stages: [idle("Backlog"), working("Plan"), working("Build"), working("Review"), working("Ship"), idle("Done")],
  };
  const lock = opts.touchLock === undefined ? { from: "Build", until: "Ship" } : opts.touchLock;
  if (lock !== null) doc.touch_lock = lock;
  const loaded = await loadPresetText(stringify(doc), { file: path.join(DIR, "preset.yaml"), baseDir: DIR });
  return loaded.preset;
}

function stage(p: Preset, name: string): Stage {
  const found = p.stages.find((s) => s.name === name);
  assert.ok(found, `no stage ${name}`);
  return found;
}

function card(number: number, stageName: string, touches: string[], overrides: Partial<Card> = {}): Card {
  return {
    cardId: `crd_${number}`,
    boardId: "brd_test",
    number,
    title: `Card ${number}`,
    stage: stageName,
    status: "idle",
    position: number * 1024,
    epic: null,
    legacyId: null,
    archivedAt: null,
    createdAt: 0,
    updatedAt: 0,
    dependsOn: [],
    touches,
    running: false,
    ...overrides,
  };
}

function lease(cardId: string, track: string): Lease {
  return { cardId, track, daemonId: "dmn_x", fence: 1, acquiredAt: 0, expiresAt: 1e15, sessionId: null, formationId: null, scriptId: null, capsules: 0, seized: false, memoryExpectedBytes: null, coresExpectedMilli: null, memoryCurrentBytes: null };
}

function facts(p: Preset, cards: Card[], live: Lease[] = []): AdmissionFacts {
  return { preset: p, cards, live, machine: null, workspaces: new Map(), holdings: new Map(), host: null };
}

function req(p: Preset, c: Card, dest: string, point: AdmissionPoint, extra: Partial<AdmissionRequest> = {}): AdmissionRequest {
  return { card: c, destination: stage(p, dest), point, capsules: 0, ...extra };
}

function decide(r: AdmissionRequest, f: AdmissionFacts): AdmissionDecision {
  return admit(r, f);
}

function waitOf(d: AdmissionDecision) {
  assert.equal(d.admitted, false, "expected a refusal");
  return (d as Extract<AdmissionDecision, { admitted: false }>).wait;
}

/** The requester, `complete` in Plan at enter, idle in Build at dispatch. */
function requester(point: AdmissionPoint, touches = ["src/a.rs", "src/c.rs"]): Card {
  return point === "enter" ? card(2, "Plan", touches, { status: "complete" }) : card(2, "Build", touches);
}

test("the span: from up to, not including, until; to the end without until", async () => {
  const p = await preset();
  assert.deepEqual(p.stages.filter((s) => inTouchSpan(p, s.name)).map((s) => s.name), ["Build", "Review"]);
  const open = await preset({ touchLock: { from: "Review" } });
  assert.deepEqual(open.stages.filter((s) => inTouchSpan(open, s.name)).map((s) => s.name), ["Review", "Ship", "Done"]);
  const none = await preset({ touchLock: null });
  assert.deepEqual(none.stages.filter((s) => inTouchSpan(none, s.name)), []);
});

test("waits at both points: summary, paths, heldBy and release", async () => {
  const p = await preset();
  for (const point of ["enter", "dispatch"] as const) {
    const me = requester(point);
    const holder = card(1, "Review", ["src/a.rs", "src/z.rs"]);
    const other = card(3, "Review", ["src"]);
    const wait = waitOf(decide(req(p, me, "Build", point), facts(p, [me, holder, other])));
    assert.equal(wait.rule, "touch-lock", point);
    assert.deepEqual(wait.paths, ["src/a.rs", "src/c.rs"], point);
    assert.deepEqual(wait.heldBy.map((c) => c.number), [1, 3], point);
    assert.equal(wait.summary, 'the card\'s paths overlap 2 cards holding the touch lock (Build to Ship): "src/a.rs", "src/c.rs"', point);
    assert.equal(wait.release, "when each reaches Ship or a terminal stage, is archived, or moves back before Build", point);
    assert.equal(
      formatWait(wait),
      'touch-lock: the card\'s paths overlap 2 cards holding the touch lock (Build to Ship): "src/a.rs", "src/c.rs"; held by #1 "Card 1" (Review), #3 "Card 3" (Review); released when each reaches Ship or a terminal stage, is archived, or moves back before Build',
    );
  }
});

test("admits at both points when nothing overlaps", async () => {
  const p = await preset();
  for (const point of ["enter", "dispatch"] as const) {
    const me = requester(point);
    const disjoint = card(1, "Review", ["src/b.rs", "src/a.rsx"]);
    assert.deepEqual(decide(req(p, me, "Build", point), facts(p, [me, disjoint])), { admitted: true }, point);
  }
});

test("without until the summary says onward and the release drops until", async () => {
  const p = await preset({ touchLock: { from: "Build" } });
  const me = requester("enter");
  const holder = card(1, "Ship", ["src/a.rs"]);
  const wait = waitOf(decide(req(p, me, "Build", "enter"), facts(p, [me, holder])));
  assert.equal(wait.summary, 'the card\'s paths overlap 1 card holding the touch lock (Build onward): "src/a.rs"');
  assert.equal(wait.release, "when each reaches a terminal stage, is archived, or moves back before Build");
});

test("more than five overlapping paths are listed as five and N more", async () => {
  const p = await preset();
  const paths = ["a", "b", "c", "d", "e", "f", "g"];
  const me = card(2, "Plan", paths, { status: "complete" });
  const holder = card(1, "Build", paths);
  const wait = waitOf(decide(req(p, me, "Build", "enter"), facts(p, [me, holder])));
  assert.equal(wait.summary, 'the card\'s paths overlap 1 card holding the touch lock (Build to Ship): "a", "b", "c", "d", "e", and 2 more');
  assert.deepEqual(wait.paths, paths);
});

test("release points: until, terminal, archived, moved back before from; a holder at or past until does not count", async () => {
  const p = await preset();
  const me = requester("enter");
  const at = (holder: Card) => decide(req(p, me, "Build", "enter"), facts(p, [me, holder]));
  assert.equal(at(card(1, "Build", ["src/a.rs"])).admitted, false, "in Build it holds");
  assert.equal(at(card(1, "Review", ["src/a.rs"], { status: "stalled" })).admitted, false, "a stalled holder keeps its lock");
  assert.equal(at(card(1, "Review", ["src/a.rs"], { status: "parked" })).admitted, false, "a parked holder keeps its lock");
  assert.deepEqual(at(card(1, "Ship", ["src/a.rs"])), { admitted: true }, "reached until");
  assert.deepEqual(at(card(1, "Done", ["src/a.rs"])), { admitted: true }, "reached a terminal stage");
  assert.deepEqual(at(card(1, "Review", ["src/a.rs"], { archivedAt: 5 })), { admitted: true }, "archived");
  assert.deepEqual(at(card(1, "Plan", ["src/a.rs"])), { admitted: true }, "moved back before from");
  assert.deepEqual(at(card(1, "Backlog", ["src/a.rs"])), { admitted: true }, "in Backlog");

  // Without until, only terminal, archived and moved back release it.
  const open = await preset({ touchLock: { from: "Build" } });
  const at2 = (holder: Card) => decide(req(open, me, "Build", "enter"), facts(open, [me, holder]));
  assert.equal(at2(card(1, "Ship", ["src/a.rs"])).admitted, false, "Ship is in an open span");
  assert.equal(at2(card(1, "Ship", ["src/a.rs"], { status: "complete" })).admitted, false, "complete before the last stage is unfinished");
  assert.deepEqual(at2(card(1, "Done", ["src/a.rs"])), { admitted: true });
});

test("only cards at the destination or later count: a card behind in the span holds nothing", async () => {
  const p = await preset();
  // Entering Review: a card in Build is behind.
  const me = card(2, "Build", ["src/a.rs"], { status: "complete" });
  const behind = card(1, "Build", ["src/a.rs"]);
  assert.deepEqual(decide(req(p, me, "Review", "enter"), facts(p, [me, behind])), { admitted: true });
  const ahead = card(3, "Review", ["src/a.rs"]);
  assert.equal(waitOf(decide(req(p, me, "Review", "enter"), facts(p, [me, behind, ahead]))).heldBy.map((c) => c.number).join(), "3");
});

test("a destination outside the span: no wait", async () => {
  const p = await preset();
  const me = card(2, "Backlog", ["src/a.rs"], { status: "complete" });
  const holder = card(1, "Build", ["src/a.rs"]);
  assert.equal(checkRule("touch-lock", req(p, me, "Plan", "enter"), facts(p, [me, holder])), null);
  const shipping = card(4, "Review", ["src/a.rs"], { status: "complete" });
  const inShip = card(5, "Ship", ["src/a.rs"]);
  assert.equal(checkRule("touch-lock", req(p, shipping, "Ship", "enter"), facts(p, [shipping, inShip])), null, "Ship is past the span");
});

test("no declaration on either side: never waits and never holds", async () => {
  const p = await preset();
  const undeclared = card(2, "Plan", [], { status: "complete" });
  const holder = card(1, "Build", ["src"]);
  assert.equal(checkRule("touch-lock", req(p, undeclared, "Build", "enter"), facts(p, [undeclared, holder])), null, "an undeclared card never waits");
  const me = requester("enter");
  const silent = card(1, "Build", []);
  assert.equal(checkRule("touch-lock", req(p, me, "Build", "enter"), facts(p, [me, silent])), null, "an undeclared card never holds");
});

test("no touch_lock: the rule is off and every decision is the one without it", async () => {
  const p = await preset({ touchLock: null });
  for (const point of ["enter", "dispatch"] as const) {
    const me = requester(point);
    const holder = card(1, "Build", ["src/a.rs"]);
    const f = facts(p, [me, holder]);
    const r = req(p, me, "Build", point);
    assert.equal(checkRule("touch-lock", r, f), null);
    // Every other rule decides alone: admit is the first non-null of the others.
    const others = ADMISSION_RULES.filter((rule) => rule !== "touch-lock");
    const first = others.map((rule) => checkRule(rule, r, f)).find((w) => w !== null) ?? null;
    assert.deepEqual(decide(r, f), first === null ? { admitted: true } : { admitted: false, wait: first });
  }
});

test("dispatch: an idle, unclaimed card queued behind in the same stage does not hold; a running or earlier one does", async () => {
  const p = await preset();
  const me = card(2, "Build", ["src/a.rs"]);
  const queuedBehind = card(5, "Build", ["src/a.rs"]);
  assert.deepEqual(decide(req(p, me, "Build", "dispatch"), facts(p, [me, queuedBehind])), { admitted: true }, "behind in position");
  const samePosition = card(6, "Build", ["src/a.rs"], { position: me.position });
  assert.deepEqual(decide(req(p, me, "Build", "dispatch"), facts(p, [me, samePosition])), { admitted: true }, "same position, higher number");
  const queuedAhead = card(1, "Build", ["src/a.rs"]);
  assert.equal(waitOf(decide(req(p, me, "Build", "dispatch"), facts(p, [me, queuedAhead]))).heldBy[0]!.number, 1, "ahead in position");
  const runningBehind = card(7, "Build", ["src/a.rs"]);
  assert.equal(
    waitOf(decide(req(p, me, "Build", "dispatch"), facts(p, [me, runningBehind], [lease("crd_7", "Build")]))).heldBy[0]!.number,
    7,
    "a card behind that is running holds",
  );
  const completeBehind = card(8, "Build", ["src/a.rs"], { status: "complete" });
  assert.equal(waitOf(decide(req(p, me, "Build", "dispatch"), facts(p, [me, completeBehind]))).heldBy[0]!.number, 8, "only an idle card is exempt");
  // At enter, everyone already in the destination is ahead.
  const entering = card(9, "Plan", ["src/a.rs"], { status: "complete" });
  assert.equal(waitOf(decide(req(p, entering, "Build", "enter"), facts(p, [entering, queuedBehind]))).heldBy[0]!.number, 5);
});

test("the card furthest along never waits on a card behind it", async () => {
  const p = await preset();
  // Card 1 in Review (furthest along) is dispatched; cards in Build and Plan overlap it.
  const lead = card(1, "Review", ["src"]);
  const inBuild = card(2, "Build", ["src/a.rs"], { status: "complete" });
  const inPlan = card(3, "Plan", ["src/a.rs"]);
  assert.deepEqual(decide(req(p, lead, "Review", "dispatch"), facts(p, [lead, inBuild, inPlan])), { admitted: true });
});

test("dependents guard: a split parent in a waiting stage inside the span never holds its children", async () => {
  const p = await preset({ touchLock: { from: "Build" }, stages: { Ship: { deps_must_reach_terminal: true } } });
  const child1 = card(1, "Plan", ["src/a.rs"], { status: "complete" });
  const child2 = card(2, "Build", ["src/b.rs"]);
  const parent = card(3, "Ship", ["src"], { dependsOn: ["crd_1", "crd_2"] });
  const f = facts(p, [child1, child2, parent]);
  assert.deepEqual(decide(req(p, child1, "Build", "enter"), f), { admitted: true });
  assert.deepEqual(decide(req(p, child2, "Build", "dispatch"), f), { admitted: true });
  // A grandparent through a chain is a dependent too.
  const grand = card(4, "Ship", ["src"], { dependsOn: ["crd_3"] });
  assert.deepEqual(decide(req(p, child1, "Build", "enter"), facts(p, [child1, child2, parent, grand])), { admitted: true });
  // An unrelated card with the same paths does hold.
  const stranger = card(5, "Ship", ["src"]);
  assert.equal(waitOf(decide(req(p, child1, "Build", "enter"), facts(p, [child1, parent, stranger]))).heldBy.map((c) => c.number).join(), "5");
});

test("dependents guard: a dependency moved back before from is never held by its dependent", async () => {
  const p = await preset();
  const dep = card(1, "Plan", ["src/a.rs"], { status: "complete" });
  const dependent = card(2, "Review", ["src/a.rs"], { dependsOn: ["crd_1"] });
  assert.deepEqual(decide(req(p, dep, "Build", "enter"), facts(p, [dep, dependent])), { admitted: true });
  // The dependent itself is held by the dependency once it is ahead.
  const depAhead = card(1, "Review", ["src/a.rs"]);
  const dependentBehind = card(2, "Plan", ["src/a.rs"], { status: "complete", dependsOn: ["crd_1"] });
  assert.equal(checkRule("touch-lock", req(p, dependentBehind, "Build", "enter"), facts(p, [depAhead, dependentBehind]))?.rule, "touch-lock");
});

test("a person's move (manual) is held like an automatic one", async () => {
  const p = await preset();
  const me = card(2, "Backlog", ["src/a.rs"]);
  const holder = card(1, "Review", ["src/a.rs"]);
  const wait = waitOf(decide(req(p, me, "Build", "enter", { manual: true }), facts(p, [me, holder])));
  assert.equal(wait.rule, "touch-lock");
});

test("after epic-slots: a card held by both reports epic-slots", async () => {
  const p = await preset({ stages: { Build: { epic_slots: 1 } } });
  const me = card(2, "Plan", ["src/a.rs"], { status: "complete", epic: "E" });
  const holder = card(1, "Build", ["src/a.rs"], { epic: "E" });
  const f = facts(p, [me, holder]);
  const r = req(p, me, "Build", "enter");
  assert.equal(checkRule("touch-lock", r, f)?.rule, "touch-lock");
  assert.equal(checkRule("epic-slots", r, f)?.rule, "epic-slots");
  assert.equal(waitOf(decide(r, f)).rule, "epic-slots");
  assert.deepEqual(ADMISSION_RULES.slice(3, 6), ["epic-slots", "touch-lock", "stage-slots"]);
});

test("the rule only restricts: whatever it admits, the others decide as without it", async () => {
  const p = await preset({ stages: { Build: { stage_slots: 1 } } });
  const me = card(2, "Plan", ["src/a.rs"], { status: "complete" });
  const resident = card(1, "Build", ["src/b.rs"]);
  const wait = waitOf(decide(req(p, me, "Build", "enter"), facts(p, [me, resident])));
  assert.equal(wait.rule, "stage-slots", "a disjoint declaration admits on the lock, and stage slots still refuse");
});

test("with until, a stage before until where nothing runs still holds; without until, such a terminal stage releases", async () => {
  // Review and Ship run nothing, so Review is a terminal stage by isTerminalStage.
  const manual = { executor: null, advance_on: "manual" };
  const bounded = await preset({ touchLock: { from: "Build", until: "Ship" }, stages: { Review: manual, Ship: manual } });
  const me = requester("enter");
  const inReview = card(1, "Review", ["src/a.rs"]);
  const wait = waitOf(decide(req(bounded, me, "Build", "enter"), facts(bounded, [me, inReview])));
  assert.deepEqual(wait.heldBy.map((c) => c.number), [1], "Review is inside Build..Ship: the author named where the lock ends");
  assert.deepEqual(decide(req(bounded, me, "Build", "enter"), facts(bounded, [me, card(1, "Ship", ["src/a.rs"])])), { admitted: true });

  const open = await preset({ touchLock: { from: "Build" }, stages: { Review: manual, Ship: manual } });
  assert.deepEqual(decide(req(open, me, "Build", "enter"), facts(open, [me, inReview])), { admitted: true }, "without until, a terminal stage releases");
});

/** Facts with a standing wait per card number: when it began, and the stage the card would enter or start in. */
function withWaits(p: Preset, f: AdmissionFacts, waits: Record<number, { since: string; to?: string }>): AdmissionFacts {
  return {
    ...f,
    lockWaits: new Map(
      Object.entries(waits).map(([n, w]) => [
        `crd_${n}`,
        { since: w.since, next: w.to === undefined ? null : { destination: stage(p, w.to), provider: stage(p, w.to).effectiveWorkspaceProvider } },
      ]),
    ),
  };
}

test("a free lock at enter goes to the longer wait, whatever the positions", async () => {
  const p = await preset();
  const newer = card(2, "Plan", ["src/a.rs"], { status: "complete", position: 1 });
  const older = card(3, "Plan", ["src"], { status: "complete" });
  const f = withWaits(p, facts(p, [newer, older]), { 2: { since: "evt_2", to: "Build" }, 3: { since: "evt_1", to: "Build" } });
  const wait = waitOf(decide(req(p, newer, "Build", "enter"), f));
  assert.equal(
    formatWait(wait),
    'touch-lock: the card\'s paths overlap 1 card that has waited longer for the touch lock (Build to Ship): "src/a.rs"; held by #3 "Card 3" (Plan); released when each has had the lock, or stops waiting for it',
  );
  assert.deepEqual(wait.paths, ["src/a.rs"]);
  assert.equal(decide(req(p, older, "Build", "enter"), f).admitted, true);
  // A card with no wait of its own comes after every waiting one.
  const fresh = withWaits(p, facts(p, [newer, older]), { 3: { since: "evt_1", to: "Build" } });
  assert.equal(decide(req(p, newer, "Build", "enter"), fresh).admitted, false);
  // A person's move is not held by the line.
  assert.equal(decide(req(p, newer, "Build", "enter", { manual: true }), f).admitted, true);
  // Without waits in the facts there is no line.
  assert.equal(decide(req(p, newer, "Build", "enter"), facts(p, [newer, older])).admitted, true);
});

test("a longer wait that cannot be served now, or does not compete, holds nothing back", async () => {
  const p = await preset();
  const newer = card(2, "Plan", ["src/a.rs"], { status: "complete" });
  const admittedBeside = (others: Card[], to: string | undefined = "Build", mine = newer, live: Lease[] = []) =>
    decide(req(p, mine, "Build", "enter"), withWaits(p, facts(p, [mine, ...others], live), { 2: { since: "evt_2", to: "Build" }, 3: { since: "evt_1", to } })).admitted;
  const older = (o: Partial<Card> = {}, touches = ["src/a.rs"]) => card(3, "Plan", touches, { status: "complete", ...o });
  assert.equal(admittedBeside([older()]), false, "the control: the older card goes first");
  assert.equal(admittedBeside([older({}, ["src/a.rs", "docs"]), card(4, "Build", ["docs"])]), true, "another holder keeps the older card out");
  assert.equal(admittedBeside([older({}, ["docs"])]), true, "no path in common");
  assert.equal(admittedBeside([older({ status: "stalled" })]), true, "stalled");
  assert.equal(admittedBeside([older({ archivedAt: 1 })]), true, "archived");
  assert.equal(admittedBeside([older()], undefined, newer, [lease("crd_3", "")]), true, "running");
  assert.equal(admittedBeside([older({ dependsOn: ["crd_2"] })]), true, "it depends on the card");
  assert.equal(admittedBeside([older({ dependsOn: ["crd_4"] }), card(4, "Plan", [], { dependsOn: ["crd_2"] })]), true, "it depends on the card through another");
  const dependent = card(2, "Plan", ["src/a.rs"], { status: "complete", dependsOn: ["crd_3"] });
  const beside = withWaits(p, facts(p, [dependent, older()]), { 3: { since: "evt_1", to: "Build" } });
  assert.equal(checkRule("touch-lock", req(p, dependent, "Build", "enter"), beside), null, "the card depends on it, and `dependencies` decides");
  const none = withWaits(p, facts(p, [newer, older()]), { 3: { since: "evt_1" } });
  assert.equal(decide(req(p, newer, "Build", "enter"), none).admitted, true, "a person must resolve it first");
});

test("at dispatch the longer wait starts first, then position and number", async () => {
  const p = await preset();
  const first = card(2, "Build", ["src"], { position: 1 });
  const second = card(3, "Build", ["src"], { position: 2 });
  const starts = (waits: Record<number, { since: string; to?: string }>, others: Card[] = [], b = second) =>
    [first, b].filter((c) => decide(req(p, c, "Build", "dispatch"), withWaits(p, facts(p, [first, b, ...others]), waits)).admitted).map((c) => c.number);
  const at = (since: string) => ({ since, to: "Build" });
  assert.deepEqual(starts({}), [2]);
  assert.deepEqual(starts({ 3: at("evt_1") }), [3]);
  assert.deepEqual(starts({ 2: at("evt_2"), 3: at("evt_1") }), [3]);
  assert.deepEqual(starts({ 2: at("evt_1"), 3: at("evt_2") }), [2]);
  // A longer wait that cannot start now does not outrank the card ahead of it.
  const both = card(3, "Build", ["src", "docs"], { position: 2 });
  assert.deepEqual(starts({ 3: at("evt_1") }, [card(4, "Review", ["docs"])], both), [2], "another card holds one of its paths");
  assert.deepEqual(starts({ 3: at("evt_1") }, [card(4, "Plan", [])], { ...second, dependsOn: ["crd_4"] }), [2], "a dependency holds it");
  assert.deepEqual(starts({ 3: { since: "evt_1" } }), [2], "a person must resolve it first");
});

test("only a lock somebody has taken starts a wait at dispatch", async () => {
  const p = await preset();
  const ahead = card(1, "Build", ["src"]);
  const c = card(2, "Build", ["src"]);
  const r = req(p, c, "Build", "dispatch");
  const starts = (f: AdmissionFacts) => waitsForTakenLock(r, waitOf(decide(r, f)), f);
  assert.equal(starts(facts(p, [ahead, c])), false, "the card ahead has not started");
  assert.equal(starts(facts(p, [ahead, c], [lease("crd_1", "")])), true, "it runs");
  assert.equal(starts(facts(p, [card(1, "Review", ["src"]), c])), true, "it is further along");
});
