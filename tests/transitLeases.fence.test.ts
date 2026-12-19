import { test } from "node:test";
import assert from "node:assert/strict";

import Database from "better-sqlite3";

import {
  BoardStaleFenceError,
  openBoard,
  type BoardService,
  type RunToken,
  type StaleFenceReason,
} from "../src/transit/board/index.js";
import { newId } from "../src/transit/board/ids.js";
import { fakeClock, makeProject, type FakeClock } from "./support/transitBoard.js";

const T0 = 1_790_000_000_000;
const TTL = 1000;
const A = newId("dmn", T0);
const B = newId("dmn", T0);

async function withBoard(fn: (board: BoardService, clock: FakeClock, cardId: string) => Promise<void>): Promise<void> {
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: makeProject("leases-fence"), clock });
  try {
    const card = await board.write((tx) => tx.createCard({ title: "c", stage: "work" }));
    await fn(board, clock, card.cardId);
  } finally {
    await board.close();
  }
}

async function claim(board: BoardService, cardId: string, daemonId: string, track = "work"): Promise<RunToken> {
  const result = await board.claim({ cardId, track, daemonId, ttlMs: TTL, capsules: 1 });
  assert.ok(result.claimed, JSON.stringify(result));
  return result.run;
}

function report(cardId: string, summary: string) {
  return { cardId, stage: "work", sessionId: "ses_1", outcome: "success" as const, summary };
}

/** Asserts `writeFenced(run, …)` is refused for `reason`, wrote nothing and never called its callback. */
async function assertStale(
  board: BoardService,
  run: RunToken,
  reason: StaleFenceReason,
  check?: (err: BoardStaleFenceError) => void,
): Promise<void> {
  const reportsBefore = await board.listReports(run.cardId);
  const eventsBefore = await board.listEvents();
  let called = false;
  await assert.rejects(
    board.writeFenced(run, (tx) => {
      called = true;
      return tx.recordReport(report(run.cardId, "late"));
    }),
    (err: unknown) => {
      assert.ok(err instanceof BoardStaleFenceError, String(err));
      assert.equal(err.kind, "stale-fence");
      assert.equal(err.reason, reason);
      assert.deepEqual(err.run, run);
      assert.match(err.message, new RegExp(`card ${run.cardId} track "${run.track}"`));
      assert.match(err.message, new RegExp(`fence ${run.fence}`));
      assert.match(err.message, new RegExp(reason));
      check?.(err);
      return true;
    },
  );
  assert.equal(called, false, "the callback must not run");
  assert.deepEqual(await board.listReports(run.cardId), reportsBefore);
  assert.deepEqual(await board.listEvents(), eventsBefore);
}

test("a live holder's fenced write commits; after expiry and a reclaim it is refused fence-advanced", async () => {
  await withBoard(async (board, clock, cardId) => {
    const a = await claim(board, cardId, A);
    assert.equal(a.fence, 1);
    const written = await board.writeFenced(a, (tx) => tx.recordReport(report(cardId, "on time")));
    assert.equal(written.summary, "on time");
    assert.equal((await board.listReports(cardId)).length, 1);

    clock.set(T0 + TTL + 1);
    assert.equal((await board.expire()).length, 1);
    const b = await claim(board, cardId, B);
    assert.equal(b.fence, 2);

    await assertStale(board, a, "fence-advanced", (err) => {
      assert.equal(err.current?.fence, 2);
      assert.equal(err.current?.daemonId, B);
      assert.match(err.message, /current fence 2/);
    });
    const ok = await board.writeFenced(b, (tx) => tx.recordReport(report(cardId, "successor")));
    assert.equal(ok.summary, "successor");
  });
});

test("released, expired, not-holder and no-lease are each refused with their reason", async () => {
  await withBoard(async (board, clock, cardId) => {
    const a = await claim(board, cardId, A);
    await board.release(a);
    await assertStale(board, a, "released", (err) => assert.equal(err.current?.daemonId, null));

    const a2 = await claim(board, cardId, A);
    clock.set(T0 + TTL + 1);
    await assertStale(board, a2, "expired", (err) => assert.equal(err.current?.expiresAt, T0 + TTL));
    clock.set(T0 + TTL);
    await board.writeFenced(a2, (tx) => tx.recordReport(report(cardId, "at the boundary")));

    clock.set(T0 + 10 * TTL);
    const b = await claim(board, cardId, B);
    assert.equal(b.fence, 3);
    await assertStale(board, { ...b, daemonId: A }, "not-holder", (err) => assert.equal(err.current?.daemonId, B));
    await assertStale(board, { cardId, track: "design", daemonId: A, fence: 1 }, "no-lease", (err) => assert.equal(err.current, null));
    await assertStale(board, { ...b, fence: 4 }, "fence-advanced", (err) => assert.equal(err.current?.fence, 3));
    await assert.rejects(board.writeFenced({ ...b, fence: 0 }, (tx) => tx.now()), TypeError);
  });
});

test("the lease file's write lock is held during the callback and free after it", async () => {
  await withBoard(async (board, _clock, cardId) => {
    const a = await claim(board, cardId, A);
    let probed = false;
    await board.writeFenced(a, (tx) => {
      const raw = new Database(board.paths.leaseFile, { timeout: 0 });
      try {
        assert.throws(() => raw.exec("BEGIN IMMEDIATE"), (err: unknown) => (err as { code?: string }).code === "SQLITE_BUSY");
      } finally {
        raw.close();
      }
      probed = true;
      return tx.recordReport(report(cardId, "locked"));
    });
    assert.ok(probed);
    const raw = new Database(board.paths.leaseFile, { timeout: 0 });
    try {
      raw.exec("BEGIN IMMEDIATE");
      raw.exec("ROLLBACK");
    } finally {
      raw.close();
    }
  });
});

test("a throwing callback writes nothing and leaves the lease file free for the next claim", async () => {
  await withBoard(async (board, _clock, cardId) => {
    const a = await claim(board, cardId, A);
    await assert.rejects(
      board.writeFenced(a, (tx) => {
        tx.recordReport(report(cardId, "half"));
        throw new Error("boom");
      }),
      /boom/,
    );
    assert.deepEqual(await board.listReports(cardId), []);
    const other = await board.write((tx) => tx.createCard({ title: "other", stage: "work" }));
    const b = await claim(board, other.cardId, B);
    assert.equal(b.fence, 1);
    assert.equal((await board.getLease(cardId, "work"))?.daemonId, A, "the first lease is untouched");
  });
});
