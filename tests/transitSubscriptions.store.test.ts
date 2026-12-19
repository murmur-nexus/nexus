// bc2a0b15: the board's subscribers and their delivery queues, in the lease file
// (lease migration 6), through the board service alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { boardPaths, openBoard, type BoardService, type NewDelivery } from "../src/transit/board/index.js";
import { LEASE_MIGRATIONS } from "../src/transit/board/migrations.js";
import { openSqliteFile } from "../src/transit/board/sqliteFile.js";
import { fakeClock, makeProject, plantLease, rawCount, rawExec } from "./support/transitBoard.js";

const T0 = Date.UTC(2026, 10, 7, 9, 0, 0);
const DOOR = "http://127.0.0.1:47123";
const EVT = (n: number) => `evt_019a2f6b-0000-7000-8000-${String(n).padStart(12, "0")}`;

async function withBoard<T>(fn: (board: BoardService, clock: ReturnType<typeof fakeClock>, dir: string) => Promise<T>): Promise<T> {
  const dir = makeProject("subscriptions-store");
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: dir, clock });
  try {
    return await fn(board, clock, dir);
  } finally {
    await board.close();
  }
}

function row(n: number, kind = "stalled", cardId: string | null = "crd_1"): NewDelivery {
  return { deliveryId: `${kind}:${EVT(n)}`, eventId: EVT(n), cardId, body: JSON.stringify({ id: `${kind}:${EVT(n)}`, n }) };
}

const sub = (name = "ops", door = DOOR, events = ["stalled"]) => ({ name, door, events, actor: "robin via nexus transit subscribe", registrationEventId: EVT(1) });

test("subscribe registers; again replaces door and events and keeps cursor, counters and queue; unsubscribe drops the queue", async () => {
  await withBoard(async (board, clock) => {
    assert.deepEqual(await board.listSubscribers(), []);
    const first = await board.subscribe(sub());
    assert.equal(first.replaced, false);
    assert.deepEqual(first.subscriber, { name: "ops", door: DOOR, events: ["stalled"], registeredAt: T0, registeredBy: "robin via nexus transit subscribe", cursor: EVT(1) });

    assert.equal(await board.queueDeliveries("ops", [row(2), row(3)], EVT(3)), 2);
    clock.advance(1000);
    const [head] = [await board.nextDelivery("ops")];
    await board.markDelivered("ops", head!.deliveryId, "tsk_1");

    const again = await board.subscribe({ ...sub("ops", "http://127.0.0.1:47124", ["done", "stalled"]), registrationEventId: EVT(9), actor: "someone else" });
    assert.equal(again.replaced, true);
    assert.deepEqual(again.subscriber, {
      name: "ops", door: "http://127.0.0.1:47124", events: ["done", "stalled"], registeredAt: T0, registeredBy: "robin via nexus transit subscribe", cursor: EVT(3),
    });
    const [state] = await board.listSubscribers();
    assert.equal(state.delivered, 1);
    assert.deepEqual(state.lastDelivery, { deliveryId: `stalled:${EVT(2)}`, taskId: "tsk_1", at: T0 + 1000 });
    assert.equal(state.pending, 1);
    assert.equal((await board.nextDelivery("ops"))!.door, "http://127.0.0.1:47124", "pending deliveries go to the new door");

    await board.subscribe(sub("zeta"));
    assert.deepEqual((await board.listSubscribers()).map((s) => s.name), ["ops", "zeta"]);

    const removed = await board.unsubscribe("ops");
    assert.equal(removed.removed?.name, "ops");
    assert.equal(removed.dropped, 1);
    assert.deepEqual(await board.unsubscribe("ops"), { removed: null, dropped: 0 });
    assert.equal(rawCount(board.paths.leaseFile, "SELECT COUNT(*) FROM deliveries WHERE name = 'ops'"), 0);
    assert.deepEqual((await board.listSubscribers()).map((s) => s.name), ["zeta"]);
  });
});

test("listSubscribers: a fresh subscriber, then pending, oldest, next attempt and an open streak", async () => {
  await withBoard(async (board, clock) => {
    await board.subscribe(sub());
    const [fresh] = await board.listSubscribers();
    assert.deepEqual(
      { delivered: fresh.delivered, lastDelivery: fresh.lastDelivery, pending: fresh.pending, oldestPendingAt: fresh.oldestPendingAt, nextAttemptAt: fresh.nextAttemptAt, failing: fresh.failing },
      { delivered: 0, lastDelivery: null, pending: 0, oldestPendingAt: null, nextAttemptAt: null, failing: null },
    );
    await board.queueDeliveries("ops", [row(2)], EVT(2));
    clock.advance(500);
    await board.queueDeliveries("ops", [row(3)], EVT(3));
    clock.advance(500);
    await board.markDeliveryFailed("ops", `stalled:${EVT(2)}`, "connect ECONNREFUSED", T0 + 2000);
    const [state] = await board.listSubscribers();
    assert.equal(state.pending, 2);
    assert.equal(state.oldestPendingAt, T0);
    assert.equal(state.nextAttemptAt, T0 + 2000);
    assert.deepEqual(state.failing, { since: T0 + 1000, attempts: 1, lastError: "connect ECONNREFUSED", lastFailedAt: T0 + 1000 });
    assert.equal(state.cursor, EVT(3));
  });
});

test("queueDeliveries: rows and cursor in one transaction, a replay inserts nothing, a gone subscriber gets nothing", async () => {
  await withBoard(async (board) => {
    await board.subscribe(sub());
    assert.equal(await board.queueDeliveries("ops", [row(2), row(2, "needs_human"), row(3)], EVT(3)), 3);
    assert.equal(await board.queueDeliveries("ops", [row(2), row(2, "needs_human"), row(3)], EVT(3)), 0);
    // Insertion order: stalled before needs_human for one stored event.
    const order: string[] = [];
    for (;;) {
      const head = await board.nextDelivery("ops");
      if (head === null) break;
      order.push(head.deliveryId);
      await board.markDelivered("ops", head.deliveryId, null);
    }
    assert.deepEqual(order, [`stalled:${EVT(2)}`, `needs_human:${EVT(2)}`, `stalled:${EVT(3)}`]);

    // The cursor moves even when nothing matched.
    await board.queueDeliveries("ops", [], EVT(7));
    assert.equal((await board.listSubscribers())[0].cursor, EVT(7));

    // A failure inside the transaction leaves neither the rows nor the cursor.
    await assert.rejects(board.queueDeliveries("ops", [row(8), { ...row(9), body: "not json" }], EVT(9)));
    assert.equal(rawCount(board.paths.leaseFile, "SELECT COUNT(*) FROM deliveries"), 0);
    assert.equal((await board.listSubscribers())[0].cursor, EVT(7));

    assert.equal(await board.queueDeliveries("nobody", [row(10)], EVT(10)), 0);
    assert.equal(rawCount(board.paths.leaseFile, "SELECT COUNT(*) FROM deliveries"), 0);
    assert.equal(await board.nextDelivery("nobody"), null);
  });
});

test("streak bookkeeping: failures open a streak once; a delivery after a logged streak becomes a recovery; an unlogged streak leaves nothing", async () => {
  await withBoard(async (board, clock) => {
    await board.subscribe(sub());
    await board.queueDeliveries("ops", [row(2, "stalled", "crd_a"), row(3, "stalled", "crd_b")], EVT(3));
    assert.deepEqual(await board.streakNotes(), []);

    const id = `stalled:${EVT(2)}`;
    assert.equal(await board.markDeliveryFailed("ops", id, "down", T0 + 1000), 1);
    clock.advance(1000);
    assert.equal(await board.markDeliveryFailed("ops", id, "still down", T0 + 3000), 2);
    const head = await board.nextDelivery("ops");
    assert.equal(head!.attempts, 2);
    assert.equal(head!.lastError, "still down");
    assert.equal(head!.failures, 2);

    let notes = await board.streakNotes();
    assert.deepEqual(notes, [{ which: "failed", name: "ops", door: DOOR, since: T0, attempts: 2, lastError: "still down", cardId: "crd_a", deliveryId: id }]);
    await board.clearStreakNote(notes[0]);
    assert.deepEqual(await board.streakNotes(), [], "a logged streak is noted once, however many retries follow");
    await board.markDeliveryFailed("ops", id, "down again", T0 + 5000);
    assert.deepEqual(await board.streakNotes(), []);

    clock.advance(4000);
    await board.markDelivered("ops", id, "tsk_9");
    notes = await board.streakNotes();
    assert.deepEqual(notes, [{ which: "recovered", name: "ops", door: DOOR, since: T0, at: T0 + 5000, attempts: 3, cardId: "crd_a", deliveryId: id }]);
    const [state] = await board.listSubscribers();
    assert.equal(state.failing, null);
    await board.clearStreakNote(notes[0]);
    assert.deepEqual(await board.streakNotes(), []);

    // A streak that ends before the pass logged it leaves no note at all.
    const next = `stalled:${EVT(3)}`;
    await board.markDeliveryFailed("ops", next, "blip", T0);
    await board.markDelivered("ops", next, "tsk_10");
    assert.deepEqual(await board.streakNotes(), []);

    // Vanished rows: no-ops.
    assert.deepEqual(await board.markDelivered("ops", next, "tsk_11"), { delivered: false });
    assert.equal(await board.markDeliveryFailed("ops", next, "x", T0), 0);
    assert.equal((await board.listSubscribers())[0].failing, null);
  });
});

test("a failed note logged after its streak ended unlogged is followed by a recovery note", async () => {
  await withBoard(async (board, clock) => {
    await board.subscribe(sub());
    await board.queueDeliveries("ops", [row(2)], EVT(2));
    await board.markDeliveryFailed("ops", `stalled:${EVT(2)}`, "down", T0);
    const [note] = await board.streakNotes();
    // The pass is writing the failed event while the deliverer succeeds.
    clock.advance(2000);
    await board.markDelivered("ops", `stalled:${EVT(2)}`, "tsk_1");
    await board.clearStreakNote(note);
    const notes = await board.streakNotes();
    assert.equal(notes.length, 1);
    assert.equal(notes[0].which, "recovered");
    assert.equal(notes[0].since, T0);
  });
});

test("a v5 lease file gains migration 6 when openBoard opens it, its leases kept", async () => {
  const project = makeProject("subscriptions-store");
  const paths = boardPaths(project);
  fs.mkdirSync(paths.dir, { recursive: true });
  openSqliteFile(paths.leaseFile, "leases", LEASE_MIGRATIONS.slice(0, 5), { busyTimeoutMs: 1000 }).close();
  plantLease(paths.leaseFile, { cardId: "crd_old", track: "work", fence: 3, acquiredAt: 10 });
  assert.equal(rawCount(paths.leaseFile, "SELECT COUNT(*) FROM sqlite_master WHERE name = 'subscribers'"), 0);

  const board = await openBoard({ projectDir: project });
  try {
    const [, leases] = await board.describeSchema();
    assert.equal(leases.userVersion, LEASE_MIGRATIONS.length);
    assert.deepEqual(leases.tables.map((t) => t.name), ["deliveries", "leases", "subscribers"]);
    assert.equal((await board.getLease("crd_old", "work"))?.fence, 3);
    assert.deepEqual(await board.listSubscribers(), []);
    await board.subscribe(sub());
    assert.equal((await board.listSubscribers()).length, 1);
  } finally {
    await board.close();
  }
  for (const bad of [
    "UPDATE subscribers SET name = 'Bad'",
    "UPDATE subscribers SET door = 'ftp://x'",
    "UPDATE subscribers SET events = 'not json'",
    "UPDATE subscribers SET streak_logged = 1",
    "UPDATE subscribers SET cursor = 'x'",
  ]) {
    assert.throws(() => rawExec(paths.leaseFile, bad), (err: unknown) => (err as { code?: string }).code === "SQLITE_CONSTRAINT_CHECK", bad);
  }
});
