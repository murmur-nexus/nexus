// S3's ticker: a stand-in for a daemon on a deferred board. Each pass is one
// write that sets card 51's field `n` and moves one of cards 52–55 between P
// and Q, holding the write lock about 5 ms; then the tick's commit. Every 10th
// pass collects garbage. Passes are 15 ms apart: a ticker that takes the lock
// back within a millisecond starves every other writer (the contract suite's
// writer-starvation note), which is not what a daemon ticking every few
// seconds does. It stops once `stopFile` exists and prints its counts.
//
// argv: <projectDir> <stopFile> <busy policy JSON>
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

import { openBoard, type BusyPolicy } from "../../src/transit/board/index.js";

const [projectDir, stopFile, busyJson] = process.argv.slice(2);
const busy = JSON.parse(busyJson) as Partial<BusyPolicy>;

const counts = { passes: 0, acked: 0, writeFailures: 0, commits: 0, nullCommits: 0, commitFailures: 0, gcCollected: 0, gcBusy: 0, gcFailures: 0 };
const board = await openBoard({ projectDir, busy, history: { mode: "deferred", action: "tick", actor: "daemon dmn_test" } });
try {
  const byNumber = new Map((await board.listCards()).map((c) => [c.number, c]));
  const tracked = byNumber.get(51)!;
  while (!fs.existsSync(stopFile)) {
    counts.passes++;
    const next = counts.acked + 1;
    const mover = byNumber.get(52 + (counts.passes % 4))!;
    try {
      await board.write((tx) => {
        tx.setField(tracked.cardId, { name: "n", type: "number", value: String(next) });
        const card = tx.getCard(mover.cardId)!;
        const to = card.stage === "P" ? "Q" : "P";
        tx.moveCard(card.cardId, { stage: to });
        tx.recordTransition({ cardId: card.cardId, fromStage: card.stage, toStage: to, outcome: "advanced", actor: "dmn_test" });
        tx.appendEvent({ cardId: card.cardId, kind: "card-advanced", payload: { from: card.stage, to } });
        const until = performance.now() + 5;
        while (performance.now() < until) {
          // Hold the write lock, as a tick's longer writes do.
        }
      });
      counts.acked = next;
    } catch {
      counts.writeFailures++;
    }
    try {
      if ((await board.commitPending()) === null) counts.nullCommits++;
      else counts.commits++;
    } catch {
      counts.commitFailures++;
    }
    if (counts.passes % 10 === 0) {
      try {
        if ((await board.collectGarbage()) === null) counts.gcBusy++;
        else counts.gcCollected++;
      } catch {
        counts.gcFailures++;
      }
    }
    await sleep(15);
  }
} finally {
  await board.close();
}
process.stdout.write(`${JSON.stringify(counts)}\n`);
