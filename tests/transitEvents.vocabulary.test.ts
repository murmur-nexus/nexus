// The board's closed event vocabulary (spec §8.3) and its append-only log.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DOMAIN_EVENT_KIND,
  EXECUTION_EVENT_KINDS,
  STREAM_FRAME_KINDS,
  TRANSIT_EVENT_KINDS,
  assertNewEvent,
  isStoredEventKind,
  openBoard,
  type BoardService,
  type NewEvent,
  type StoredCard,
} from "../src/transit/board/index.js";
import { fakeClock, makeProject, rawExec } from "./support/transitBoard.js";

const T0 = 1_790_000_000_000;

/** Kinds older builds wrote that the board no longer stores: writing one is refused like any unknown kind. */
const REMOVED_KINDS = [
  "execution_abandoned",
  "escalation-offered",
  "escalation-claimed",
  "escalation-handed-over",
  "escalation-fell-back",
  "escalation-resolved",
  "card-cleared",
  "card-skipped",
  "board-move-started",
  "board-moved-in",
  "board-move-abandoned",
];

async function withCard(fn: (board: BoardService, card: StoredCard) => Promise<void>): Promise<void> {
  const board = await openBoard({ projectDir: makeProject("events-vocab"), clock: fakeClock(T0) });
  try {
    const card = await board.write((tx) => tx.createCard({ title: "c", stage: "Build" }));
    await fn(board, card);
  } finally {
    await board.close();
  }
}

test("every stored kind, and a named domain event, is accepted and read back as written", async () => {
  await withCard(async (board, card) => {
    const kinds = [...EXECUTION_EVENT_KINDS, ...TRANSIT_EVENT_KINDS];
    assert.equal(new Set(kinds).size, kinds.length, "no kind is listed twice");
    for (const kind of kinds) assert.equal(isStoredEventKind(kind), true, kind);
    for (const kind of [...STREAM_FRAME_KINDS, ...REMOVED_KINDS, DOMAIN_EVENT_KIND]) assert.equal(isStoredEventKind(kind), false, kind);

    const written = await board.write((tx) => [
      ...kinds.map((kind) => tx.appendEvent({ cardId: card.cardId, kind, payload: { kind } })),
      tx.appendEvent({ cardId: card.cardId, kind: "domain", name: "pr-merged", payload: { pr: 7 } }),
    ]);
    assert.deepEqual(written.map((e) => e.kind), [...kinds, "domain"]);
    assert.deepEqual(await board.listEvents(), written);
    assert.ok(written.every((e) => e.reason === null && !e.needsHuman));
    assert.equal(written.at(-1)!.name, "pr-merged");
    assert.deepEqual(await board.needsHuman(), []);
  });
});

test("every refusal throws TypeError before anything is written", async () => {
  await withCard(async (board, card) => {
    const before = await board.listEvents();
    const refusals: [NewEvent, RegExp][] = [
      [{ kind: "frobnicate" }, /not an event kind the board stores/],
      [{ kind: "connection-ack" }, /stream frame/],
      [{ kind: "state-snapshot", cardId: card.cardId }, /stream frame/],
      ...REMOVED_KINDS.map((kind): [NewEvent, RegExp] => [{ kind, cardId: card.cardId, payload: { actor: "me" } }, /is not an event kind the board stores/]),
      [{ kind: "domain" }, /domain event needs a name/],
      [{ kind: "domain", name: "PR Merged" }, /domain event needs a name/],
      [{ kind: "domain", name: "-merged" }, /domain event needs a name/],
      [{ kind: "card-created", cardId: card.cardId, name: "x" }, /only a domain event has a name/],
      [{ kind: "card-stalled", needsHuman: true, reason: "why" }, /must name a card/],
      [{ kind: "card-stalled", cardId: null, needsHuman: true, reason: "why" }, /must name a card/],
      [{ kind: "needs-human-resolved", cardId: card.cardId, needsHuman: true, reason: "why" }, /cannot raise it/],
      [{ kind: "needs-human-cleared", cardId: card.cardId, needsHuman: true, reason: "why" }, /cannot raise it/],
      [{ kind: "card-stalled", cardId: card.cardId, needsHuman: true }, /must carry a reason/],
      [{ kind: "card-stalled", cardId: card.cardId, needsHuman: true, reason: " \n\t" }, /must carry a reason/],
      [{ kind: "card-stalled", cardId: card.cardId, needsHuman: true, payload: { reason: 42 } }, /must carry a reason/],
      [{ kind: "card-stalled", cardId: card.cardId, needsHuman: true, payload: { reason: "  " } }, /must carry a reason/],
    ];
    for (const [input, message] of refusals) {
      assert.throws(() => assertNewEvent(input), (err: unknown) => err instanceof TypeError && message.test(err.message), JSON.stringify(input));
      await assert.rejects(
        board.write((tx) => tx.appendEvent(input)),
        (err: unknown) => err instanceof TypeError && message.test(err.message),
        JSON.stringify(input),
      );
    }
    assert.deepEqual(await board.listEvents(), before);
    assert.deepEqual(await board.needsHuman(), []);
  });
});

test("a raise's reason is input.reason, else payload.reason, stored verbatim", async () => {
  await withCard(async (board, card) => {
    const fromPayload = await board.write((tx) => {
      tx.setCardStatus(card.cardId, "stalled");
      return tx.appendEvent({ cardId: card.cardId, kind: "card-stalled", payload: { reason: "  from the payload\n" }, needsHuman: true });
    });
    assert.equal(fromPayload.reason, "  from the payload\n", "untrimmed");
    const both = await board.write((tx) =>
      tx.appendEvent({ cardId: card.cardId, kind: "card-stalled", payload: { reason: "payload" }, needsHuman: true, reason: "given" }),
    );
    assert.equal(both.reason, "given");
    const long = "x".repeat(5000);
    assert.equal((await board.write((tx) => tx.appendEvent({ cardId: card.cardId, kind: "card-stalled", needsHuman: true, reason: long }))).reason, long);
    // On an event that raises nothing, the reason is input.reason or null, never the payload's.
    const plain = await board.write((tx) => tx.appendEvent({ cardId: card.cardId, kind: "error", payload: { reason: "ignored" } }));
    assert.equal(plain.reason, null);
    assert.deepEqual(assertNewEvent({ kind: "error", reason: "kept" }), { reason: "kept" });
    assert.deepEqual(assertNewEvent({ kind: "card-held", cardId: "crd_x", needsHuman: true, payload: { reason: "p" } }), { reason: "p" });
  });
});

test("SQLite refuses to update or delete an event row; other tables stay writable", async () => {
  await withCard(async (board, card) => {
    await board.write((tx) => tx.appendEvent({ cardId: card.cardId, kind: "card-created" }));
    const file = board.paths.contentFile;
    for (const sql of ["UPDATE events SET kind = 'card-updated'", "UPDATE events SET reason = 'x'", "DELETE FROM events"]) {
      assert.throws(() => rawExec(file, sql), (err: unknown) => err instanceof Error && /events are append-only/.test(err.message), sql);
    }
    assert.equal((await board.listEvents()).length, 1);
    assert.equal((await board.listEvents())[0].kind, "card-created");
    // Control: the trigger is on events only.
    rawExec(file, "UPDATE cards SET title = 'raw'");
    assert.equal((await board.getCard(card.cardId)).title, "raw");
  });
});

test("the events table still refuses a nameless domain row SQLite is handed directly", async () => {
  await withCard(async (board) => {
    assert.throws(
      () =>
        rawExec(
          board.paths.contentFile,
          "INSERT INTO events (event_id, board_id, kind, at) SELECT 'evt_x', board_id, 'domain', 1 FROM board",
        ),
      /CHECK constraint failed/,
    );
  });
});

test("Transit's own kinds are exactly these, the intervention kinds included (fcbde9e4 D-19)", () => {
  assert.deepEqual(
    [...TRANSIT_EVENT_KINDS],
    [
      "card-updated",
      "card-archived",
      "card-completed",
      "card-held",
      "card-routed",
      "card-joined",
      "card-waiting",
      "needs-human-resolved",
      "needs-human-cleared",
      "card-moved",
      "card-stopped",
      "card-rerun",
      "card-restarted",
      "card-deleted",
      "parent-pinned",
      "card-parent-reset",
      // A card built on a dependency's unmerged branch.
      "dependency-merged",
      "dependency-conflict",
      "dependency-released",
      "dependency-rebuild",
      "dependency-rebuilt",
      "touch-stacked",
      "touch-waiting",
      "card-retried",
      "card-parked",
      "card-notified",
      "workspace-released",
      "workspace-kept",
      // 378639a7: a parked card's git-clone workspace goes to the shelf and comes back.
      "workspace-shelved",
      "workspace-unshelved",
      "workspace-entered",
      "workspace-fetch-failed",
      "workspace-rebased",
      "workspace-rebase-conflict",
      // ade67059: board_files refreshed in a git-clone at a stage start.
      "board-files-refreshed",
      // 615d3b0e: git-clone push: stage.
      "workspace-pushed",
      "workspace-push-failed",
      // f369557b: commit_identity's after-run rewrite.
      "commits-rewritten",
      "commits-not-rewritten",
      // 45d4bddf: a proving canary's steer committed (or found nothing new to commit).
      "steer-committed",
      "workspace-restored",
      "log-entry",
      // ddeef8b7: a board put back from a backup folder.
      "board-restored",
      // bc2a0b15: board subscriptions, and the driver events subscribers can ask for.
      "subscriber-registered",
      "subscriber-removed",
      "subscriber-delivery-failed",
      "subscriber-delivery-recovered",
      "preset-reloaded",
      // f109d404: readiness per capsule, and the preset content a driver took up, per host.
      "stage-readiness",
      "preset-content-recorded",
      "card-capacity-held",
      // f19c466b: the board's cap held a card that never started.
      "card-capped",
      // e7ecae34: a card's effect, measured after its measure_effect stage.
      "effect-met",
      "effect-missed",
      "effect-not-measurable",
      // f3316fa8: a run killed at its auto memory limit raised it, and the board learned it.
      "memory-raised",
      // 4d43ab84: what a session reached of its limits could not be read from its trace.
      "limits-not-read",
      // What a merge_queue stage did with a card.
      "merge-queue",
    ],
  );
  assert.ok((EXECUTION_EVENT_KINDS as readonly string[]).includes("card-reversed"));
  // A script run's start and end (b9c5077b), next to a capsule's and a team's.
  for (const kind of ["script-started", "script-done"]) assert.ok((EXECUTION_EVENT_KINDS as readonly string[]).includes(kind), kind);
});

test("card-stopped raises needs_human with its reason; the other intervention kinds do not need one", async () => {
  await withCard(async (board, card) => {
    const reason = "stopped by a person: run ses_x at Build was ended.";
    await board.write((tx) => tx.appendEvent({ cardId: card.cardId, kind: "card-stopped", payload: { reason }, needsHuman: true, reason }));
    const [item] = await board.needsHuman();
    assert.equal(item.kind, "card-stopped");
    assert.equal(item.reason, reason);
  });
});

test("triage's own kinds are Transit kinds the board stores", async () => {
  for (const kind of ["card-retried", "card-parked", "card-restarted"]) {
    assert.ok((TRANSIT_EVENT_KINDS as readonly string[]).includes(kind), kind);
    assert.equal(isStoredEventKind(kind), true, kind);
  }
  await withCard(async (board, card) => {
    const written = await board.write((tx) =>
      ["card-retried", "card-parked", "card-restarted"].map((kind) => tx.appendEvent({ cardId: card.cardId, kind, payload: { actor: "me" } })),
    );
    assert.deepEqual(written.map((e) => e.kind), ["card-retried", "card-parked", "card-restarted"]);

    // A raise on one of them follows the needs-a-person rules like any other kind.
    await board.write((tx) => tx.appendEvent({ cardId: card.cardId, kind: "card-parked", needsHuman: true, reason: "parked for a look" }));
    const open = await board.needsHuman({ cardId: card.cardId });
    assert.equal(open.length, 1);
    assert.equal(open[0].kind, "card-parked");
    assert.equal(open[0].reason, "parked for a look");
  });
});
