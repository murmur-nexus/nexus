// D2 as refined by 0f3a7491 D-1: a card is running while it holds a live lease
// and its stored status is idle. A live lease on a stalled or awaiting card is
// a leftover, and nothing a person reads calls that card running.
import { test } from "node:test";
import assert from "node:assert/strict";

import { openBoard } from "../src/transit/board/index.js";
import { cardRuns } from "../src/transit/session/cardRun.js";
import { cli } from "./support/intervene.js";
import { plantLease } from "./support/transitBoard.js";
import { makeRunProject, seedCards } from "./support/transitRun.js";

test("S12: of three cards holding live leases while idle, stalled and awaiting, only the idle one is running, everywhere", async () => {
  const p = makeRunProject({ stages: [{ name: "Build" }, { name: "Check" }] });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [idle, stalled, awaiting] = await seedCards(board, [
      { title: "Idle", stage: "Build" },
      { title: "Stalled", stage: "Build" },
      { title: "Awaiting", stage: "Build" },
    ]);
    await board.write((tx) => {
      tx.setCardStatus(stalled.cardId, "stalled");
      tx.appendEvent({ cardId: stalled.cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed" });
      tx.setCardStatus(awaiting.cardId, "awaiting");
    });
    await board.appendDomainEvent({ cardId: idle.cardId, name: "review-requested", payload: { reason: "look" } }, { needsHumanNames: ["review-requested"] });
    const now = Date.now();
    for (const [i, card] of [idle, stalled, awaiting].entries()) {
      plantLease(board.paths.leaseFile, {
        cardId: card.cardId,
        track: "Build",
        daemonId: `dmn_${String(i + 1).padStart(32, "0")}`,
        fence: 1,
        acquiredAt: now,
        expiresAt: now + 600_000,
        sessionId: `ses_${String(i + 1).padStart(32, "0")}`,
      });
    }
    assert.equal((await board.liveLeases()).length, 3);

    const running = new Map((await board.listCards()).map((c) => [c.cardId, c.running]));
    assert.deepEqual(running, new Map([[idle.cardId, true], [stalled.cardId, false], [awaiting.cardId, false]]));
    assert.deepEqual((await board.listCards({ running: true })).map((c) => c.cardId), [idle.cardId]);
    assert.deepEqual((await board.listCards({ running: false })).map((c) => c.cardId).sort(), [stalled.cardId, awaiting.cardId].sort());
    assert.deepEqual(
      [await board.isRunning(idle.cardId), await board.isRunning(stalled.cardId), await board.isRunning(awaiting.cardId)],
      [true, false, false],
    );
    assert.equal(await board.isRunning("crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b"), false, "a card not on the board");
    assert.equal((await board.findCard({ cardId: stalled.cardId }))!.running, false);
    const items = await board.needsHuman();
    assert.deepEqual(new Map(items.map((i) => [i.cardId, i.card.running])), new Map([[idle.cardId, true], [stalled.cardId, false]]));

    for (const card of [idle, stalled, awaiting]) {
      const runs = await cardRuns(board, await board.getCard(card.cardId));
      assert.equal(runs.length, 1);
      assert.equal(runs[0].live, card === idle, card.title);
    }

    const status = await cli(p.dir, ["status"]);
    assert.equal(status.code, 0, status.err);
    const section = status.out.slice(status.out.indexOf("\nrunning\n"));
    assert.ok(status.out.includes("\nrunning\n"), status.out);
    assert.deepEqual(
      section.trim().split("\n").slice(1).map((l) => l.split("  ").slice(0, 2).join("  ")),
      ["card 1  Build"],
    );
  } finally {
    await board.close();
  }
});
