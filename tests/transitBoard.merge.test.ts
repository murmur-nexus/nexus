// a6bbbd46: a board copy that ran elsewhere (the "box") merges back into the local
// board on @dolthub/doltlite 0.51.4, through tests/support/boardMerge.ts. Both
// copies share history because the box's copy starts as a copy of the local
// content file. docs/transit/board-merge.md is the design these tests prove.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { boardPaths, foldNeedsHuman, openBoard, type BoardService, type StoredCard } from "../src/transit/board/index.js";
import { mergeBoardCopy, MergeRefusedError, type MergeRefusal, type MergeResult } from "./support/boardMerge.js";
import { doltLog, fileFingerprint, makeProject, openRaw } from "./support/transitBoard.js";

const projects: string[] = [];
after(() => {
  for (const dir of projects) fs.rmSync(dir, { recursive: true, force: true });
});

function project(name: string): string {
  const dir = makeProject(name);
  projects.push(dir);
  return dir;
}

function contentOf(dir: string): string {
  return boardPaths(dir).contentFile;
}

async function onBoard<T>(dir: string, fn: (board: BoardService) => Promise<T>): Promise<T> {
  const board = await openBoard({ projectDir: dir });
  try {
    return await fn(board);
  } finally {
    await board.close();
  }
}

/** A board with cards 1 to 3 in stage Build. */
async function localBoard(): Promise<{ local: string; cards: StoredCard[] }> {
  const local = project("merge-local");
  const cards = await onBoard(local, (b) =>
    b.write((tx) => ["one", "two", "three"].map((title) => tx.createCard({ title, stage: "Build" }))),
  );
  return { local, cards };
}

/** A second project holding a copy of `from`'s content file: the box's copy, sharing all of its history. */
function copyBoard(from: string): string {
  const box = project("merge-box");
  fs.mkdirSync(boardPaths(box).dir, { recursive: true });
  fs.copyFileSync(contentOf(from), contentOf(box));
  return box;
}

function merge(local: string, box: string, out: readonly string[], extra: { beforeCommit?: () => void } = {}): MergeResult {
  return mergeBoardCopy(contentOf(local), { theirs: contentOf(box), out: new Set(out), now: Date.now(), ...extra });
}

function merged(result: MergeResult): Extract<MergeResult, { kind: "merged" }> {
  assert.equal(result.kind, "merged");
  return result as Extract<MergeResult, { kind: "merged" }>;
}

function rows(file: string, sql: string, ...params: unknown[]): Record<string, unknown>[] {
  const db = openRaw(file, { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

/** What a finished merge must leave: a sound file, nothing pending, no merge open and no remote. */
function assertHealthy(file: string): void {
  assert.deepEqual(rows(file, "PRAGMA integrity_check"), [{ integrity_check: "ok" }]);
  assert.deepEqual(rows(file, "PRAGMA foreign_key_check"), []);
  assert.deepEqual(rows(file, "SELECT * FROM dolt_status"), []);
  assert.equal(rows(file, "SELECT is_merging FROM dolt_merge_status")[0]!.is_merging, 0);
  assert.deepEqual(rows(file, "SELECT name FROM dolt_remotes"), []);
}

interface Snapshot {
  head: string;
  cards: Record<string, unknown>[];
  nextNumber: unknown;
}

function snapshot(file: string): Snapshot {
  return {
    head: doltLog(file)[0]!.hash,
    cards: rows(file, "SELECT * FROM cards ORDER BY card_id"),
    nextNumber: rows(file, "SELECT next_number FROM board")[0]!.next_number,
  };
}

/** What a refused or failed merge must leave: the board as it was, no merge open and no remote. */
function assertUnchanged(file: string, before: Snapshot): void {
  assert.deepEqual(snapshot(file), before);
  assert.equal(rows(file, "SELECT is_merging FROM dolt_merge_status")[0]!.is_merging, 0);
  assert.deepEqual(rows(file, "SELECT name FROM dolt_remotes"), []);
}

function assertRefused(fn: () => unknown, reason: MergeRefusal, cardIds?: readonly string[]): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof MergeRefusedError, `expected a MergeRefusedError, got ${String(err)}`);
    assert.equal(err.reason, reason);
    if (cardIds !== undefined) assert.deepEqual(err.cardIds, [...cardIds].sort());
    return true;
  });
}

async function numberOf(dir: string, cardId: string): Promise<number | undefined> {
  return onBoard(dir, async (b) => (await b.findCard({ cardId }))?.number);
}

/** M2's setup: the local board adds card 4; the box adds two cards, the first depending on card 1. */
async function m2Setup(): Promise<{ local: string; box: string; one: StoredCard; localNew: StoredCard; boxFirst: StoredCard; boxSecond: StoredCard }> {
  const { local, cards } = await localBoard();
  const box = copyBoard(local);
  const localNew = await onBoard(local, (b) => b.write((tx) => tx.createCard({ title: "local four", stage: "Build" })));
  const [boxFirst, boxSecond] = await onBoard(box, (b) =>
    b.write((tx) => [
      tx.createCard({ title: "box four", stage: "Build", dependsOn: [cards[0]!.cardId] }),
      tx.createCard({ title: "box five", stage: "Build" }),
    ]),
  );
  return { local, box, one: cards[0]!, localNew, boxFirst: boxFirst!, boxSecond: boxSecond! };
}

test("M1: changes to different cards merge with no conflict, as one merge commit with two parents", async () => {
  const { local, cards } = await localBoard();
  const [one, two] = cards as [StoredCard, StoredCard];
  const box = copyBoard(local);
  const boxEvent = await onBoard(box, (b) =>
    b.write((tx) => {
      tx.moveCard(one.cardId, { stage: "Check" });
      tx.recordTransition({ cardId: one.cardId, fromStage: "Build", toStage: "Check", outcome: "manual", actor: "box" });
      return tx.appendEvent({ cardId: one.cardId, kind: "domain", name: "box-note", needsHuman: true, reason: "the box needs a person" });
    }),
  );
  const localEvent = await onBoard(local, (b) =>
    b.write((tx) => {
      tx.updateCard(two.cardId, { title: "two, renamed here" });
      return tx.appendEvent({ cardId: two.cardId, kind: "domain", name: "local-note" });
    }),
  );
  const localHead = doltLog(contentOf(local))[0]!.hash;
  const boxHead = doltLog(contentOf(box))[0]!.hash;
  const boxBytes = fileFingerprint(contentOf(box));
  const commitsBefore = doltLog(contentOf(local)).length;

  const result = merged(merge(local, box, [one.cardId]));
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.renumbered, []);
  assertHealthy(contentOf(local));
  assert.deepEqual(fileFingerprint(contentOf(box)), boxBytes, "the box's copy is never written to");

  await onBoard(local, async (b) => {
    assert.equal((await b.getCard(one.cardId)).stage, "Check");
    assert.equal((await b.getCard(two.cardId)).title, "two, renamed here");
    assert.deepEqual((await b.listTransitions(one.cardId)).map((t) => t.actor), ["box"]);
    const ids = new Set((await b.listEvents()).map((e) => e.eventId));
    assert.ok(ids.has(boxEvent.eventId) && ids.has(localEvent.eventId), "both sides' events are kept");
    assert.deepEqual((await b.needsHuman()).map((n) => n.cardId), [one.cardId]);
    const mergedEvent = (await b.listEvents({ kinds: ["board-merged"] }))[0]!;
    assert.equal((mergedEvent.payload as { base: string }).base, result.base);
  });

  const log = doltLog(contentOf(local));
  assert.equal(log.length, commitsBefore + 1 + 1, "the box's one commit and one merge commit");
  assert.equal(log[0]!.hash, result.commit);
  const parents = rows(contentOf(local), "SELECT parent_hash, parent_index FROM dolt_commit_ancestors WHERE commit_hash = ? ORDER BY parent_index", result.commit);
  assert.deepEqual(parents, [
    { parent_hash: localHead, parent_index: 0 },
    { parent_hash: boxHead, parent_index: 1 },
  ]);

  assert.deepEqual(merge(local, box, [one.cardId]), { kind: "up-to-date" });
  assert.equal(doltLog(contentOf(local)).length, log.length, "merging again adds no commit");
  assertHealthy(contentOf(local));
});

test("M2: a number used on both sides stays with the local card, and the box's card takes the next free one", async () => {
  const { local, box, one, localNew, boxFirst, boxSecond } = await m2Setup();
  const result = merged(merge(local, box, []));
  assert.deepEqual(result.renumbered, [{ cardId: boxFirst.cardId, from: 4, to: 6 }]);
  assertHealthy(contentOf(local));

  assert.equal(await numberOf(local, localNew.cardId), 4);
  assert.equal(await numberOf(local, boxFirst.cardId), 6);
  assert.equal(await numberOf(local, boxSecond.cardId), 5);
  await onBoard(local, async (b) => {
    assert.deepEqual(await b.listDependencies(boxFirst.cardId), [one.cardId]);
    const next = await b.write((tx) => tx.createCard({ title: "after the merge", stage: "Build" }));
    assert.equal(next.number, 7);
    const event = (await b.listEvents({ kinds: ["board-merged"] }))[0]!;
    assert.deepEqual((event.payload as { renumbered: unknown }).renumbered, result.renumbered);
  });
});

test("M3: each side adds one card: the board row does not conflict, the number does", async () => {
  const { local } = await localBoard();
  const box = copyBoard(local);
  const ours = await onBoard(local, (b) => b.write((tx) => tx.createCard({ title: "local four", stage: "Build" })));
  const theirs = await onBoard(box, (b) => b.write((tx) => tx.createCard({ title: "box four", stage: "Build" })));
  const result = merged(merge(local, box, []));
  assert.ok(!result.conflicts.includes("board"), `conflicts: ${result.conflicts.join(", ")}`);
  assert.ok(result.violations.includes("cards"));
  assertHealthy(contentOf(local));
  assert.equal(await numberOf(local, ours.cardId), 4);
  assert.equal(await numberOf(local, theirs.cardId), 5);
  const next = await onBoard(local, (b) => b.write((tx) => tx.createCard({ title: "next", stage: "Build" })));
  assert.equal(next.number, 6);
});

test("M4: an out card changed on both sides takes the box's rows; needs_human is the fold of every event", async () => {
  const { local, cards } = await localBoard();
  const one = cards[0]!;
  const box = copyBoard(local);
  await onBoard(local, (b) =>
    b.write((tx) => {
      tx.updateCard(one.cardId, { title: "local title" });
      tx.moveCard(one.cardId, { stage: "LocalStage" });
      tx.setField(one.cardId, { name: "owner", type: "text", value: "local" });
      tx.appendEvent({ cardId: one.cardId, kind: "domain", name: "ask", needsHuman: true, reason: "local asks" });
    }),
  );
  await onBoard(box, (b) =>
    b.write((tx) => {
      tx.updateCard(one.cardId, { title: "box title" });
      tx.moveCard(one.cardId, { stage: "Check" });
      tx.setField(one.cardId, { name: "owner", type: "text", value: "box" });
      tx.appendEvent({ cardId: one.cardId, kind: "domain", name: "ask", needsHuman: true, reason: "box asks" });
    }),
  );
  const result = merged(merge(local, box, [one.cardId]));
  for (const table of ["cards", "card_fields", "needs_human"]) assert.ok(result.conflicts.includes(table), `${table} conflicted`);
  assertHealthy(contentOf(local));
  await onBoard(local, async (b) => {
    const card = await b.getCard(one.cardId);
    assert.equal(card.title, "box title");
    assert.equal(card.stage, "Check");
    assert.deepEqual(await b.getFields(one.cardId), [{ name: "owner", type: "text", value: "box" }]);
    const items = (await b.needsHuman()).map(({ card: _card, ...entry }) => entry);
    assert.deepEqual(items, foldNeedsHuman(await b.listEvents()));
    assert.equal(items.length, 1);
  });
});

test("M5: an out card the box deleted is deleted, though the local side renamed it", async () => {
  const { local, cards } = await localBoard();
  const one = cards[0]!;
  const box = copyBoard(local);
  await onBoard(box, (b) => b.write((tx) => tx.deleteCard(one.cardId, { actor: "box" })));
  await onBoard(local, (b) => b.write((tx) => void tx.updateCard(one.cardId, { title: "renamed here" })));
  const result = merged(merge(local, box, [one.cardId]));
  assert.ok(result.conflicts.includes("cards"));
  assertHealthy(contentOf(local));
  await onBoard(local, async (b) => {
    assert.equal(await b.findCard({ cardId: one.cardId }), null);
    assert.equal((await b.deletedCard(one.cardId))?.number, 1);
    const next = await b.write((tx) => tx.createCard({ title: "next", stage: "Build" }));
    assert.equal(next.number, 4, "a deleted card keeps its number");
  });
});

test("M6: a legacy ID used on both sides stays with the local card", async () => {
  const { local } = await localBoard();
  const box = copyBoard(local);
  const ours = await onBoard(local, (b) => b.write((tx) => tx.createCard({ title: "local", stage: "Build", legacyId: "LEG-1" })));
  const theirs = await onBoard(box, (b) => b.write((tx) => tx.createCard({ title: "box", stage: "Build", legacyId: "LEG-1" })));
  const result = merged(merge(local, box, []));
  assert.deepEqual(result.legacyIdsCleared, [theirs.cardId]);
  assertHealthy(contentOf(local));
  await onBoard(local, async (b) => {
    assert.equal((await b.getCard(ours.cardId)).legacyId, "LEG-1");
    assert.equal((await b.getCard(theirs.cardId)).legacyId, null);
    assert.equal((await b.findCard({ legacyId: "LEG-1" }))?.cardId, ours.cardId);
  });
});

test("M7: another board's copy, and a copy of the same board ID with no shared commit, are refused", async () => {
  const { local } = await localBoard();
  const before = snapshot(contentOf(local));

  const other = project("merge-other");
  await onBoard(other, (b) => b.write((tx) => void tx.createCard({ title: "elsewhere", stage: "Build" })));
  assertRefused(() => merge(local, other, []), "other-board");
  assertUnchanged(contentOf(local), before);

  // A new board given the local board's ID: the same ID, but none of its commits. Two
  // files created in the same second share doltlite's root commit, which has no board
  // table, so the first twin may share that commit and the second, made in a later
  // second, shares none at all. Both are refused.
  const boardId = rows(contentOf(local), "SELECT board_id FROM board")[0]!.board_id;
  const rootOf = (file: string) => rows(file, "SELECT commit_hash, date FROM dolt_log").at(-1)!;
  const twin = async (name: string): Promise<string> => {
    const dir = project(name);
    await onBoard(dir, async () => undefined);
    const db = openRaw(contentOf(dir));
    try {
      db.prepare("UPDATE board SET board_id = ?").run(boardId);
      db.prepare("SELECT dolt_commit('-A', '-m', 'same board id, no shared commit') AS hash").get();
    } finally {
      db.close();
    }
    return dir;
  };
  const sameSecond = await twin("merge-twin");
  const [ourRoot, twinRoot] = [rootOf(contentOf(local)), rootOf(contentOf(sameSecond))];
  if (ourRoot.date === twinRoot.date) assert.equal(twinRoot.commit_hash, ourRoot.commit_hash, "a root made in the same second is the same commit");
  assertRefused(() => merge(local, sameSecond, []), "no-common-commit");
  assertUnchanged(contentOf(local), before);

  const rootSecond = Date.parse(`${String(ourRoot.date).replace(" ", "T")}Z`);
  while (Date.now() < rootSecond + 1000) await new Promise((resolve) => setTimeout(resolve, 50));
  const later = await twin("merge-twin-later");
  assertRefused(() => merge(local, later, []), "no-common-commit");
  assertUnchanged(contentOf(local), before);
  // Underneath: no merge base, and a raw merge throws.
  const db = openRaw(contentOf(local));
  try {
    db.prepare("SELECT dolt_remote('add', 'box', ?) AS r").get(`file://${contentOf(later)}`);
    db.prepare("SELECT dolt_fetch('box') AS r").get();
    assert.equal((db.prepare("SELECT dolt_merge_base('main', 'box/main') AS base").get() as { base: unknown }).base, null);
    db.exec("BEGIN IMMEDIATE");
    assert.throws(() => db.prepare("SELECT dolt_merge('--no-ff', '--no-commit', 'box/main') AS m").get(), /no common ancestor found/);
    db.exec("ROLLBACK");
    db.prepare("SELECT dolt_remote('remove', 'box') AS r").get();
  } finally {
    db.close();
  }
  assertUnchanged(contentOf(local), before);
});

test("M8: an uncommitted local change is refused, then a box change to a card that was not out", async () => {
  const { local, cards } = await localBoard();
  const [one, two] = cards as [StoredCard, StoredCard];
  const box = copyBoard(local);
  await onBoard(box, (b) => b.write((tx) => void tx.updateCard(two.cardId, { title: "changed on the box" })));

  const db = openRaw(contentOf(local));
  try {
    db.prepare("UPDATE cards SET title = 'not committed' WHERE card_id = ?").run(one.cardId);
  } finally {
    db.close();
  }
  const dirty = snapshot(contentOf(local));
  assertRefused(() => merge(local, box, [one.cardId, two.cardId]), "uncommitted");
  assertUnchanged(contentOf(local), dirty);

  const reset = openRaw(contentOf(local));
  try {
    reset.prepare("SELECT dolt_reset('--hard') AS r").get();
  } finally {
    reset.close();
  }
  const clean = snapshot(contentOf(local));
  assertRefused(() => merge(local, box, [one.cardId]), "not-out", [two.cardId]);
  assertUnchanged(contentOf(local), clean);
});

test("M9: dependencies that form a loop only once merged are refused", async () => {
  const { local, cards } = await localBoard();
  const [one, two] = cards as [StoredCard, StoredCard];
  const box = copyBoard(local);
  await onBoard(box, (b) => b.write((tx) => tx.addDependency(one.cardId, two.cardId)));
  await onBoard(local, (b) => b.write((tx) => tx.addDependency(two.cardId, one.cardId)));
  const before = snapshot(contentOf(local));
  assertRefused(() => merge(local, box, [one.cardId]), "dependency-cycle", [one.cardId, two.cardId]);
  assertUnchanged(contentOf(local), before);
});

test("M10: a failure just before the commit undoes the whole merge, and the merge then succeeds", async () => {
  const { local, box, boxFirst } = await m2Setup();
  const before = snapshot(contentOf(local));
  const events = rows(contentOf(local), "SELECT count(*) AS n FROM events")[0]!.n;
  assert.throws(
    () =>
      merge(local, box, [], {
        beforeCommit: () => {
          throw new Error("stop before the commit");
        },
      }),
    /stop before the commit/,
  );
  assertUnchanged(contentOf(local), before);
  assert.equal(rows(contentOf(local), "SELECT count(*) AS n FROM events")[0]!.n, events);
  assert.deepEqual(rows(contentOf(local), "SELECT * FROM dolt_status"), []);

  const result = merged(merge(local, box, []));
  assert.deepEqual(result.renumbered, [{ cardId: boxFirst.cardId, from: 4, to: 6 }]);
  assertHealthy(contentOf(local));
});

test("M11: what raw doltlite does: a plain merge survives ROLLBACK, --no-commit does not, and cleared violations are not fixed", async () => {
  // A plain dolt_merge of a clean merge commits at once.
  {
    const { local } = await localBoard();
    const box = copyBoard(local);
    await onBoard(box, (b) => b.write((tx) => void tx.createCard({ title: "box four", stage: "Build" })));
    const head = doltLog(contentOf(local))[0]!.hash;
    const db = openRaw(contentOf(local));
    try {
      db.prepare("SELECT dolt_remote('add', 'box', ?) AS r").get(`file://${contentOf(box)}`);
      db.prepare("SELECT dolt_fetch('box') AS r").get();
      db.exec("BEGIN");
      db.prepare("SELECT dolt_merge('box/main') AS m").get();
      db.exec("ROLLBACK");
      db.prepare("SELECT dolt_remote('remove', 'box') AS r").get();
    } finally {
      db.close();
    }
    assert.notEqual(doltLog(contentOf(local))[0]!.hash, head, "ROLLBACK did not undo the plain merge");
    assert.equal(rows(contentOf(local), "SELECT count(*) AS n FROM cards")[0]!.n, 4);
  }
  // --no-ff --no-commit inside BEGIN IMMEDIATE is undone by ROLLBACK.
  {
    const { local } = await localBoard();
    const box = copyBoard(local);
    await onBoard(box, (b) => b.write((tx) => void tx.createCard({ title: "box four", stage: "Build" })));
    const before = snapshot(contentOf(local));
    const db = openRaw(contentOf(local));
    try {
      db.prepare("SELECT dolt_remote('add', 'box', ?) AS r").get(`file://${contentOf(box)}`);
      db.prepare("SELECT dolt_fetch('box') AS r").get();
      db.exec("BEGIN IMMEDIATE");
      assert.equal((db.prepare("SELECT dolt_merge('--no-ff', '--no-commit', 'box/main') AS m").get() as { m: unknown }).m, 0);
      db.exec("ROLLBACK");
      db.prepare("SELECT dolt_remote('remove', 'box') AS r").get();
    } finally {
      db.close();
    }
    assertUnchanged(contentOf(local), before);
  }
  // Clearing the violations without fixing the rows: doltlite commits a broken unique index.
  {
    const { local } = await localBoard();
    const box = copyBoard(local);
    await onBoard(local, (b) => b.write((tx) => void tx.createCard({ title: "local four", stage: "Build" })));
    await onBoard(box, (b) => b.write((tx) => void tx.createCard({ title: "box four", stage: "Build" })));
    const db = openRaw(contentOf(local));
    try {
      db.prepare("SELECT dolt_remote('add', 'box', ?) AS r").get(`file://${contentOf(box)}`);
      db.prepare("SELECT dolt_fetch('box') AS r").get();
      db.exec("BEGIN IMMEDIATE");
      assert.throws(() => db.prepare("SELECT dolt_merge('--no-ff', '--no-commit', 'box/main') AS m").get(), /then commit with dolt_commit\.$/);
      db.exec("DELETE FROM dolt_constraint_violations_cards");
      db.prepare("SELECT dolt_commit('-A', '-m', 'violations cleared, rows not fixed') AS hash").get();
      db.exec("COMMIT");
      db.prepare("SELECT dolt_remote('remove', 'box') AS r").get();
    } finally {
      db.close();
    }
    assert.equal(rows(contentOf(local), "SELECT count(*) AS n FROM cards WHERE number = 4")[0]!.n, 2);
    assert.notDeepEqual(rows(contentOf(local), "PRAGMA integrity_check"), [{ integrity_check: "ok" }]);
  }
});

test("M12: a renumbered card's history keeps the box's commits, and its old version its old number", async () => {
  const { local, box, boxFirst } = await m2Setup();
  const boxCommits = doltLog(contentOf(box));
  const created = boxCommits[0]!.hash;
  merged(merge(local, box, []));
  await onBoard(local, async (b) => {
    const history = (await b.history({ cardId: boxFirst.cardId })).commits.map((c) => c.hash);
    assert.ok(history.includes(created), "the box's commit that created the card is in its history");
    assert.equal((await b.cardAt(boxFirst.cardId, created))?.card.number, 4);
    assert.equal((await b.getCard(boxFirst.cardId)).number, 6);
  });
});

test("M13: three trips out and home again each merge, and no number repeats", async () => {
  const { local, cards } = await localBoard();
  const one = cards[0]!;
  for (let trip = 1; trip <= 3; trip++) {
    const box = copyBoard(local);
    await onBoard(box, (b) =>
      b.write((tx) => {
        tx.updateCard(one.cardId, { title: `trip ${trip}` });
        tx.createCard({ title: `box card, trip ${trip}`, stage: "Build" });
      }),
    );
    await onBoard(local, (b) => b.write((tx) => void tx.createCard({ title: `local card, trip ${trip}`, stage: "Build" })));
    const result = merged(merge(local, box, [one.cardId]));
    assert.equal(result.renumbered.length, 1, `trip ${trip}`);
    assertHealthy(contentOf(local));
    await onBoard(local, async (b) => {
      await b.collectGarbage();
      assert.equal((await b.getCard(one.cardId)).title, `trip ${trip}`);
    });
    const numbers = rows(contentOf(local), "SELECT number FROM cards").map((r) => Number(r.number));
    assert.equal(new Set(numbers).size, numbers.length, `trip ${trip}: no number repeats`);
    assert.equal(numbers.length, 3 + trip * 2);
  }
});
