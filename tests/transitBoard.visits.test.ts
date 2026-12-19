// countVisits and isEntry: a card's visits per stage, from its transitions.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BoardNotFoundError,
  countVisits,
  isEntry,
  openBoard,
  type Transition,
  type TransitionOutcome,
} from "../src/transit/board/index.js";
import { makeProject } from "./support/transitBoard.js";

let n = 0;
function t(
  fromStage: string | null,
  toStage: string | null,
  outcome: TransitionOutcome,
  tracks: { from?: string; to?: string } = {},
): Transition {
  n++;
  return {
    transitionId: `t${n}`,
    cardId: "crd_x",
    fromStage,
    fromTrack: tracks.from ?? null,
    toStage,
    toTrack: tracks.to ?? null,
    outcome,
    exit: outcome === "routed" ? "to" : null,
    chosenBy: null,
    reportId: null,
    reportOutcome: null,
    sessionId: null,
    formationId: null,
    scriptId: null,
    resultSummary: null,
    actor: "dmn_x",
    at: n,
  };
}

test("creation only: one visit to the card's stage", () => {
  assert.deepEqual(countVisits({ stage: "Build" }, []), {
    byStage: { Build: 1 },
    current: { stage: "Build", track: null, visit: 1 },
  });
});

test("an advance enters the next stage once", () => {
  assert.deepEqual(countVisits({ stage: "Check" }, [t("Build", "Check", "advanced")]), {
    byStage: { Build: 1, Check: 1 },
    current: { stage: "Check", track: null, visit: 1 },
  });
});

test("a return_to loop twice round counts every entry", () => {
  const history = [
    t("Work", "Review", "advanced"),
    t("Review", "Work", "routed"),
    t("Work", "Review", "advanced"),
    t("Review", "Work", "routed"),
    t("Work", "Review", "advanced"),
  ];
  assert.deepEqual(countVisits({ stage: "Review" }, history), {
    byStage: { Work: 3, Review: 3 },
    current: { stage: "Review", track: null, visit: 3 },
  });
});

test("a self-route is an entry; a same-stage stall never is", () => {
  const selfRoute = t("Check", "Check", "routed");
  const stall = t("Check", "Check", "stalled");
  assert.equal(isEntry(selfRoute), true);
  assert.equal(isEntry(stall), false);
  assert.deepEqual(countVisits({ stage: "Check" }, [selfRoute, stall]), {
    byStage: { Check: 2 },
    current: { stage: "Check", track: null, visit: 2 },
  });
  // A stall that names a different stage is still not an entry.
  assert.equal(isEntry(t("Check", "Other", "stalled")), false);
});

test("a track change within a stage is an entry and sets the current track", () => {
  const into = t("Triage", "Settle", "advanced", { to: "keep" });
  const repoint = t("Settle", "Settle", "manual", { from: "keep", to: "revert" });
  const same = t("Settle", "Settle", "manual", { from: "revert", to: "revert" });
  assert.equal(isEntry(repoint), true);
  assert.equal(isEntry(same), false);
  assert.deepEqual(countVisits({ stage: "Settle" }, [into, repoint, same]), {
    byStage: { Triage: 1, Settle: 2 },
    current: { stage: "Settle", track: "revert", visit: 2 },
  });
});

test("the current track is null when the latest entry landed elsewhere, and no default_track is applied", () => {
  // The card was moved by something that recorded no transition: its stage is not the latest entry's.
  assert.deepEqual(countVisits({ stage: "Done" }, [t("Triage", "Settle", "advanced", { to: "keep" })]).current, {
    stage: "Done",
    track: null,
    visit: 1,
  });
});

test("a null first fromStage adds no origin visit; a move to nowhere is no entry", () => {
  const history = [t(null, "Build", "manual"), t("Build", null, "manual")];
  assert.equal(isEntry(history[1]), false);
  assert.deepEqual(countVisits({ stage: "Build" }, history), {
    byStage: { Build: 1 },
    current: { stage: "Build", track: null, visit: 1 },
  });
});

test("board.visitCounts reads the card and its transitions; an unknown card is BoardNotFoundError", async () => {
  const board = await openBoard({ projectDir: makeProject("board-visits") });
  try {
    const card = await board.write((tx) => tx.createCard({ title: "loop", stage: "Work" }));
    await board.write((tx) => {
      tx.moveCard(card.cardId, { stage: "Review" });
      tx.recordTransition({ cardId: card.cardId, fromStage: "Work", toStage: "Review", outcome: "advanced", actor: "dmn_x" });
      tx.moveCard(card.cardId, { stage: "Work" });
      tx.recordTransition({ cardId: card.cardId, fromStage: "Review", toStage: "Work", outcome: "routed", exit: "return_to", actor: "dmn_x" });
      tx.moveCard(card.cardId, { stage: "Review" });
      tx.recordTransition({ cardId: card.cardId, fromStage: "Work", toStage: "Review", outcome: "advanced", actor: "dmn_x" });
      tx.recordTransition({ cardId: card.cardId, fromStage: "Review", toStage: "Review", outcome: "stalled", actor: "dmn_x" });
    });
    assert.deepEqual(await board.visitCounts(card.cardId), {
      byStage: { Work: 2, Review: 2 },
      current: { stage: "Review", track: null, visit: 2 },
    });
    await assert.rejects(board.visitCounts("crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b"), (err: unknown) => err instanceof BoardNotFoundError);
  } finally {
    await board.close();
  }
});
