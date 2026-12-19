// The claim-time host rules (ADR 0018): two boards, one machine file, an
// injected host. Under the machine lock a claim is refused `memory` or `cpu`
// against every registered driver's running demand; usage notes and releases
// change what is left; running() lists it all.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import {
  openBoard,
  openMachineBudget,
  readMachineRunning,
  type BoardService,
  type ClaimRequest,
  type MachineCapsuleBudget,
  type RunToken,
} from "../src/transit/board/index.js";
import { newId } from "../src/transit/board/ids.js";
import { DEFAULT_HOST_LIMITS, type HostFacts, type HostProbe } from "../src/transit/resources/index.js";
import { fakeClock, makeProject, rawCount } from "./support/transitBoard.js";

const T0 = 1_790_000_000_000;
const TTL = 10_000;
const GiB = 2 ** 30;
const A = newId("dmn", T0);
const B = newId("dmn", T0 + 1);

function probe(facts: Partial<HostFacts> = {}): HostProbe & { facts: HostFacts } {
  const p = {
    facts: { memAvailableBytes: 10 * GiB, memoryUnknown: null, memTotalBytes: 16 * GiB, vcpus: 4, source: "measured", ...facts } as HostFacts,
    read() {
      return { ...p.facts };
    },
  };
  return p;
}

async function cards(board: BoardService, n: number): Promise<string[]> {
  return board.write((tx) => Array.from({ length: n }, (_, i) => tx.createCard({ title: `c${i}`, stage: "work" }).cardId));
}

function req(cardId: string, daemonId: string, machine: MachineCapsuleBudget, demand: ClaimRequest["demand"], capsules = 1): ClaimRequest {
  return { cardId, track: "work", daemonId, ttlMs: TTL, capsules, machine, demand, hostLimits: DEFAULT_HOST_LIMITS };
}

function runOf(result: Awaited<ReturnType<BoardService["claim"]>>): RunToken {
  assert.ok(result.claimed, JSON.stringify(result));
  return result.run;
}

interface Setup {
  clock: ReturnType<typeof fakeClock>;
  host: ReturnType<typeof probe>;
  file: string;
  board1: BoardService;
  board2: BoardService;
  a: MachineCapsuleBudget;
  b: MachineCapsuleBudget;
  close(): Promise<void>;
}

async function setup(): Promise<Setup> {
  const clock = fakeClock(T0);
  const host = probe();
  const file = path.join(makeProject("host-demand-machine"), "machine.sqlite");
  const board1 = await openBoard({ projectDir: makeProject("host-demand-1"), clock });
  const board2 = await openBoard({ projectDir: makeProject("host-demand-2"), clock });
  const a = await openMachineBudget({ file, daemonId: A, maxConcurrentCapsules: null, clock, host });
  const b = await openMachineBudget({ file, daemonId: B, maxConcurrentCapsules: null, clock, host });
  return {
    clock,
    host,
    file,
    board1,
    board2,
    a,
    b,
    async close() {
      await a.close();
      await b.close();
      await board1.close();
      await board2.close();
    },
  };
}

test("a second driver's claim is refused memory, then cpu, against the first driver's run on another board", async () => {
  const s = await setup();
  try {
    const [x] = await cards(s.board1, 1);
    const [y] = await cards(s.board2, 1);
    const first = runOf(await s.board1.claim(req(x, A, s.a, { memoryBytes: 6 * GiB, cores: 2, measured: true })));
    const lease = (await s.board1.getLease(x, "work"))!;
    assert.deepEqual([lease.memoryExpectedBytes, lease.coresExpectedMilli, lease.memoryCurrentBytes], [6 * GiB, 2000, null]);

    // 10 GiB available − 1 GiB reserve − 6 GiB the first may still grow to = 3 GiB.
    assert.deepEqual(await s.board2.claim(req(y, B, s.b, { memoryBytes: 4 * GiB, cores: 1, measured: true })), { claimed: false, reason: "memory", retry: false });
    assert.equal(await s.board2.getLease(y, "work"), null, "a host refusal never reaches the lease file");
    // Memory fits; 2 + 4 cores is past 4 vCPUs × 1.25 = 5.
    assert.deepEqual(await s.board2.claim(req(y, B, s.b, { memoryBytes: 2 * GiB, cores: 4, measured: true })), { claimed: false, reason: "cpu", retry: false });
    // 2 + 3 = 5 fits exactly.
    runOf(await s.board2.claim(req(y, B, s.b, { memoryBytes: 2 * GiB, cores: 3, measured: true })));
    await s.board1.release(first);
  } finally {
    await s.close();
  }
});

test("noteRunUsage lowers what a run may still grow to, and the claim then fits", async () => {
  const s = await setup();
  try {
    const [x] = await cards(s.board1, 1);
    const [y] = await cards(s.board2, 1);
    const first = runOf(await s.board1.claim(req(x, A, s.a, { memoryBytes: 6 * GiB, cores: 1, measured: true })));
    assert.equal((await s.board2.claim(req(y, B, s.b, { memoryBytes: 4 * GiB, cores: 1, measured: true }))).claimed, false);
    assert.deepEqual(await s.board1.noteRunUsage(first, { memoryCurrentBytes: 5 * GiB }), { held: true });
    assert.equal((await s.board1.getLease(x, "work"))!.memoryCurrentBytes, 5 * GiB);
    // 10 − 1 − (6 − 5) = 8 GiB.
    runOf(await s.board2.claim(req(y, B, s.b, { memoryBytes: 4 * GiB, cores: 1, measured: true })));
  } finally {
    await s.close();
  }
});

test("a released or expired run stops counting, and a note on a lost lease says held false without throwing", async () => {
  const s = await setup();
  try {
    const [x, x2] = await cards(s.board1, 2);
    const [y] = await cards(s.board2, 1);
    const first = runOf(await s.board1.claim(req(x, A, s.a, { memoryBytes: 8 * GiB, cores: 1, measured: true })));
    assert.equal((await s.board2.claim(req(y, B, s.b, { memoryBytes: 2 * GiB, cores: 1, measured: true }))).claimed, false);
    await s.board1.release(first);
    assert.deepEqual(await s.board1.noteRunUsage(first, { memoryCurrentBytes: 1 }), { held: false });
    const second = runOf(await s.board2.claim(req(y, B, s.b, { memoryBytes: 8 * GiB, cores: 1, measured: true })));
    assert.equal((await s.board1.claim(req(x2, A, s.a, { memoryBytes: 2 * GiB, cores: 1, measured: true }))).claimed, false);
    s.clock.set(T0 + TTL + 1);
    runOf(await s.board1.claim(req(x2, A, s.a, { memoryBytes: 2 * GiB, cores: 1, measured: true })));
    assert.deepEqual(await s.board2.noteRunUsage(second, { memoryCurrentBytes: 1 }), { held: false }, "expired");
  } finally {
    await s.close();
  }
});

test("running() lists every registered driver's live runs with a demand, on every board; readMachineRunning reads the same without the lock", async () => {
  const s = await setup();
  try {
    const [x, script] = await cards(s.board1, 2);
    const [y] = await cards(s.board2, 1);
    const one = runOf(await s.board1.claim(req(x, A, s.a, { memoryBytes: 3 * GiB, cores: 1.5, measured: true })));
    s.clock.set(T0 + 5);
    runOf(await s.board2.claim(req(y, B, s.b, { memoryBytes: 2 * GiB, cores: 0.25, measured: true })));
    // A script reserves nothing and carries no demand: never refused, never listed.
    s.host.facts.memAvailableBytes = 0;
    runOf(await s.board1.claim(req(script, A, s.a, null, 0)));
    const scriptLease = (await s.board1.getLease(script, "work"))!;
    assert.deepEqual([scriptLease.memoryExpectedBytes, scriptLease.coresExpectedMilli, scriptLease.memoryCurrentBytes], [null, null, null]);
    await s.board1.noteRunUsage(one, { memoryCurrentBytes: GiB });

    const expected = [
      { cardId: x, track: "work", leaseFile: s.board1.paths.leaseFile, memoryExpectedBytes: 3 * GiB, memoryCurrentBytes: GiB, coresExpected: 1.5, acquiredAt: T0 },
      { cardId: y, track: "work", leaseFile: s.board2.paths.leaseFile, memoryExpectedBytes: 2 * GiB, memoryCurrentBytes: null, coresExpected: 0.25, acquiredAt: T0 + 5 },
    ];
    const sortByCard = <T extends { cardId: string }>(rows: T[]) => [...rows].sort((p, q) => (p.cardId < q.cardId ? -1 : 1));
    const real = (rows: { leaseFile: string | null }[]) => rows.map((r) => ({ ...r, leaseFile: r.leaseFile }));
    assert.deepEqual(sortByCard(real(await s.a.running()) as typeof expected), sortByCard(expected));
    assert.deepEqual(sortByCard(await s.b.running()), sortByCard(await s.a.running()), "every driver sees the same set");
    assert.deepEqual(sortByCard(readMachineRunning({ file: s.file, now: T0 + 10 })!), sortByCard(expected));
    assert.equal(readMachineRunning({ file: path.join(path.dirname(s.file), "absent.sqlite") }), null, "a missing machine file is not created");
    assert.equal(rawCount(s.file, "SELECT count(*) AS n FROM boards"), 2);
  } finally {
    await s.close();
  }
});

test("a budget without a host, or a claim without a demand, is admitted by count alone and still records the demand", async () => {
  const clock = fakeClock(T0);
  const file = path.join(makeProject("host-demand-machine"), "machine.sqlite");
  const board = await openBoard({ projectDir: makeProject("host-demand-1"), clock });
  const blind = await openMachineBudget({ file, daemonId: A, maxConcurrentCapsules: null, clock });
  try {
    const [x, y] = await cards(board, 2);
    runOf(await board.claim(req(x, A, blind, { memoryBytes: 1024 * GiB, cores: 64, measured: true })));
    assert.equal((await board.getLease(x, "work"))!.memoryExpectedBytes, 1024 * GiB);
    runOf(await board.claim(req(y, A, blind, { memoryBytes: 1024 * GiB, cores: 64, measured: true })));
    assert.equal((await blind.running()).length, 2);
    await assert.rejects(board.claim(req(y, A, blind, { memoryBytes: -1, cores: 1, measured: true })), TypeError);
    await assert.rejects(
      board.claim(req(y, A, blind, { memoryBytes: 1, cores: 1, measured: "yes" } as unknown as ClaimRequest["demand"])),
      /demand\.measured must be a boolean/,
    );
  } finally {
    await blind.close();
    await board.close();
  }
});

test("idle host: an unmeasured demand past the free memory is claimed when nothing runs on the machine, and only one at a time", async () => {
  const s = await setup();
  try {
    s.host.facts.memAvailableBytes = 14 * GiB;
    const [x, x2] = await cards(s.board1, 2);
    const [y] = await cards(s.board2, 1);
    // A 5-member roster at mur's defaults: 21.5 GB against 13 GiB free.
    const roster = { memoryBytes: 21.5e9, cores: 5, measured: false };
    // Measured, the same figure is a hard rule even on an idle machine.
    assert.deepEqual(await s.board1.claim(req(x2, A, s.a, { ...roster, measured: true })), { claimed: false, reason: "memory", retry: false });
    const first = runOf(await s.board1.claim(req(x, A, s.a, roster)));
    assert.equal((await s.board1.getLease(x, "work"))!.memoryExpectedBytes, 21.5e9);
    // The machine lock serialises it: the second driver sees the first's lease running.
    assert.deepEqual(await s.board2.claim(req(y, B, s.b, roster)), { claimed: false, reason: "memory", retry: false });
    await s.board1.release(first);
    runOf(await s.board2.claim(req(y, B, s.b, roster)));
  } finally {
    await s.close();
  }
});

test("idle host needs memory above the reserve", async () => {
  const s = await setup();
  try {
    s.host.facts.memAvailableBytes = GiB;
    const [x] = await cards(s.board1, 1);
    assert.deepEqual(await s.board1.claim(req(x, A, s.a, { memoryBytes: 2 * GiB, cores: 1, measured: false })), {
      claimed: false,
      reason: "memory",
      retry: false,
    });
  } finally {
    await s.close();
  }
});

test("memory unknown: with no available memory reported, memory never refuses a claim, and cpu still does", async () => {
  const s = await setup();
  try {
    s.host.facts.memAvailableBytes = null;
    s.host.facts.memoryUnknown = "no MemAvailable";
    const [x] = await cards(s.board1, 1);
    const [y, y2] = await cards(s.board2, 2);
    runOf(await s.board1.claim(req(x, A, s.a, { memoryBytes: 1e12, cores: 4, measured: true })));
    runOf(await s.board2.claim(req(y, B, s.b, { memoryBytes: 1e12, cores: 1, measured: true })));
    assert.deepEqual(await s.board2.claim(req(y2, B, s.b, { memoryBytes: 1, cores: 1, measured: true })), {
      claimed: false,
      reason: "cpu",
      retry: false,
    });
  } finally {
    await s.close();
  }
});

test("machine ceiling before memory: --max-capsules refuses first, even when the demand would also fail memory", async () => {
  const clock = fakeClock(T0);
  const host = probe({ memAvailableBytes: 2 * GiB });
  const file = path.join(makeProject("host-demand-machine"), "machine.sqlite");
  const board = await openBoard({ projectDir: makeProject("host-demand-1"), clock });
  const budget = await openMachineBudget({ file, daemonId: A, maxConcurrentCapsules: 1, clock, host });
  try {
    const [x, y] = await cards(board, 2);
    runOf(await board.claim(req(x, A, budget, { memoryBytes: GiB / 2, cores: 1, measured: true })));
    assert.deepEqual(await board.claim(req(y, A, budget, { memoryBytes: 64 * GiB, cores: 1, measured: true })), {
      claimed: false,
      reason: "machine-capacity",
      retry: false,
    });
  } finally {
    await budget.close();
    await board.close();
  }
});
