// One claimant in the claim race: a daemon with its own board connection and
// the real clock. Driven over IPC by claimRace.ts.
//   argv: <projectDir> <cardId> <daemonId> guarded|control
//   in:  { go: r }       claim the key; reply { type: "claim", ... }
//        { release: r }  release the lease just won; reply { type: "released" }
//        { exit: true }  close the board and leave
import { setTimeout as sleep } from "node:timers/promises";

import { openBoard, type BoardService, type ClaimResult, type RunToken } from "../../src/transit/board/index.js";
import { openBoardInternal } from "../../src/transit/board/service.js";
import { controlClaimSql, RACE_TRACK } from "./claimRace.js";

const MAX_BUSY_RETRIES = 200;

const [projectDir, cardId, daemonId, mode] = process.argv.slice(2);
const board: BoardService =
  mode === "control" ? await openBoardInternal({ projectDir }, { claimSql: controlClaimSql() }) : await openBoard({ projectDir });
let run: RunToken | null = null;

function send(msg: Record<string, unknown>): void {
  process.send?.(msg);
}

// A busy claim is "not claimed, retry" (spec §6.2), so a daemon retries it; the
// race counts the busy outcomes and reports the claim's settled answer.
async function claim(r: number): Promise<void> {
  let busy = 0;
  try {
    let result: ClaimResult;
    for (;;) {
      result = await board.claim({ cardId, track: RACE_TRACK, daemonId, ttlMs: 60_000, capsules: 1 });
      if (result.claimed || result.reason !== "busy" || busy >= MAX_BUSY_RETRIES) break;
      busy++;
      await sleep(1 + Math.floor(Math.random() * 5));
    }
    if (result.claimed) {
      run = result.run;
      send({ type: "claim", r, daemonId, claimed: true, fence: result.run.fence, busy });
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

process.on("message", (msg: { go?: number; release?: number; exit?: boolean }) => {
  if (msg.go !== undefined) void claim(msg.go);
  else if (msg.release !== undefined) void release(msg.release);
  else if (msg.exit) {
    void board.close().finally(() => process.disconnect());
  }
});

send({ type: "ready" });
