// The machine race: N child processes, each a driver with its own project,
// board and daemon id, all sharing one machine file with --max-capsules 1. They
// claim at the same moment, round after round, and the winners release between
// rounds. `checkMachineRace` is the pure judge; the control opens its budgets
// with `openMachineBudgetInternal(opts, { lock: false })`, which counts and
// claims without the machine file's write lock, and the judge must catch it.
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openBoard, openMachineBudget } from "../../src/transit/board/index.js";
import { newId } from "../../src/transit/board/ids.js";
import { makeProject } from "./transitBoard.js";

export const MACHINE_RACE_TRACK = "work";
export const MACHINE_RACE_MAX = 1;
const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), "machineRaceChild.ts");
const STEP_TIMEOUT_MS = 20_000;
/** How far ahead of now each round's start is set, so every child is waiting for it. */
const START_LEAD_MS = 30;

/** One child's answer to `{ go: r }`. */
export interface MachineClaimReply {
  r: number;
  daemonId: string;
  claimed: boolean;
  reason?: string;
  error?: string;
  /** Busy outcomes the child retried through before this answer. */
  busy: number;
}

export interface MachineRaceRound {
  r: number;
  replies: MachineClaimReply[];
}

/**
 * Every way the race went wrong; empty when it went right. A round may have at
 * most `max` winners across all children, and every loser must read
 * `machine-capacity` or `busy` and have thrown nothing.
 */
export function checkMachineRace(rounds: readonly MachineRaceRound[], max = MACHINE_RACE_MAX): string[] {
  const violations: string[] = [];
  for (const { r, replies } of rounds) {
    const winners = replies.filter((reply) => reply.claimed);
    if (winners.length > max) {
      violations.push(`round ${r}: ${winners.length} winners, at most ${max} (${winners.map((w) => w.daemonId).join(", ")})`);
    }
    for (const reply of replies) {
      if (reply.error !== undefined) violations.push(`round ${r}: ${reply.daemonId} threw: ${reply.error}`);
      else if (!reply.claimed && reply.reason !== "machine-capacity" && reply.reason !== "busy") {
        violations.push(`round ${r}: ${reply.daemonId} lost with reason ${reply.reason}, expected machine-capacity or busy`);
      }
    }
  }
  return violations;
}

/** True when the round had more winners than the ceiling. */
export function overshot(round: MachineRaceRound, max = MACHINE_RACE_MAX): boolean {
  return round.replies.filter((reply) => reply.claimed).length > max;
}

type Message = Record<string, unknown>;

class MachineRaceChild {
  readonly daemonId = newId("dmn", Date.now());
  private readonly proc: ChildProcess;
  private readonly inbox: Message[] = [];
  private waiter: (() => void) | null = null;
  private exited: string | null = null;

  constructor(projectDir: string, cardId: string, machineFile: string, control: boolean) {
    this.proc = spawn(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), CHILD, projectDir, cardId, this.daemonId, machineFile, control ? "control" : "guarded"],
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

/**
 * Runs up to `rounds` rounds of `children` drivers, each claiming one capsule on
 * its own board; with `control`, the children claim without the machine lock.
 * With `stopOnOvershoot`, stops after the first round with too many winners.
 */
export async function runMachineRace(opts: {
  children: number;
  rounds: number;
  control: boolean;
  stopOnOvershoot?: boolean;
}): Promise<{ rounds: MachineRaceRound[]; busy: number }> {
  const machineFile = path.join(makeProject("machine-race-file"), "machine.sqlite");
  // Created once here, so the children open an existing file.
  await (await openMachineBudget({ file: machineFile, daemonId: newId("dmn", Date.now()), maxConcurrentCapsules: null })).close();

  const children: MachineRaceChild[] = [];
  try {
    for (let i = 0; i < opts.children; i++) {
      const projectDir = makeProject(`machine-race-${i}`);
      const board = await openBoard({ projectDir });
      const card = await board.write((tx) => tx.createCard({ title: `driver ${i}`, stage: MACHINE_RACE_TRACK }));
      await board.close();
      children.push(new MachineRaceChild(projectDir, card.cardId, machineFile, opts.control));
    }
    await Promise.all(children.map((c) => c.next("ready")));

    const rounds: MachineRaceRound[] = [];
    for (let r = 1; r <= opts.rounds; r++) {
      const at = Date.now() + START_LEAD_MS;
      for (const c of children) c.send({ go: r, at });
      const replies = (await Promise.all(children.map((c) => c.next("claim")))) as unknown as MachineClaimReply[];
      const round = { r, replies };
      rounds.push(round);
      const winners = children.filter((c) => replies.some((reply) => reply.daemonId === c.daemonId && reply.claimed));
      for (const c of winners) c.send({ release: r });
      await Promise.all(winners.map((c) => c.next("released")));
      if (opts.stopOnOvershoot && overshot(round)) break;
    }
    for (const c of children) c.send({ exit: true });
    return { rounds, busy: rounds.reduce((n, round) => n + round.replies.reduce((m, reply) => m + reply.busy, 0), 0) };
  } finally {
    for (const c of children) c.kill();
  }
}
