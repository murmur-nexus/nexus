// S19: a person's lease. `seize` takes a key whoever holds it, advances the
// fence so the old holder's token is stale at once, and keeps the row's run.
import { test } from "node:test";
import assert from "node:assert/strict";

import { BoardNotFoundError, BoardStaleFenceError, openBoard } from "../src/transit/board/index.js";
import { interventionDaemonId, INTERVENTION_TTL_MS } from "../src/transit/intervene/context.js";
import { daemonIdFor } from "../src/transit/run/index.js";
import { fakeClock, makeProject } from "./support/transitBoard.js";
import { dmn } from "./support/transitRun.js";

const T0 = 1_790_000_000_000;

test("seize fences out a live holder, keeps the row's session, and releases to a row that still names it", async () => {
  const dir = makeProject("seize");
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: dir, clock });
  try {
    const card = await board.write((tx) => tx.createCard({ title: "c", stage: "Work" }));
    const claim = await board.claim({ cardId: card.cardId, track: "Work", daemonId: dmn(1), ttlMs: 60_000, capsules: 1 });
    assert.ok(claim.claimed);
    const old = claim.run;
    assert.deepEqual(await board.recordRun(old, { sessionId: "ses_one" }), { recorded: true });
    const before = await board.getLease(card.cardId, "Work");

    clock.advance(1000);
    const person = interventionDaemonId(dir);
    const seized = await board.seize({ cardId: card.cardId, track: "Work", daemonId: person, ttlMs: INTERVENTION_TTL_MS });
    assert.deepEqual(seized.previous, before);
    assert.equal(seized.run.fence, old.fence + 1);
    assert.equal(seized.run.daemonId, person);
    assert.equal(seized.expiresAt, T0 + 1000 + INTERVENTION_TTL_MS);
    const row = await board.getLease(card.cardId, "Work");
    assert.equal(row!.capsules, 0);
    assert.equal(row!.sessionId, "ses_one");
    assert.equal(row!.acquiredAt, T0 + 1000);
    assert.equal(await board.isRunning(card.cardId), true);

    assert.deepEqual(await board.heartbeat(old, 60_000), { held: false });
    assert.deepEqual(await board.recordRun(old, { sessionId: "ses_two" }), { recorded: false });
    assert.deepEqual(await board.release(old), { released: false });
    await assert.rejects(
      board.writeFenced(old, (tx) => tx.setCardStatus(card.cardId, "parked")),
      (err: unknown) => err instanceof BoardStaleFenceError && err.reason === "fence-advanced",
    );
    assert.equal((await board.getCard(card.cardId)).status, "idle");

    assert.deepEqual(await board.release(seized.run), { released: true });
    const released = await board.getLease(card.cardId, "Work");
    assert.equal(released!.daemonId, null);
    assert.equal(released!.sessionId, "ses_one");
    assert.equal(await board.isRunning(card.cardId), false);
  } finally {
    await board.close();
  }
});

test("a key never claimed gets its permanent row at fence 1; bad input and unknown cards are refused", async () => {
  const dir = makeProject("seize-new");
  const board = await openBoard({ projectDir: dir, clock: fakeClock(T0) });
  try {
    const card = await board.write((tx) => tx.createCard({ title: "c", stage: "Work" }));
    const person = interventionDaemonId(dir);
    const seized = await board.seize({ cardId: card.cardId, track: "Work.a", daemonId: person, ttlMs: 1000 });
    assert.equal(seized.previous, null);
    assert.equal(seized.run.fence, 1);
    assert.equal((await board.getLease(card.cardId, "Work.a"))!.fence, 1);

    await assert.rejects(board.seize({ cardId: card.cardId, track: "Work", daemonId: "dmn_nope", ttlMs: 1000 }), TypeError);
    await assert.rejects(board.seize({ cardId: card.cardId, track: "Work", daemonId: person, ttlMs: 0 }), TypeError);
    await assert.rejects(
      board.seize({ cardId: "crd_0000000000007000800000000000000a", track: "Work", daemonId: person, ttlMs: 1000 }),
      BoardNotFoundError,
    );
  } finally {
    await board.close();
  }
});

test("the intervention daemon id is stable per project and never the driver's", () => {
  const dir = makeProject("seize-id");
  const id = interventionDaemonId(dir);
  assert.match(id, /^dmn_[0-9a-f]{32}$/);
  assert.equal(interventionDaemonId(dir), id);
  assert.notEqual(id, daemonIdFor(dir));
  assert.notEqual(id, interventionDaemonId(makeProject("seize-id-other")));
});

test("S11: seized is false after a claim, true after a seize and after its release, and false again after the next claim", async () => {
  const dir = makeProject("seize-flag");
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: dir, clock });
  try {
    const card = await board.write((tx) => tx.createCard({ title: "c", stage: "Work" }));
    const first = await board.claim({ cardId: card.cardId, track: "Work", daemonId: dmn(1), ttlMs: 60_000, capsules: 1 });
    assert.ok(first.claimed);
    assert.equal((await board.getLease(card.cardId, "Work"))!.seized, false);

    const seized = await board.seize({ cardId: card.cardId, track: "Work", daemonId: interventionDaemonId(dir), ttlMs: INTERVENTION_TTL_MS });
    assert.equal((await board.getLease(card.cardId, "Work"))!.seized, true);
    // heartbeat and recordRun leave it alone.
    assert.deepEqual((await board.heartbeat(seized.run, INTERVENTION_TTL_MS)).held, true);
    assert.deepEqual(await board.recordRun(seized.run, { sessionId: "ses_seized" }), { recorded: true });
    assert.equal((await board.getLease(card.cardId, "Work"))!.seized, true);
    assert.deepEqual(await board.release(seized.run), { released: true });
    const released = (await board.getLease(card.cardId, "Work"))!;
    assert.deepEqual([released.daemonId, released.seized, released.fence], [null, true, 2]);

    const next = await board.claim({ cardId: card.cardId, track: "Work", daemonId: dmn(1), ttlMs: 60_000, capsules: 1 });
    assert.ok(next.claimed);
    const reclaimed = (await board.getLease(card.cardId, "Work"))!;
    assert.deepEqual([reclaimed.seized, reclaimed.fence], [false, 3]);
  } finally {
    await board.close();
  }
});
