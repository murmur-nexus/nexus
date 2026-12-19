// A stage's `skip_if` in the tick engine: when the rule holds for a card about
// to be dispatched, the stage does not run for it (no lease, claim, workspace
// or script) and the card moves on to the next stage through that stage's entry
// admission, as an `advanced` move with a `card-advanced` event naming the rule;
// a refused entry leaves the card `complete` with a `card-waiting` event for
// promote. The skipped stage's own `requires` and `requires_fields` are waived.
// Real /bin/sh scripts on a tmpdir board.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { countVisits, openBoard, type BoardEvent, type BoardService } from "../src/transit/board/index.js";
import { defaultRunScript } from "../src/transit/intervene/context.js";
import { formatEventLine } from "../src/transit/intervene/eventLine.js";
import { createTickEngine, formatEntry, type TickEntry } from "../src/transit/run/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { cli, produce, setStageKeys } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, makeTracksProject, seedCards, type StageSpec } from "./support/transitRun.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const DAEMON = dmn(1);
const PROOFS = { fields: { change: "proofs" } };
const PROOFS_RULE = 'change is "proofs"';
const PROOFS_PAYLOAD = { fields: { change: ["proofs"] }, has: [], lacks: [] };

interface World {
  dir: string;
  board: BoardService;
  preset: Preset;
  /** Where the scripts write their markers. */
  mark: string;
  /** One tick, then the runs it launched drained: the tick's entries and the drain's. */
  tick: () => Promise<TickEntry[]>;
  /** Ticks until a tick is idle; every entry, in order. */
  quiet: () => Promise<TickEntry[]>;
  /** Seeds cards at `stage` with field `change` set (none when the value is null). */
  seed: (stage: string, changes: (string | null)[]) => Promise<{ cardId: string; number: number }[]>;
}

function markDir(): string {
  const mark = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-skipif-mark-")));
  made.push(mark);
  return mark;
}

/** `touch "<mark>/<name>-$number"`. */
function touch(mark: string, name: string): string {
  return `touch "${mark}/${name}-$number"`;
}

async function engineWorld(dir: string, presetFile: string, mark: string): Promise<World> {
  const board = await openBoard({ projectDir: dir });
  const preset = await loadTestPreset(presetFile);
  const engine = await createTickEngine({
    board,
    preset,
    projectDir: dir,
    launcher: fakeLauncher(),
    reports: NO_REPORT_STORE,
    daemonId: DAEMON,
    preflight: PASSING_PREFLIGHT,
  });
  const tick = async (): Promise<TickEntry[]> => {
    const entries = (await engine.tick()).entries;
    entries.push(...(await engine.drain()).entries);
    return entries;
  };
  const quiet = async (): Promise<TickEntry[]> => {
    const all: TickEntry[] = [];
    for (let i = 0; i < 30; i++) {
      const report = await engine.tick();
      all.push(...report.entries);
      all.push(...(await engine.drain()).entries);
      if (report.idle) return all;
    }
    throw new Error(`the board did not go quiet:\n${all.map(formatEntry).join("\n")}`);
  };
  const seed = async (stage: string, changes: (string | null)[]) => {
    const cards = await seedCards(
      board,
      changes.map((_, i) => ({ title: `card ${i + 1}`, stage })),
    );
    await board.write((tx) => {
      cards.forEach((c, i) => {
        if (changes[i] !== null) tx.setField(c.cardId, { name: "change", type: "text", value: changes[i] });
      });
    });
    return cards.map((c) => ({ cardId: c.cardId, number: c.number }));
  };
  return { dir, board, preset, mark, tick, quiet, seed };
}

async function world(spec: {
  stages: (mark: string) => StageSpec[];
  keys?: Record<string, Record<string, unknown>>;
  cardFields?: string[];
  deliverableKinds?: string[];
}): Promise<World> {
  const mark = markDir();
  const project = makeRunProject({
    stages: spec.stages(mark),
    cardFields: spec.cardFields ?? ["change"],
    ...(spec.deliverableKinds === undefined ? {} : { deliverableKinds: spec.deliverableKinds }),
  });
  made.push(project.dir, project.workspaceRoot);
  if (spec.keys !== undefined) setStageKeys(project.presetFile, spec.keys);
  return engineWorld(project.dir, project.presetFile, mark);
}

/** Plan, Build (its apply touches `build-<n>`), Test, Done. */
function planBuildTest(mark: string, extra: { build?: Partial<StageSpec>; test?: Partial<StageSpec>; plan?: Partial<StageSpec> } = {}): StageSpec[] {
  return [
    { name: "Plan", script: true, ...extra.plan },
    { name: "Build", script: { apply: touch(mark, "build") }, concurrency: "unlimited", ...extra.build },
    { name: "Test", script: true, concurrency: "unlimited", ...extra.test },
    { name: "Done", roster: null },
  ];
}

function of<K extends TickEntry["kind"]>(entries: TickEntry[], kind: K): Extract<TickEntry, { kind: K }>[] {
  return entries.filter((e) => e.kind === kind) as Extract<TickEntry, { kind: K }>[];
}

function forCard<T extends { cardId: string }>(entries: T[], cardId: string): T[] {
  return entries.filter((e) => e.cardId === cardId);
}

async function events(board: BoardService, cardId: string, kind?: string): Promise<BoardEvent[]> {
  const all = await board.listEvents({ cardId });
  return kind === undefined ? all : all.filter((e) => e.kind === kind);
}

const show = (entries: TickEntry[]) => entries.map(formatEntry).join("\n");

// ── S1 ──────────────────────────────────────────────────────────────────────

test("S1: a card the field rule holds for passes Build without running it; another card runs Build", async () => {
  const w = await world({ stages: (mark) => planBuildTest(mark), keys: { Build: { skip_if: PROOFS } } });
  const [a, b] = await w.seed("Build", ["proofs", "code"]);
  const entries = await w.tick();

  const bypassed = forCard(of(entries, "bypassed"), a!.cardId);
  assert.equal(bypassed.length, 1, show(entries));
  assert.deepEqual(bypassed[0], { kind: "bypassed", cardId: a!.cardId, number: a!.number, stage: "Build", to: "Test", rule: PROOFS_RULE, moved: true });
  assert.equal(formatEntry(bypassed[0]!), `bypassed   card ${a!.number}  Build  skip_if: change is "proofs"; to Test`);
  assert.equal(forCard(of(entries, "dispatched"), a!.cardId).length, 0, show(entries));

  const cardA = await w.board.findCard({ cardId: a!.cardId });
  assert.equal(cardA?.stage, "Test");
  assert.equal(cardA?.status, "idle");
  assert.equal(fs.existsSync(path.join(w.mark, `build-${a!.number}`)), false);
  for (const kind of ["card-claimed", "script-started", "workspace-entered"]) {
    assert.equal((await events(w.board, a!.cardId, kind)).length, 0, kind);
  }
  assert.equal((await w.board.listLeases()).filter((l) => l.cardId === a!.cardId).length, 0);

  const transitions = await w.board.listTransitions(a!.cardId);
  assert.equal(transitions.length, 1);
  const t = transitions[0]!;
  assert.equal(t.fromStage, "Build");
  assert.equal(t.toStage, "Test");
  assert.equal(t.outcome, "advanced");
  assert.equal(t.reportId, null);
  assert.equal(t.resultSummary, 'skipped by skip_if: change is "proofs"');
  assert.equal(t.actor, DAEMON);

  const advanced = await events(w.board, a!.cardId, "card-advanced");
  assert.equal(advanced.length, 1);
  assert.deepEqual(advanced[0]!.payload, { from: "Build", to: "Test", skipRule: PROOFS_RULE, skipIf: PROOFS_PAYLOAD });
  assert.equal(advanced[0]!.needsHuman, false);
  const line = formatEventLine(advanced[0]!);
  assert.ok(line.includes("Build → Test"), line);
  assert.ok(line.includes('skip_if change is "proofs"'), line);

  // B's rule does not hold: it is dispatched at Build and its script ran.
  assert.equal(forCard(of(entries, "dispatched"), b!.cardId).length, 1, show(entries));
  assert.equal(forCard(of(entries, "bypassed"), b!.cardId).length, 0);
  assert.equal(fs.existsSync(path.join(w.mark, `build-${b!.number}`)), true);
});

test("S1 control: without skip_if the same card is dispatched at Build", async () => {
  const w = await world({ stages: (mark) => planBuildTest(mark) });
  const [a] = await w.seed("Build", ["proofs"]);
  const entries = await w.tick();
  assert.equal(of(entries, "bypassed").length, 0, show(entries));
  assert.equal(forCard(of(entries, "dispatched"), a!.cardId).length, 1, show(entries));
  assert.equal(fs.existsSync(path.join(w.mark, `build-${a!.number}`)), true);
});

// ── S2 ──────────────────────────────────────────────────────────────────────

test("S2: has and lacks read the card's current deliverables, less superseded rows and files that are gone", async () => {
  const w = await world({
    stages: (mark) => planBuildTest(mark, { plan: { produces: ["proof-plan", "code-plan"] } }),
    deliverableKinds: ["proof-plan", "code-plan"],
    keys: { Build: { skip_if: { has: ["proof-plan"], lacks: ["code-plan"] } } },
  });
  const [a, b, c, d, e] = await w.seed("Build", [null, null, null, null, null]);
  await produce(w.board, a!.cardId, "Plan", [{ name: "proofs", kind: "proof-plan" }]);
  await produce(w.board, b!.cardId, "Plan", [
    { name: "proofs", kind: "proof-plan" },
    { name: "code", kind: "code-plan" },
  ]);
  // d: a proof-plan, and a code-plan a routed move back superseded.
  await produce(w.board, d!.cardId, "Plan", [{ name: "proofs", kind: "proof-plan" }]);
  await produce(w.board, d!.cardId, "Draft", [{ name: "code", kind: "code-plan" }]);
  await w.board.write((tx) => {
    const t = tx.recordTransition({ cardId: d!.cardId, fromStage: "Build", toStage: "Build", outcome: "routed", actor: DAEMON });
    tx.supersedeDeliverables(d!.cardId, ["Draft"], t.transitionId);
  });
  // e: a proof-plan whose file is gone.
  const gone = path.join(w.mark, "no-such-dir", "proofs.md");
  await produce(w.board, e!.cardId, "Plan", [{ name: "proofs", kind: "proof-plan", uri: gone }]);

  const entries = await w.tick();
  const bypassed = of(entries, "bypassed");
  assert.deepEqual(bypassed.map((x) => x.number).sort(), [a!.number, d!.number].sort(), show(entries));
  for (const x of bypassed) assert.equal(x.rule, 'has "proof-plan"; lacks "code-plan"');
  const dispatched = of(entries, "dispatched").map((x) => x.number).sort();
  assert.deepEqual(dispatched, [b!.number, c!.number, e!.number].sort(), show(entries));
});

// ── S3 ──────────────────────────────────────────────────────────────────────

test("S3: the skipped stage's requires and requires_fields are waived for a card its rule holds for, and only for it", async () => {
  const w = await world({
    stages: (mark) =>
      planBuildTest(mark, { plan: { produces: ["code-plan"] }, build: { requires: ["code-plan"], requiresFields: ["ticket"] } }),
    cardFields: ["change", "ticket"],
    deliverableKinds: ["code-plan"],
    keys: { Build: { skip_if: PROOFS } },
  });
  const [p, c] = await w.seed("Plan", ["proofs", "code"]);
  const entries = await w.quiet();

  const cardP = await w.board.findCard({ cardId: p!.cardId });
  assert.equal(cardP?.stage, "Done", show(entries));
  assert.equal(fs.existsSync(path.join(w.mark, `build-${p!.number}`)), false);
  assert.equal(forCard(of(entries, "bypassed"), p!.cardId).length, 1, show(entries));

  const cardC = await w.board.findCard({ cardId: c!.cardId });
  assert.equal(cardC?.stage, "Plan", show(entries));
  assert.equal(cardC?.status, "complete");
  const waits = await events(w.board, c!.cardId, "card-waiting");
  assert.equal((waits.at(-1)!.payload as Record<string, unknown>).rule, "requires");
  assert.equal((waits.at(-1)!.payload as Record<string, unknown>).skipRule, undefined);
});

// ── S4 ──────────────────────────────────────────────────────────────────────

test("S4: a refused entry into the next stage leaves the card complete in the skipped stage, and promote moves it once admitted", async () => {
  const w = await world({
    stages: (mark) => planBuildTest(mark, { build: { produces: ["build-log"] }, test: { requires: ["build-log"] } }),
    deliverableKinds: ["build-log"],
    keys: { Build: { skip_if: PROOFS } },
  });
  const [a] = await w.seed("Build", ["proofs"]);
  const first = await w.tick();
  const bypassed = of(first, "bypassed");
  assert.equal(bypassed.length, 1, show(first));
  assert.equal(bypassed[0]!.moved, false);
  assert.equal(bypassed[0]!.to, "Test");
  assert.equal(formatEntry(bypassed[0]!), `bypassed   card ${a!.number}  Build  skip_if: change is "proofs"; waits to enter Test`);
  const waiting = of(first, "waiting");
  assert.equal(waiting.length, 1, show(first));
  assert.equal(waiting[0]!.rule, "requires");
  assert.equal(waiting[0]!.point, "enter");
  assert.equal(waiting[0]!.to, "Test");
  assert.ok(first.indexOf(bypassed[0]!) < first.indexOf(waiting[0]!));
  assert.equal(of(first, "dispatched").length, 0, show(first));

  const card = await w.board.findCard({ cardId: a!.cardId });
  assert.equal(card?.stage, "Build");
  assert.equal(card?.status, "complete");
  assert.deepEqual(await w.board.listTransitions(a!.cardId), []);
  const waits = await events(w.board, a!.cardId, "card-waiting");
  assert.equal(waits.length, 1);
  assert.deepEqual(waits[0]!.payload, {
    from: "Build",
    to: "Test",
    rule: "requires",
    reason: waiting[0]!.reason,
    skipRule: PROOFS_RULE,
    skipIf: PROOFS_PAYLOAD,
  });
  const line = formatEventLine(waits[0]!);
  assert.ok(line.includes("rule requires"), line);
  assert.ok(line.includes('skip_if change is "proofs"'), line);

  await produce(w.board, a!.cardId, "Build", [{ name: "log", kind: "build-log" }]);
  const second = await w.tick();
  // Promote moves it into Test; the drained run of Test then moves it on to Done.
  assert.deepEqual(
    of(second, "advanced").map((e) => ({ stage: e.stage, to: e.to })),
    [
      { stage: "Build", to: "Test" },
      { stage: "Test", to: "Done" },
    ],
    show(second),
  );
  assert.equal(of(second, "bypassed").length, 0, show(second));
});

// ── S5 ──────────────────────────────────────────────────────────────────────

test("S5: the skipped stage's post_conditions never apply; the next stage's do", async () => {
  const w = await world({
    stages: (mark) =>
      planBuildTest(mark, {
        build: { produces: ["plan"], postConditions: [{ deliverable_kind: "plan", non_empty: true }] },
        test: { produces: ["report"], postConditions: [{ deliverable_kind: "report", non_empty: true }] },
      }),
    deliverableKinds: ["plan", "report"],
    keys: { Build: { skip_if: PROOFS } },
  });
  const [a] = await w.seed("Build", ["proofs"]);
  const entries = await w.quiet();
  assert.equal(of(entries, "bypassed").length, 1, show(entries));
  const stalledAtBuild = of(entries, "stalled").filter((e) => e.stage === "Build");
  assert.deepEqual(stalledAtBuild, [], show(entries));
  const ended = of(entries, "ended").filter((e) => e.stage === "Test");
  assert.equal(ended.length, 1, show(entries));
  assert.equal(ended[0]!.verdict.guarded, true);
  const card = await w.board.findCard({ cardId: a!.cardId });
  assert.notEqual(card?.stage, "Done");
});

// ── S6 ──────────────────────────────────────────────────────────────────────

test("S6: two skipped stages in a row pass in two ticks, the second waiving its own requires, and nothing launches", async () => {
  const w = await world({
    stages: (mark) => planBuildTest(mark, { build: { produces: ["build-log"] }, test: { requires: ["build-log"] } }),
    deliverableKinds: ["build-log"],
    keys: { Build: { skip_if: PROOFS }, Test: { skip_if: PROOFS } },
  });
  const [a] = await w.seed("Build", ["proofs"]);
  const first = await w.tick();
  assert.deepEqual(of(first, "bypassed").map((e) => [e.stage, e.to, e.moved]), [["Build", "Test", true]], show(first));
  const second = await w.tick();
  assert.deepEqual(of(second, "bypassed").map((e) => [e.stage, e.to, e.moved]), [["Test", "Done", true]], show(second));
  const card = await w.board.findCard({ cardId: a!.cardId });
  assert.equal(card?.stage, "Done");
  assert.equal(card?.status, "idle");
  assert.equal(of([...first, ...second], "dispatched").length, 0);
  for (const kind of ["card-claimed", "script-started", "workspace-entered"]) {
    assert.equal((await events(w.board, a!.cardId, kind)).length, 0, kind);
  }
  assert.deepEqual(
    (await w.board.listTransitions(a!.cardId)).map((t) => [t.fromStage, t.toStage, t.outcome]),
    [
      ["Build", "Test", "advanced"],
      ["Test", "Done", "advanced"],
    ],
  );
});

test("S6: a bypass into a stage at its max_visits stalls the card in the skipped stage, as promote does", async () => {
  const w = await world({
    stages: (mark) => planBuildTest(mark, { test: { maxVisits: 1 } }),
    keys: { Build: { skip_if: PROOFS } },
  });
  const [a] = await w.seed("Build", ["proofs"]);
  await w.board.write((tx) => {
    tx.recordTransition({ cardId: a!.cardId, fromStage: "Build", toStage: "Test", outcome: "advanced", actor: DAEMON });
    tx.recordTransition({ cardId: a!.cardId, fromStage: "Test", toStage: "Build", outcome: "manual", actor: "person" });
  });
  const entries = await w.tick();
  const stalled = of(entries, "stalled");
  assert.equal(stalled.length, 1, show(entries));
  assert.equal(of(entries, "bypassed").length, 0, show(entries));
  assert.equal(of(entries, "dispatched").length, 0, show(entries));
  const reason = `max_visits: entering "Test" again would be visit 2; its max_visits is 1. The run's result: skip_if skipped Build (${PROOFS_RULE})`;
  assert.equal(stalled[0]!.reason, reason);
  const card = await w.board.findCard({ cardId: a!.cardId });
  assert.equal(card?.stage, "Build");
  assert.equal(card?.status, "stalled");
  const stalls = await events(w.board, a!.cardId, "card-stalled");
  assert.equal(stalls.length, 1);
  assert.deepEqual(stalls[0]!.payload, { reason, cap: { stage: "Test", visits: 1, maxVisits: 1, to: "Test" } });
  assert.equal(stalls[0]!.needsHuman, true);
  const last = (await w.board.listTransitions(a!.cardId)).at(-1)!;
  assert.deepEqual([last.fromStage, last.toStage, last.outcome], ["Build", "Build", "stalled"]);
});

// ── S7 ──────────────────────────────────────────────────────────────────────

function scriptExec(apply: string): Record<string, unknown> {
  return { type: "script", apply, reverse: "true" };
}

async function tracksWorld(stages: (mark: string) => Record<string, unknown>[]): Promise<World> {
  const mark = markDir();
  const project = makeTracksProject({ manifests: [], stages: stages(mark), top: { card_fields: [{ name: "change", type: "text" }] } });
  made.push(project.dir, project.workspaceRoot);
  return engineWorld(project.dir, project.presetFile, mark);
}

function fanOut(mark: string): Record<string, unknown>[] {
  return [
    {
      name: "Build",
      mode: "fan_out",
      tracks: [
        { name: "x", executor: scriptExec(touch(mark, "x")) },
        { name: "y", executor: scriptExec(touch(mark, "y")) },
      ],
      advance_on: "executor_success",
      skip_if: PROOFS,
    },
    { name: "Join", join: "all", executor: scriptExec("true"), advance_on: "executor_success" },
    { name: "Done", executor: null, advance_on: "manual" },
  ];
}

test("S7: a fan-out stage is skipped once for the card, and none of its tracks is dispatched", async () => {
  const w = await tracksWorld(fanOut);
  const [a] = await w.seed("Build", ["proofs"]);
  const entries = await w.tick();
  assert.deepEqual(of(entries, "bypassed").map((e) => [e.stage, e.to, e.moved]), [["Build", "Join", true]], show(entries));
  assert.equal(of(entries, "dispatched").length, 0, show(entries));
  assert.equal((await w.board.findCard({ cardId: a!.cardId }))?.stage, "Join");
  assert.equal(fs.existsSync(path.join(w.mark, `x-${a!.number}`)), false);
  assert.equal(fs.existsSync(path.join(w.mark, `y-${a!.number}`)), false);
});

test("S7: a fan-out card with a track resulted in this visit is not skipped; its other track runs", async () => {
  const w = await tracksWorld(fanOut);
  const [a] = await w.seed("Build", ["proofs"]);
  await produce(w.board, a!.cardId, "Build.x", [], { visit: 1 });
  const entries = await w.tick();
  assert.equal(of(entries, "bypassed").length, 0, show(entries));
  assert.deepEqual(of(entries, "dispatched").map((e) => e.address), ["Build.y"], show(entries));
});

test("S7: into a branch stage the card enters on its default track", async () => {
  const w = await tracksWorld((mark) => [
    { name: "Build", executor: scriptExec(touch(mark, "build")), advance_on: "executor_success", skip_if: PROOFS },
    {
      name: "Next",
      mode: "branch",
      default_track: "b",
      tracks: [
        { name: "a", executor: scriptExec("true") },
        { name: "b", executor: scriptExec("true") },
      ],
      advance_on: "executor_success",
    },
    { name: "Done", executor: null, advance_on: "manual" },
  ]);
  const [a] = await w.seed("Build", ["proofs"]);
  const entries = await w.tick();
  const bypassed = of(entries, "bypassed");
  assert.equal(bypassed.length, 1, show(entries));
  assert.equal(bypassed[0]!.to, "Next.b");
  const t = (await w.board.listTransitions(a!.cardId))[0]!;
  assert.deepEqual([t.fromStage, t.fromTrack, t.toStage, t.toTrack], ["Build", null, "Next", "b"]);
  assert.equal(((await events(w.board, a!.cardId, "card-advanced"))[0]!.payload as Record<string, unknown>).to, "Next.b");
  // The next tick runs the default track.
  const next = await w.tick();
  assert.deepEqual(of(next, "dispatched").map((e) => e.address), ["Next.b"], show(next));
});

// ── S8 ──────────────────────────────────────────────────────────────────────

test("S8: a move back past a skipped stage reverses nothing there, and the card is skipped past it again", async () => {
  const w = await world({
    stages: (mark) => [
      { name: "Plan", script: { apply: `echo run >> "${mark}/plan-$number"`, reverse: touch(mark, "plan-rev") }, reverseUnattended: true },
      { name: "Build", script: { apply: touch(mark, "build"), reverse: touch(mark, "build-rev") }, reverseUnattended: true },
      { name: "Test", script: { apply: touch(mark, "test"), reverse: touch(mark, "test-rev") }, reverseUnattended: true },
      { name: "Done", roster: null },
    ],
    keys: { Build: { skip_if: PROOFS } },
  });
  const [a] = await w.seed("Plan", ["proofs"]);
  const n = a!.number;
  const first = await w.quiet();
  assert.equal((await w.board.findCard({ cardId: a!.cardId }))?.stage, "Done", show(first));
  assert.equal(fs.existsSync(path.join(w.mark, `test-${n}`)), true);
  assert.equal(fs.existsSync(path.join(w.mark, `build-${n}`)), false);

  const mv = await cli(w.dir, ["mv", String(n), "Plan", "--yes"], { interventions: { runScript: defaultRunScript } });
  assert.equal(mv.code, 0, mv.err + mv.out);
  assert.equal(fs.existsSync(path.join(w.mark, `test-rev-${n}`)), true, mv.out);
  assert.equal(fs.existsSync(path.join(w.mark, `build-rev-${n}`)), false, mv.out);

  const second = await w.quiet();
  const card = await w.board.findCard({ cardId: a!.cardId });
  assert.equal(card?.stage, "Done", show(second));
  assert.equal(fs.readFileSync(path.join(w.mark, `plan-${n}`), "utf8").trim().split("\n").length, 2);
  assert.equal(fs.existsSync(path.join(w.mark, `build-${n}`)), false);
  const transitions = await w.board.listTransitions(a!.cardId);
  const skips = transitions.filter((t) => t.fromStage === "Build" && t.toStage === "Test" && t.outcome === "advanced");
  assert.equal(skips.length, 2);
  for (const t of skips) assert.equal(t.resultSummary, `skipped by skip_if: ${PROOFS_RULE}`);
  assert.equal(countVisits(card!, transitions).byStage.Build, 2);
});
