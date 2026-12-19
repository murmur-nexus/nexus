// A stage's `concurrency` enforced inside the atomic claim: distinct cards on
// the stage or its tracks, counted across every daemon on the board.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openBoard, type BoardService, type ClaimRequest, type ClaimResult, type RunToken } from "../src/transit/board/index.js";
import { newId } from "../src/transit/board/ids.js";
import { fakeClock, makeProject } from "./support/transitBoard.js";

const T0 = 1_790_000_000_000;
const TTL = 1000;
const A = newId("dmn", T0);
const B = newId("dmn", T0);
const STAGE_FULL = { claimed: false, reason: "stage-concurrency", retry: false };

async function cards(board: BoardService, n: number): Promise<string[]> {
  return board.write((tx) => Array.from({ length: n }, (_, i) => tx.createCard({ title: `c${i}`, stage: "Build" }).cardId));
}

function req(cardId: string, daemonId: string, extra: Partial<ClaimRequest> = {}): ClaimRequest {
  return { cardId, track: "Build", daemonId, ttlMs: TTL, capsules: 1, stageConcurrency: 1, ...extra };
}

function runOf(result: ClaimResult, why?: string): RunToken {
  assert.ok(result.claimed, `${why ?? "claim refused"}: ${JSON.stringify(result)}`);
  return result.run;
}

test("a second card on a full stage is refused with stage-concurrency, not to be retried", async () => {
  const board = await openBoard({ projectDir: makeProject("leases-stage"), clock: fakeClock(T0) });
  try {
    const [a, b] = await cards(board, 2);
    runOf(await board.claim(req(a, A)));
    assert.deepEqual(await board.claim(req(b, B)), STAGE_FULL);
    assert.equal((await board.getLease(b, "Build"))?.fence, 0, "a refused claim leaves the fence where it was");
    runOf(await board.claim(req(b, B, { stageConcurrency: 2 })));
    runOf(await board.claim(req(b, B, { track: "Other", stageConcurrency: 1 })));
  } finally {
    await board.close();
  }
});

test("the same card's other track does not count against its own stage", async () => {
  const board = await openBoard({ projectDir: makeProject("leases-stage"), clock: fakeClock(T0) });
  try {
    const [a, b] = await cards(board, 2);
    runOf(await board.claim(req(a, A, { track: "Build.x" })));
    runOf(await board.claim(req(a, A, { track: "Build.y" })));
    assert.deepEqual(await board.claim(req(b, B, { track: "Build.z" })), STAGE_FULL, "another card's track lease counts");
    assert.deepEqual(await board.claim(req(b, B)), STAGE_FULL);
  } finally {
    await board.close();
  }
});

test("a stage name's prefix and LIKE wildcards match only themselves", async () => {
  const board = await openBoard({ projectDir: makeProject("leases-stage"), clock: fakeClock(T0) });
  try {
    const [a, b, c] = await cards(board, 3);
    runOf(await board.claim(req(a, A, { track: "Buildings" })));
    runOf(await board.claim(req(b, B, { track: "Build.x" })), "Buildings is not on stage Build");
    // As a LIKE pattern, "B_il%." would match "Build.x".
    runOf(await board.claim(req(c, B, { track: "B_il%" })));
  } finally {
    await board.close();
  }
});

test("an expired lease frees its slot", async () => {
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: makeProject("leases-stage"), clock });
  try {
    const [a, b] = await cards(board, 2);
    runOf(await board.claim(req(a, A)));
    assert.deepEqual(await board.claim(req(b, B)), STAGE_FULL);
    clock.set(T0 + TTL + 1);
    runOf(await board.claim(req(b, B)));
    assert.equal((await board.getLease(a, "Build"))?.daemonId, A, "never released");
  } finally {
    await board.close();
  }
});

test("refusals are classified held, then stage-concurrency, then project-capacity", async () => {
  const board = await openBoard({ projectDir: makeProject("leases-stage"), clock: fakeClock(T0) });
  try {
    const [a, b, c] = await cards(board, 3);
    runOf(await board.claim(req(a, A, { projectMaxCapsules: 2 })));
    runOf(await board.claim(req(b, A, { track: "Check", stageConcurrency: null, projectMaxCapsules: 2 })));
    assert.deepEqual(await board.claim(req(a, B, { projectMaxCapsules: 2 })), { claimed: false, reason: "held", retry: false });
    assert.deepEqual(await board.claim(req(c, B, { projectMaxCapsules: 2 })), STAGE_FULL, "stage and project both full");
    assert.deepEqual(await board.claim(req(c, B, { stageConcurrency: 2, projectMaxCapsules: 2 })), {
      claimed: false,
      reason: "project-capacity",
      retry: false,
    });
  } finally {
    await board.close();
  }
});

test("stageConcurrency must be a positive integer, null or absent", async () => {
  const board = await openBoard({ projectDir: makeProject("leases-stage"), clock: fakeClock(T0) });
  try {
    const [a] = await cards(board, 1);
    for (const bad of [0, -1, 1.5, "2"]) {
      await assert.rejects(board.claim(req(a, A, { stageConcurrency: bad as number })), TypeError, String(bad));
    }
    runOf(await board.claim(req(a, A, { stageConcurrency: undefined })));
  } finally {
    await board.close();
  }
});

// ── Several daemons in their own processes ──────────────────────────────

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), "support", "stageClaimChild.ts");

class Claimant {
  readonly daemonId = newId("dmn", Date.now());
  private readonly proc: ChildProcess;
  private readonly inbox: Record<string, unknown>[] = [];
  private wake: (() => void) | null = null;

  constructor(projectDir: string, cardId: string) {
    this.proc = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), CHILD, projectDir, cardId, this.daemonId], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    this.proc.on("message", (msg) => {
      this.inbox.push(msg as Record<string, unknown>);
      this.wake?.();
    });
  }

  send(msg: Record<string, unknown>): void {
    this.proc.send(msg);
  }

  async next(type: string): Promise<Record<string, unknown>> {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const i = this.inbox.findIndex((m) => m.type === type);
      if (i !== -1) return this.inbox.splice(i, 1)[0];
      if (Date.now() > deadline) throw new Error(`claimant ${this.daemonId} sent no "${type}"`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 200);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = null;
    }
  }

  kill(): void {
    this.proc.kill("SIGKILL");
  }
}

test("6 daemons claim 6 different cards at once under stageConcurrency 2: exactly 2 win, every round", async () => {
  const projectDir = makeProject("leases-stage-race");
  const board = await openBoard({ projectDir });
  const claimants: Claimant[] = [];
  try {
    const ids = await cards(board, 6);
    for (const id of ids) claimants.push(new Claimant(projectDir, id));
    await Promise.all(claimants.map((c) => c.next("ready")));
    for (let r = 1; r <= 10; r++) {
      for (const c of claimants) c.send({ go: r });
      const replies = await Promise.all(claimants.map((c) => c.next("claim")));
      assert.deepEqual(replies.filter((reply) => reply.error !== undefined), [], `round ${r}`);
      const winners = replies.filter((reply) => reply.claimed);
      assert.equal(winners.length, 2, `round ${r}: ${JSON.stringify(replies)}`);
      for (const reply of replies.filter((x) => !x.claimed)) assert.equal(reply.reason, "stage-concurrency", `round ${r}`);
      assert.equal((await board.liveLeases()).length, 2);
      for (const c of claimants) c.send({ release: r });
      await Promise.all(claimants.map((c) => c.next("released")));
    }
    for (const c of claimants) c.send({ exit: true });
  } finally {
    for (const c of claimants) c.kill();
    await board.close();
  }
});
