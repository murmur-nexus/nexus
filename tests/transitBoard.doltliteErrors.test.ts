// S6: busy and constraint failures from the doltlite binding, which carries no
// result code, are classified by message.
import { test } from "node:test";
import assert from "node:assert/strict";

import Database from "better-sqlite3";

import { isBusyError } from "../src/transit/board/busy.js";
import { DOLTLITE_BUSY_MESSAGES, doltliteConstraint, isDoltliteBusy } from "../src/transit/board/doltlite.js";
import { BoardConstraintError, openBoard, type BoardService } from "../src/transit/board/index.js";
import { DOLTLITE_BUSY_MESSAGES as CONTRACT_BUSY_MESSAGES } from "./doltlite/doltlite.mjs";
import { makeProject, openRaw, type RawConnection } from "./support/transitBoard.js";

test("src's busy list is the contract suite's list", () => {
  assert.deepEqual(DOLTLITE_BUSY_MESSAGES, CONTRACT_BUSY_MESSAGES);
});

test("every busy message is busy, bare and behind each method prefix", () => {
  for (const { pattern } of DOLTLITE_BUSY_MESSAGES) {
    for (const prefix of ["", "run: ", "get: ", "exec: ", "all: "]) {
      const err = new Error(`${prefix}${pattern}`);
      assert.equal(isDoltliteBusy(err), true, err.message);
      assert.equal(isBusyError(err), true, err.message);
    }
  }
});

test("better-sqlite3's SQLITE_BUSY_SNAPSHOT is still busy", () => {
  const err = new Database.SqliteError("database is locked", "SQLITE_BUSY_SNAPSHOT");
  assert.equal(isBusyError(err), true);
});

test("a constraint message, a missing table, a non-Error and undefined are not busy", () => {
  for (const value of [
    new Error("run: UNIQUE constraint failed: cards.card_id"),
    new Error("no such table: x"),
    new Error("prepare: no such table: x"),
    "database is locked",
    { message: "database is locked" },
    undefined,
  ]) {
    assert.equal(isBusyError(value), false, String((value as { message?: string })?.message ?? value));
  }
});

async function withRawBoard(fn: (board: BoardService, db: RawConnection) => void | Promise<void>): Promise<void> {
  const board = await openBoard({ projectDir: makeProject("doltlite-errors") });
  const db = openRaw(board.paths.contentFile);
  try {
    await board.write((tx) => {
      const card = tx.createCard({ title: "c", stage: "design" });
      tx.appendEvent({ cardId: card.cardId, kind: "card-created" });
    });
    await fn(board, db);
  } finally {
    db.close();
    await board.close();
  }
}

function errorOf(what: string, run: () => unknown): Error {
  try {
    run();
  } catch (err) {
    return err as Error;
  }
  throw new Error(`${what}: expected a throw`);
}

test("doltliteConstraint maps each real doltlite constraint failure to its kind and code", async () => {
  await withRawBoard((board, db) => {
    const primaryKeyOf = (table: string) => {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; pk: number }[];
      const keyed = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
      return keyed.length === 0 ? null : keyed.map((c) => c.name);
    };
    const card = db.prepare("SELECT card_id, board_id FROM cards").get() as { card_id: string; board_id: string };
    const insertCard = (cardId: string, number: number, title: string | null, position: number | string, status = "idle") =>
      db
        .prepare(
          "INSERT INTO cards (card_id, board_id, number, title, stage, status, position, created_at, updated_at) VALUES (?, ?, ?, ?, 'design', ?, ?, 1, 1)",
        )
        .run(cardId, card.board_id, number, title, status, position);
    const fresh = "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b";
    const cases: [string, () => unknown, string, string][] = [
      ["primary key", () => insertCard(card.card_id, 99, "dup", 0), "primary-key", "SQLITE_CONSTRAINT_PRIMARYKEY"],
      ["unique number", () => insertCard(fresh, 1, "dup", 0), "unique", "SQLITE_CONSTRAINT_UNIQUE"],
      ["check", () => insertCard(fresh, 2, "c", 0, "running"), "check", "SQLITE_CONSTRAINT_CHECK"],
      ["not null", () => insertCard(fresh, 2, null, 0), "not-null", "SQLITE_CONSTRAINT_NOTNULL"],
      ["datatype", () => insertCard(fresh, 2, "c", 1.5), "datatype", "SQLITE_CONSTRAINT_DATATYPE"],
      [
        "foreign key",
        () => db.prepare("INSERT INTO card_deps (card_id, depends_on) VALUES (?, ?)").run(card.card_id, fresh),
        "foreign-key",
        "SQLITE_CONSTRAINT_FOREIGNKEY",
      ],
      ["append-only", () => db.prepare("DELETE FROM events").run(), "other", "SQLITE_CONSTRAINT_TRIGGER"],
      ["composite primary key", () => {
        db.prepare("INSERT INTO card_fields (card_id, name, type, value) VALUES (?, 'f', 'text', 'a')").run(card.card_id);
        db.prepare("INSERT INTO card_fields (card_id, name, type, value) VALUES (?, 'f', 'text', 'b')").run(card.card_id);
      }, "primary-key", "SQLITE_CONSTRAINT_PRIMARYKEY"],
    ];
    db.exec("PRAGMA foreign_keys = ON");
    for (const [what, run, constraint, sqliteCode] of cases) {
      const err = errorOf(what, run);
      const mapped = doltliteConstraint(err, primaryKeyOf);
      assert.ok(mapped instanceof BoardConstraintError, `${what}: ${err.message}`);
      assert.equal(mapped.constraint, constraint, `${what}: ${err.message}`);
      assert.equal(mapped.sqliteCode, sqliteCode, `${what}: ${err.message}`);
      assert.equal(mapped.cause, err);
    }
    assert.ok(board.paths.contentFile.endsWith("content.doltlite"));
  });
});

test("doltliteConstraint returns null for busy, other errors and non-Errors", () => {
  for (const value of [new Error("database is locked"), new Error("run: database is locked"), new Error("no such table: x"), "CHECK constraint failed", null]) {
    assert.equal(doltliteConstraint(value, () => null), null);
  }
  // With no primary-key knowledge, a UNIQUE failure reads as unique.
  assert.equal(doltliteConstraint(new Error("run: UNIQUE constraint failed: cards.card_id"), () => null)?.constraint, "unique");
});
