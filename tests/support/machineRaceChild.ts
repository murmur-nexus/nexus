// One driver in the machine race: its own board, its own daemon id, and a
// --max-capsules 1 budget on the shared machine file. Driven over IPC by
// machineRace.ts.
//   argv: <projectDir> <cardId> <daemonId> <machineFile> guarded|control
//   in:  { go: r, at }   wait until epoch ms `at`, then claim; reply { type: "claim", ... }
//        { release: r }  release the lease just won; reply { type: "released" }
//        { exit: true }  close the budget and the board and leave
import { setTimeout as sleep } from "node:timers/promises";

import { openBoard, type ClaimResult, type RunToken } from "../../src/transit/board/index.js";
import { openMachineBudgetInternal } from "../../src/transit/board/capacity.js";
import { MACHINE_RACE_MAX, MACHINE_RACE_TRACK } from "./machineRace.js";

const MAX_BUSY_RETRIES = 200;

const [projectDir, cardId, daemonId, machineFile, mode] = process.argv.slice(2);
const board = await openBoard({ projectDir });
const machine = await openMachineBudgetInternal(
  { file: machineFile, daemonId, maxConcurrentCapsules: MACHINE_RACE_MAX },
  { lock: mode !== "control" },
);
await machine.attach(board);
let run: RunToken | null = null;

function send(msg: Record<string, unknown>): void {
  process.send?.(msg);
}

async function claim(r: number, at: number): Promise<void> {
  // A busy-wait, not a timer: every child leaves it within the same millisecond.
  while (Date.now() < at) {
    // spin
  }
  let busy = 0;
  try {
    let result: ClaimResult;
    for (;;) {
      result = await board.claim({ cardId, track: MACHINE_RACE_TRACK, daemonId, ttlMs: 60_000, capsules: 1, machine });
      if (result.claimed || result.reason !== "busy" || busy >= MAX_BUSY_RETRIES) break;
      busy++;
      await sleep(1 + Math.floor(Math.random() * 5));
    }
    if (result.claimed) {
      run = result.run;
      send({ type: "claim", r, daemonId, claimed: true, busy });
    } else {
      send({ type: "claim", r, daemonId, claimed: false, reason: result.reason, busy });
    }
  } catch (err) {
    send({ type: "claim", r, daemonId, claimed: false, error: String(err), busy });
  }
}

async function release(r: number): Promise<void> {
  let released = false;
  try {
    if (run) released = (await board.release(run)).released;
  } finally {
    run = null;
    send({ type: "released", r, daemonId, released });
  }
}

process.on("message", (msg: { go?: number; at?: number; release?: number; exit?: boolean }) => {
  if (msg.go !== undefined) void claim(msg.go, msg.at ?? 0);
  else if (msg.release !== undefined) void release(msg.release);
  else if (msg.exit) {
    void machine
      .close()
      .then(() => board.close())
      .finally(() => process.disconnect());
  }
});

send({ type: "ready" });
