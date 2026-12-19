// The touch lock against a stage's skip_if, from facts held in memory: the lock
// starts at the first span stage the card does not skip. A card skipping every
// span stage neither holds nor waits; one skipping only the first stage(s)
// enters them freely and waits at its start; a lock taken is released as
// before; a card that skips nothing, a card with no holding, and a preset with
// no skip_if in the span behave as without skip_if.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stringify } from "yaml";

import {
  admit,
  checkRule,
  holdingOf,
  holdsTouchLock,
  skipsStage,
  touchLockHolders,
  touchLockStart,
  type AdmissionDecision,
  type AdmissionFacts,
  type AdmissionPoint,
  type AdmissionRequest,
  type CardHolding,
} from "../src/transit/admission/index.js";
import type { Card } from "../src/transit/board/index.js";
import { loadPresetText, type Preset, type Stage } from "../src/transit/preset/index.js";

// Backlog (none) → Plan → Build → Prove → Verify → Done (none); the lock spans
// Build up to Done. Build is skipped for change proofs or docs, Prove and
// Verify for change docs.

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-touch-lock-skip-")));

const RULES: Record<string, Record<string, unknown>> = {
  Build: { skip_if: { fields: { change: ["proofs", "docs"] } } },
  Prove: { skip_if: { fields: { change: ["docs"] } } },
  Verify: { skip_if: { fields: { change: ["docs"] } } },
};

async function presetOf(names: string[], idle: string[], skips: Record<string, Record<string, unknown>>): Promise<Preset> {
  const script = { type: "script", apply: "true", reverse: "true" };
  const stages = names.map((name) =>
    idle.includes(name)
      ? { name, executor: null, advance_on: "manual" }
      : { name, executor: script, advance_on: "executor_success", ...(skips[name] ?? {}) },
  );
  const doc = {
    version: 2,
    name: "Touch lock skip",
    card_fields: [{ name: "change", type: "text" }],
    stages,
    touch_lock: { from: "Build", until: "Done" },
  };
  return (await loadPresetText(stringify(doc), { file: path.join(DIR, "preset.yaml"), baseDir: DIR })).preset;
}

/** The fixture; `skips: false` drops every skip_if (the same board on `main` terms). */
function fixture(skips = true): Promise<Preset> {
  return presetOf(["Backlog", "Plan", "Build", "Prove", "Verify", "Done"], ["Backlog", "Done"], skips ? RULES : {});
}

function stage(p: Preset, name: string): Stage {
  const found = p.stages.find((s) => s.name === name);
  assert.ok(found, `no stage ${name}`);
  return found;
}

function card(number: number, stageName: string, overrides: Partial<Card> = {}): Card {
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
    touches: ["src/a.rs"],
    running: false,
    ...overrides,
  };
}

/** F is card 1, G card 2. */
const F = (stageName: string, overrides: Partial<Card> = {}) => card(1, stageName, overrides);
const G = (stageName: string, overrides: Partial<Card> = {}) => card(2, stageName, overrides);

function held(change: string): CardHolding {
  return holdingOf([], [{ name: "change", type: "text", value: change }]);
}

/** F holds change code, G `g` (no entry for G when `g` is null). */
function holdings(g: string | null): Map<string, CardHolding> {
  const map = new Map<string, CardHolding>([["crd_1", held("code")]]);
  if (g !== null) map.set("crd_2", held(g));
  return map;
}

function facts(p: Preset, cards: Card[], hs: ReadonlyMap<string, CardHolding>): AdmissionFacts {
  return { preset: p, cards, live: [], machine: null, workspaces: new Map(), holdings: hs, host: null };
}

function req(p: Preset, c: Card, dest: string, point: AdmissionPoint): AdmissionRequest {
  return { card: c, destination: stage(p, dest), point, capsules: 0 };
}

function waitOf(d: AdmissionDecision) {
  assert.equal(d.admitted, false, "expected a refusal");
  return (d as Extract<AdmissionDecision, { admitted: false }>).wait;
}

const SPAN = ["Build", "Prove", "Verify"];
const STATUSES = ["idle", "stalled", "parked"] as const;
const SUMMARY = 'the card\'s paths overlap 1 card holding the touch lock (Build to Done): "src/a.rs"';
const RELEASE = "when each reaches Done or a terminal stage, is archived, or moves back before Build";

test("skipsStage: the stage's skip_if against the holding; false with no rule or no holding", async () => {
  const p = await fixture();
  assert.equal(skipsStage(stage(p, "Build"), held("proofs")), true);
  assert.equal(skipsStage(stage(p, "Build"), held("code")), false);
  assert.equal(skipsStage(stage(p, "Build"), undefined), false);
  assert.equal(skipsStage(stage(p, "Prove"), held("proofs")), false);
  assert.equal(skipsStage(stage(p, "Done"), held("docs")), false);
});

test("S1: a card skipping every span stage takes no lock and is never held by one", async () => {
  const p = await fixture();
  const hs = holdings("docs");
  assert.equal(touchLockStart(p, held("docs")), null);
  for (const where of SPAN) {
    for (const status of STATUSES) {
      assert.equal(holdsTouchLock(p, G(where, { status }), held("docs")), false, `${where} ${status}`);
    }
    const g = G(where);
    const fEnter = F("Plan", { status: "complete" });
    assert.deepEqual(admit(req(p, fEnter, "Build", "enter"), facts(p, [fEnter, g], hs)), { admitted: true }, where);
    const fDispatch = F("Build");
    assert.deepEqual(admit(req(p, fDispatch, "Build", "dispatch"), facts(p, [fDispatch, g], hs)), { admitted: true }, where);
    assert.deepEqual(touchLockHolders(fEnter, stage(p, "Build").index, facts(p, [fEnter, g], hs)), [], where);
  }
  const cases: [Card, string, Card][] = [
    [G("Plan", { status: "complete" }), "Build", F("Prove")],
    [G("Build", { status: "complete" }), "Prove", F("Prove")],
    [G("Prove", { status: "complete" }), "Verify", F("Verify")],
  ];
  for (const [g, dest, f] of cases) {
    const r = req(p, g, dest, "enter");
    const fs_ = facts(p, [f, g], hs);
    assert.deepEqual(admit(r, fs_), { admitted: true }, dest);
    assert.equal(checkRule("touch-lock", r, fs_), null, dest);
  }
});

test("S2: a card skipping the first stage takes the lock from the first stage it does not skip", async () => {
  const p = await fixture();
  const hs = holdings("proofs");
  assert.equal(touchLockStart(p, held("proofs"))?.name, "Prove");
  // In Build it holds nothing.
  assert.equal(holdsTouchLock(p, G("Build"), held("proofs")), false);
  const fEnter = F("Plan", { status: "complete" });
  assert.deepEqual(admit(req(p, fEnter, "Build", "enter"), facts(p, [fEnter, G("Build")], hs)), { admitted: true });
  // It enters Build freely past F in Prove.
  const gPlan = G("Plan", { status: "complete" });
  assert.deepEqual(admit(req(p, gPlan, "Build", "enter"), facts(p, [F("Prove"), gPlan], hs)), { admitted: true });
  // It waits to enter Prove behind F in Prove or Verify, with today's strings.
  for (const at of ["Prove", "Verify"]) {
    const g = G("Build", { status: "complete" });
    const f = F(at);
    const wait = waitOf(admit(req(p, g, "Prove", "enter"), facts(p, [f, g], hs)));
    assert.equal(wait.rule, "touch-lock", at);
    assert.deepEqual(wait.heldBy.map((c) => c.cardId), [f.cardId], at);
    assert.deepEqual(wait.paths, ["src/a.rs"], at);
    assert.equal(wait.summary, SUMMARY, at);
    assert.equal(wait.release, RELEASE, at);
  }
  // In Prove or Verify it holds.
  for (const at of ["Prove", "Verify"]) {
    assert.equal(holdsTouchLock(p, G(at), held("proofs")), true, at);
    const wait = waitOf(admit(req(p, fEnter, "Build", "enter"), facts(p, [fEnter, G(at)], hs)));
    assert.equal(wait.rule, "touch-lock", at);
    assert.deepEqual(wait.heldBy.map((c) => c.number), [2], at);
  }
  // Dispatched at Prove with F idle in Verify: refused.
  const gProve = G("Prove");
  const wait = waitOf(admit(req(p, gProve, "Prove", "dispatch"), facts(p, [F("Verify"), gProve], hs)));
  assert.equal(wait.rule, "touch-lock");
  assert.deepEqual(wait.heldBy.map((c) => c.number), [1]);
});

test("S3: a lock taken is released as today; back in a skipped stage the card holds nothing", async () => {
  const p = await fixture();
  const fEnter = F("Plan", { status: "complete" });
  const blocks = (g: Card, change: string) => !admit(req(p, fEnter, "Build", "enter"), facts(p, [fEnter, g], holdings(change))).admitted;
  assert.equal(blocks(G("Verify"), "proofs"), true);
  assert.equal(blocks(G("Done"), "proofs"), false);
  assert.equal(blocks(G("Verify", { archivedAt: 1 }), "proofs"), false);
  assert.equal(blocks(G("Plan"), "proofs"), false);
  assert.equal(blocks(G("Backlog"), "proofs"), false);
  assert.equal(blocks(G("Build"), "proofs"), false);
  // A card that runs Build, moved back to it, still holds (today).
  assert.equal(blocks(G("Build"), "code"), true);
  // Stalled or parked past its start still holds (today).
  assert.equal(blocks(G("Prove", { status: "stalled" }), "proofs"), true);
  assert.equal(blocks(G("Prove", { status: "parked" }), "proofs"), true);
});

test("S4: a card skipping no span stage, and a preset with no skip_if, decide exactly as today", async () => {
  const p = await fixture();
  const gPlan = G("Plan", { status: "complete" });
  const withHolding = admit(req(p, gPlan, "Build", "enter"), facts(p, [F("Prove"), gPlan], holdings("code")));
  const withoutHoldings = admit(req(p, gPlan, "Build", "enter"), facts(p, [F("Prove"), gPlan], new Map()));
  assert.equal(withHolding.admitted, false);
  assert.deepEqual(withHolding, withoutHoldings);
  assert.equal(holdsTouchLock(p, G("Build"), held("code")), true);

  // No skip_if: G holds and waits whatever its change, the same decisions as
  // with the fixture's preset and no holdings at all.
  const plain = await fixture(false);
  const none = new Map<string, CardHolding>();
  const fEnter = F("Plan", { status: "complete" });
  for (const change of ["docs", "proofs", "code"]) {
    assert.equal(touchLockStart(plain, held(change))?.name, "Build", change);
    for (const where of SPAN) {
      assert.equal(holdsTouchLock(plain, G(where), held(change)), true, `${change} ${where}`);
      const d = admit(req(plain, fEnter, "Build", "enter"), facts(plain, [fEnter, G(where)], none));
      const today = admit(req(p, fEnter, "Build", "enter"), facts(p, [fEnter, G(where)], none));
      assert.equal(d.admitted, false, where);
      assert.deepEqual(d, today);
      assert.deepEqual(waitOf(d).heldBy.map((c) => c.number), [2]);
    }
    const cases: [Card, string, Card][] = [
      [G("Plan", { status: "complete" }), "Build", F("Prove")],
      [G("Build", { status: "complete" }), "Prove", F("Prove")],
      [G("Prove", { status: "complete" }), "Verify", F("Verify")],
    ];
    for (const [g, dest, f] of cases) {
      const d = admit(req(plain, g, dest, "enter"), facts(plain, [f, g], none));
      assert.equal(waitOf(d).rule, "touch-lock", dest);
      assert.equal(waitOf(d).summary, SUMMARY, dest);
      assert.equal(waitOf(d).release, RELEASE, dest);
    }
  }
});

test("S5: a card with no holding skips nothing: it holds and waits as today", async () => {
  const p = await fixture();
  const hs = holdings(null);
  assert.equal(touchLockStart(p, undefined)?.name, "Build");
  assert.equal(holdsTouchLock(p, G("Build")), true);
  const fEnter = F("Plan", { status: "complete" });
  assert.equal(admit(req(p, fEnter, "Build", "enter"), facts(p, [fEnter, G("Build")], hs)).admitted, false);
  const gPlan = G("Plan", { status: "complete" });
  const wait = waitOf(admit(req(p, gPlan, "Build", "enter"), facts(p, [F("Prove"), gPlan], hs)));
  assert.equal(wait.rule, "touch-lock");
  assert.deepEqual(wait.heldBy.map((c) => c.number), [1]);
});

test("S6: a stage where nothing runs is never skipped: it is the start after a skipped stage", async () => {
  const p = await presetOf(["Plan", "Build", "Review", "Done"], ["Review", "Done"], {
    Build: { skip_if: { fields: { change: ["proofs"] } } },
  });
  const hs = holdings("proofs");
  assert.equal(touchLockStart(p, held("proofs"))?.name, "Review");
  const gPlan = G("Plan", { status: "complete" });
  assert.deepEqual(admit(req(p, gPlan, "Build", "enter"), facts(p, [F("Review"), gPlan], hs)), { admitted: true });
  const gBuild = G("Build", { status: "complete" });
  const wait = waitOf(admit(req(p, gBuild, "Review", "enter"), facts(p, [F("Review"), gBuild], hs)));
  assert.equal(wait.rule, "touch-lock");
  assert.deepEqual(wait.heldBy.map((c) => c.number), [1]);
  assert.equal(holdsTouchLock(p, G("Review"), held("proofs")), true);
});
