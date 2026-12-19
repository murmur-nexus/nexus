// S7: the content file's garbage collection, and the daemon's once-a-day schedule for it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { openBoard, type BoardService, type GcResult } from "../src/transit/board/index.js";
import { createGarbageCollector, formatGcLine, GC_INTERVAL_MS } from "../src/transit/run/index.js";
import { doltLog, fakeClock, holdContentWriteLock, makeProject } from "./support/transitBoard.js";

async function boardWithCommits(n: number, busyTimeoutMs = 1000): Promise<BoardService> {
  const board = await openBoard({ projectDir: makeProject("gc"), busy: { busyTimeoutMs, retryForMs: 10_000 } });
  const card = await board.write((tx) => tx.createCard({ title: "c", stage: "P" }));
  for (let i = 0; i < n; i++) {
    await board.write((tx) => tx.setField(card.cardId, { name: "n", type: "text", value: String(i).repeat(200) }));
  }
  return board;
}

test("S7: GC of a board with 50 commits removes chunks and does not grow the file", async () => {
  const board = await boardWithCommits(50);
  try {
    assert.ok(doltLog(board.paths.contentFile).length >= 51);
    const result = await board.collectGarbage();
    assert.ok(result !== null);
    assert.ok(result.removedChunks > 0, JSON.stringify(result));
    assert.ok(result.keptChunks > 0, JSON.stringify(result));
    assert.ok(result.bytesAfter <= result.bytesBefore, JSON.stringify(result));
    assert.equal(result.bytesAfter, fs.statSync(board.paths.contentFile).size);
    assert.ok(Number.isInteger(result.ms) && result.ms >= 0);
    // The board still reads and writes after GC.
    assert.equal((await board.listCards()).length, 1);
    await board.write((tx) => tx.createCard({ title: "after", stage: "P" }));
  } finally {
    await board.close();
  }
});

test("S7: GC under another connection's write lock returns null within about the busy timeout, and the holder's write lands", async () => {
  const board = await boardWithCommits(3, 200);
  try {
    const lock = holdContentWriteLock(board.paths.contentFile);
    const started = performance.now();
    let result: GcResult | null | undefined;
    try {
      result = await board.collectGarbage();
    } finally {
      lock.release();
    }
    const ms = performance.now() - started;
    assert.equal(result, null);
    assert.ok(ms < 5000, `GC waited ${ms} ms`);
    await board.write((tx) => tx.createCard({ title: "after", stage: "P" }));
    assert.equal((await board.listCards()).length, 2);
  } finally {
    await board.close();
  }
});

test("S7: a write queued in the same process while GC runs waits for it, then lands", async () => {
  const board = await boardWithCommits(20);
  try {
    const order: string[] = [];
    const gc = board.collectGarbage().then((r) => void order.push(r === null ? "gc busy" : "gc"));
    const write = board.write((tx) => tx.createCard({ title: "queued", stage: "P" })).then(() => void order.push("write"));
    await Promise.all([gc, write]);
    assert.deepEqual(order, ["gc", "write"]);
    assert.equal((await board.listCards()).length, 2);
  } finally {
    await board.close();
  }
});

test("S7: maybeCollect collects, is not due within a day, collects again after one; busy writes no stamp; a failure writes one", async () => {
  const board = await boardWithCommits(5, 100);
  try {
    const stampFile = board.paths.gcStampFile;
    const clock = fakeClock(1_790_000_000_000);
    const gc = createGarbageCollector({ board, stampFile, clock });

    const first = await gc.maybeCollect();
    assert.equal(first.kind, "collected");
    const stamp = JSON.parse(fs.readFileSync(stampFile, "utf8"));
    assert.equal(stamp.at, 1_790_000_000_000);
    assert.deepEqual(Object.keys(stamp).sort(), ["at", "bytesAfter", "bytesBefore", "keptChunks", "removedChunks"]);

    clock.advance(GC_INTERVAL_MS - 1);
    assert.deepEqual(await gc.maybeCollect(), { kind: "not-due", lastAt: 1_790_000_000_000 });
    clock.advance(1);
    assert.equal((await gc.maybeCollect()).kind, "collected");

    clock.advance(GC_INTERVAL_MS);
    const before = fs.readFileSync(stampFile, "utf8");
    const lock = holdContentWriteLock(board.paths.contentFile);
    try {
      assert.deepEqual(await gc.maybeCollect(), { kind: "busy" });
    } finally {
      lock.release();
    }
    assert.equal(fs.readFileSync(stampFile, "utf8"), before);

    const failing = createGarbageCollector({
      board: { collectGarbage: async () => Promise.reject(new Error("gc broke")) },
      stampFile,
      clock,
    });
    const failed = await failing.maybeCollect();
    assert.equal(failed.kind, "failed");
    assert.equal(failed.kind === "failed" && (failed.error as Error).message, "gc broke");
    assert.equal(JSON.parse(fs.readFileSync(stampFile, "utf8")).at, clock());
    assert.equal((await failing.maybeCollect()).kind, "not-due");
  } finally {
    await board.close();
  }
});

test("S7: formatGcLine says what was reclaimed", () => {
  assert.equal(
    formatGcLine({ removedChunks: 3, keptChunks: 2, bytesBefore: 2048, bytesAfter: 1024, ms: 5 }),
    "gc: removed 3 chunks, kept 2; content.doltlite 2048 → 1024 bytes in 5 ms",
  );
});

test("S9: after writes, commits and GC the lease file is still stock SQLite and the content file starts CTLD", async () => {
  const board = await boardWithCommits(10);
  try {
    await board.collectGarbage();
  } finally {
    await board.close();
  }
  assert.equal(fs.readFileSync(board.paths.leaseFile).subarray(0, 16).toString("latin1"), "SQLite format 3\0");
  assert.equal(fs.readFileSync(board.paths.contentFile).subarray(0, 4).toString("latin1"), "CTLD");
});
