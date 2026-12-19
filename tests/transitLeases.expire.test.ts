import { test } from "node:test";
import assert from "node:assert/strict";

import { openBoard, type BoardService, type RunToken } from "../src/transit/board/index.js";
import { newId } from "../src/transit/board/ids.js";
import { fakeClock, makeProject, plantLease, type FakeClock } from "./support/transitBoard.js";

const T0 = 1_790_000_000_000;
const A = newId("dmn", T0);
const B = newId("dmn", T0);
const FORMATION = `frm_${"a1b2c3d4e5f60718".repeat(2)}`;

async function withBoard(fn: (board: BoardService, clock: FakeClock) => Promise<void>): Promise<void> {
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: makeProject("leases-expire"), clock });
  try {
    await fn(board, clock);
  } finally {
    await board.close();
  }
}

async function claim(board: BoardService, cardId: string, daemonId: string, ttlMs: number): Promise<RunToken> {
  const result = await board.claim({ cardId, track: "work", daemonId, ttlMs, capsules: 1 });
  assert.ok(result.claimed, JSON.stringify(result));
  return result.run;
}

test("S10: expire restores, never resets: one card per state, each with its effect; only the run left idle in its stage stalls", async () => {
  await withBoard(async (board, clock) => {
    const ghost = "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b";
    const made = await board.write((tx) => {
      const claimedIdle = tx.createCard({ title: "idle, claimed", stage: "work" });
      const seizedIdle = tx.createCard({ title: "idle, seized", stage: "work" });
      const elsewhere = tx.createCard({ title: "idle in review", stage: "review" });
      const stalled = tx.createCard({ title: "stalled", stage: "work" });
      tx.setCardStatus(stalled.cardId, "stalled");
      const raise = tx.appendEvent({ cardId: stalled.cardId, kind: "card-stalled", needsHuman: true, reason: "stuck" });
      const awaiting = tx.createCard({ title: "awaiting", stage: "work", status: "awaiting" });
      const archived = tx.createCard({ title: "archived", stage: "work" });
      tx.archiveCard(archived.cardId);
      return { claimedIdle, seizedIdle, elsewhere, stalled, awaiting, archived, raise };
    });
    const run = await claim(board, made.claimedIdle.cardId, A, 1000);
    assert.deepEqual(await board.recordRun(run, { formationId: FORMATION }), { recorded: true });
    const seized = await board.seize({ cardId: made.seizedIdle.cardId, track: "work", daemonId: B, ttlMs: 1000 });
    for (const card of [made.elsewhere, made.stalled, made.awaiting, made.archived]) await claim(board, card.cardId, A, 1000);
    plantLease(board.paths.leaseFile, { cardId: ghost, track: "work", daemonId: A, fence: 3, acquiredAt: T0, expiresAt: T0 + 1000, sessionId: "ses_ghost" });

    const want = new Map<string, string>([
      [made.claimedIdle.cardId, "stalled"],
      [made.seizedIdle.cardId, "freed"],
      [made.elsewhere.cardId, "freed"],
      [made.stalled.cardId, "kept"],
      [made.awaiting.cardId, "kept"],
      [made.archived.cardId, "kept"],
      [ghost, "gone"],
    ]);
    const statusBefore = new Map((await board.listCards({ includeArchived: true })).map((c) => [c.cardId, c.status]));
    const fencesBefore = new Map((await board.listLeases()).map((l) => [l.cardId, l.fence]));
    assert.equal(fencesBefore.get(made.seizedIdle.cardId), seized.run.fence);
    const eventsBefore = (await board.listEvents()).length;

    clock.set(T0 + 1001);
    const expired = await board.expire({ actor: "test" });
    assert.deepEqual(expired.map((e) => e.cardId), [...want.keys()].sort(), "in card-id order");
    assert.deepEqual(new Map(expired.map((e) => [e.cardId, e.effect])), want);
    for (const e of expired) {
      assert.equal(e.seized, e.cardId === made.seizedIdle.cardId, e.cardId);
      assert.equal(e.eventId === null, e.cardId === ghost, e.cardId);
      assert.equal(e.status, e.cardId === ghost ? null : e.cardId === made.claimedIdle.cardId ? "stalled" : statusBefore.get(e.cardId));
    }

    // Only the first card's status changed.
    for (const card of await board.listCards({ includeArchived: true })) {
      assert.equal(card.status, card.cardId === made.claimedIdle.cardId ? "stalled" : statusBefore.get(card.cardId), card.title);
    }
    const events = await board.listEvents();
    assert.equal(events.filter((e) => e.kind === "needs-human-cleared" || e.kind === "needs-human-resolved").length, 0);
    for (const e of events.filter((ev) => ev.kind === "lease-expired")) {
      const payload = e.payload as { seized: boolean; effect: string; expiredAt: number };
      assert.equal(payload.seized, e.cardId === made.seizedIdle.cardId);
      assert.equal(payload.effect, want.get(e.cardId!));
      assert.equal(payload.expiredAt, T0 + 1001);
      assert.equal(e.needsHuman, false);
    }
    // The stalled card's item is still the one raised before.
    const items = await board.needsHuman();
    assert.deepEqual(
      new Map(items.map((i) => [i.cardId, i.kind])),
      new Map([[made.stalled.cardId, "card-stalled"], [made.claimedIdle.cardId, "card-stalled"]]),
    );
    assert.equal(items.find((i) => i.cardId === made.stalled.cardId)!.eventId, made.raise.eventId);

    // The run's stall: a reason, a transition in place, and a raise caused by the expiry.
    const stall = events.filter((e) => e.cardId === made.claimedIdle.cardId).at(-1)!;
    assert.equal(stall.kind, "card-stalled");
    assert.equal(stall.needsHuman, true);
    const reason = `the lease on work (fence 1) expired before run ${FORMATION} reported an end; transit did not stop or resume it. It may still be running: mur ps lists it, and mur stop ${FORMATION} ends it.`;
    assert.equal(stall.reason, reason);
    assert.deepEqual(stall.payload, { reason, cause: "lease-expired", track: "work", fence: 1, sessionId: null, formationId: FORMATION, scriptId: null });
    const [transition] = await board.listTransitions(made.claimedIdle.cardId);
    assert.deepEqual(
      [transition.fromStage, transition.fromTrack, transition.toStage, transition.toTrack, transition.outcome, transition.formationId, transition.actor, transition.resultSummary],
      ["work", null, "work", null, "stalled", FORMATION, "test", reason],
    );
    // Seven lease-expired, one card-stalled; nothing for the ghost.
    assert.equal(events.length, eventsBefore + 6 + 1);

    assert.deepEqual(await board.expire({ actor: "test" }), []);
    assert.equal((await board.listEvents()).length, events.length, "a second expire appends nothing");

    for (const lease of await board.listLeases()) {
      assert.equal(lease.daemonId, null);
      assert.equal(lease.fence, fencesBefore.get(lease.cardId), "expiry writes no fence");
      if (lease.cardId === ghost) continue;
      const next = await board.claim({ cardId: lease.cardId, track: "work", daemonId: B, ttlMs: 1000, capsules: 1 });
      assert.ok(next.claimed, JSON.stringify(next));
      assert.equal(next.run.fence, lease.fence + 1);
    }
  });
});

test("expire's default actor names the stall's transition nexus transit", async () => {
  await withBoard(async (board, clock) => {
    const card = await board.write((tx) => tx.createCard({ title: "c", stage: "work" }));
    await claim(board, card.cardId, A, 1000);
    clock.set(T0 + 1001);
    const [gone] = await board.expire();
    assert.deepEqual([gone.effect, gone.status], ["stalled", "stalled"]);
    const [transition] = await board.listTransitions(card.cardId);
    assert.equal(transition.actor, "nexus transit");
    const stall = (await board.listEvents({ cardId: card.cardId })).at(-1)!;
    assert.equal(stall.reason, "the lease on work (fence 1) expired before its run was launched; nothing was resumed.");
  });
});

test("a lease at exactly expiresAt survives, and other cards' live leases are untouched", async () => {
  await withBoard(async (board, clock) => {
    const [x, y] = await board.write((tx) => [
      tx.createCard({ title: "x", stage: "work" }),
      tx.createCard({ title: "y", stage: "work" }),
    ]);
    await claim(board, x.cardId, A, 1000);
    await claim(board, y.cardId, B, 5000);

    clock.set(T0 + 1000);
    assert.deepEqual(await board.expire(), []);
    assert.equal(await board.isRunning(x.cardId), true);

    clock.set(T0 + 1001);
    const expired = await board.expire();
    assert.deepEqual(expired.map((e) => e.cardId), [x.cardId]);
    assert.equal(await board.isRunning(x.cardId), false);
    const yLease = await board.getLease(y.cardId, "work");
    assert.equal(yLease?.daemonId, B);
    assert.equal(yLease?.expiresAt, T0 + 5000);
    assert.deepEqual(await board.listEvents({ cardId: y.cardId }), []);
  });
});

test("an expired lease for a card not on the board is released and returned with eventId null", async () => {
  await withBoard(async (board, clock) => {
    const ghost = "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b";
    plantLease(board.paths.leaseFile, {
      cardId: ghost, track: "work", daemonId: A, fence: 3, acquiredAt: T0 - 50, expiresAt: T0 - 10, sessionId: "ses_ghost",
    });
    const real = await board.write((tx) => tx.createCard({ title: "real", stage: "work" }));
    await claim(board, real.cardId, B, 10);
    clock.set(T0 + 11);

    const expired = await board.expire();
    assert.deepEqual(
      expired.map((e) => [e.cardId, e.fence, e.eventId === null]),
      [ghost, real.cardId].sort().map((id) => (id === ghost ? [ghost, 3, true] : [real.cardId, 1, false])),
      "ordered by card id",
    );
    const ghostLease = await board.getLease(ghost, "work");
    assert.equal(ghostLease?.daemonId, null);
    assert.equal(ghostLease?.fence, 3);
    assert.deepEqual(expired.map((e) => e.effect), [ghost, real.cardId].sort().map((id) => (id === ghost ? "gone" : "stalled")));
    assert.deepEqual((await board.listEvents()).map((e) => [e.cardId, e.kind]), [
      [real.cardId, "lease-expired"],
      [real.cardId, "card-stalled"],
    ]);
  });
});

test("two lapsed tracks of one awaiting card each get an event; the card stays awaiting", async () => {
  await withBoard(async (board, clock) => {
    const card = await board.write((tx) => tx.createCard({ title: "c", stage: "work", status: "awaiting" }));
    for (const track of ["work", "work.docs"]) {
      const result = await board.claim({ cardId: card.cardId, track, daemonId: A, ttlMs: 100, capsules: 1 });
      assert.ok(result.claimed);
    }
    clock.set(T0 + 101);
    const expired = await board.expire();
    assert.deepEqual(expired.map((e) => e.track), ["work", "work.docs"]);
    const events = await board.listEvents({ cardId: card.cardId });
    assert.deepEqual(events.map((e) => [e.kind, (e.payload as { track: string }).track, (e.payload as { effect: string }).effect]), [
      ["lease-expired", "work", "kept"],
      ["lease-expired", "work.docs", "kept"],
    ]);
    assert.deepEqual(expired.map((e) => [e.effect, e.status]), [["kept", "awaiting"], ["kept", "awaiting"]]);
    assert.equal((await board.getCard(card.cardId)).status, "awaiting");
  });
});

test("two lapsed tracks of one idle card stall it once: the first lapse stalls, the second keeps the stall", async () => {
  await withBoard(async (board, clock) => {
    const card = await board.write((tx) => tx.createCard({ title: "c", stage: "work" }));
    for (const track of ["work.a", "work.b"]) {
      const result = await board.claim({ cardId: card.cardId, track, daemonId: A, ttlMs: 100, capsules: 1 });
      assert.ok(result.claimed);
    }
    clock.set(T0 + 101);
    const expired = await board.expire();
    assert.deepEqual(expired.map((e) => [e.track, e.effect, e.status]), [
      ["work.a", "stalled", "stalled"],
      ["work.b", "kept", "stalled"],
    ]);
    const events = await board.listEvents({ cardId: card.cardId });
    assert.deepEqual(events.map((e) => e.kind), ["lease-expired", "card-stalled", "lease-expired"]);
    assert.equal(events.filter((e) => e.needsHuman).length, 1);
    assert.equal((await board.getCard(card.cardId)).status, "stalled");
    assert.equal((await board.needsHuman()).filter((i) => i.cardId === card.cardId).length, 1);
  });
});
