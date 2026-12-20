// S18: after every successful command the board agrees with `status`: a
// stalled card has an open item with the command's reason, a card the command
// acted on otherwise needs no person, nothing is left running, and an archived
// or deleted card is in no item.
import { test } from "node:test";
import assert from "node:assert/strict";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { assertAgrees, cli, machineWith, produce, setStageKeys, stopCapsuleReporting } from "./support/intervene.js";
import { plantLease } from "./support/transitBoard.js";
import { dmn, makeRunProject, seedCards, THREADED_AGENT_MANIFEST } from "./support/transitRun.js";

async function stall(board: BoardService, cardId: string): Promise<void> {
  await board.write((tx) => {
    tx.setCardStatus(cardId, "stalled");
    tx.appendEvent({ cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed" });
  });
}

test("S18: no command leaves the board in a state status contradicts", async () => {
  const p = makeRunProject({ stages: [{ name: "Design" }, { name: "Work" }, { name: "Review", advanceOn: "manual" }], manifest: THREADED_AGENT_MANIFEST });
  setStageKeys(p.presetFile, { Design: { reverse_unattended: true }, Work: { reverse_unattended: true }, Review: { reverse_unattended: true } });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const titles = ["retry", "rerun", "stop", "park", "resolve", "archive", "delete", "mv back", "mv on"];
    const cards = await seedCards(
      board,
      titles.map((title) => ({ title, stage: title === "mv back" || title === "resolve" ? "Review" : "Work" })),
    );
    const byTitle = new Map(cards.map((c) => [c.title, c]));
    const id = (title: string) => byTitle.get(title)!.cardId;
    for (const title of ["retry", "rerun", "park", "archive", "delete", "mv back", "mv on"]) await stall(board, id(title));
    await board.write((tx) => {
      tx.setCardStatus(id("resolve"), "complete");
      tx.appendEvent({ cardId: id("resolve"), kind: "card-held", needsHuman: true, reason: "held for a person" });
    });
    await produce(board, id("rerun"), "Work", [{ name: "patch" }]);
    await produce(board, id("mv back"), "Review", [{ name: "verdict" }]);
    plantLease(board.paths.leaseFile, { cardId: id("retry"), track: "Work", fence: 1, acquiredAt: 1, sessionId: "ses_retry" });
    plantLease(board.paths.leaseFile, {
      cardId: id("stop"),
      track: "Work",
      daemonId: dmn(9),
      fence: 1,
      acquiredAt: Date.now(),
      expiresAt: Date.now() + 600_000,
      sessionId: "ses_stop",
    });
    const interventions = {
      getConversation: async () => ({ messages: [] }),
      readMachine: async () => machineWith("ses_stop"),
      stopCapsule: stopCapsuleReporting("ended"),
    };
    const number = (title: string) => String(byTitle.get(title)!.number);
    const steps: [string, string[], "cleared" | "stalled" | "gone"][] = [
      ["retry", ["retry", number("retry")], "cleared"],
      ["rerun", ["rerun", number("rerun"), "--yes"], "cleared"],
      ["stop", ["stop", number("stop"), "--yes"], "stalled"],
      ["park", ["park", number("park")], "cleared"],
      ["resolve", ["resolve", number("resolve")], "cleared"],
      ["archive", ["archive", number("archive")], "gone"],
      ["delete", ["delete", number("delete"), "--yes"], "gone"],
      ["mv back", ["mv", number("mv back"), "Work", "--yes"], "cleared"],
      ["mv on", ["mv", number("mv on"), "Review"], "cleared"],
    ];
    for (const [title, argv, expect] of steps) {
      const run = await cli(p.dir, argv, { interventions });
      assert.equal(run.code, 0, `${title}: ${run.err}`);
      const mayRun = title === "retry" || title === "rerun" ? [id("stop")] : [];
      await assertAgrees(board, expect === "cleared" ? { cleared: [id(title)], mayRun } : { mayRun });
      const [item] = await board.needsHuman({ cardId: id(title) });
      if (expect === "stalled") {
        assert.equal((await board.getCard(id(title))).status, "stalled");
        assert.match(item.reason, /^stopped by /);
      } else {
        assert.equal(item, undefined, title);
      }
      const status = (await cli(p.dir, ["status"])).out;
      if (expect === "gone") assert.doesNotMatch(status, new RegExp(`card ${number(title)} `), title);
    }
  } finally {
    await board.close();
  }
});
