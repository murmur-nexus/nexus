// `parent_reset`: a card whose dependency moves back past what a stage waited for goes back to
// that stage, its runs stopped and its results not applied. Real board and /bin/sh scripts.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { parse, stringify } from "yaml";

import { openBoard, type BoardService, type StoredCard } from "../src/transit/board/index.js";
import { createTickEngine, type TickEngine, type TickEntry } from "../src/transit/run/index.js";
import { PARENT_RESET_EVENT, PARENT_PIN_EVENT, standingPins } from "../src/transit/run/parentPins.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { setStageKeys } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type SeedCard, type StageSpec } from "./support/transitRun.js";

const made: string[] = [];
const boards: BoardService[] = [];
after(async () => {
  for (const board of boards) await board.close();
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const STAGES: StageSpec[] = [
  { name: "Plan", script: true, depsMustReachTerminal: true },
  { name: "Build", script: true },
  { name: "Ship", script: true, advanceOn: "manual" },
  { name: "Done", roster: null },
];

interface World {
  board: BoardService;
  cards: StoredCard[];
  dir: string;
  presetFile: string;
  /** What each confirm_check does, and its exit code. Replaceable; "not yet" until then. */
  check: () => Promise<number>;
  /** The preflight probes the engine ran. */
  probed: string[];
  engine: () => Promise<TickEngine>;
  tick: (engine: TickEngine) => Promise<TickEntry[]>;
}

async function world(cards: SeedCard[], opts: { stages?: StageSpec[]; maxResets?: number; off?: boolean; keys?: Record<string, Record<string, unknown>> } = {}): Promise<World> {
  const project = makeRunProject({
    stages: opts.stages ?? STAGES,
    deliverableKinds: ["waiver"],
    ...(opts.off === true ? {} : { parentReset: opts.maxResets === undefined ? {} : { max_resets: opts.maxResets } }),
  });
  made.push(project.dir, project.workspaceRoot);
  if (opts.keys !== undefined) setStageKeys(project.presetFile, opts.keys);
  const board = await openBoard({ projectDir: project.dir });
  boards.push(board);
  const preset = await loadTestPreset(project.presetFile);
  const engine = () =>
    createTickEngine({
      board,
      preset,
      projectDir: project.dir,
      launcher: fakeLauncher(),
      reports: NO_REPORT_STORE,
      daemonId: dmn(1),
      preflight: async (probe) => {
        w.probed.push(probe);
        return PASSING_PREFLIGHT();
      },
      checks: async () => ({ exitCode: await w.check(), signal: null, timedOut: false, stdout: "", stderr: "" }),
    });
  const tick = async (e: TickEngine) => {
    const entries = (await e.tick()).entries;
    return [...entries, ...(await e.drain()).entries];
  };
  const w: World = { board, cards: await seedCards(board, cards), dir: project.dir, presetFile: project.presetFile, check: async () => 1, probed: [], engine, tick };
  return w;
}

/** A person's move, as `mv` records it. */
async function move(w: World, i: number, to: string): Promise<void> {
  await w.board.write((tx) => {
    const card = tx.getCard(w.cards[i].cardId)!;
    tx.moveCard(card.cardId, { stage: to });
    tx.setCardStatus(card.cardId, "idle");
    tx.recordTransition({ cardId: card.cardId, fromStage: card.stage, toStage: to, outcome: "manual", actor: "test" });
  });
}

const at = async (w: World, i: number) => {
  const card = await w.board.getCard(w.cards[i].cardId);
  return `${card.stage} ${card.status}`;
};

const eventsOf = async (w: World, i: number, kind: string) => (await w.board.listEvents({ cardId: w.cards[i].cardId })).filter((e) => e.kind === kind);

/** Ticks until card `i` is at `where`, a stage and a status. */
async function until(w: World, engine: TickEngine, i: number, where: string): Promise<void> {
  for (let n = 0; n < 10 && (await at(w, i)) !== where; n++) await w.tick(engine);
  assert.equal(await at(w, i), where);
}

/** Ticks until card `i` sits complete at Ship. */
const toShip = (w: World, engine: TickEngine, i: number) => until(w, engine, i, "Ship complete");

const PAIR: SeedCard[] = [
  { title: "parent", stage: "Done" },
  { title: "child", stage: "Plan", dependsOn: [0] },
];

test("a parent moved out of Done sends the child back to the stage that waited for it, and it restarts once the parent is Done again", async () => {
  const w = await world(PAIR);
  const engine = await w.engine();
  await toShip(w, engine, 1);
  assert.equal((await eventsOf(w, 1, PARENT_PIN_EVENT)).length, 3);

  await move(w, 0, "Ship");
  const entries = await w.tick(engine);
  assert.ok(entries.some((e) => e.kind === "parent-reset" && e.to === "Plan"));
  assert.equal(await at(w, 1), "Plan idle");
  assert.equal(entries.filter((e) => e.kind === "dispatched" && e.cardId === w.cards[1].cardId).length, 0);

  await move(w, 0, "Done");
  await toShip(w, engine, 1);
  assert.equal((await eventsOf(w, 1, PARENT_RESET_EVENT)).length, 1);
});

test("a parent moved back and forward again while no driver ran is still caught", async () => {
  const w = await world(PAIR);
  await toShip(w, await w.engine(), 1);
  await move(w, 0, "Plan");
  await move(w, 0, "Done");
  const entries = await w.tick(await w.engine());
  assert.ok(entries.some((e) => e.kind === "parent-reset" && e.to === "Plan"));
});

test("a parent that moves back but stays past a stage resets only from the stage it no longer passed", async () => {
  const stages: StageSpec[] = [
    { name: "Build", script: true },
    { name: "Check", script: true },
    { name: "Ship", script: true, advanceOn: "manual", depsMustReachTerminal: true },
    { name: "Done", roster: null },
  ];
  const w = await world([{ title: "parent", stage: "Done" }, { title: "child", stage: "Build", dependsOn: [0] }], { stages });
  const engine = await w.engine();
  await toShip(w, engine, 1);
  await move(w, 0, "Ship");
  await w.tick(engine);
  assert.equal(await at(w, 1), "Ship idle");
});

test("a result that arrives after the parent moved back is not applied, and the run is stopped", async () => {
  const gate = "gate";
  const stages: StageSpec[] = [
    { name: "Plan", script: true, depsMustReachTerminal: true },
    { name: "Build", script: { apply: `while [ ! -e "$HOLD" ]; do sleep 0.05; done` } },
    { name: "Done", roster: null },
  ];
  const w = await world(PAIR, { stages });
  process.env.HOLD = path.join(w.dir, gate);
  const engine = await w.engine();
  await w.tick(engine).catch(() => undefined);
  assert.equal((await engine.tick()).entries.filter((e) => e.kind === "dispatched").length, 1);
  await move(w, 0, "Plan");
  // The run succeeds before any pass sees the move: the result fence alone refuses it.
  fs.writeFileSync(process.env.HOLD, "");
  const entries = (await engine.drain()).entries;
  assert.ok(entries.some((e) => e.kind === "fenced-out" && e.reason === "parent-moved"));
  assert.equal(await at(w, 1), "Build idle");
  await engine.tick();
  assert.equal(await at(w, 1), "Plan idle");
  delete process.env.HOLD;
});

const VERIFY: StageSpec = {
  name: "Verify",
  script: true,
  advanceOn: "external_confirmation",
  confirmedBy: "verified",
  confirmCheck: { command: "injected" },
};

/** One tick whose confirm_check first runs `during`, after the tick's resets, then exits `code`. */
async function tickMoving(w: World, engine: TickEngine, code: number, during: () => Promise<void>): Promise<TickEntry[]> {
  let ran = 0;
  w.check = async () => {
    if (ran++ === 0) await during();
    return code;
  };
  const { entries } = await engine.tick();
  assert.equal(ran, 1);
  w.check = async () => 1;
  return entries;
}

const resetTo = (w: World, i: number, entries: TickEntry[]) =>
  entries.flatMap((e) => (e.kind === "parent-reset" && e.cardId === w.cards[i].cardId ? [e.to] : []));

test("a card confirmed while its parent moved back and forward again stays awaiting, and the next pass resets it", async () => {
  const stages: StageSpec[] = [{ name: "Build", script: true, depsMustReachTerminal: true }, VERIFY, { name: "Done", roster: null }];
  const w = await world([{ title: "parent", stage: "Done" }, { title: "child", stage: "Build", dependsOn: [0] }], { stages });
  const engine = await w.engine();
  await until(w, engine, 1, "Verify awaiting");

  const entries = await tickMoving(w, engine, 0, async () => {
    await move(w, 0, "Build");
    await move(w, 0, "Done");
  });
  assert.ok(entries.some((e) => e.kind === "checked" && e.result === "confirmed"));
  assert.equal(entries.filter((e) => e.kind === "confirmed").length, 0);
  assert.equal(await at(w, 1), "Verify awaiting");

  assert.deepEqual(resetTo(w, 1, await w.tick(engine)), ["Build"]);
  // The confirmation of the stale work does not confirm the work done again.
  await until(w, engine, 1, "Verify awaiting");
  await w.tick(engine);
  assert.equal(await at(w, 1), "Verify awaiting");
  await w.board.appendDomainEvent({ name: "verified", cardId: w.cards[1].cardId }, { needsHumanNames: [] });
  await until(w, engine, 1, "Done idle");
});

test("a card confirmed at the last stage while its parent moved back does not finish before its parent", async () => {
  const stages: StageSpec[] = [{ name: "Build", script: true, depsMustReachTerminal: true }, VERIFY];
  const w = await world([{ title: "parent", stage: "Verify" }, { title: "child", stage: "Build", dependsOn: [0] }], { stages });
  await w.board.write((tx) => tx.setCardStatus(w.cards[0].cardId, "complete"));
  const engine = await w.engine();
  await until(w, engine, 1, "Verify awaiting");

  await tickMoving(w, engine, 0, () => move(w, 0, "Build"));
  assert.equal(await at(w, 1), "Verify awaiting");

  assert.deepEqual(resetTo(w, 1, await w.tick(engine)), ["Build"]);
  assert.equal(await at(w, 1), "Build idle");
  w.check = async () => 0;
  await until(w, engine, 0, "Verify complete");
  assert.notEqual(await at(w, 1), "Verify complete");
  await until(w, engine, 1, "Verify complete");
});

/**
 * A child at Check whose parent moves back and forward again in a tick, after
 * its resets: the confirm_check of a third card moves it. `status` is the
 * child's before that tick.
 */
async function movedMidTick(status: "idle" | "complete", keys: Record<string, unknown> = {}): Promise<{ w: World; engine: TickEngine; entries: TickEntry[] }> {
  const stages: StageSpec[] = [
    { name: "Build", script: true, depsMustReachTerminal: true },
    { name: "Check", script: true },
    VERIFY,
    { name: "Done", roster: null },
  ];
  const cards: SeedCard[] = [{ title: "parent", stage: "Done" }, { title: "child", stage: "Build", dependsOn: [0] }, { title: "other", stage: "Verify" }];
  const w = await world(cards, { stages, keys: { Check: keys } });
  const engine = await w.engine();
  await w.tick(engine);
  assert.equal(await at(w, 1), "Check idle");
  assert.equal(await at(w, 2), "Verify awaiting");
  await w.board.write((tx) => tx.setCardStatus(w.cards[1].cardId, status));
  const entries = await tickMoving(w, engine, 1, async () => {
    await move(w, 0, "Build");
    await move(w, 0, "Done");
  });
  return { w, engine, entries: entries.filter((e) => "cardId" in e && e.cardId === w.cards[1].cardId) };
}

test("a complete card is not promoted on work that became stale in the same tick", async () => {
  const { w, engine, entries } = await movedMidTick("complete");
  assert.deepEqual(entries, []);
  assert.equal(await at(w, 1), "Check complete");
  assert.deepEqual(resetTo(w, 1, await w.tick(engine)), ["Build"]);
});

test("a stage's skip_if does not move a card on whose work became stale in the same tick", async () => {
  const { w, engine, entries } = await movedMidTick("idle", { skip_if: { lacks: ["waiver"] } });
  assert.deepEqual(entries, []);
  assert.equal(await at(w, 1), "Check idle");
  assert.deepEqual(resetTo(w, 1, await w.tick(engine)), ["Build"]);
});

test("a run is given up before its preflight when the card's work became stale in the same tick", async () => {
  const { w, engine, entries } = await movedMidTick("idle", { preflight: ["network"] });
  assert.deepEqual(entries, []);
  assert.deepEqual(w.probed, []);
  assert.equal(await at(w, 1), "Check idle");
  assert.deepEqual(resetTo(w, 1, await w.tick(engine)), ["Build"]);
});

test("a chain resets together, a finished child is raised once and not moved", async () => {
  const w = await world([
    { title: "root", stage: "Done" },
    { title: "middle", stage: "Plan", dependsOn: [0] },
    { title: "leaf", stage: "Plan", dependsOn: [1] },
  ]);
  const engine = await w.engine();
  await toShip(w, engine, 1);
  await move(w, 1, "Done");
  await toShip(w, engine, 2);
  await move(w, 0, "Build");
  await w.tick(engine);
  await w.tick(engine);
  assert.equal(await at(w, 1), "Done idle");
  assert.equal((await eventsOf(w, 1, PARENT_RESET_EVENT)).length, 1);
  assert.ok((await w.board.needsHuman()).some((n) => n.cardId === w.cards[1].cardId));
  // The finished middle card still is where the leaf needs it.
  assert.equal(await at(w, 2), "Ship complete");
  await move(w, 1, "Plan");
  await w.tick(engine);
  assert.equal(await at(w, 2), "Plan idle");
});

test("a chain of unfinished cards goes back in one pass, waits, and comes back once the root passes again", async () => {
  const stages: StageSpec[] = [
    { name: "Build", script: true },
    { name: "Check", script: true },
    { name: "Ship", script: true, advanceOn: "manual" },
    { name: "Done", roster: null },
  ];
  // The leaf is created before the card it depends on, so creation order is not the chain's order.
  const w = await world([{ title: "root", stage: "Ship" }, { title: "leaf", stage: "Build" }, { title: "middle", stage: "Build", dependsOn: [0] }], { stages });
  const [ROOT, LEAF, MIDDLE] = [0, 1, 2];
  await w.board.write((tx) => tx.addDependency(w.cards[LEAF].cardId, w.cards[MIDDLE].cardId));
  const engine = await w.engine();
  const settled = ["Ship complete", "Check complete", "Build complete"];
  const now = () => Promise.all([ROOT, MIDDLE, LEAF].map((i) => at(w, i)));
  const settle = async () => {
    for (let n = 0; n < 10 && (await now()).join() !== settled.join(); n++) await w.tick(engine);
    assert.deepEqual(await now(), settled);
  };
  await settle();
  const middle = w.cards[MIDDLE].cardId;
  await w.board.write((tx) => {
    const report = tx.recordReport({ cardId: middle, stage: "Check", scriptId: "scr_checked", outcome: "success", visit: 1 });
    tx.addDeliverable({ cardId: middle, name: "result", kind: "doc", uri: "https://example.test/result", producedBy: "Check", reportId: report.reportId });
  });
  assert.equal((await w.board.listDeliverables(middle)).length, 1);

  await move(w, ROOT, "Build");
  await w.board.write((tx) => tx.setCardStatus(w.cards[ROOT].cardId, "parked"));
  const resets = (await w.tick(engine)).flatMap((e) => (e.kind === "parent-reset" ? [e.cardId] : []));
  assert.deepEqual(resets.sort(), [middle, w.cards[LEAF].cardId].sort());
  const waiting = ["Build parked", "Build idle", "Build idle"];
  assert.deepEqual(await now(), waiting);
  assert.deepEqual(await w.board.listDeliverables(middle), []);
  await w.tick(engine);
  await w.tick(engine);
  assert.deepEqual(await now(), waiting);

  await w.board.write((tx) => tx.setCardStatus(w.cards[ROOT].cardId, "idle"));
  await settle();
  assert.equal((await eventsOf(w, LEAF, PARENT_RESET_EVENT)).length, 1);
});

test("past max_resets the card goes back and stalls; a parked card goes back and stays parked", async () => {
  const w = await world([...PAIR, { title: "parked", stage: "Plan", dependsOn: [0] }], { maxResets: 1 });
  const engine = await w.engine();
  await toShip(w, engine, 1);
  await toShip(w, engine, 2);
  await w.board.write((tx) => tx.setCardStatus(w.cards[2].cardId, "parked"));
  await move(w, 0, "Plan");
  await w.tick(engine);
  assert.equal(await at(w, 2), "Plan parked");
  await move(w, 0, "Done");
  await toShip(w, engine, 1);
  await move(w, 0, "Plan");
  await w.tick(engine);
  assert.equal(await at(w, 1), "Plan stalled");
  assert.match((await w.board.needsHuman()).find((n) => n.cardId === w.cards[1].cardId)!.reason, /max_resets is 1/);
});

test("a stalled card goes back, stays stalled and keeps its open item", async () => {
  const w = await world(PAIR);
  const engine = await w.engine();
  await toShip(w, engine, 1);
  const cardId = w.cards[1].cardId;
  await w.board.write((tx) => {
    tx.setCardStatus(cardId, "stalled");
    tx.appendEvent({ cardId, kind: "card-stalled", payload: { reason: "look at this" }, needsHuman: true, reason: "look at this" });
  });
  await move(w, 0, "Plan");
  await w.tick(engine);
  assert.equal(await at(w, 1), "Plan stalled");
  assert.deepEqual((await w.board.needsHuman()).filter((n) => n.cardId === cardId).map((n) => n.reason), ["look at this"]);
});

test("a card another process holds a lease on is left for a later pass", async () => {
  const w = await world(PAIR);
  const engine = await w.engine();
  await toShip(w, engine, 1);
  const claim = await w.board.claim({ cardId: w.cards[1].cardId, track: "Ship", daemonId: dmn(2), ttlMs: 60_000, capsules: 0, stageConcurrency: null, projectMaxCapsules: null });
  assert.ok(claim.claimed);
  await move(w, 0, "Plan");
  assert.equal((await w.tick(engine)).filter((e) => e.kind === "parent-reset").length, 0);
  assert.equal(await at(w, 1), "Ship complete");
  await w.board.release(claim.run);
  await w.tick(engine);
  assert.equal(await at(w, 1), "Plan idle");
});

test("without parent_reset a parent moving back changes nothing downstream and nothing is pinned", async () => {
  const w = await world(PAIR, { off: true });
  const engine = await w.engine();
  await toShip(w, engine, 1);
  await move(w, 0, "Plan");
  await w.tick(engine);
  assert.equal(await at(w, 1), "Ship complete");
  assert.equal((await eventsOf(w, 1, PARENT_PIN_EVENT)).length, 0);
});

test("parent_reset takes a mapping with a positive max_resets", async () => {
  const project = makeRunProject({ stages: STAGES, parentReset: { max_resets: 0 } });
  made.push(project.dir, project.workspaceRoot);
  await assert.rejects(loadTestPreset(project.presetFile), /max_resets must be a positive integer/);
});

test("a run at an earlier stage drops what later stages pinned", async () => {
  const project = makeRunProject({ stages: STAGES, parentReset: {} });
  made.push(project.dir, project.workspaceRoot);
  const preset = await loadTestPreset(project.presetFile);
  const pinned = (stage: string, visit: number) => ({ kind: PARENT_PIN_EVENT, payload: { stage, visit, parents: [{ cardId: "crd_1", passage: stage }] } });
  const pins = standingPins(preset, [pinned("Plan", 1), pinned("Build", 1), pinned("Ship", 1), pinned("Build", 2)]);
  assert.deepEqual([...pins.keys()], ["Plan", "Build"]);
});

const CHECKED: StageSpec[] = [
  { name: "Build", script: true, depsMustReachTerminal: true },
  { name: "Check", script: true },
  { name: "Ship", script: true, advanceOn: "manual" },
  { name: "Done", roster: null },
];

/** The preset of `w` with its Check stage removed, or renamed to `to`. */
async function withoutCheck(w: World, to: string | null) {
  const file = path.join(w.dir, "reloaded.yaml");
  const raw = parse(fs.readFileSync(w.presetFile, "utf8")) as { stages: { name: string }[] };
  raw.stages = raw.stages.flatMap((s) => (s.name !== "Check" ? [s] : to === null ? [] : [{ ...s, name: to }]));
  fs.writeFileSync(file, stringify(raw));
  return loadTestPreset(file);
}

for (const [change, to] of [
  ["removed", null],
  ["renamed", "Verify"],
] as const) {
  test(`after a stage is ${change} in the preset, the edit resets nothing and a parent moved back still does`, async () => {
    const w = await world(
      [
        { title: "parent", stage: "Done" },
        { title: "child", stage: "Build", dependsOn: [0] },
        { title: "finished child", stage: "Build", dependsOn: [0] },
      ],
      { stages: CHECKED },
    );
    const engine = await w.engine();
    await toShip(w, engine, 1);
    await toShip(w, engine, 2);
    await move(w, 2, "Done");

    engine.usePreset(await withoutCheck(w, to));
    await w.tick(engine);
    assert.equal((await eventsOf(w, 1, PARENT_RESET_EVENT)).length, 0);
    assert.equal((await eventsOf(w, 2, PARENT_RESET_EVENT)).length, 0);

    await move(w, 0, "Build");
    await move(w, 0, "Done");
    const entries = await w.tick(engine);
    assert.ok(entries.some((e) => e.kind === "parent-reset" && e.cardId === w.cards[1].cardId && e.to === "Build"));
  });
}
