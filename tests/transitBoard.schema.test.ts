import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  BOARD_APPLICATION_IDS,
  BoardConstraintError,
  BoardNotFoundError,
  BoardService,
  boardPaths,
  openBoard,
  type CardStatus,
} from "../src/transit/board/index.js";
import { CONTENT_MIGRATIONS, LEASE_MIGRATIONS } from "../src/transit/board/migrations.js";
import { showViewOf } from "../src/transit/intervene/history.js";
import { formatShow } from "../src/transit/intervene/read.js";
import { initializeContentFile } from "../src/transit/board/doltliteContentStore.js";
import { commitAll, openDoltliteFile } from "../src/transit/board/doltliteFile.js";
import { openSqliteFile } from "../src/transit/board/sqliteFile.js";
import { fakeClock, makeProject, openRaw, plantLease, rawExec } from "./support/transitBoard.js";
import { cli } from "./support/intervene.js";

const CONTENT_TABLES = [
  "board",
  "card_deps",
  "card_fields",
  "card_stage_notes",
  "card_unknown_keys",
  "cards",
  "deliverables",
  "events",
  "needs_human",
  "reports",
  "run_profiles",
  "transitions",
];

const NO_CONTENT = { sha256: null, size: null, contentNote: null, gitBlob: null, gitCommit: null, commitNote: null };

const INTEGER_COLUMN = /(_at|^at|^number|^position|^fence|^next_number|^needs_human|^visit|^since)$/;

test("a fresh board has every strict table, integer times, WAL on both files and the right application ids", async () => {
  const project = makeProject("board-schema");
  const board = await openBoard({ projectDir: project });
  try {
    const [content, leases] = await board.describeSchema();

    assert.equal(content.file, "content");
    assert.equal(content.path, board.paths.contentFile);
    assert.deepEqual(content.tables.map((t) => t.name), CONTENT_TABLES);
    assert.equal(leases.file, "leases");
    assert.equal(leases.path, board.paths.leaseFile);
    assert.deepEqual(leases.tables.map((t) => t.name), ["deliveries", "leases", "subscribers"]);

    const all = [...content.tables, ...leases.tables];
    assert.equal(all.length, CONTENT_TABLES.length + 3);
    for (const table of all) {
      assert.equal(table.strict, true, `${table.name} is not STRICT`);
      for (const column of table.columns) {
        if (INTEGER_COLUMN.test(column.name)) {
          assert.equal(column.type, "INTEGER", `${table.name}.${column.name} is ${column.type}, not INTEGER`);
        }
      }
    }
    const columnsOf = (name: string) => content.tables.find((t) => t.name === name)!.columns.map((c) => c.name);
    assert.deepEqual(columnsOf("events"), [
      "event_id", "board_id", "card_id", "kind", "name", "payload", "needs_human", "at", "reason",
      "actor", "actor_reason",
    ]);
    assert.deepEqual(columnsOf("needs_human"), [
      "card_id", "event_id", "since_event_id", "kind", "name", "reason", "raised_at", "since",
    ]);
    assert.deepEqual(columnsOf("deliverables"), [
      "deliverable_id", "card_id", "name", "kind", "uri", "produced_by", "report_id", "at", "superseded_at", "superseded_by",
      "sha256", "size", "content_note", "git_blob", "git_commit", "commit_note",
    ]);
    const leaseTable = (name: string) => leases.tables.find((t) => t.name === name)!;
    const leaseColumns = leaseTable("leases").columns.map((c) => c.name);
    assert.deepEqual(leaseColumns, [
      "card_id", "track", "daemon_id", "fence", "acquired_at", "expires_at", "session_id", "formation_id", "capsules", "script_id", "seized",
      "memory_expected_bytes", "cores_expected_milli", "memory_current_bytes",
    ]);
    assert.equal(leaseTable("leases").columns.find((c) => c.name === "daemon_id")?.notNull, false, "daemon_id must be nullable (D5)");
    // bc2a0b15: lease migration 6, the board's subscribers and their delivery queues.
    assert.deepEqual(leaseTable("subscribers").columns.map((c) => c.name), [
      "name", "door", "events", "registered_at", "registered_by", "cursor",
      "delivered", "last_delivery_id", "last_task_id", "last_delivered_at",
      "failures", "failing_since", "last_error", "last_failed_at",
      "streak_logged", "recovered_after", "recovered_attempts", "recovered_card_id",
      // 156ea74e: lease migration 7, operators and their door probes.
      "operator", "operator_event_id", "door_silent_since", "door_probed_at",
    ]);
    assert.deepEqual(leaseTable("deliveries").columns.map((c) => c.name), [
      "name", "delivery_id", "event_id", "card_id", "body", "enqueued_at", "attempts", "next_attempt_at", "last_error",
    ]);
    assert.deepEqual(leaseTable("deliveries").columns.filter((c) => c.primaryKey).map((c) => c.name), ["name", "delivery_id"]);
    assert.deepEqual(LEASE_MIGRATIONS.map((m) => m.name).slice(-2), ["subscriptions", "subscriber operators"]);

    assert.equal(content.journalMode, "wal");
    assert.equal(leases.journalMode, "wal");
    assert.equal(content.applicationId, 0x4e585443);
    assert.equal(leases.applicationId, 0x4e58544c);
    assert.deepEqual(BOARD_APPLICATION_IDS, { content: 0x4e585443, leases: 0x4e58544c, machine: 0x4e58544d, waits: 0x4e585457 });
    assert.equal(content.userVersion, CONTENT_MIGRATIONS.length);
    assert.equal(leases.userVersion, LEASE_MIGRATIONS.length);
  } finally {
    await board.close();
  }
});

test("the content file begins CTLD and the lease file with the SQLite header, and no .creating-* file remains", async () => {
  const project = makeProject("board-schema");
  const board = await openBoard({ projectDir: project });
  await board.close();

  assert.equal(fs.readFileSync(board.paths.contentFile).subarray(0, 4).toString("latin1"), "CTLD");
  assert.equal(fs.readFileSync(board.paths.leaseFile).subarray(0, 16).toString("latin1"), "SQLite format 3\0");
  const entries = fs.readdirSync(board.paths.dir);
  assert.deepEqual(entries.filter((e) => e.includes(".creating-")), []);
  // doltlite's sidecar lock file may outlive the last connection.
  assert.deepEqual(entries.filter((e) => e !== ".content.doltlite-lock").sort(), ["content.doltlite", "leases.sqlite"]);
  // Nothing else is created in the project.
  assert.deepEqual(fs.readdirSync(project), [".nexus"]);
  assert.deepEqual(fs.readdirSync(`${project}/.nexus`), ["transit"]);
});

test("reopening keeps the data, the board id and the schema version", async () => {
  const project = makeProject("board-schema");
  const first = await openBoard({ projectDir: project });
  const created = await first.write((tx) => tx.createCard({ title: "kept", stage: "design" }));
  const info = await first.info();
  await first.close();

  const second = await openBoard({ projectDir: project });
  try {
    const card = await second.getCard(created.cardId);
    assert.equal(card.title, "kept");
    assert.equal((await second.info()).boardId, info.boardId);
    const [content, leases] = await second.describeSchema();
    assert.equal(content.userVersion, CONTENT_MIGRATIONS.length);
    assert.equal(leases.userVersion, LEASE_MIGRATIONS.length);
  } finally {
    await second.close();
  }
});

test("a board from before the unknown-keys migration is upgraded on reopen, with its cards intact", async () => {
  const project = makeProject("board-schema");
  const first = await openBoard({ projectDir: project });
  const created = await first.write((tx) => tx.createCard({ title: "older", stage: "design", epic: "e" }));
  await first.close();
  // Back to version 1: undo migration 13, migration 9, migration 5, migration 4, migration 3's report columns (it rebuilds transitions from any shape) and migration 2.
  rawExec(
    first.paths.contentFile,
    "ALTER TABLE cards DROP COLUMN touches; " +
      "DROP TABLE run_profiles; ALTER TABLE cards DROP COLUMN deleted_at; DROP TABLE needs_human; DROP TRIGGER events_append_only_update; DROP TRIGGER events_append_only_delete; " +
      // Migration 10's event actor columns go first.
      "ALTER TABLE events DROP COLUMN actor_reason; ALTER TABLE events DROP COLUMN actor; " +
      "ALTER TABLE events DROP COLUMN reason; " +
      "DROP TABLE card_unknown_keys; ALTER TABLE reports DROP COLUMN visit; ALTER TABLE reports DROP COLUMN track; PRAGMA user_version = 1;",
  );

  const second = await openBoard({ projectDir: project });
  try {
    const [content] = await second.describeSchema();
    assert.equal(content.userVersion, CONTENT_MIGRATIONS.length);
    assert.ok(content.tables.some((t) => t.name === "card_unknown_keys" && t.strict));
    const card = await second.getCard(created.cardId);
    assert.deepEqual({ ...card, running: undefined }, { ...created, running: undefined });
    assert.equal(await second.getUnknownKeys(created.cardId), null);
    await second.write((tx) => tx.setUnknownKeys(created.cardId, 'mode = "fast"\n'));
    assert.equal(await second.getUnknownKeys(created.cardId), 'mode = "fast"\n');
  } finally {
    await second.close();
  }
});

test("setUnknownKeys upserts, deletes on null, refuses an absent card, and touches updatedAt only on a change", async () => {
  const project = makeProject("board-schema");
  const clock = fakeClock(1_000_000);
  const board = await openBoard({ projectDir: project, clock });
  try {
    const card = await board.write((tx) => tx.createCard({ title: "c", stage: "design" }));
    clock.advance(10);
    await board.write((tx) => tx.setUnknownKeys(card.cardId, "a = 1\n"));
    assert.equal(await board.getUnknownKeys(card.cardId), "a = 1\n");
    assert.equal((await board.getCard(card.cardId)).updatedAt, 1_000_010);
    clock.advance(10);
    await board.write((tx) => tx.setUnknownKeys(card.cardId, "a = 1\n"));
    assert.equal((await board.getCard(card.cardId)).updatedAt, 1_000_010);
    clock.advance(10);
    await board.write((tx) => tx.setUnknownKeys(card.cardId, "a = 2\n"));
    assert.equal(await board.getUnknownKeys(card.cardId), "a = 2\n");
    assert.equal((await board.getCard(card.cardId)).updatedAt, 1_000_030);
    clock.advance(10);
    await board.write((tx) => tx.setUnknownKeys(card.cardId, null));
    assert.equal(await board.getUnknownKeys(card.cardId), null);
    assert.equal((await board.getCard(card.cardId)).updatedAt, 1_000_040);
    clock.advance(10);
    await board.write((tx) => tx.setUnknownKeys(card.cardId, null));
    assert.equal((await board.getCard(card.cardId)).updatedAt, 1_000_040);
    await assert.rejects(
      board.write((tx) => tx.setUnknownKeys("crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b", "a = 1\n")),
      (err: unknown) => err instanceof BoardNotFoundError,
    );
    await assert.rejects(
      board.write((tx) => tx.setUnknownKeys(card.cardId, "")),
      (err: unknown) => err instanceof BoardConstraintError && err.constraint === "check",
    );
  } finally {
    await board.close();
  }
});

test("the cards.status CHECK refuses running and claimed (D2)", async () => {
  const project = makeProject("board-schema");
  const board = await openBoard({ projectDir: project });
  try {
    const card = await board.write((tx) => tx.createCard({ title: "c", stage: "design" }));
    for (const status of ["running", "claimed"]) {
      await assert.rejects(
        board.write((tx) => tx.setCardStatus(card.cardId, status as CardStatus)),
        (err: unknown) => err instanceof BoardConstraintError && err.constraint === "check",
        status,
      );
      await assert.rejects(
        board.write((tx) => tx.createCard({ title: "x", stage: "design", status: status as CardStatus })),
        (err: unknown) => err instanceof BoardConstraintError && err.constraint === "check",
        status,
      );
    }
    assert.equal((await board.getCard(card.cardId)).status, "idle");
    assert.equal((await board.listCards()).length, 1);
  } finally {
    await board.close();
  }
});

test("the board service has the lease writes", () => {
  const methods = Object.getOwnPropertyNames(BoardService.prototype);
  for (const name of ["claim", "heartbeat", "release", "recordRun", "expire", "writeFenced", "liveLeases"]) {
    assert.ok(methods.includes(name), `BoardService.${name} is missing`);
  }
});

test("a lease file at user_version 1 is upgraded on open, its rows reading capsules 0 and no script id", async () => {
  const project = makeProject("board-schema");
  const paths = boardPaths(project);
  fs.mkdirSync(paths.dir, { recursive: true });
  openSqliteFile(paths.leaseFile, "leases", LEASE_MIGRATIONS.slice(0, 1), { busyTimeoutMs: 1000 }).close();
  plantLease(paths.leaseFile, { cardId: "crd_old", track: "work", fence: 4, acquiredAt: 10, sessionId: "ses_old" });

  const board = await openBoard({ projectDir: project });
  try {
    const [, leases] = await board.describeSchema();
    assert.equal(leases.userVersion, LEASE_MIGRATIONS.length);
    assert.equal(LEASE_MIGRATIONS.length, 7);
    assert.deepEqual(await board.getLease("crd_old", "work"), {
      cardId: "crd_old", track: "work", daemonId: null, fence: 4, acquiredAt: 10, expiresAt: null,
      sessionId: "ses_old", formationId: null, scriptId: null, capsules: 0, seized: false,
      memoryExpectedBytes: null, coresExpectedMilli: null, memoryCurrentBytes: null,
    });
  } finally {
    await board.close();
  }
  assert.throws(
    () => rawExec(paths.leaseFile, "UPDATE leases SET capsules = -1"),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === "SQLITE_CONSTRAINT_CHECK",
  );
});

test("S11: a lease file at migration 3 gains seized on open; its rows read seized false, and seized takes only 0 or 1", async () => {
  const project = makeProject("board-schema");
  const paths = boardPaths(project);
  fs.mkdirSync(paths.dir, { recursive: true });
  openSqliteFile(paths.leaseFile, "leases", LEASE_MIGRATIONS.slice(0, 3), { busyTimeoutMs: 1000 }).close();
  plantLease(paths.leaseFile, { cardId: "crd_old", track: "work", daemonId: "dmn_1", fence: 2, acquiredAt: 10, expiresAt: 20, scriptId: "scr_1_0123abcd" });

  const board = await openBoard({ projectDir: project });
  try {
    const [, leases] = await board.describeSchema();
    assert.equal(leases.userVersion, LEASE_MIGRATIONS.length);
    assert.deepEqual(LEASE_MIGRATIONS[3], {
      version: 4,
      name: "seized leases",
      sql: "ALTER TABLE leases ADD COLUMN seized INTEGER NOT NULL DEFAULT 0 CHECK (seized IN (0, 1));",
    });
    assert.deepEqual(await board.getLease("crd_old", "work"), {
      cardId: "crd_old", track: "work", daemonId: "dmn_1", fence: 2, acquiredAt: 10, expiresAt: 20,
      sessionId: null, formationId: null, scriptId: "scr_1_0123abcd", capsules: 0, seized: false,
      memoryExpectedBytes: null, coresExpectedMilli: null, memoryCurrentBytes: null,
    });
  } finally {
    await board.close();
  }
  assert.throws(
    () => rawExec(paths.leaseFile, "UPDATE leases SET seized = 2"),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === "SQLITE_CONSTRAINT_CHECK",
  );
});

test("a content file at user_version 2 is upgraded to tracks, exits and visits, its rows intact and in order", async () => {
  const project = makeProject("board-schema");
  const paths = boardPaths(project);
  fs.mkdirSync(paths.dir, { recursive: true });
  openDoltliteFile(paths.contentFile, CONTENT_MIGRATIONS.slice(0, 2), {
    busyTimeoutMs: 1000,
    initialize: (db) => initializeContentFile(db, 1000),
  }).close();
  const cardId = "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b";
  rawExec(
    paths.contentFile,
    `INSERT INTO cards (card_id, board_id, number, title, stage, status, position, created_at, updated_at)
       SELECT '${cardId}', board_id, 1, 'old', 'Check', 'idle', 0, 1000, 1000 FROM board;
     UPDATE board SET next_number = 2;
     INSERT INTO transitions (transition_id, card_id, from_stage, to_stage, outcome, session_id, result_summary, actor, at)
       VALUES ('t_0', '${cardId}', 'Build', 'Check', 'advanced', 'ses_1', 'ok', 'dmn_x', 2000),
              ('t_a', '${cardId}', 'Check', 'Check', 'stalled', NULL, 'why', 'dmn_x', 2000);
     INSERT INTO reports (report_id, card_id, stage, session_id, outcome, summary, extra, at)
       VALUES ('r_1', '${cardId}', 'Build', 'ses_1', 'success', 'done', '{"source":"exit-code"}', 1500);`,
  );

  const board = await openBoard({ projectDir: project });
  try {
    const [content] = await board.describeSchema();
    assert.equal(content.userVersion, CONTENT_MIGRATIONS.length);
    assert.equal(CONTENT_MIGRATIONS[2].name, "tracks, exits and visits");
    const transitions = content.tables.find((t) => t.name === "transitions")!;
    assert.equal(transitions.strict, true);
    assert.deepEqual(transitions.columns.map((c) => c.name), [
      "transition_id", "card_id", "from_stage", "from_track", "to_stage", "to_track", "outcome", "exit", "report_id",
      "session_id", "formation_id", "script_id", "result_summary", "actor", "at", "chosen_by", "report_outcome",
    ]);
    assert.deepEqual(content.tables.find((t) => t.name === "reports")!.columns.map((c) => c.name).slice(-2), ["track", "visit"]);

    assert.deepEqual(await board.listTransitions(cardId), [
      {
        transitionId: "t_0", cardId, fromStage: "Build", fromTrack: null, toStage: "Check", toTrack: null, outcome: "advanced",
        exit: null, reportId: null, reportOutcome: null, sessionId: "ses_1", formationId: null, scriptId: null, resultSummary: "ok", actor: "dmn_x", at: 2000,
        chosenBy: null,
      },
      {
        transitionId: "t_a", cardId, fromStage: "Check", fromTrack: null, toStage: "Check", toTrack: null, outcome: "stalled",
        exit: null, reportId: null, reportOutcome: null, sessionId: null, formationId: null, scriptId: null, resultSummary: "why", actor: "dmn_x", at: 2000,
        chosenBy: null,
      },
    ]);
    assert.deepEqual(await board.listReports(cardId), [
      {
        reportId: "r_1", cardId, stage: "Build", sessionId: "ses_1", formationId: null, scriptId: null, outcome: "success", summary: "done",
        extra: { source: "exit-code" }, track: null, visit: null, at: 1500,
      },
    ]);

    const routed = await board.write((tx) =>
      tx.recordTransition({
        cardId, fromStage: "Check", toStage: "Build", toTrack: null, outcome: "routed", exit: "return_to", reportId: "r_1", actor: "dmn_x",
      }),
    );
    assert.deepEqual([routed.outcome, routed.exit, routed.reportId], ["routed", "return_to", "r_1"]);
    const report = await board.write((tx) =>
      tx.recordReport({ cardId, stage: "Panel", sessionId: "ses_2", outcome: "failed", track: "style", visit: 2 }),
    );
    assert.deepEqual([report.track, report.visit], ["style", 2]);
    await assert.rejects(
      board.write((tx) => tx.recordReport({ cardId, stage: "Panel", sessionId: "ses_3", outcome: "failed", visit: 0 })),
      (err: unknown) => err instanceof BoardConstraintError && err.constraint === "check",
    );
    await assert.rejects(
      board.write((tx) => tx.recordTransition({ cardId, fromStage: "Check", toStage: "Build", outcome: "routed", reportId: "r_nope", actor: "x" })),
      (err: unknown) => err instanceof BoardConstraintError && err.constraint === "foreign-key",
    );
  } finally {
    await board.close();
  }
  assert.throws(
    () =>
      rawExec(
        paths.contentFile,
        `INSERT INTO transitions (transition_id, card_id, from_stage, to_stage, outcome, exit, actor, at)
           VALUES ('t_bad', '${cardId}', 'Check', 'Build', 'routed', 'back', 'x', 3000)`,
      ),
    /CHECK constraint failed/,
  );
});

/** Every index and trigger on `tables`, by name, as sqlite_master lists them; auto-indexes left out. */
function schemaObjectsOn(file: string, tables: string[]): { type: string; name: string; tbl_name: string }[] {
  const db = openRaw(file, { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT type, name, tbl_name FROM sqlite_master
          WHERE type IN ('index', 'trigger') AND name NOT LIKE 'sqlite_autoindex_%' AND tbl_name IN (SELECT value FROM json_each(?))
          ORDER BY name`,
      )
      .all(JSON.stringify(tables)) as { type: string; name: string; tbl_name: string }[];
  } finally {
    db.close();
  }
}

test("S11: both files migrate to script runs; old rows read back unchanged with no script id, and every index survives", async () => {
  const project = makeProject("board-schema");
  const paths = boardPaths(project);
  fs.mkdirSync(paths.dir, { recursive: true });
  openDoltliteFile(paths.contentFile, CONTENT_MIGRATIONS.slice(0, 5), {
    busyTimeoutMs: 1000,
    initialize: (db) => initializeContentFile(db, 1000),
  }).close();
  openSqliteFile(paths.leaseFile, "leases", LEASE_MIGRATIONS.slice(0, 2), { busyTimeoutMs: 1000 }).close();
  plantLease(paths.leaseFile, { cardId: "crd_old", track: "Build", fence: 2, acquiredAt: 10, sessionId: "ses_old", capsules: 1 });
  const cardId = "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b";
  rawExec(
    paths.contentFile,
    `INSERT INTO cards (card_id, board_id, number, title, stage, status, position, created_at, updated_at)
       SELECT '${cardId}', board_id, 1, 'old', 'Check', 'idle', 0, 1000, 1000 FROM board;
     UPDATE board SET next_number = 2;
     INSERT INTO reports (report_id, card_id, stage, session_id, formation_id, outcome, summary, extra, at, track, visit)
       VALUES ('r_1', '${cardId}', 'Build', 'ses_1', NULL, 'success', 'done', '{"source":"exit-code"}', 1500, NULL, 1),
              ('r_2', '${cardId}', 'Panel', NULL, 'frm_${"0".repeat(32)}', 'failed', 'team', NULL, 1600, 'style', 1);
     INSERT INTO deliverables (deliverable_id, card_id, name, kind, uri, produced_by, report_id, at)
       VALUES ('d_1', '${cardId}', 'spec', 'specification', 'spec.md', 'Build', 'r_1', 1500);
     INSERT INTO transitions (transition_id, card_id, from_stage, to_stage, outcome, report_id, session_id, result_summary, actor, at)
       VALUES ('t_0', '${cardId}', 'Build', 'Check', 'advanced', 'r_1', 'ses_1', 'ok', 'dmn_x', 2000),
              ('t_a', '${cardId}', 'Check', 'Check', 'stalled', NULL, NULL, 'why', 'dmn_x', 2000);`,
  );
  const THREE = ["reports", "deliverables", "transitions"];
  const before = schemaObjectsOn(paths.contentFile, THREE);
  assert.deepEqual(before.map((o) => o.name), ["deliverables_by_kind", "deliverables_by_producer", "reports_by_stage", "transitions_by_card"]);

  const board = await openBoard({ projectDir: project });
  try {
    const [content, leases] = await board.describeSchema();
    assert.equal(content.userVersion, CONTENT_MIGRATIONS.length);
    assert.equal(leases.userVersion, LEASE_MIGRATIONS.length);
    assert.deepEqual([CONTENT_MIGRATIONS[5].name, LEASE_MIGRATIONS[2].name], ["script runs", "script runs"]);
    const columnsOf = (name: string) => content.tables.find((t) => t.name === name)!.columns.map((c) => c.name);
    assert.deepEqual(columnsOf("reports"), [
      "report_id", "card_id", "stage", "session_id", "formation_id", "script_id", "outcome", "summary", "extra", "at", "track", "visit",
    ]);
    assert.ok(columnsOf("transitions").includes("script_id"));
    assert.deepEqual(columnsOf("deliverables"), [
      "deliverable_id", "card_id", "name", "kind", "uri", "produced_by", "report_id", "at", "superseded_at", "superseded_by",
      "sha256", "size", "content_note", "git_blob", "git_commit", "commit_note",
    ]);
    assert.ok(leases.tables.find((t) => t.name === "leases")!.columns.some((c) => c.name === "script_id"));
    for (const name of THREE) assert.equal(content.tables.find((t) => t.name === name)!.strict, true);

    assert.deepEqual(await board.listReports(cardId), [
      {
        reportId: "r_1", cardId, stage: "Build", sessionId: "ses_1", formationId: null, scriptId: null, outcome: "success",
        summary: "done", extra: { source: "exit-code" }, track: null, visit: 1, at: 1500,
      },
      {
        reportId: "r_2", cardId, stage: "Panel", sessionId: null, formationId: `frm_${"0".repeat(32)}`, scriptId: null, outcome: "failed",
        summary: "team", extra: null, track: "style", visit: 1, at: 1600,
      },
    ]);
    assert.deepEqual((await board.listDeliverables(cardId)).map((d) => [d.deliverableId, d.reportId]), [["d_1", "r_1"]]);
    assert.deepEqual(
      (await board.listTransitions(cardId)).map((t) => [t.transitionId, t.reportId, t.sessionId, t.scriptId]),
      [["t_0", "r_1", "ses_1", null], ["t_a", null, null, null]],
    );
    assert.deepEqual(await board.getLease("crd_old", "Build"), {
      cardId: "crd_old", track: "Build", daemonId: null, fence: 2, acquiredAt: 10, expiresAt: null,
      sessionId: "ses_old", formationId: null, scriptId: null, capsules: 1, seized: false,
      memoryExpectedBytes: null, coresExpectedMilli: null, memoryCurrentBytes: null,
    });

    // A script run's report and transition, and the CHECKs on the run ids.
    const report = await board.write((tx) => tx.recordReport({ cardId, stage: "Publish", scriptId: "scr_12_0123abcd", outcome: "success" }));
    assert.deepEqual([report.scriptId, report.sessionId, report.formationId], ["scr_12_0123abcd", null, null]);
    const moved = await board.write((tx) =>
      tx.recordTransition({ cardId, fromStage: "Publish", toStage: "Done", outcome: "advanced", reportId: report.reportId, scriptId: "scr_12_0123abcd", actor: "dmn_x" }),
    );
    assert.equal(moved.scriptId, "scr_12_0123abcd");
    for (const ids of [{}, { sessionId: "ses_9", scriptId: "scr_9_0123abcd" }, { formationId: "frm_9", scriptId: "scr_9_0123abcd" }, { scriptId: "ses_9" }]) {
      await assert.rejects(
        board.write((tx) => tx.recordReport({ cardId, stage: "Publish", outcome: "failed", ...ids })),
        (err: unknown) => err instanceof BoardConstraintError && err.constraint === "check",
        JSON.stringify(ids),
      );
    }
    await assert.rejects(
      board.write((tx) =>
        tx.recordTransition({ cardId, fromStage: "Publish", toStage: "Done", outcome: "advanced", sessionId: "ses_9", scriptId: "scr_9_0123abcd", actor: "x" }),
      ),
      (err: unknown) => err instanceof BoardConstraintError && err.constraint === "check",
    );
    await assert.rejects(
      board.write((tx) => tx.recordTransition({ cardId, fromStage: "Check", toStage: "Build", outcome: "routed", reportId: "r_nope", actor: "x" })),
      (err: unknown) => err instanceof BoardConstraintError && err.constraint === "foreign-key",
    );
  } finally {
    await board.close();
  }
  assert.deepEqual(schemaObjectsOn(paths.contentFile, THREE), before);
  const db = openRaw(paths.contentFile, { readOnly: true });
  try {
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    const sql = (name: string) => (db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(name) as { sql: string }).sql;
    assert.match(sql("deliverables"), /REFERENCES "?reports"? ?\(report_id\)/);
    assert.match(sql("transitions"), /REFERENCES "?reports"? ?\(report_id\)/);
    assert.ok(!/_v6/.test(sql("deliverables") + sql("transitions") + sql("reports")));
  } finally {
    db.close();
  }
  assert.throws(
    () => rawExec(paths.leaseFile, "UPDATE leases SET script_id = 'ses_1'"),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === "SQLITE_CONSTRAINT_CHECK",
  );
});

test("a content file before superseded deliverables is upgraded on open; its deliverable reads both marks null, the rest unchanged", async () => {
  const project = makeProject("board-schema");
  const paths = boardPaths(project);
  fs.mkdirSync(paths.dir, { recursive: true });
  const before = CONTENT_MIGRATIONS.findIndex((m) => m.name === "superseded deliverables");
  assert.equal(CONTENT_MIGRATIONS[before].version, 7);
  openDoltliteFile(paths.contentFile, CONTENT_MIGRATIONS.slice(0, before), {
    busyTimeoutMs: 1000,
    initialize: (db) => initializeContentFile(db, 1000),
  }).close();
  const cardId = "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b";
  rawExec(
    paths.contentFile,
    `INSERT INTO cards (card_id, board_id, number, title, stage, status, position, created_at, updated_at)
       SELECT '${cardId}', board_id, 1, 'old', 'Check', 'idle', 0, 1000, 1000 FROM board;
     UPDATE board SET next_number = 2;
     INSERT INTO reports (report_id, card_id, stage, session_id, outcome, summary, at)
       VALUES ('r_1', '${cardId}', 'Build', 'ses_1', 'success', 'done', 1500);
     INSERT INTO deliverables (deliverable_id, card_id, name, kind, uri, produced_by, report_id, at)
       VALUES ('d_1', '${cardId}', 'spec', 'specification', 'spec.md', 'Build', 'r_1', 1500);`,
  );

  const board = await openBoard({ projectDir: project });
  try {
    const [content] = await board.describeSchema();
    assert.equal(content.userVersion, CONTENT_MIGRATIONS.length);
    const deliverables = content.tables.find((t) => t.name === "deliverables")!;
    assert.equal(deliverables.strict, true);
    const names = deliverables.columns.map((c) => c.name);
    assert.deepEqual(names.slice(names.indexOf("superseded_at"), names.indexOf("superseded_at") + 2), ["superseded_at", "superseded_by"]);
    assert.deepEqual(await board.listDeliverables(cardId), [
      {
        deliverableId: "d_1", cardId, name: "spec", kind: "specification", uri: "spec.md", producedBy: "Build", reportId: "r_1", at: 1500,
        supersededAt: null, supersededBy: null, content: NO_CONTENT,
      },
    ]);
  } finally {
    await board.close();
  }
  for (const set of ["superseded_at = 2000", "superseded_by = 't_none'"]) {
    assert.throws(
      () => rawExec(paths.contentFile, `UPDATE deliverables SET ${set}`),
      /CHECK constraint failed/,
      set,
    );
  }
  for (const [at, by] of [["2000", "NULL"], ["NULL", "'t_x'"]]) {
    assert.throws(
      () =>
        rawExec(
          paths.contentFile,
          `INSERT INTO deliverables (deliverable_id, card_id, name, kind, uri, produced_by, report_id, at, superseded_at, superseded_by)
             VALUES ('d_bad', '${cardId}', 'x', 'k', 'x.md', 'Build', 'r_1', 1600, ${at}, ${by})`,
        ),
      /CHECK constraint failed/,
      `${at}, ${by}`,
    );
  }
});

test("S12: a content file at v7 holding a deliverable migrates to deliverable content in a commit of its own; the old row reads null content, now and at the older commit", async () => {
  const project = makeProject("board-schema");
  const paths = boardPaths(project);
  fs.mkdirSync(paths.dir, { recursive: true });
  const at = CONTENT_MIGRATIONS.findIndex((m) => m.name === "deliverable content");
  assert.deepEqual([at, CONTENT_MIGRATIONS[at].version, CONTENT_MIGRATIONS.length], [7, 8, CONTENT_MIGRATIONS.length]);
  const cardId = "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b";
  const db = openDoltliteFile(paths.contentFile, CONTENT_MIGRATIONS.slice(0, at), {
    busyTimeoutMs: 1000,
    initialize: (raw) => initializeContentFile(raw, 1000),
  });
  let seeded: string;
  try {
    db.exec(
      `INSERT INTO cards (card_id, board_id, number, title, stage, status, position, created_at, updated_at)
         SELECT '${cardId}', board_id, 1, 'old', 'Check', 'idle', 0, 1000, 1000 FROM board;
       UPDATE board SET next_number = 2;
       INSERT INTO reports (report_id, card_id, stage, session_id, outcome, summary, at)
         VALUES ('r_1', '${cardId}', 'Build', 'ses_1', 'success', 'done', 1500);
       INSERT INTO deliverables (deliverable_id, card_id, name, kind, uri, produced_by, report_id, at)
         VALUES ('d_1', '${cardId}', 'spec', 'specification', 'spec.md', 'Build', 'r_1', 1500);`,
    );
    seeded = commitAll(db, "seed at v7", "test");
  } finally {
    db.close();
  }

  const board = await openBoard({ projectDir: project });
  try {
    const [content] = await board.describeSchema();
    assert.equal(content.userVersion, CONTENT_MIGRATIONS.length);
    const { commits } = await board.history();
    // Each later migration commits on its own, after this one.
    const v8 = commits.findIndex((c) => /content schema v8 \(deliverable content\)/.test(c.message));
    assert.equal(v8, CONTENT_MIGRATIONS.length - 8, commits.map((c) => c.message).join("\n"));
    assert.equal(commits[v8 + 1].hash, seeded, "the migration is the one commit after the seed");
    const [old] = await board.listDeliverables(cardId);
    assert.deepEqual(old.content, NO_CONTENT);
    const snapshot = await board.cardAt(cardId, seeded);
    assert.deepEqual(snapshot!.deliverables.map((d) => [d.deliverableId, d.content]), [["d_1", NO_CONTENT]]);

    const sha = "ab".repeat(32);
    const content8 = { sha256: sha, size: 6, contentNote: null, gitBlob: "c".repeat(40), gitCommit: "d".repeat(40), commitNote: null };
    const added = await board.write((tx) =>
      tx.addDeliverable({ cardId, name: "spec2", kind: "specification", uri: "spec.md", producedBy: "Build", reportId: "r_1", content: content8 }),
    );
    assert.deepEqual(added.content, content8);
    assert.deepEqual((await board.listDeliverables(cardId)).map((d) => d.content), [NO_CONTENT, content8]);
  } finally {
    await board.close();
  }
  for (const value of ["'abc'", `'${"AB".repeat(32)}'`, `'${"g".repeat(64)}'`]) {
    assert.throws(() => rawExec(paths.contentFile, `UPDATE deliverables SET sha256 = ${value}`), /CHECK constraint failed/, value);
  }
  assert.throws(() => rawExec(paths.contentFile, "UPDATE deliverables SET size = -1"), /CHECK constraint failed/);
  rawExec(paths.contentFile, `UPDATE deliverables SET sha256 = '${"0".repeat(64)}', size = 0 WHERE deliverable_id = 'd_1'`);
});

test("S9 (61290de0): a content file at v9 migrates to event actor and reason; its old events read actor null, and log shows the payload actor or (actor not recorded)", async () => {
  const project = makeProject("board-schema");
  const paths = boardPaths(project);
  fs.mkdirSync(paths.dir, { recursive: true });
  const at = CONTENT_MIGRATIONS.findIndex((m) => m.name === "event actor and reason");
  assert.deepEqual([at, CONTENT_MIGRATIONS[at].version], [9, 10]);
  const cardId = "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b";
  const db = openDoltliteFile(paths.contentFile, CONTENT_MIGRATIONS.slice(0, at), {
    busyTimeoutMs: 1000,
    initialize: (raw) => initializeContentFile(raw, 1000),
  });
  let seeded: string;
  try {
    db.exec(
      `INSERT INTO cards (card_id, board_id, number, title, stage, status, position, created_at, updated_at)
         SELECT '${cardId}', board_id, 1, 'old', 'Check', 'idle', 0, 1000, 1000 FROM board;
       UPDATE board SET next_number = 2;
       INSERT INTO events (event_id, board_id, card_id, kind, name, payload, needs_human, at)
         SELECT 'evt_0192a4b8c9d07e3f8a1b2c3d4e5f6a01', board_id, '${cardId}', 'card-parked', NULL,
                '{"from":"Check","actor":"robin via nexus transit park"}', 0, 1500 FROM board;
       INSERT INTO events (event_id, board_id, card_id, kind, name, payload, needs_human, at)
         SELECT 'evt_0192a4b8c9d07e3f8a1b2c3d4e5f6a02', board_id, '${cardId}', 'card-updated', NULL, '{"changed":["title"]}', 0, 1600 FROM board;`,
    );
    seeded = commitAll(db, "seed at v9", "test");
  } finally {
    db.close();
  }

  const board = await openBoard({ projectDir: project });
  try {
    const [content] = await board.describeSchema();
    assert.equal(content.userVersion, CONTENT_MIGRATIONS.length);
    const events = await board.listEvents();
    assert.deepEqual(events.map((e) => [e.kind, e.actor, e.actorReason]), [["card-parked", null, null], ["card-updated", null, null]]);
    assert.deepEqual((await board.boardLog({ at: seeded })).map((i) => [i.event.eventId, i.event.actor, i.number]), events.map((e) => [e.eventId, null, 1]));
  } finally {
    await board.close();
  }
  const log = await cli(project, ["log"]);
  assert.equal(log.code, 0, log.err);
  const [parked, updated] = log.out.trimEnd().split("\n");
  assert.match(parked, /^1970-01-01 00:00:01 UTC  robin via nexus transit park  card 1  card-parked  was Check$/);
  assert.doesNotMatch(parked, / by robin/);
  assert.match(updated, /^1970-01-01 00:00:01 UTC  \(actor not recorded\)  card 1  card-updated/);
});

test("S8 (23ade1b4): a content file at the version before chosen tracks upgrades; old transitions read chosenBy null, now and at the older commit", async () => {
  const project = makeProject("board-schema");
  const paths = boardPaths(project);
  fs.mkdirSync(paths.dir, { recursive: true });
  const at = CONTENT_MIGRATIONS.findIndex((m) => m.name === "chosen tracks");
  assert.equal(CONTENT_MIGRATIONS[at].version, at + 1);
  assert.equal(CONTENT_MIGRATIONS[at].sql.trim(), "ALTER TABLE transitions ADD COLUMN chosen_by TEXT;");
  assert.doesNotMatch(CONTENT_MIGRATIONS[at].sql, /REFERENCES/);
  const cardId = "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b";
  const db = openDoltliteFile(paths.contentFile, CONTENT_MIGRATIONS.slice(0, at), {
    busyTimeoutMs: 1000,
    initialize: (raw) => initializeContentFile(raw, 1000),
  });
  let seeded: string;
  try {
    db.exec(
      `INSERT INTO cards (card_id, board_id, number, title, stage, status, position, created_at, updated_at)
         SELECT '${cardId}', board_id, 1, 'old', 'Build', 'idle', 0, 1000, 1000 FROM board;
       UPDATE board SET next_number = 2;
       INSERT INTO transitions (transition_id, card_id, from_stage, to_stage, to_track, outcome, exit, actor, at)
         VALUES ('t_0', '${cardId}', 'Triage', 'Build', 'standard', 'routed', 'to', 'dmn_x', 2000);`,
    );
    seeded = commitAll(db, "seed before chosen tracks", "test");
  } finally {
    db.close();
  }

  const board = await openBoard({ projectDir: project });
  try {
    const [content] = await board.describeSchema();
    assert.equal(content.userVersion, CONTENT_MIGRATIONS.length);
    assert.ok(content.tables.find((t) => t.name === "transitions")!.columns.some((c) => c.name === "chosen_by"));
    const [old] = await board.listTransitions(cardId);
    assert.deepEqual([old.transitionId, old.exit, old.chosenBy], ["t_0", "to", null]);
    const snapshot = await board.cardAt(cardId, seeded);
    assert.deepEqual(snapshot!.transitions.map((t) => [t.transitionId, t.chosenBy]), [["t_0", null]]);
    // A pre-migration snapshot gives show no chosen line.
    const view = showViewOf(snapshot!);
    assert.equal(view.chosen, null);
    assert.equal(formatShow(view).some((line) => line.startsWith("chosen")), false);

    // New rows round-trip it.
    const plan = await board.write((tx) => {
      const report = tx.recordReport({ cardId, stage: "Triage", sessionId: "ses_1", outcome: "success" });
      return tx.addDeliverable({ cardId, name: "plan", kind: "plan", uri: "plan.md", producedBy: "Triage", reportId: report.reportId });
    });
    const chosen = await board.write((tx) =>
      tx.recordTransition({ cardId, fromStage: "Triage", toStage: "Build", toTrack: "frontier", outcome: "routed", exit: "to", chosenBy: plan.deliverableId, actor: "dmn_x" }),
    );
    assert.equal(chosen.chosenBy, plan.deliverableId);
    assert.deepEqual((await board.listTransitions(cardId)).map((t) => t.chosenBy), [null, plan.deliverableId]);
    // The exit column still admits only to and return_to.
    await assert.rejects(
      board.write((tx) =>
        tx.recordTransition({ cardId, fromStage: "Triage", toStage: "Build", outcome: "routed", exit: "to_chosen" as "to", actor: "dmn_x" }),
      ),
      /CHECK constraint failed/,
    );
  } finally {
    await board.close();
  }
});

test("S8 (23ade1b4): clearDeliverables, removeDeliverables and card delete succeed while a transition's chosen_by names the row", async () => {
  const project = makeProject("board-schema");
  const board = await openBoard({ projectDir: project });
  try {
    const cards = await board.write((tx) => [1, 2, 3].map((n) => tx.createCard({ title: `Card ${n}`, stage: "Triage" })));
    const chosenFor = async (cardId: string) =>
      board.write((tx) => {
        const report = tx.recordReport({ cardId, stage: "Triage", sessionId: "ses_1", outcome: "success" });
        const plan = tx.addDeliverable({ cardId, name: "plan", kind: "plan", uri: "plan.md", producedBy: "Triage", reportId: report.reportId });
        tx.recordTransition({ cardId, fromStage: "Triage", toStage: "Build", toTrack: "standard", outcome: "routed", exit: "to", chosenBy: plan.deliverableId, actor: "dmn_x" });
        return plan.deliverableId;
      });
    const [a, b, c] = cards.map((card) => card.cardId);
    const planA = await chosenFor(a);
    const planB = await chosenFor(b);
    await chosenFor(c);

    assert.equal(await board.write((tx) => tx.clearDeliverables(a, ["Triage"])), 1);
    assert.deepEqual(await board.listDeliverables(a, { includeSuperseded: true }), []);
    assert.equal((await board.listTransitions(a))[0].chosenBy, planA, "the id stays; the row is gone");

    assert.equal(await board.write((tx) => tx.removeDeliverables(b, [planB])), 1);
    assert.equal((await board.listTransitions(b))[0].chosenBy, planB);

    await board.write((tx) => tx.deleteCard(c, { actor: "test" }));
    assert.equal(await board.findCard({ cardId: c }), null);
  } finally {
    await board.close();
  }
});

test("a content file before routed outcome migrates to it in a commit of its own; old moves read reportOutcome null, now and at the older commit, and a set one round-trips", async () => {
  const project = makeProject("board-schema");
  const paths = boardPaths(project);
  fs.mkdirSync(paths.dir, { recursive: true });
  const at = CONTENT_MIGRATIONS.findIndex((m) => m.name === "routed outcome");
  // Migration 12; card touches (13), run profile scope (14), run peak cores (15) and run profile left out (16) follow it, each a commit of its own.
  assert.deepEqual([at, CONTENT_MIGRATIONS[at].version], [11, 12]);
  const cardId = "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b";
  const db = openDoltliteFile(paths.contentFile, CONTENT_MIGRATIONS.slice(0, at), {
    busyTimeoutMs: 1000,
    initialize: (raw) => initializeContentFile(raw, 1000),
  });
  let seeded: string;
  try {
    const before = (db.prepare("PRAGMA table_info(transitions)").all() as { name: string }[]).map((c) => c.name);
    assert.ok(!before.includes("report_outcome"), before.join(", "));
    db.exec(
      `INSERT INTO cards (card_id, board_id, number, title, stage, status, position, created_at, updated_at)
         SELECT '${cardId}', board_id, 1, 'old', 'Build', 'idle', 0, 1000, 1000 FROM board;
       UPDATE board SET next_number = 2;
       INSERT INTO reports (report_id, card_id, stage, session_id, outcome, summary, at)
         VALUES ('r_1', '${cardId}', 'Review', 'ses_1', 'rejected', 'no', 1500);
       INSERT INTO transitions (transition_id, card_id, from_stage, to_stage, outcome, exit, report_id, session_id, actor, at)
         VALUES ('t_1', '${cardId}', 'Review', 'Build', 'routed', 'return_to', 'r_1', 'ses_1', 'dmn_x', 1500);`,
    );
    seeded = commitAll(db, `seed at v${at}`, "test");
  } finally {
    db.close();
  }

  const board = await openBoard({ projectDir: project });
  try {
    const [content] = await board.describeSchema();
    assert.equal(content.userVersion, CONTENT_MIGRATIONS.length);
    const columns = content.tables.find((t) => t.name === "transitions")!.columns.map((c) => c.name);
    assert.equal(columns.at(-1), "report_outcome");
    const { commits } = await board.history();
    const after = CONTENT_MIGRATIONS.slice(at).reverse();
    after.forEach((m, i) => assert.ok(commits[i]!.message.startsWith("migrate (") && commits[i]!.message.endsWith(`: content schema v${m.version} (${m.name})`), commits[i]!.message));
    assert.equal(after.at(-1)!.name, "routed outcome");
    assert.equal(commits[after.length]!.hash, seeded, "each migration is one commit after the seed");
    const [old] = await board.listTransitions(cardId);
    assert.deepEqual([old.transitionId, old.outcome, old.exit, old.reportId, old.reportOutcome], ["t_1", "routed", "return_to", "r_1", null]);
    const snapshot = await board.cardAt(cardId, seeded);
    assert.deepEqual(snapshot!.transitions.map((t) => [t.transitionId, t.reportOutcome]), [["t_1", null]]);

    const added = await board.write((tx) =>
      tx.recordTransition({ cardId, fromStage: "Review", toStage: "Build", outcome: "routed", exit: "return_to", reportId: "r_1", reportOutcome: "rejected", actor: "dmn_x" }),
    );
    assert.equal(added.reportOutcome, "rejected");
    const plain = await board.write((tx) => tx.recordTransition({ cardId, fromStage: "Build", toStage: "Review", outcome: "manual", actor: "person" }));
    assert.equal(plain.reportOutcome, null, "reportOutcome defaults to null");
    assert.deepEqual((await board.listTransitions(cardId)).map((t) => t.reportOutcome), [null, "rejected", null]);
    const now = await board.cardAt(cardId, (await board.history()).commits[0].hash);
    assert.deepEqual(now!.transitions.map((t) => t.reportOutcome), [null, "rejected", null]);
  } finally {
    await board.close();
  }
  assert.throws(() => rawExec(paths.contentFile, "UPDATE transitions SET report_outcome = 'maybe'"), /CHECK constraint failed/);
  for (const outcome of ["success", "rejected", "blocked", "failed"]) {
    rawExec(paths.contentFile, `UPDATE transitions SET report_outcome = '${outcome}' WHERE transition_id = 't_1'`);
  }
});

test("a content file before card touches migrates to it in a commit of its own; old cards read no declaration, now and at the older commit", async () => {
  const project = makeProject("board-schema");
  const paths = boardPaths(project);
  fs.mkdirSync(paths.dir, { recursive: true });
  const at = CONTENT_MIGRATIONS.findIndex((m) => m.name === "card touches");
  // Migration 13; run profile scope (14), run peak cores (15) and run profile left out (16) follow it, each in a commit of its own.
  assert.deepEqual([at, CONTENT_MIGRATIONS[at].version], [12, 13]);
  const cardId = "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b";
  const db = openDoltliteFile(paths.contentFile, CONTENT_MIGRATIONS.slice(0, at), {
    busyTimeoutMs: 1000,
    initialize: (raw) => initializeContentFile(raw, 1000),
  });
  let seeded: string;
  try {
    const before = (db.prepare("PRAGMA table_info(cards)").all() as { name: string }[]).map((c) => c.name);
    assert.ok(!before.includes("touches"), before.join(", "));
    db.exec(
      `INSERT INTO cards (card_id, board_id, number, title, stage, status, position, created_at, updated_at)
         SELECT '${cardId}', board_id, 1, 'old', 'Build', 'idle', 0, 1000, 1000 FROM board;
       UPDATE board SET next_number = 2;`,
    );
    seeded = commitAll(db, `seed at v${at}`, "test");
  } finally {
    db.close();
  }

  const board = await openBoard({ projectDir: project });
  try {
    const [content] = await board.describeSchema();
    assert.equal(content.userVersion, CONTENT_MIGRATIONS.length);
    assert.equal(content.tables.find((t) => t.name === "cards")!.columns.map((c) => c.name).at(-1), "touches");
    const { commits } = await board.history();
    const migrated = CONTENT_MIGRATIONS.length - at;
    assert.equal(commits[migrated - 1].message.includes("content schema v13 (card touches)"), true, commits[migrated - 1].message);
    assert.equal(commits[migrated].hash, seeded, "each migration is one commit after the seed");
    assert.deepEqual((await board.getCard(cardId)).touches, []);
    assert.deepEqual((await board.cardAt(cardId, seeded))!.card.touches, [], "the older commit reads no declaration");
    assert.equal(await board.write((tx) => tx.setCardTouches(cardId, ["src/b", "src/a", "src/a"])), true);
    assert.equal(await board.write((tx) => tx.setCardTouches(cardId, ["src/a", "src/b"])), false, "an unchanged declaration writes nothing");
    assert.deepEqual((await board.getCard(cardId)).touches, ["src/a", "src/b"]);
    assert.deepEqual((await board.cardAt(cardId, seeded))!.card.touches, [], "history keeps the old value");
  } finally {
    await board.close();
  }
  // Stored as a JSON array; a malformed value reads as no declaration.
  rawExec(paths.contentFile, `UPDATE cards SET touches = 'not json' WHERE card_id = '${cardId}'`);
  const reopened = await openBoard({ projectDir: project });
  try {
    assert.deepEqual((await reopened.getCard(cardId)).touches, []);
  } finally {
    await reopened.close();
  }
});
