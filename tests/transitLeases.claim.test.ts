import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";

import {
  BoardBusyError,
  BoardNotFoundError,
  openBoard,
  type BoardService,
  type ClaimRequest,
  type RunToken,
} from "../src/transit/board/index.js";
import { newId } from "../src/transit/board/ids.js";
import { claimOutcomeForError } from "../src/transit/board/leaseStore.js";
import { fakeClock, holdWriteLock, makeProject, type FakeClock } from "./support/transitBoard.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const T0 = 1_790_000_000_000;
const TTL = 1000;

const daemon = () => newId("dmn", T0);
const A = daemon();
const B = daemon();

async function withBoard(fn: (board: BoardService, clock: FakeClock, cardId: string) => Promise<void>): Promise<void> {
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: makeProject("leases-claim"), clock });
  try {
    const card = await board.write((tx) => tx.createCard({ title: "c", stage: "work" }));
    await fn(board, clock, card.cardId);
  } finally {
    await board.close();
  }
}

function request(cardId: string, daemonId: string, extra: Partial<ClaimRequest> = {}): ClaimRequest {
  return { cardId, track: "work", daemonId, ttlMs: TTL, capsules: 1, ...extra };
}

async function won(board: BoardService, req: ClaimRequest): Promise<RunToken> {
  const result = await board.claim(req);
  assert.equal(result.claimed, true, `expected a win, got ${JSON.stringify(result)}`);
  return (result as { run: RunToken }).run;
}

function leaseRowCount(leaseFile: string): number {
  const db = new Database(leaseFile, { fileMustExist: true, readonly: true });
  try {
    return (db.prepare("SELECT COUNT(*) AS n FROM leases").get() as { n: number }).n;
  } finally {
    db.close();
  }
}

test("held: the first claim wins fence 1, the second is refused held without retry", async () => {
  await withBoard(async (board, _clock, cardId) => {
    const first = await board.claim(request(cardId, A));
    assert.deepEqual(first, {
      claimed: true,
      run: { cardId, track: "work", daemonId: A, fence: 1 },
      acquiredAt: T0,
      expiresAt: T0 + TTL,
    });
    assert.deepEqual(await board.claim(request(cardId, B)), { claimed: false, reason: "held", retry: false });
    assert.deepEqual(await board.claim(request(cardId, A)), { claimed: false, reason: "held", retry: false }, "holding is not re-claiming");
    const lease = await board.getLease(cardId, "work");
    assert.equal(lease?.daemonId, A);
    assert.equal(lease?.fence, 1);
    assert.equal(lease?.capsules, 1);
  });
});

test("busy: a locked lease file resolves busy with retry, and the same claim wins once it is free", async () => {
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: makeProject("leases-claim"), clock, busy: { busyTimeoutMs: 0 } });
  try {
    const card = await board.write((tx) => tx.createCard({ title: "c", stage: "work" }));
    const lock = holdWriteLock(board.paths.leaseFile);
    let result;
    try {
      result = await board.claim(request(card.cardId, A));
    } finally {
      lock.release();
    }
    assert.deepEqual(result, { claimed: false, reason: "busy", retry: true });
    assert.equal(await board.getLease(card.cardId, "work"), null, "nothing was written");
    const again = await board.claim(request(card.cardId, A));
    assert.equal(again.claimed, true);
    assert.equal(again.claimed && again.run.fence, 1);
  } finally {
    await board.close();
  }
});

test("claimOutcomeForError: SQLITE_BUSY and SQLITE_BUSY_SNAPSHOT are busy, anything else is rethrown", () => {
  for (const code of ["SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT"]) {
    assert.deepEqual(claimOutcomeForError(new Database.SqliteError("busy", code)), { claimed: false, reason: "busy", retry: true });
  }
  const io = new Database.SqliteError("disk I/O error", "SQLITE_IOERR");
  assert.throws(() => claimOutcomeForError(io), (err: unknown) => err === io);
  const plain = new Error("x");
  assert.throws(() => claimOutcomeForError(plain), (err: unknown) => err === plain);
});

test("expiry boundary: live through expiresAt, claimable one millisecond after, with the fence advanced", async () => {
  await withBoard(async (board, clock, cardId) => {
    const first = await board.claim(request(cardId, A));
    assert.ok(first.claimed);
    clock.set(first.expiresAt);
    assert.deepEqual(await board.claim(request(cardId, B)), { claimed: false, reason: "held", retry: false });
    clock.set(first.expiresAt + 1);
    const second = await board.claim(request(cardId, B));
    assert.ok(second.claimed);
    assert.deepEqual(second.run, { cardId, track: "work", daemonId: B, fence: 2 });
    assert.equal(second.acquiredAt, first.expiresAt + 1);
  });
});

test("validation: an unknown card is BoardNotFoundError, bad arguments are TypeError", async () => {
  await withBoard(async (board, _clock, cardId) => {
    await assert.rejects(board.claim(request("crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b", A)), BoardNotFoundError);
    for (const bad of [
      { daemonId: "daemon-1" },
      { daemonId: `dmn_${"A".repeat(32)}` },
      { ttlMs: 0 },
      { ttlMs: 1.5 },
      { capsules: -1 },
      { capsules: 0.5 },
      { track: "" },
      { projectMaxCapsules: 0 },
    ] as Partial<ClaimRequest>[]) {
      await assert.rejects(board.claim(request(cardId, A, bad)), TypeError, JSON.stringify(bad));
    }
    assert.equal(await board.getLease(cardId, "work"), null);
    assert.ok((await board.claim(request(cardId, A, { projectMaxCapsules: null }))).claimed);
  });
});

test("a script's claim reserves 0 capsules, so it is never refused by the capsule ceiling", async () => {
  await withBoard(async (board, _clock, cardId) => {
    const won = await board.claim(request(cardId, A, { capsules: 0, projectMaxCapsules: 1 }));
    assert.ok(won.claimed);
    assert.equal((await board.getLease(cardId, "work"))?.capsules, 0);
  });
});

test("release keeps the row and the fence; a stale release is refused and the holder stays live", async () => {
  await withBoard(async (board, _clock, cardId) => {
    let last: RunToken | undefined;
    for (let i = 1; i <= 5; i++) {
      last = await won(board, request(cardId, i % 2 ? A : B));
      assert.equal(last.fence, i);
      assert.deepEqual(await board.release(last), { released: true });
    }
    const lease = await board.getLease(cardId, "work");
    assert.equal(lease?.fence, 5);
    assert.equal(lease?.daemonId, null);
    assert.equal(lease?.expiresAt, null);
    assert.equal(lease?.acquiredAt, T0, "acquiredAt stays as the record of the last run");
    assert.equal(leaseRowCount(board.paths.leaseFile), 1);
    assert.deepEqual(await board.release(last!), { released: false }, "a second release changes nothing");

    const holder = await won(board, request(cardId, A));
    assert.equal(holder.fence, 6);
    assert.deepEqual(await board.release({ ...holder, fence: 5 }), { released: false }, "stale fence");
    assert.deepEqual(await board.release({ ...holder, daemonId: B }), { released: false }, "not the holder");
    assert.equal(await board.isRunning(cardId), true);
    assert.equal((await board.getLease(cardId, "work"))?.daemonId, A);
  });
});

test("no code path deletes a lease row", () => {
  const dir = path.join(repoRoot, "src/transit/board");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".ts"));
  assert.ok(files.includes("leaseStore.ts"));
  for (const file of files) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir, file), "utf8"), /\bDELETE\s+FROM\s+leases\b/i, file);
  }
});

test("heartbeat extends a held lease, reports held false after a reclaim, and leaves the new holder alone", async () => {
  await withBoard(async (board, clock, cardId) => {
    const run = await won(board, request(cardId, A));
    clock.advance(400);
    assert.deepEqual(await board.heartbeat(run, 5000), { held: true, expiresAt: T0 + 400 + 5000 });
    assert.equal((await board.getLease(cardId, "work"))?.expiresAt, T0 + 5400);

    clock.set(T0 + 5401);
    const next = await won(board, request(cardId, B));
    assert.equal(next.fence, 2);
    const before = await board.getLease(cardId, "work");
    clock.advance(10);
    assert.deepEqual(await board.heartbeat(run, 5000), { held: false });
    assert.deepEqual(await board.getLease(cardId, "work"), before, "the new holder's lease is unchanged");
    await assert.rejects(board.heartbeat(next, 0), TypeError);
    await assert.rejects(board.heartbeat({ ...next, fence: 0 }, 10), TypeError);
  });
});

test("heartbeat waits out a short lock and still reports held", async () => {
  await withBoard(async (board, _clock, cardId) => {
    const run = await won(board, request(cardId, A));
    const lock = holdWriteLock(board.paths.leaseFile);
    const timer = setTimeout(() => lock.release(), 100);
    try {
      // The busy handler blocks this thread, so the timer fires on a retry's backoff.
      const result = await board.heartbeat(run, 2000);
      assert.equal(result.held, true);
    } finally {
      clearTimeout(timer);
      lock.release();
    }
  });
});

test("heartbeat on a file locked past the retry budget rejects BoardBusyError, never held false", async () => {
  const clock = fakeClock(T0);
  const board = await openBoard({
    projectDir: makeProject("leases-claim"),
    clock,
    busy: { busyTimeoutMs: 20, retryForMs: 200 },
  });
  try {
    const card = await board.write((tx) => tx.createCard({ title: "c", stage: "work" }));
    const run = await won(board, request(card.cardId, A));
    const lock = holdWriteLock(board.paths.leaseFile);
    try {
      await assert.rejects(board.heartbeat(run, 2000), (err: unknown) => err instanceof BoardBusyError && err.applied === false);
      await assert.rejects(board.release(run), BoardBusyError);
    } finally {
      lock.release();
    }
    assert.deepEqual(await board.heartbeat(run, 2000), { held: true, expiresAt: T0 + 2000 });
  } finally {
    await board.close();
  }
});

test("recordRun writes a formation or session id onto the held lease, and nothing after release", async () => {
  await withBoard(async (board, _clock, cardId) => {
    const run = await won(board, request(cardId, A));
    const formationId = `frm_${"0123456789abcdef".repeat(2)}`;
    assert.deepEqual(await board.recordRun(run, { formationId }), { recorded: true });
    let lease = await board.getLease(cardId, "work");
    assert.equal(lease?.formationId, formationId);
    assert.equal(lease?.sessionId, null);

    assert.deepEqual(await board.recordRun(run, { sessionId: "ses_42" }), { recorded: true });
    lease = await board.getLease(cardId, "work");
    assert.equal(lease?.sessionId, "ses_42");
    assert.equal(lease?.formationId, null, "the two ids are exclusive");

    assert.deepEqual(await board.recordRun(run, { scriptId: "scr_4242_0123abcd" }), { recorded: true });
    lease = await board.getLease(cardId, "work");
    assert.deepEqual([lease?.scriptId, lease?.sessionId, lease?.formationId], ["scr_4242_0123abcd", null, null], "the three ids are exclusive");
    assert.deepEqual(await board.recordRun(run, { sessionId: "ses_42" }), { recorded: true });
    assert.equal((await board.getLease(cardId, "work"))?.scriptId, null);

    await assert.rejects(board.recordRun(run, { formationId: "frm_1" }), TypeError);
    await assert.rejects(board.recordRun(run, { sessionId: "" }), TypeError);
    await assert.rejects(board.recordRun(run, {} as { sessionId: string }), TypeError);
    await assert.rejects(board.recordRun(run, { sessionId: "s", formationId } as unknown as { sessionId: string }), TypeError);
    await assert.rejects(board.recordRun(run, { scriptId: "bad" }), TypeError);
    await assert.rejects(board.recordRun(run, { scriptId: "scr_0_0123abcd" }), TypeError);
    await assert.rejects(board.recordRun(run, { sessionId: "s", scriptId: "scr_1_0123abcd" } as unknown as { sessionId: string }), TypeError);

    assert.deepEqual(await board.release(run), { released: true });
    assert.deepEqual(await board.recordRun(run, { formationId }), { recorded: false });
    assert.equal((await board.getLease(cardId, "work"))?.sessionId, "ses_42", "the released row keeps its last run id");
  });
});

test("recordRun on an expired, unreleased lease is refused", async () => {
  await withBoard(async (board, clock, cardId) => {
    const run = await won(board, request(cardId, A));
    clock.set(T0 + TTL + 1);
    assert.deepEqual(await board.recordRun(run, { sessionId: "late" }), { recorded: false });
    assert.equal((await board.getLease(cardId, "work"))?.sessionId, null);
  });
});
