import { test } from "node:test";
import assert from "node:assert/strict";

import { BoardBusyError, isBusyError, openBoard } from "../src/transit/board/index.js";
import { writerQueueCount } from "../src/transit/board/writer.js";
import { holdWriteLock, makeProject } from "./support/transitBoard.js";

test("100 concurrent writes over two services on one board get numbers 1 to 100", async () => {
  const project = makeProject("board-writer");
  const one = await openBoard({ projectDir: project });
  const two = await openBoard({ projectDir: project });
  try {
    const cards = await Promise.all(
      Array.from({ length: 100 }, (_, i) => (i % 2 === 0 ? one : two).write((tx) => tx.createCard({ title: `c${i}`, stage: "s" }))),
    );
    // One queue in arrival order: the i-th write got number i + 1.
    assert.deepEqual(cards.map((c) => c.number), Array.from({ length: 100 }, (_, i) => i + 1));
    assert.equal((await two.listCards()).length, 100);
  } finally {
    await one.close();
    await two.close();
  }
  assert.equal(writerQueueCount(), 0, "the last close removes the queue");
});

test("a write held off by another connection's lock is retried and lands once the lock is released", async () => {
  const project = makeProject("board-writer");
  const retries: unknown[] = [];
  const board = await openBoard({
    projectDir: project,
    busy: { busyTimeoutMs: 50 },
    onBusyRetry: (_attempt, err) => retries.push(err),
  });
  try {
    const lock = holdWriteLock(board.paths.contentFile);
    const timer = setTimeout(() => lock.release(), 300);
    const card = await board.write((tx) => tx.createCard({ title: "waited", stage: "s" }));
    clearTimeout(timer);
    lock.release();
    assert.ok(retries.length >= 1, "onBusyRetry never fired");
    assert.ok(retries.every(isBusyError));
    assert.equal((await board.getCard(card.cardId)).title, "waited");
  } finally {
    await board.close();
  }
});

test("control: with no retries a held lock rejects BoardBusyError, applied false, and nothing is written", async () => {
  const project = makeProject("board-writer");
  const board = await openBoard({ projectDir: project, busy: { busyTimeoutMs: 0, maxAttempts: 1 } });
  try {
    const lock = holdWriteLock(board.paths.contentFile);
    await assert.rejects(board.write((tx) => tx.createCard({ title: "blocked", stage: "s" })), (err: unknown) => {
      assert.ok(err instanceof BoardBusyError, String(err));
      assert.equal(err.applied, false);
      assert.equal(err.kind, "busy");
      assert.equal(err.attempts, 1);
      assert.match(err.message, /not applied/);
      return true;
    });
    lock.release();
    assert.deepEqual(await board.listCards(), []);

    const card = await board.write((tx) => tx.createCard({ title: "blocked", stage: "s" }));
    assert.equal(card.number, 1);
  } finally {
    await board.close();
  }
});

test("an async write callback is refused with TypeError and its writes are rolled back", async () => {
  const project = makeProject("board-writer");
  const board = await openBoard({ projectDir: project });
  try {
    await assert.rejects(
      board.write(async (tx) => {
        tx.createCard({ title: "before await", stage: "s" });
        await Promise.resolve();
        tx.createCard({ title: "after await", stage: "s" });
      }),
      (err: unknown) => err instanceof TypeError && /must be synchronous/.test(err.message),
    );
    // Let the callback's own continuation run against the ended transaction.
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(await board.listCards(), []);
    // The queue keeps going after a refused write.
    assert.equal((await board.write((tx) => tx.createCard({ title: "next", stage: "s" }))).number, 1);
  } finally {
    await board.close();
  }
});

test("a write that throws rolls back and later writes still run", async () => {
  const board = await openBoard({ projectDir: makeProject("board-writer") });
  try {
    await assert.rejects(
      board.write((tx) => {
        tx.createCard({ title: "gone", stage: "s" });
        throw new Error("boom");
      }),
      /boom/,
    );
    assert.deepEqual(await board.listCards(), []);
    assert.equal((await board.write((tx) => tx.createCard({ title: "kept", stage: "s" }))).number, 1);
  } finally {
    await board.close();
  }
});
