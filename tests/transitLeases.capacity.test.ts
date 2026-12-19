import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import {
  MACHINE_FILE_ENV,
  machineFilePath,
  openBoard,
  openMachineBudget,
  type BoardService,
  type ClaimRequest,
  type MachineCapsuleBudget,
  type RunToken,
} from "../src/transit/board/index.js";
import { newId } from "../src/transit/board/ids.js";
import { fakeClock, holdWriteLock, makeProject } from "./support/transitBoard.js";

const T0 = 1_790_000_000_000;
const TTL = 1000;
const A = newId("dmn", T0);
const B = newId("dmn", T0);
const C = newId("dmn", T0);

async function cards(board: BoardService, n: number): Promise<string[]> {
  return board.write((tx) => Array.from({ length: n }, (_, i) => tx.createCard({ title: `c${i}`, stage: "work" }).cardId));
}

function req(cardId: string, daemonId: string, capsules: number, extra: Partial<ClaimRequest> = {}): ClaimRequest {
  return { cardId, track: "work", daemonId, ttlMs: TTL, capsules, ...extra };
}

function runOf(result: Awaited<ReturnType<BoardService["claim"]>>): RunToken {
  assert.ok(result.claimed, JSON.stringify(result));
  return result.run;
}

const PROJECT_FULL = { claimed: false, reason: "project-capacity", retry: false };
const MACHINE_FULL = { claimed: false, reason: "machine-capacity", retry: false };

test("the project ceiling counts live capsules across every daemon on the board", async () => {
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: makeProject("leases-capacity"), clock });
  try {
    const [c1, c2, c3, c4] = await cards(board, 4);
    const project = { projectMaxCapsules: 3 };
    const one = runOf(await board.claim(req(c1, A, 2, project)));
    assert.deepEqual(await board.claim(req(c2, B, 2, project)), PROJECT_FULL);
    assert.equal(await board.getLease(c2, "work").then((l) => l?.fence), 0, "a refused claim leaves the fence where it was");
    runOf(await board.claim(req(c3, B, 1, project)));
    assert.deepEqual(await board.claim(req(c4, A, 1, project)), PROJECT_FULL, "3 of 3 in use");
    assert.deepEqual(await board.claim(req(c1, B, 1, project)), { claimed: false, reason: "held", retry: false }, "a held key reads held, not capacity");

    await board.release(one);
    const two = runOf(await board.claim(req(c2, B, 2, project)));
    assert.equal(two.fence, 1);
    assert.equal((await board.getLease(c1, "work"))?.capsules, 2, "a released row keeps its last reservation but counts for nothing");

    assert.ok((await board.claim(req(c4, A, 5))).claimed, "no ceiling when projectMaxCapsules is absent");
  } finally {
    await board.close();
  }
});

test("an expired but unreleased lease does not count against the project ceiling", async () => {
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: makeProject("leases-capacity"), clock });
  try {
    const [c1, c2] = await cards(board, 2);
    runOf(await board.claim(req(c1, A, 3, { projectMaxCapsules: 3 })));
    assert.deepEqual(await board.claim(req(c2, B, 1, { projectMaxCapsules: 3 })), PROJECT_FULL);
    clock.set(T0 + TTL + 1);
    runOf(await board.claim(req(c2, B, 3, { projectMaxCapsules: 3 })));
    assert.equal((await board.getLease(c1, "work"))?.daemonId, A, "never released");
  } finally {
    await board.close();
  }
});

test("re-claiming a lapsed key does not count its own old reservation", async () => {
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: makeProject("leases-capacity"), clock });
  try {
    const [c1] = await cards(board, 1);
    runOf(await board.claim(req(c1, A, 3, { projectMaxCapsules: 3 })));
    clock.set(T0 + TTL + 1);
    assert.equal(runOf(await board.claim(req(c1, B, 3, { projectMaxCapsules: 3 }))).fence, 2);
  } finally {
    await board.close();
  }
});

/** A fresh machine file, shared by the budgets a test opens on it. */
function machineFile(): string {
  return path.join(makeProject("machine-file"), "machine.sqlite");
}

function budget(file: string, daemonId: string, max: number | null, clock: () => number): Promise<MachineCapsuleBudget> {
  return openMachineBudget({ file, daemonId, maxConcurrentCapsules: max, clock });
}

function registry(file: string): { lease_file: string; daemon_id: string }[] {
  const db = new Database(file, { fileMustExist: true, readonly: true });
  try {
    return db.prepare("SELECT lease_file, daemon_id FROM boards ORDER BY lease_file, daemon_id").all() as { lease_file: string; daemon_id: string }[];
  } finally {
    db.close();
  }
}

test("the machine ceiling counts every registered driver's capsules across every board", async () => {
  const clock = fakeClock(T0);
  const file = machineFile();
  const board1 = await openBoard({ projectDir: makeProject("leases-capacity-1"), clock });
  const board2 = await openBoard({ projectDir: makeProject("leases-capacity-2"), clock });
  const machine = await budget(file, A, 3, clock);
  const other = await budget(file, B, null, clock);
  try {
    const [p1a, p1b, p1c] = await cards(board1, 3);
    const [p2a, p2b] = await cards(board2, 2);

    runOf(await board1.claim(req(p1a, A, 2, { machine })));
    assert.deepEqual(await board2.claim(req(p2a, A, 2, { machine })), MACHINE_FULL);
    assert.equal(await board2.getLease(p2a, "work"), null, "a machine refusal never reaches the lease file");
    runOf(await board2.claim(req(p2b, A, 1, { machine })));

    runOf(await board1.claim(req(p1c, C, 4)));
    assert.equal((await machine.usage()).inUse, 3, "a daemon no driver on this machine registered does not count");

    runOf(await board1.claim(req(p1b, B, 4, { machine: other })));
    assert.deepEqual(await machine.usage(), { inUse: 7, boards: 2, max: 3 }, "daemon B's lease on board 1 counts once B is registered");
    assert.deepEqual(await other.usage(), { inUse: 7, boards: 2, max: null });

    await assert.rejects(board1.claim(req(p1b, B, 1, { machine })), TypeError);
    await assert.rejects(budget(file, "dmn_x", 3, clock), TypeError);
    await assert.rejects(budget(file, A, 0, clock), TypeError);

    await board2.close();
    assert.equal((await machine.usage()).inUse, 7, "a closed board's live leases still count");
  } finally {
    await machine.close();
    await other.close();
    await board1.close();
    await board2.close();
  }
});

test("concurrent claims through one budget never overshoot it", async () => {
  const clock = fakeClock(T0);
  const board1 = await openBoard({ projectDir: makeProject("leases-capacity-1"), clock });
  const board2 = await openBoard({ projectDir: makeProject("leases-capacity-2"), clock });
  const machine = await budget(machineFile(), A, 3, clock);
  try {
    const keys = [...(await cards(board1, 3)).map((id) => [board1, id] as const), ...(await cards(board2, 2)).map((id) => [board2, id] as const)];
    const results = await Promise.all(keys.map(([board, id]) => board.claim(req(id, A, 1, { machine }))));
    assert.equal(results.filter((r) => r.claimed).length, 3);
    assert.deepEqual(
      results.filter((r) => !r.claimed),
      [MACHINE_FULL, MACHINE_FULL],
    );
    assert.equal((await machine.usage()).inUse, 3);
  } finally {
    await machine.close();
    await board1.close();
    await board2.close();
  }
});

test("both ceilings apply to one claim, the machine's first", async () => {
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: makeProject("leases-capacity"), clock });
  const file = machineFile();
  const machine = await budget(file, A, 2, clock);
  try {
    const [c1, c2] = await cards(board, 2);
    runOf(await board.claim(req(c1, B, 2, { projectMaxCapsules: 3 })));
    assert.deepEqual(await board.claim(req(c2, A, 3, { machine, projectMaxCapsules: 3 })), MACHINE_FULL);
    assert.deepEqual(await board.claim(req(c2, A, 2, { machine, projectMaxCapsules: 3 })), PROJECT_FULL);
    runOf(await board.claim(req(c2, A, 1, { machine, projectMaxCapsules: 3 })));
  } finally {
    await machine.close();
    await board.close();
  }
});

test("drivers with different --max-capsules each hold their own ceiling against the one count; a team counts as its members", async () => {
  const clock = fakeClock(T0);
  const file = machineFile();
  const boardA = await openBoard({ projectDir: makeProject("leases-capacity-a"), clock });
  const boardB = await openBoard({ projectDir: makeProject("leases-capacity-b"), clock });
  const a = await budget(file, A, 1, clock);
  const b = await budget(file, B, 3, clock);
  try {
    const [a1] = await cards(boardA, 1);
    const [team, b2, b3] = await cards(boardB, 3);

    const teamRun = runOf(await boardB.claim(req(team, B, 2, { machine: b })));
    assert.deepEqual(await boardA.claim(req(a1, A, 1, { machine: a })), MACHINE_FULL, "A's 1 is already taken by B's two-member team");
    runOf(await boardB.claim(req(b2, B, 1, { machine: b })));
    assert.deepEqual(await boardB.claim(req(b3, B, 1, { machine: b })), MACHINE_FULL, "B's 3 is full");
    assert.deepEqual(await a.usage(), { inUse: 3, boards: 1, max: 1 });
    assert.deepEqual(await b.usage(), { inUse: 3, boards: 1, max: 3 });

    assert.ok((await boardB.release(teamRun)).released);
    assert.deepEqual(await boardA.claim(req(a1, A, 1, { machine: a })), MACHINE_FULL, "B's single capsule still fills A's 1");
    const [b2Lease] = (await boardB.liveLeases()).filter((l) => l.cardId === b2);
    assert.ok((await boardB.release({ cardId: b2, track: "work", daemonId: B, fence: b2Lease.fence })).released);
    runOf(await boardA.claim(req(a1, A, 1, { machine: a })));
    assert.deepEqual(await b.usage(), { inUse: 1, boards: 1, max: 3 });
  } finally {
    await a.close();
    await b.close();
    await boardA.close();
    await boardB.close();
  }
});

test("a dead driver's capsules stop counting when its leases expire, with nothing released", async () => {
  const clock = fakeClock(T0);
  const file = machineFile();
  const boardA = await openBoard({ projectDir: makeProject("leases-capacity-a"), clock });
  const boardB = await openBoard({ projectDir: makeProject("leases-capacity-b"), clock });
  const a = await budget(file, A, 1, clock);
  const b = await budget(file, B, null, clock);
  try {
    const [a1] = await cards(boardA, 1);
    const [b1] = await cards(boardB, 1);
    runOf(await boardB.claim(req(b1, B, 1, { machine: b })));
    await b.close();
    await boardB.close();

    assert.deepEqual(await boardA.claim(req(a1, A, 1, { machine: a })), MACHINE_FULL);
    clock.set(T0 + TTL);
    assert.deepEqual(await boardA.claim(req(a1, A, 1, { machine: a })), MACHINE_FULL, "live through its expires_at");
    clock.set(T0 + TTL + 1);
    runOf(await boardA.claim(req(a1, A, 1, { machine: a })));
  } finally {
    await a.close();
    await b.close();
    await boardA.close();
    await boardB.close();
  }
});

test("a registered board whose project is gone counts 0 and leaves the registry", async () => {
  const clock = fakeClock(T0);
  const file = machineFile();
  const boardA = await openBoard({ projectDir: makeProject("leases-capacity-a"), clock });
  const goneDir = makeProject("leases-capacity-gone");
  const boardB = await openBoard({ projectDir: goneDir, clock });
  const a = await budget(file, A, 1, clock);
  const b = await budget(file, B, null, clock);
  try {
    const [a1] = await cards(boardA, 1);
    const [b1] = await cards(boardB, 1);
    runOf(await boardB.claim(req(b1, B, 1, { machine: b })));
    assert.deepEqual(await boardA.claim(req(a1, A, 1, { machine: a })), MACHINE_FULL);
    await boardB.close();
    fs.rmSync(goneDir, { recursive: true, force: true });

    runOf(await boardA.claim(req(a1, A, 1, { machine: a })));
    assert.deepEqual(
      registry(file).map((r) => r.lease_file),
      [boardA.paths.leaseFile],
      "the gone lease file's row is deleted",
    );
  } finally {
    await a.close();
    await b.close();
    await boardA.close();
  }
});

test("one board reached through a symlink and its real path is one registry row and counts once", async () => {
  const clock = fakeClock(T0);
  const file = machineFile();
  const real = makeProject("leases-capacity-real");
  const link = `${real}-link`;
  fs.symlinkSync(real, link);
  const viaLink = await openBoard({ projectDir: link, clock });
  const a = await budget(file, A, 2, clock);
  let viaReal: BoardService | undefined;
  try {
    assert.ok(viaLink.paths.leaseFile.startsWith(`${link}${path.sep}`), "the board's own path keeps the symlink");
    await a.attach(viaLink);
    await viaLink.close();
    viaReal = await openBoard({ projectDir: real, clock });
    const [c1, c2] = await cards(viaReal, 2);
    runOf(await viaReal.claim(req(c1, A, 1, { machine: a })));

    assert.deepEqual(await a.usage(), { inUse: 1, boards: 1, max: 2 });
    assert.deepEqual(registry(file), [{ lease_file: viaReal.paths.leaseFile, daemon_id: A }]);
    runOf(await viaReal.claim(req(c2, A, 1, { machine: a })));
  } finally {
    await a.close();
    await viaLink.close();
    await viaReal?.close();
    fs.rmSync(link, { force: true });
  }
});

test("a lease file registered under two paths for one daemon counts once", async () => {
  const clock = fakeClock(T0);
  const file = machineFile();
  const real = makeProject("leases-capacity-dup");
  const link = `${real}-link`;
  fs.symlinkSync(real, link);
  const board = await openBoard({ projectDir: real, clock });
  const a = await budget(file, A, 2, clock);
  try {
    const [c1] = await cards(board, 1);
    runOf(await board.claim(req(c1, A, 1, { machine: a })));
    const db = new Database(file, { fileMustExist: true });
    try {
      db.prepare("INSERT INTO boards (lease_file, daemon_id, registered_at) VALUES (?, ?, ?)").run(
        path.join(link, path.relative(real, board.paths.leaseFile)),
        A,
        T0,
      );
    } finally {
      db.close();
    }
    assert.equal(registry(file).length, 2);
    assert.deepEqual(await a.usage(), { inUse: 1, boards: 1, max: 2 });
  } finally {
    await a.close();
    await board.close();
    fs.rmSync(link, { force: true });
  }
});

test("a registered lease file that cannot be read fails the claim; it never counts 0", async () => {
  const clock = fakeClock(T0);
  const file = machineFile();
  const boardA = await openBoard({ projectDir: makeProject("leases-capacity-a"), clock });
  const brokenDir = makeProject("leases-capacity-broken");
  const boardB = await openBoard({ projectDir: brokenDir, clock });
  const a = await budget(file, A, 1, clock);
  const b = await budget(file, B, null, clock);
  try {
    const [a1] = await cards(boardA, 1);
    await b.attach(boardB);
    await boardB.close();
    fs.rmSync(boardB.paths.leaseFile);
    fs.writeFileSync(boardB.paths.leaseFile, "not a database, but long enough to have a header ".repeat(4));

    await assert.rejects(boardA.claim(req(a1, A, 1, { machine: a })), /not a SQLite|refusing to open/);
    await assert.rejects(a.usage(), /refusing to open/);
    assert.equal(await boardA.getLease(a1, "work"), null);
    assert.deepEqual(
      registry(file).map((r) => r.lease_file),
      [boardB.paths.leaseFile],
      "an unreadable lease file stays registered, and A's refused claim registered nothing",
    );
  } finally {
    await a.close();
    await b.close();
    await boardA.close();
  }
});

test("a busy machine file is a busy claim, never a rejection, and leaves the lease file alone", async () => {
  const clock = fakeClock(T0);
  const file = machineFile();
  const board = await openBoard({ projectDir: makeProject("leases-capacity"), clock });
  const machine = await openMachineBudget({ file, daemonId: A, maxConcurrentCapsules: 1, clock, busy: { busyTimeoutMs: 20 } });
  try {
    const [c1] = await cards(board, 1);
    await machine.attach(board);
    const held = holdWriteLock(file);
    try {
      assert.deepEqual(await board.claim(req(c1, A, 1, { machine })), { claimed: false, reason: "busy", retry: true });
    } finally {
      held.release();
    }
    assert.equal(await board.getLease(c1, "work"), null);
    runOf(await board.claim(req(c1, A, 1, { machine })));
  } finally {
    await machine.close();
    await board.close();
  }
});

test("a script reserves 0 capsules and is never held by the machine ceiling", async () => {
  const clock = fakeClock(T0);
  const file = machineFile();
  const board = await openBoard({ projectDir: makeProject("leases-capacity"), clock });
  const machine = await budget(file, A, 1, clock);
  try {
    const [c1, c2] = await cards(board, 2);
    runOf(await board.claim(req(c1, A, 1, { machine })));
    runOf(await board.claim(req(c2, A, 0, { machine })));
  } finally {
    await machine.close();
    await board.close();
  }
});

test("machineFilePath: <home>/.nexus/transit/machine.sqlite, unless NEXUS_TRANSIT_MACHINE_FILE names another", () => {
  assert.equal(MACHINE_FILE_ENV, "NEXUS_TRANSIT_MACHINE_FILE");
  assert.equal(machineFilePath({}, "/home/u"), "/home/u/.nexus/transit/machine.sqlite");
  assert.equal(machineFilePath({ [MACHINE_FILE_ENV]: "" }, "/home/u"), "/home/u/.nexus/transit/machine.sqlite");
  assert.equal(machineFilePath({ [MACHINE_FILE_ENV]: "/tmp/m.sqlite" }, "/home/u"), "/tmp/m.sqlite");
});

test("the machine file is stamped NXTM and refused as a lease file", async () => {
  const file = machineFile();
  await (await budget(file, A, null, Date.now)).close();
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    assert.equal((db.pragma("application_id", { simple: true }) as number) >>> 0, 0x4e58544d);
    assert.equal(db.pragma("journal_mode", { simple: true }), "wal");
  } finally {
    db.close();
  }
  const board = await openBoard({ projectDir: makeProject("leases-capacity") });
  await board.close();
  await assert.rejects(budget(board.paths.leaseFile, A, null, Date.now), /it is a board leases file, not the machine file/);
});
