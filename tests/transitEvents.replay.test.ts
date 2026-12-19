// The open needs_human items are a projection of the event log: replaying the
// log gives exactly the stored items, after every commit and after a migration.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { boardPaths, foldNeedsHuman, openBoard, type BoardService, type NeedsHumanEntry } from "../src/transit/board/index.js";
import { newId } from "../src/transit/board/ids.js";
import { CONTENT_MIGRATIONS } from "../src/transit/board/migrations.js";
import { initializeContentFile } from "../src/transit/board/doltliteContentStore.js";
import { openDoltliteFile } from "../src/transit/board/doltliteFile.js";
import { fakeClock, makeProject, rawExec } from "./support/transitBoard.js";

const T0 = 1_790_000_000_000;

function entries(items: NeedsHumanEntry[]): NeedsHumanEntry[] {
  return items.map(({ cardId, eventId, sinceEventId, kind, name, reason, raisedAt, since }) => ({
    cardId, eventId, sinceEventId, kind, name, reason, raisedAt, since,
  }));
}

/** I-3: the stored items equal the fold of the whole log. */
async function assertProjection(board: BoardService): Promise<NeedsHumanEntry[]> {
  const stored = entries(await board.needsHuman());
  assert.deepEqual(stored, foldNeedsHuman(await board.listEvents()));
  return stored;
}

test("on a varied board the items, the fold of the log and a rebuild agree after every commit", async () => {
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: makeProject("events-replay"), clock });
  try {
    const step = async (fn: Parameters<BoardService["write"]>[0]) => {
      clock.advance(1000);
      await board.write(fn);
      return assertProjection(board);
    };
    const [a, b, c, d, e] = await board.write((tx) =>
      ["a", "b", "c", "d", "e"].map((title) => tx.createCard({ title, stage: "Build" })),
    );
    await step((tx) => {
      tx.setCardStatus(a.cardId, "stalled");
      tx.appendEvent({ cardId: a.cardId, kind: "card-stalled", payload: { reason: "a failed" }, needsHuman: true });
    });
    await step((tx) => {
      tx.setCardStatus(b.cardId, "complete");
      tx.appendEvent({ cardId: b.cardId, kind: "card-held", needsHuman: true, reason: "b held\nsecond line" });
    });
    await step((tx) => tx.appendEvent({ cardId: c.cardId, kind: "domain", name: "pager", needsHuman: true, reason: "c paged" }));
    await step((tx) => tx.appendEvent({ cardId: a.cardId, kind: "card-stalled", needsHuman: true, reason: "a again" }));
    await step((tx) => tx.moveCard(b.cardId, { stage: "Check" }));
    await step((tx) => tx.appendEvent({ cardId: d.cardId, kind: "card-stalled", needsHuman: true, reason: "d" }));
    await step((tx) => tx.archiveCard(d.cardId));
    await step((tx) => tx.appendEvent({ cardId: null, kind: "error", payload: { message: "card-less" } }));
    await step((tx) => tx.appendEvent({ cardId: e.cardId, kind: "card-awaiting" }));
    clock.advance(1000);
    await board.resolveNeedsHuman(c.cardId, { actor: "me" });
    await assertProjection(board);
    await step((tx) => tx.appendEvent({ cardId: c.cardId, kind: "domain", name: "pager", needsHuman: true, reason: "c paged again" }));
    await step((tx) => {
      tx.setCardStatus(e.cardId, "stalled");
      tx.appendEvent({ cardId: e.cardId, kind: "card-stalled", needsHuman: true, reason: "e" });
      tx.setCardStatus(e.cardId, "blocked");
    });

    const stored = await assertProjection(board);
    assert.deepEqual(stored.map((i) => [i.cardId, i.reason]), [
      [a.cardId, "a again"],
      [c.cardId, "c paged again"],
      [e.cardId, "e"],
    ]);
    const rebuilt = await board.rebuildNeedsHuman();
    assert.equal(rebuilt.changed, false);
    assert.deepEqual(rebuilt.before, stored);
    assert.deepEqual(rebuilt.after, stored);
    assert.deepEqual(entries(await board.needsHuman()), stored);
    // I-2: each open item's card is unarchived.
    for (const item of await board.needsHuman()) assert.equal(item.card.archivedAt, null);
  } finally {
    await board.close();
  }
});

test("a projection corrupted behind the service's back is restored by a rebuild", async () => {
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: makeProject("events-replay"), clock });
  try {
    const [a, b, c] = await board.write((tx) => ["a", "b", "c"].map((title) => tx.createCard({ title, stage: "Build" })));
    await board.write((tx) => {
      for (const card of [a, b]) {
        tx.setCardStatus(card.cardId, "stalled");
        tx.appendEvent({ cardId: card.cardId, kind: "card-stalled", needsHuman: true, reason: `${card.title} failed` });
      }
    });
    const ref = await board.write((tx) => tx.appendEvent({ cardId: c.cardId, kind: "card-updated" }));
    const good = await assertProjection(board);

    rawExec(
      board.paths.contentFile,
      `DELETE FROM needs_human WHERE card_id = '${a.cardId}';
       UPDATE needs_human SET reason = 'tampered' WHERE card_id = '${b.cardId}';
       INSERT INTO needs_human (card_id, event_id, since_event_id, kind, name, reason, raised_at, since)
         VALUES ('${c.cardId}', '${ref.eventId}', '${ref.eventId}', 'card-updated', NULL, 'not raised', 0, 0);`,
    );
    assert.notDeepEqual(entries(await board.needsHuman()), good);

    const rebuilt = await board.rebuildNeedsHuman();
    assert.equal(rebuilt.changed, true);
    assert.deepEqual(rebuilt.after, good);
    assert.equal(rebuilt.before.length, 2);
    assert.deepEqual(entries(await board.needsHuman()), good);
    await assertProjection(board);
  } finally {
    await board.close();
  }
});

test("a file from before migration 4 gets reasons backfilled and a projection equal to the fold", async () => {
  const project = makeProject("events-replay");
  const paths = boardPaths(project);
  fs.mkdirSync(paths.dir, { recursive: true });
  const old = T0 - 86_400_000;
  openDoltliteFile(paths.contentFile, CONTENT_MIGRATIONS.slice(0, 2), {
    busyTimeoutMs: 1000,
    initialize: (db) => initializeContentFile(db, old),
  }).close();
  const stalled = "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b";
  const held = "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7c";
  const ids = [newId("evt", old + 1), newId("evt", old + 2), newId("evt", old + 3), newId("evt", old + 4)];
  rawExec(
    paths.contentFile,
    `INSERT INTO cards (card_id, board_id, number, title, stage, status, position, created_at, updated_at)
       SELECT '${stalled}', board_id, 1, 'stalled one', 'Build', 'stalled', 0, ${old}, ${old} FROM board;
     INSERT INTO cards (card_id, board_id, number, title, stage, status, position, created_at, updated_at)
       SELECT '${held}', board_id, 2, 'held one', 'Review', 'complete', 1024, ${old}, ${old} FROM board;
     UPDATE board SET next_number = 3;
     INSERT INTO events (event_id, board_id, card_id, kind, name, payload, needs_human, at)
       SELECT '${ids[0]}', board_id, '${stalled}', 'card-stalled', NULL, '{"reason":"the run failed: exit 1"}', 1, ${old + 1} FROM board;
     INSERT INTO events (event_id, board_id, card_id, kind, name, payload, needs_human, at)
       SELECT '${ids[1]}', board_id, '${held}', 'card-held', NULL, '{"stage":"Review"}', 1, ${old + 2} FROM board;
     INSERT INTO events (event_id, board_id, card_id, kind, name, payload, needs_human, at)
       SELECT '${ids[2]}', board_id, '${stalled}', 'execution_abandoned', NULL, '{"track":"Build"}', 0, ${old + 3} FROM board;
     INSERT INTO events (event_id, board_id, card_id, kind, name, payload, needs_human, at)
       SELECT '${ids[3]}', board_id, '${held}', 'card-stalled', NULL, '{"reason":"   "}', 1, ${old + 4} FROM board;`,
  );

  const board = await openBoard({ projectDir: project, clock: fakeClock(T0) });
  try {
    const [content] = await board.describeSchema();
    assert.equal(content.userVersion, CONTENT_MIGRATIONS.length);
    assert.equal(CONTENT_MIGRATIONS[3].name, "event reasons, append-only events, needs_human");

    const events = await board.listEvents();
    assert.deepEqual(events.map((e) => [e.kind, e.reason]), [
      ["card-stalled", "the run failed: exit 1"],
      ["card-held", "card-held (raised before needs_human reasons were recorded)"],
      ["execution_abandoned", null],
      ["card-stalled", "card-stalled (raised before needs_human reasons were recorded)"],
    ]);
    const stored = await assertProjection(board);
    assert.deepEqual(stored, [
      {
        cardId: stalled, eventId: ids[0], sinceEventId: ids[0], kind: "card-stalled", name: null,
        reason: "the run failed: exit 1", raisedAt: old + 1, since: old + 1,
      },
      {
        cardId: held, eventId: ids[3], sinceEventId: ids[1], kind: "card-stalled", name: null,
        reason: "card-stalled (raised before needs_human reasons were recorded)", raisedAt: old + 4, since: old + 2,
      },
    ]);
    assert.equal((await board.rebuildNeedsHuman()).changed, false);
    assert.throws(() => rawExec(paths.contentFile, "DELETE FROM events"), /events are append-only/);
  } finally {
    await board.close();
  }
});
