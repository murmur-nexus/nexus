// The claim race (docs/archive/transit/phase-4a-transit-cli-core.md 4a.3): N child
// processes, each a daemon with its own board connection, claim one (card, track) key at
// the same moment, round after round. `checkRace` is the pure judge; `controlClaimSql` is
// the same claim with its guard removed, which the judge must catch.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";

import { openBoard, type Lease } from "../../src/transit/board/index.js";
import { newId } from "../../src/transit/board/ids.js";
import { CLAIM_GUARD, CLAIM_SQL } from "../../src/transit/board/leaseStore.js";
import { makeProject } from "./transitBoard.js";

export const RACE_TRACK = "work";
const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), "claimRaceChild.ts");
const STEP_TIMEOUT_MS = 20_000;

/** One child's answer to `{ go: r }`. */
export interface ClaimReply {
  r: number;
  daemonId: string;
  claimed: boolean;
  fence?: number;
  reason?: string;
  error?: string;
  /** Busy outcomes the child retried through before this answer. */
  busy: number;
}

export interface RaceRound {
  r: number;
  replies: ClaimReply[];
}

export interface RaceOutcome {
  rounds: RaceRound[];
  finalLease: Lease | null;
  leaseRows: number;
  busy: number;
}

/** CLAIM_SQL with its guard replaced by `1`: every claimant wins. */
export function controlClaimSql(): string {
  const sql = CLAIM_SQL.replace(CLAIM_GUARD, "1");
  assert.notEqual(sql, CLAIM_SQL, "CLAIM_GUARD must appear in CLAIM_SQL for the control to remove it");
  return sql;
}

/**
 * Every way the race went wrong; empty when it went right. Each round needs
 * exactly one winner, whose fence is the round number, and losers that read
 * `held` or `busy` and threw nothing. `finalFence`, when given, must equal the
 * last round's number.
 */
export function checkRace(rounds: readonly RaceRound[], finalFence?: number | null): string[] {
  const violations: string[] = [];
  for (const { r, replies } of rounds) {
    const winners = replies.filter((reply) => reply.claimed);
    if (winners.length !== 1) {
      violations.push(
        `round ${r}: ${winners.length} winners, expected exactly 1` +
          (winners.length > 0 ? ` (fences ${winners.map((w) => w.fence).join(", ")})` : ""),
      );
    }
    for (const w of winners) {
      if (w.fence !== r) violations.push(`round ${r}: ${w.daemonId} won with fence ${w.fence}, expected ${r}`);
    }
    for (const reply of replies) {
      if (reply.error !== undefined) violations.push(`round ${r}: ${reply.daemonId} threw: ${reply.error}`);
      else if (!reply.claimed && reply.reason !== "held" && reply.reason !== "busy") {
        violations.push(`round ${r}: ${reply.daemonId} lost with reason ${reply.reason}, expected held or busy`);
      }
    }
  }
  if (finalFence !== undefined && rounds.length > 0) {
    const last = rounds[rounds.length - 1].r;
    if (finalFence !== last) violations.push(`after round ${last}: final fence ${finalFence}, expected ${last}`);
  }
  return violations;
}

type Message = Record<string, unknown>;

class RaceChild {
  readonly daemonId = newId("dmn", Date.now());
  private readonly proc: ChildProcess;
  private readonly inbox: Message[] = [];
  private waiter: (() => void) | null = null;
  private exited: string | null = null;

  constructor(projectDir: string, cardId: string, control: boolean) {
    this.proc = spawn(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), CHILD, projectDir, cardId, this.daemonId, control ? "control" : "guarded"],
      { stdio: ["ignore", "inherit", "inherit", "ipc"] },
    );
    this.proc.on("message", (msg) => {
      this.inbox.push(msg as Message);
      this.waiter?.();
    });
    this.proc.on("exit", (code, signal) => {
      this.exited = `child ${this.daemonId} exited (${signal ?? code})`;
      this.waiter?.();
    });
  }

  send(msg: Message): void {
    this.proc.send(msg);
  }

  /** The next message of `type`. */
  async next(type: string): Promise<Message> {
    const deadline = Date.now() + STEP_TIMEOUT_MS;
    for (;;) {
      const i = this.inbox.findIndex((m) => m.type === type);
      if (i !== -1) return this.inbox.splice(i, 1)[0];
      if (this.exited) throw new Error(`${this.exited} while waiting for "${type}"`);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`child ${this.daemonId} sent no "${type}" within ${STEP_TIMEOUT_MS}ms`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiter = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.waiter = null;
    }
  }

  kill(): void {
    if (this.exited === null) this.proc.kill("SIGKILL");
  }
}

function countLeaseRows(leaseFile: string): number {
  const db = new Database(leaseFile, { fileMustExist: true, readonly: true });
  try {
    return (db.prepare("SELECT COUNT(*) AS n FROM leases").get() as { n: number }).n;
  } finally {
    db.close();
  }
}

/** Runs `rounds` rounds of `children` claimants on a fresh board; with `control`, the children claim unguarded. */
export async function runClaimRace(opts: { children: number; rounds: number; control: boolean }): Promise<RaceOutcome> {
  const projectDir = makeProject("claim-race");
  const board = await openBoard({ projectDir });
  const children: RaceChild[] = [];
  try {
    const card = await board.write((tx) => tx.createCard({ title: "contested", stage: RACE_TRACK }));
    for (let i = 0; i < opts.children; i++) children.push(new RaceChild(projectDir, card.cardId, opts.control));
    await Promise.all(children.map((c) => c.next("ready")));

    const rounds: RaceRound[] = [];
    for (let r = 1; r <= opts.rounds; r++) {
      for (const c of children) c.send({ go: r });
      const replies = (await Promise.all(children.map((c) => c.next("claim")))) as unknown as ClaimReply[];
      rounds.push({ r, replies });
      const winners = children.filter((c) => replies.some((reply) => reply.daemonId === c.daemonId && reply.claimed));
      for (const c of winners) c.send({ release: r });
      await Promise.all(winners.map((c) => c.next("released")));
    }
    for (const c of children) c.send({ exit: true });

    return {
      rounds,
      finalLease: await board.getLease(card.cardId, RACE_TRACK),
      leaseRows: countLeaseRows(board.paths.leaseFile),
      busy: rounds.reduce((n, round) => n + round.replies.reduce((m, reply) => m + reply.busy, 0), 0),
    };
  } finally {
    for (const c of children) c.kill();
    await board.close();
  }
}
