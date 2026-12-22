// A run's launch marks: `capsule-starting` before the spawn, `formation-start`'s
// `startedAt`/`readyAt`/`launchMs`, the end event's `endedAt`, the `dispatched`
// line's stamps, and `show`'s timing read back from the board. The fake launcher
// stands in for mur and shares the board's clock.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { openBoard, type BoardEvent, type BoardService } from "../src/transit/board/index.js";
import {
  createTickEngine,
  formatEntry,
  formatLaunch,
  formatRunDuration,
  utcMillis,
  type TickEngine,
  type TickEntry,
  type TickReport,
} from "../src/transit/run/index.js";
import { cardRuns } from "../src/transit/session/cardRun.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { fakeClock, type FakeClock } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProjectSpec } from "./support/transitRun.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";

const T0 = 1_790_000_000_000;
const LAUNCH_MS = 420;

interface Setup {
  dir: string;
  board: BoardService;
  launcher: FakeLauncher;
  engine: TickEngine;
  clock: FakeClock;
}

/**
 * One clock for the board, the engine and the launcher. Each launch reads its start,
 * then the clock moves on by the launch time, as a real `mur run` takes it to be ready.
 */
async function setup(spec: RunProjectSpec, cards: { title: string; stage: string }[]): Promise<Setup> {
  const clock = fakeClock(T0);
  const project = makeRunProject(spec);
  const board = await openBoard({ projectDir: project.dir, clock });
  const preset = await loadTestPreset(project.presetFile);
  await seedCards(board, cards);
  const launcher = fakeLauncher({ clock, launchMs: LAUNCH_MS, onLaunch: () => clock.advance(LAUNCH_MS) });
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1), clock });
  return { dir: project.dir, board, launcher, engine, clock };
}

function find<K extends TickEntry["kind"]>(report: TickReport, kind: K): Extract<TickEntry, { kind: K }> {
  const entry = report.entries.find((e) => e.kind === kind);
  assert.ok(entry, `no ${kind} entry in ${JSON.stringify(report.entries, null, 2)}`);
  return entry as Extract<TickEntry, { kind: K }>;
}

const payload = (e: BoardEvent) => e.payload as Record<string, unknown>;

test("S1: a one member roster's run writes capsule-starting, then formation-start with the launch stamps, then the claim; its end is stamped", async () => {
  const s = await setup({ workspace: "none", stages: [{ name: "Build" }] }, [{ title: "Teach the dog to sit", stage: "Build" }]);
  try {
    const [card] = await s.board.listCards();
    const roster = path.join(s.dir, "rosters", "capsule");
    const t = await s.engine.tick();
    const dispatched = find(t, "dispatched");

    const events = await s.board.listEvents({ cardId: card.cardId });
    assert.deepEqual(events.map((e) => e.kind), ["capsule-starting", "formation-start", "card-claimed"]);
    const [starting, start, claimed] = events;
    // The member's model comes from its manifest's inference block; roster.yaml sets nothing.
    const memberSettings = [{ name: "lead", entry: true, model: "stub", modelFrom: "manifest", effort: null, effortFrom: null, thinking: null, thinkingFrom: null }];
    const memoryLimit = { bytes: 4 * 1024 ** 3, source: "default" };
    assert.deepEqual(payload(starting), { track: "Build", fence: 1, visit: 1, roster, members: 1, memberSettings, memoryLimit });
    const formationId = s.launcher.launches[0].runId.formationId!;
    assert.deepEqual(payload(start), {
      track: "Build",
      fence: 1,
      formationId,
      roster,
      members: 1,
      memberSettings,
      workspace: null,
      contextId: dispatched.contextId,
      memoryLimit,
      startedAt: T0,
      readyAt: T0 + LAUNCH_MS,
      launchMs: LAUNCH_MS,
      sessions: s.launcher.launches[0].sessions,
    });
    const { startedAt, readyAt, launchMs } = payload(start) as { startedAt: number; readyAt: number; launchMs: number };
    assert.ok(starting.at <= startedAt && startedAt <= readyAt && readyAt <= start.at, JSON.stringify({ starting: starting.at, startedAt, readyAt, start: start.at }));
    assert.equal(launchMs, 420);
    assert.equal(claimed.at, start.at, "the ready mark stays in the claim's transaction");

    assert.equal(dispatched.startedAt, startedAt);
    assert.equal(dispatched.launchMs, 420);
    assert.ok(formatEntry(dispatched).includes(`  started ${utcMillis(startedAt)}  launch 0.42s  fence 1`), formatEntry(dispatched));
    assert.match(formatEntry(dispatched), new RegExp(`^dispatched card 1  Build  ${formationId}  started \\d\\d:\\d\\d:\\d\\d\\.\\d{3} UTC  launch 0\\.42s  fence 1  `));

    const endedAt = T0 + 300_000;
    s.clock.set(endedAt + 1_000);
    s.launcher.end(0, { endedAt });
    await s.engine.tick();
    const stop = (await s.board.listEvents({ cardId: card.cardId })).find((e) => e.kind === "formation-stop")!;
    assert.equal(payload(stop).endedAt, endedAt);

    // show reads the run's timing back from the board.
    const runs = await cardRuns(s.board, (await s.board.getCard(card.cardId))!);
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0].timing, { startedAt: T0, readyAt: T0 + LAUNCH_MS, endedAt });
  } finally {
    await s.board.close();
  }
});

test("S2: a team run's capsule-starting names its roster and members; formation-start carries the stamps", async () => {
  const s = await setup({ workspace: "none", stages: [{ name: "Panel", roster: { path: "../../rosters/panel" } }] }, [{ title: "Panel card", stage: "Panel" }]);
  try {
    const [card] = await s.board.listCards();
    const t = await s.engine.tick();
    const dispatched = find(t, "dispatched");
    const events = await s.board.listEvents({ cardId: card.cardId });
    assert.deepEqual(events.map((e) => e.kind), ["capsule-starting", "formation-start", "card-claimed"]);
    const roster = path.join(s.dir, "rosters", "panel");
    const installed = (name: string, entry: boolean) => ({ name, entry, model: null, modelFrom: null, effort: null, effortFrom: null, thinking: null, thinkingFrom: null });
    const memberSettings = [installed("lead", true), installed("worker", false)];
    assert.deepEqual(payload(events[0]), { track: "Panel", fence: 1, visit: 1, roster, members: 2, memberSettings });
    assert.deepEqual(payload(events[1]), {
      track: "Panel",
      fence: 1,
      formationId: s.launcher.launches[0].runId.formationId,
      roster,
      members: 2,
      memberSettings,
      workspace: null,
      contextId: dispatched.contextId,
      startedAt: T0,
      readyAt: T0 + LAUNCH_MS,
      launchMs: LAUNCH_MS,
      sessions: s.launcher.launches[0].sessions,
    });
    assert.ok(events[0].at <= T0 && T0 + LAUNCH_MS <= events[1].at);
    assert.equal(dispatched.startedAt, T0);
    assert.equal(dispatched.launchMs, LAUNCH_MS);
    s.launcher.end(0, { endedAt: T0 + 5_000 });
    await s.engine.tick();
    const stop = (await s.board.listEvents({ cardId: card.cardId })).find((e) => e.kind === "formation-stop")!;
    assert.equal(payload(stop).endedAt, T0 + 5_000);
  } finally {
    await s.board.close();
  }
});

test("S3: a launch that fails leaves capsule-starting and the stall, and no ready mark or claim", async () => {
  const s = await setup({ workspace: "none", stages: [{ name: "Build" }] }, [{ title: "Teach the dog to sit", stage: "Build" }]);
  try {
    const [card] = await s.board.listCards();
    s.launcher.failNext(new Error("boom"));
    const t = await s.engine.tick();
    assert.match(find(t, "stalled").reason, /^the run did not start:/);
    const events = await s.board.listEvents({ cardId: card.cardId });
    // stallClaimed records what went wrong as an `error` event, then the stall, in one write.
    assert.deepEqual(events.map((e) => e.kind), ["capsule-starting", "error", "card-stalled"]);
    assert.match(String(payload(events[1]).message), /^the run did not start: boom/);
    assert.equal(events.some((e) => e.kind === "formation-start" || e.kind === "card-claimed"), false);
  } finally {
    await s.board.close();
  }
});

test("a script run gets no capsule-starting and no launch stamps; its end is stamped and show times it from script-started", async () => {
  const s = await setup({ workspace: "none", stages: [{ name: "Build", script: { apply: "exit 0" } }] }, [{ title: "Script card", stage: "Build" }]);
  try {
    const [card] = await s.board.listCards();
    const t = await s.engine.tick();
    const dispatched = find(t, "dispatched");
    assert.equal(dispatched.startedAt, null);
    assert.equal(dispatched.launchMs, null);
    assert.doesNotMatch(formatEntry(dispatched), /started|launch/);
    await s.engine.drain();
    await s.engine.tick();
    const events = await s.board.listEvents({ cardId: card.cardId });
    assert.equal(events.some((e) => e.kind === "capsule-starting"), false);
    const started = events.find((e) => e.kind === "script-started")!;
    const done = events.find((e) => e.kind === "script-done")!;
    assert.equal(typeof payload(done).endedAt, "number");
    const runs = await cardRuns(s.board, (await s.board.getCard(card.cardId))!);
    assert.deepEqual(runs[0].timing, { startedAt: started.at, readyAt: null, endedAt: payload(done).endedAt });
  } finally {
    await s.board.close();
  }
});

test("cardRuns: an end event without endedAt falls back to its at; a ready event without stamps gives null", async () => {
  const clock = fakeClock(T0);
  const project = makeRunProject({ workspace: "none", stages: [{ name: "Build" }] });
  const board = await openBoard({ projectDir: project.dir, clock });
  try {
    await seedCards(board, [{ title: "Old run", stage: "Build" }]);
    const [card] = await board.listCards();
    const claim = await board.claim({ cardId: card.cardId, track: "Build", daemonId: dmn(1), ttlMs: 60_000, capsules: 1 });
    assert.ok(claim.claimed);
    const sessionId = "ses_0123456789abcdef0123456789abcdef";
    assert.ok((await board.recordRun(claim.run, { sessionId })).recorded);
    await board.writeFenced(claim.run, (tx) => {
      tx.appendEvent({ cardId: card.cardId, kind: "capsule-spawned", payload: { track: "Build", fence: 1, sessionId, manifest: "/m" } });
    });
    clock.set(T0 + 9_000);
    await board.writeFenced(claim.run, (tx) => {
      tx.appendEvent({
        cardId: card.cardId,
        kind: "capsule-done",
        payload: { track: "Build", fence: 1, sessionId, exitCode: 0, signal: null, stoppedByTransit: null },
      });
    });
    await board.release(claim.run);
    const runs = await cardRuns(board, (await board.getCard(card.cardId))!);
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0].timing, { startedAt: null, readyAt: null, endedAt: T0 + 9_000 });
  } finally {
    await board.close();
  }
});

test("formatLaunch, formatRunDuration and utcMillis", () => {
  assert.equal(formatLaunch(420), "0.42s");
  assert.equal(formatLaunch(1234), "1.23s");
  assert.equal(formatRunDuration(0), "0s");
  assert.equal(formatRunDuration(42_000), "42s");
  assert.equal(formatRunDuration(247_000), "4m07s");
  assert.equal(formatRunDuration(3_840_000), "1h04m");
  assert.equal(formatRunDuration(-5), "0s");
  assert.equal(utcMillis(Date.UTC(2026, 10, 5, 14, 2, 7, 118)), "14:02:07.118 UTC");
  assert.equal(utcMillis(Date.UTC(2026, 10, 5, 0, 0, 0, 5)), "00:00:00.005 UTC");
});
