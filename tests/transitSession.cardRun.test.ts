// Which run a card has at its stage, from a real board: leases claimed, recorded and
// released through BoardService, and `card-claimed` events carrying a workspace.
import { test } from "node:test";
import assert from "node:assert/strict";

import { openBoard, type BoardService, type Card, type RunToken } from "../src/transit/board/index.js";
import { cardRuns, pickRun, type CardRun } from "../src/transit/session/cardRun.js";
import { formationId } from "./support/capsuleRecord.js";
import { hex32 } from "./support/fakeLauncher.js";
import { fakeClock, makeProject, type FakeClock } from "./support/transitBoard.js";
import { dmn } from "./support/transitRun.js";

const T0 = 1_790_000_000_000;
const TTL = 60_000;
const ses = (n: number) => `ses_${hex32(n)}`;

async function withCard(
  fn: (board: BoardService, clock: FakeClock, card: () => Promise<Card>) => Promise<void>,
  stage = "Build",
): Promise<void> {
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: makeProject("session-cardrun"), clock });
  try {
    const { cardId } = await board.write((tx) => tx.createCard({ title: "c", stage }));
    await fn(board, clock, () => board.getCard(cardId));
  } finally {
    await board.close();
  }
}

async function claim(board: BoardService, cardId: string, track: string, n = 1): Promise<RunToken> {
  const result = await board.claim({ cardId, track, daemonId: dmn(n), ttlMs: TTL, capsules: 1 });
  assert.equal(result.claimed, true, JSON.stringify(result));
  return (result as { run: RunToken }).run;
}

async function claimed(
  board: BoardService,
  run: RunToken,
  id: { sessionId: string } | { formationId: string },
  workspace: string | null,
  contextId?: string,
) {
  await board.recordRun(run, id);
  await board.write((tx) =>
    tx.appendEvent({
      cardId: run.cardId,
      kind: "card-claimed",
      payload: { track: run.track, fence: run.fence, ...id, ...(contextId === undefined ? {} : { contextId }), workspace },
    }),
  );
}

const ctx = (n: number) => `ctx_${hex32(n)}`;

const NO_TIMING = { startedAt: null, readyAt: null, endedAt: null };

test("a card with no lease has no runs", async () => {
  await withCard(async (board, _clock, card) => {
    assert.deepEqual(await cardRuns(board, await card()), []);
  });
});

test("a live lease names its session and the event's workspace; released, the row keeps the id", async () => {
  await withCard(async (board, clock, card) => {
    const c = await card();
    const run = await claim(board, c.cardId, "Build");
    // An older claim event for another session, then this run's: the newest naming the id wins.
    await board.write((tx) =>
      tx.appendEvent({ cardId: c.cardId, kind: "card-claimed", payload: { track: "Build", sessionId: ses(9), workspace: "/ws/old" } }),
    );
    await claimed(board, run, { sessionId: ses(1) }, "/ws/one");
    assert.deepEqual(await cardRuns(board, await card()), [
      { address: "Build", live: true, id: { kind: "session", sessionId: ses(1) }, acquiredAt: T0, workspace: "/ws/one", output: null, contextId: null, timing: NO_TIMING, model: null, modelFrom: null, effort: null, effortFrom: null, thinking: null, thinkingFrom: null, entrySessionId: ses(1) },
    ]);

    clock.advance(1000);
    await board.release(run);
    assert.deepEqual(await cardRuns(board, await card()), [
      { address: "Build", live: false, id: { kind: "session", sessionId: ses(1) }, acquiredAt: T0, workspace: "/ws/one", output: null, contextId: null, timing: NO_TIMING, model: null, modelFrom: null, effort: null, effortFrom: null, thinking: null, thinkingFrom: null, entrySessionId: ses(1) },
    ]);
  });
});

test("a run with no claim event, or one whose workspace is null, has a null workspace", async () => {
  await withCard(async (board, _clock, card) => {
    const c = await card();
    const run = await claim(board, c.cardId, "Build");
    await board.recordRun(run, { sessionId: ses(2) });
    assert.equal((await cardRuns(board, c))[0].workspace, null);
    await board.write((tx) =>
      tx.appendEvent({ cardId: c.cardId, kind: "card-claimed", payload: { track: "Build", sessionId: ses(2), workspace: null } }),
    );
    assert.equal((await cardRuns(board, c))[0].workspace, null);
  });
});

test("a run's context is the newest claim naming it; null when that claim has none or no claim names it", async () => {
  await withCard(async (board, _clock, card) => {
    const c = await card();
    const run = await claim(board, c.cardId, "Build");
    await board.recordRun(run, { sessionId: ses(6) });
    assert.equal((await cardRuns(board, c))[0].contextId, null);
    // Another session's claim names a context; it is not this run's.
    await board.write((tx) =>
      tx.appendEvent({ cardId: c.cardId, kind: "card-claimed", payload: { track: "Build", sessionId: ses(9), contextId: ctx(9) } }),
    );
    assert.equal((await cardRuns(board, c))[0].contextId, null);
    await board.write((tx) =>
      tx.appendEvent({ cardId: c.cardId, kind: "card-claimed", payload: { track: "Build", sessionId: ses(6), contextId: ctx(1) } }),
    );
    assert.equal((await cardRuns(board, c))[0].contextId, ctx(1));
    await board.write((tx) =>
      tx.appendEvent({ cardId: c.cardId, kind: "card-claimed", payload: { track: "Build", sessionId: ses(6), contextId: ctx(2) } }),
    );
    assert.equal((await cardRuns(board, c))[0].contextId, ctx(2));
    // The newest claim naming the run has no context (a team's, a script's): null, not an older one's.
    await board.write((tx) => tx.appendEvent({ cardId: c.cardId, kind: "card-claimed", payload: { track: "Build", sessionId: ses(6) } }));
    assert.equal((await cardRuns(board, c))[0].contextId, null);
  });
});

test("a released run keeps the context its claim recorded", async () => {
  await withCard(async (board, _clock, card) => {
    const c = await card();
    const run = await claim(board, c.cardId, "Build");
    await claimed(board, run, { sessionId: ses(7) }, "/ws/seven", ctx(7));
    await board.release(run);
    assert.deepEqual(await cardRuns(board, await card()), [
      { address: "Build", live: false, id: { kind: "session", sessionId: ses(7) }, acquiredAt: T0, workspace: "/ws/seven", output: null, contextId: ctx(7), timing: NO_TIMING, model: null, modelFrom: null, effort: null, effortFrom: null, thinking: null, thinkingFrom: null, entrySessionId: ses(7) },
    ]);
  });
});

test("a run's model, effort and thinking come from its capsule-spawned, each pair null where none is recorded (6a489f68)", async () => {
  await withCard(async (board, _clock, card) => {
    const c = await card();
    const run = await claim(board, c.cardId, "Build");
    await claimed(board, run, { sessionId: ses(8) }, "/ws/eight");
    await board.write((tx) =>
      tx.appendEvent({
        cardId: c.cardId,
        kind: "capsule-spawned",
        payload: {
          track: "Build",
          fence: run.fence,
          sessionId: ses(8),
          manifest: "/m.yaml",
          model: "haiku",
          modelFrom: "preset",
          effort: null,
          effortFrom: null,
          thinking: "enabled",
          thinkingFrom: "preset",
        },
      }),
    );
    const [one] = await cardRuns(board, await card());
    assert.deepEqual(
      [one.model, one.modelFrom, one.effort, one.effortFrom, one.thinking, one.thinkingFrom],
      ["haiku", "preset", null, null, "enabled", "preset"],
    );
    // A start that named a value with no known source is not believed.
    await board.write((tx) =>
      tx.appendEvent({
        cardId: c.cardId,
        kind: "capsule-spawned",
        payload: { track: "Build", fence: run.fence, sessionId: ses(8), model: "sonnet", modelFrom: "manifest", effort: "low", effortFrom: "guess", thinking: "enabled" },
      }),
    );
    const [two] = await cardRuns(board, await card());
    assert.deepEqual(
      [two.model, two.modelFrom, two.effort, two.effortFrom, two.thinking, two.thinkingFrom],
      ["sonnet", "manifest", null, null, null, null],
    );
  });
});

test("a lease on an earlier stage is ignored", async () => {
  await withCard(async (board, _clock, card) => {
    const c = await card();
    const run = await claim(board, c.cardId, "Design");
    await claimed(board, run, { sessionId: ses(3) }, null);
    await board.release(run);
    await board.write((tx) => tx.moveCard(c.cardId, { stage: "Build" }));
    assert.deepEqual(await cardRuns(board, await card()), []);
  }, "Design");
});

test("a claimed row with no id is a live run with a null id, and is dropped once released", async () => {
  await withCard(async (board, _clock, card) => {
    const c = await card();
    const run = await claim(board, c.cardId, "Build");
    assert.deepEqual(await cardRuns(board, await card()), [
      { address: "Build", live: true, id: null, acquiredAt: T0, workspace: null, output: null, contextId: null, timing: NO_TIMING, model: null, modelFrom: null, effort: null, effortFrom: null, thinking: null, thinkingFrom: null, entrySessionId: null },
    ]);
    await board.release(run);
    assert.deepEqual(await cardRuns(board, await card()), []);
  });
});

test("two live fan-out tracks are two runs, live first, newest claim first", async () => {
  await withCard(async (board, clock, card) => {
    const c = await card();
    const old = await claim(board, c.cardId, "Build.c");
    await claimed(board, old, { sessionId: ses(4) }, null);
    await board.release(old);
    clock.advance(1000);
    const a = await claim(board, c.cardId, "Build.a");
    await claimed(board, a, { sessionId: ses(5) }, "/ws/a");
    clock.advance(1000);
    const b = await claim(board, c.cardId, "Build.b");
    await claimed(board, b, { formationId: formationId("b") }, null);
    const runs = await cardRuns(board, await card());
    assert.deepEqual(
      runs.map((r) => [r.address, r.live]),
      [["Build.b", true], ["Build.a", true], ["Build.c", false]],
    );
    assert.deepEqual(runs[0].id, { kind: "formation", formationId: formationId("b") });
  });
});

const card12 = { number: 12, stage: "Build" };
const run = (address: string, sessionId: string | null): CardRun => ({
  address,
  live: true,
  id: sessionId === null ? null : { kind: "session", sessionId },
  acquiredAt: T0,
  workspace: null,
  output: null,
  contextId: null,
  timing: NO_TIMING,
  model: null,
  modelFrom: null,
  effort: null,
  effortFrom: null,
  thinking: null,
  thinkingFrom: null,
  entrySessionId: null,
});

test("pickRun picks the only run, matches --track as an address or a track name, and refuses in words", () => {
  const only = run("Build", ses(1));
  assert.deepEqual(pickRun([only], card12, undefined, "live"), { run: only });

  const a = run("Build.a", ses(1));
  const b = run("Build.b", null);
  assert.deepEqual(pickRun([a, b], card12, "Build.b", "live"), { run: b });
  assert.deepEqual(pickRun([a, b], card12, "a", "live"), { run: a });
  assert.deepEqual(pickRun([a, b], card12, "z", "live"), {
    refused: `card 12 has no live run on track "z"; its runs: Build.a, Build.b`,
  });
  assert.deepEqual(pickRun([a, b], card12, undefined, "live"), {
    refused: `card 12 has 2 runs at Build; name one with --track:\n  Build.a  ${ses(1)}\n  Build.b  not launched yet`,
  });
  assert.deepEqual(pickRun([], card12, "a", "stopped"), { refused: `card 12 has no stopped run on track "a"; its runs: none` });
});
