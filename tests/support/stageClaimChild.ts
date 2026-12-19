// One claimant in the stage-concurrency race: a daemon with its own board
// connection, claiming its own card on track "Build" with stageConcurrency 2.
//   argv: <projectDir> <cardId> <daemonId>
//   in:  { go: r }       claim; reply { type: "claim", r, claimed, reason? }
//        { release: r }  release what was won; reply { type: "released" }
//        { exit: true }  close the board and leave
import { setTimeout as sleep } from "node:timers/promises";

import { openBoard, type ClaimResult, type RunToken } from "../../src/transit/board/index.js";

const [projectDir, cardId, daemonId] = process.argv.slice(2);
const board = await openBoard({ projectDir });
let run: RunToken | null = null;

function send(msg: Record<string, unknown>): void {
  process.send?.(msg);
}

async function claim(r: number): Promise<void> {
  try {
    let result: ClaimResult;
    for (let busy = 0; ; busy++) {
      result = await board.claim({ cardId, track: "Build", daemonId, ttlMs: 60_000, capsules: 1, stageConcurrency: 2 });
      if (result.claimed || result.reason !== "busy" || busy >= 200) break;
      await sleep(1 + Math.floor(Math.random() * 5));
    }
    if (result.claimed) run = result.run;
    send({ type: "claim", r, daemonId, claimed: result.claimed, ...(result.claimed ? {} : { reason: result.reason }) });
  } catch (err) {
    send({ type: "claim", r, daemonId, claimed: false, error: String(err) });
  }
}

process.on("message", (msg: { go?: number; release?: number; exit?: boolean }) => {
  if (msg.go !== undefined) void claim(msg.go);
  else if (msg.release !== undefined) {
    const held = run;
    run = null;
    void (held ? board.release(held) : Promise.resolve()).finally(() => send({ type: "released", r: msg.release }));
  } else if (msg.exit) void board.close().finally(() => process.disconnect());
});

send({ type: "ready" });
