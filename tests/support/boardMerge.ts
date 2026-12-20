// Merges a board copy that ran elsewhere (the "box") back into the local board,
// through doltlite's own merge (docs/transit/board-merge.md). A test helper that
// a later card can move into the board module: it reaches the content file with
// the binding directly, which src/ outside src/transit/board/ may not do.
import path from "node:path";

import { CARD_TABLES, newId } from "../../src/transit/board/index.js";
import { rebuildNeedsHumanRows } from "../../src/transit/board/eventRows.js";
import { nextIdAfter } from "../../src/transit/board/ids.js";
import { openRaw, type RawConnection } from "./transitBoard.js";

export type MergeRefusal = "other-board" | "no-common-commit" | "uncommitted" | "not-out" | "dependency-cycle" | "unexpected-conflict";

export class MergeRefusedError extends Error {
  readonly reason: MergeRefusal;
  /** The cards the refusal is about, sorted; empty when it is about the whole board. */
  readonly cardIds: readonly string[];

  constructor(reason: MergeRefusal, message: string, cardIds: readonly string[] = []) {
    super(`merge refused (${reason}): ${message}`);
    this.name = "MergeRefusedError";
    this.reason = reason;
    this.cardIds = Object.freeze([...cardIds].sort());
  }
}

export interface MergeOptions {
  /** The other copy's content file. */
  theirs: string;
  /** IDs of the cards that were out: the box's version of these wins. */
  out: ReadonlySet<string>;
  now: number;
  /** Runs just before the commit; a throw here must undo everything. */
  beforeCommit?: () => void;
}

export type MergeResult =
  | { kind: "up-to-date" }
  | {
      kind: "merged";
      base: string;
      commit: string;
      conflicts: string[];
      violations: string[];
      renumbered: { cardId: string; from: number; to: number }[];
      legacyIdsCleared: string[];
    };

const REMOTE = "box";
const THEIRS = `${REMOTE}/main`;
const AUTHOR = "nexus transit <nexus-transit@localhost>";
const ACTOR = "nexus transit";
/** How doltlite 0.51.4 ends the error it throws when a merge stays open with conflicts or violations. */
const OPEN_MERGE_ENDING = "then commit with dolt_commit.";
/** Card tables whose conflicting rows follow the "out card: the box wins" rule. `events` is append-only and `needs_human` is rebuilt. */
const CARD_ROW_TABLES = new Set(CARD_TABLES.filter((t) => t !== "events" && t !== "needs_human"));

type Row = Record<string, unknown>;

function one(db: RawConnection, sql: string, ...params: unknown[]): Row | undefined {
  return db.prepare(sql).get(...params) as Row | undefined;
}

function all(db: RawConnection, sql: string, ...params: unknown[]): Row[] {
  return db.prepare(sql).all(...params) as Row[];
}

function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function removeRemote(db: RawConnection): void {
  if (one(db, "SELECT 1 AS hit FROM dolt_remotes WHERE name = ?", REMOTE) !== undefined) {
    one(db, "SELECT dolt_remote('remove', ?) AS r", REMOTE);
  }
}

/** Whether commit `hash` has a board row; false when it has no board table at all. */
function holdsBoard(db: RawConnection, hash: string): boolean {
  try {
    return one(db, "SELECT 1 AS hit FROM dolt_at_board(?)", hash) !== undefined;
  } catch (err) {
    if (err instanceof Error && err.message.includes("table not found: board")) return false;
    throw err;
  }
}

/** The card IDs whose rows the box changed since `base`, over CARD_TABLES; events with no card are skipped. */
function cardsTouchedByBox(db: RawConnection, base: string): Set<string> {
  const touched = new Set<string>();
  for (const table of CARD_TABLES) {
    for (const row of all(db, `SELECT to_card_id, from_card_id FROM dolt_diff_${table}(?, ?)`, base, THEIRS)) {
      for (const id of [row.to_card_id, row.from_card_id]) if (typeof id === "string") touched.add(id);
    }
  }
  return touched;
}

function columnsOf(db: RawConnection, table: string): { names: string[]; key: string[] } {
  const cols = all(db, `PRAGMA table_info(${quote(table)})`) as { name: string; pk: number }[];
  return {
    names: cols.map((c) => c.name),
    key: cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name),
  };
}

/** Makes each conflicting row of an out card the box's row, whole. */
function takeTheirRows(db: RawConnection, table: string, out: ReadonlySet<string>): void {
  const { names, key } = columnsOf(db, table);
  const rows = all(db, `SELECT * FROM dolt_conflicts_${table}`);
  const owners = new Set(rows.map((r) => String(r.their_card_id ?? r.our_card_id ?? r.base_card_id)));
  const notOut = [...owners].filter((id) => !out.has(id));
  if (notOut.length > 0) throw new MergeRefusedError("not-out", `${table} rows of cards that were not out changed on both sides`, notOut);
  const where = key.map((k) => `${quote(k)} = ?`).join(" AND ");
  for (const row of rows) {
    const side = row.their_diff_type === "removed" ? "our" : "their";
    const keyValues = key.map((k) => row[`${side}_${k}`] ?? row[`base_${k}`]);
    if (row.their_diff_type === "removed") {
      db.prepare(`DELETE FROM ${quote(table)} WHERE ${where}`).run(...keyValues);
      continue;
    }
    const values = names.map((n) => row[`their_${n}`]);
    if (one(db, `SELECT 1 AS hit FROM ${quote(table)} WHERE ${where}`, ...keyValues) === undefined) {
      db.prepare(`INSERT INTO ${quote(table)} (${names.map(quote).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(...values);
    } else {
      db.prepare(`UPDATE ${quote(table)} SET ${names.map((n) => `${quote(n)} = ?`).join(", ")} WHERE ${where}`).run(...values, ...keyValues);
    }
  }
}

/** The cards on one dependency loop, or null when the dependencies have none. */
function findCycle(db: RawConnection): string[] | null {
  const edges = new Map<string, string[]>();
  for (const row of all(db, "SELECT card_id, depends_on FROM card_deps")) {
    const from = String(row.card_id);
    edges.set(from, [...(edges.get(from) ?? []), String(row.depends_on)]);
  }
  const state = new Map<string, "open" | "done">();
  const stack: string[] = [];
  const visit = (id: string): string[] | null => {
    if (state.get(id) === "done") return null;
    if (state.get(id) === "open") return stack.slice(stack.indexOf(id));
    state.set(id, "open");
    stack.push(id);
    for (const next of edges.get(id) ?? []) {
      const loop = visit(next);
      if (loop !== null) return loop;
    }
    stack.pop();
    state.set(id, "done");
    return null;
  };
  for (const id of [...edges.keys()].sort()) {
    const loop = visit(id);
    if (loop !== null) return loop;
  }
  return null;
}

/**
 * Merges the board copy at `opts.theirs` into the board whose content file is
 * `contentFile`, as one doltlite merge commit. Either the whole merge is
 * committed or the local board is left as it was. The other file is only read.
 */
export function mergeBoardCopy(contentFile: string, opts: MergeOptions): MergeResult {
  const db = openRaw(contentFile);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    // 1. Name the box and bring its commits in as box/main.
    removeRemote(db);
    one(db, "SELECT dolt_remote('add', ?, ?) AS r", REMOTE, `file://${path.resolve(opts.theirs)}`);
    one(db, "SELECT dolt_fetch(?) AS r", REMOTE);

    // 2. The same board, with shared history, and nothing uncommitted here.
    const ours = one(db, "SELECT board_id, next_number FROM board WHERE id = 1")!;
    const theirs = one(db, "SELECT board_id, next_number FROM dolt_at_board(?) WHERE id = 1", THEIRS);
    if (theirs === undefined || theirs.board_id !== ours.board_id) {
      throw new MergeRefusedError("other-board", `the copy holds board ${String(theirs?.board_id ?? "(none)")}, not ${String(ours.board_id)}`);
    }
    const baseValue = one(db, "SELECT dolt_merge_base('main', ?) AS base", THEIRS)?.base;
    // Two files created in the same second share doltlite's root commit, which has no board table.
    if (typeof baseValue !== "string" || !holdsBoard(db, baseValue)) {
      throw new MergeRefusedError("no-common-commit", "the two copies share no commit of the board");
    }
    const base = baseValue;
    if (all(db, "SELECT table_name FROM dolt_status").length > 0) {
      throw new MergeRefusedError("uncommitted", "the local board has changes that are not in a commit");
    }

    // 3. The box may only have changed cards that were out, and cards it created.
    const atBase = new Set(all(db, "SELECT card_id FROM dolt_at_cards(?)", base).map((r) => String(r.card_id)));
    const notOut = [...cardsTouchedByBox(db, base)].filter((id) => atBase.has(id) && !opts.out.has(id));
    if (notOut.length > 0) throw new MergeRefusedError("not-out", "the copy changed cards that were not out", notOut);

    // 4. What renumbering needs to know before the merge mixes the rows.
    const localCards = new Set(all(db, "SELECT card_id FROM cards").map((r) => String(r.card_id)));
    const theirNext = Number(theirs.next_number);
    const ourNext = Number(ours.next_number);

    // 5. Merge inside one transaction, leaving the merge open.
    db.exec("BEGIN IMMEDIATE");
    try {
      let mergeResult: unknown = null;
      try {
        mergeResult = one(db, "SELECT dolt_merge('--no-ff', '--no-commit', ?) AS m", THEIRS)?.m;
      } catch (err) {
        if (!(err instanceof Error) || !err.message.endsWith(OPEN_MERGE_ENDING)) throw err;
      }
      if (typeof mergeResult === "string" && mergeResult.includes("Already up to date")) {
        db.exec("ROLLBACK");
        return { kind: "up-to-date" };
      }

      // 6. Only what the rules below cover.
      const conflicts = all(db, 'SELECT "table" AS t FROM dolt_conflicts').map((r) => String(r.t)).sort();
      const violations = all(db, 'SELECT "table" AS t FROM dolt_constraint_violations').map((r) => String(r.t)).sort();
      if (all(db, "SELECT * FROM dolt_schema_conflicts").length > 0) {
        throw new MergeRefusedError("unexpected-conflict", "the two copies changed the schema differently");
      }
      const badViolation = violations.filter((t) => t !== "cards");
      if (badViolation.length > 0) throw new MergeRefusedError("unexpected-conflict", `constraint violations in ${badViolation.join(", ")}`);
      const badConflict = conflicts.filter((t) => t !== "board" && t !== "needs_human" && !CARD_ROW_TABLES.has(t));
      if (badConflict.length > 0) throw new MergeRefusedError("unexpected-conflict", `conflicts in ${badConflict.join(", ")}, which no rule covers`);

      // 7. The rules. An out card's conflicting rows: the box's, whole.
      for (const table of conflicts) if (CARD_ROW_TABLES.has(table)) takeTheirRows(db, table, opts.out);

      // A number used twice: the local card keeps it, the box's card takes the next free one.
      const renumbered: { cardId: string; from: number; to: number }[] = [];
      const clashing = all(
        db,
        `SELECT card_id, number FROM cards WHERE number IN (SELECT number FROM cards GROUP BY board_id, number HAVING count(*) > 1) ORDER BY number, card_id`,
      ).filter((r) => !localCards.has(String(r.card_id)));
      const used = new Set(all(db, "SELECT number FROM cards").map((r) => Number(r.number)));
      let free = Math.max(ourNext, theirNext);
      for (const row of clashing) {
        while (used.has(free)) free++;
        const cardId = String(row.card_id);
        db.prepare("UPDATE cards SET number = ?, updated_at = ? WHERE card_id = ?").run(free, opts.now, cardId); // renumber
        renumbered.push({ cardId, from: Number(row.number), to: free });
        used.add(free);
      }

      // A legacy ID used twice: the local card keeps it.
      const legacyIdsCleared: string[] = [];
      const legacyClash = all(
        db,
        "SELECT card_id FROM cards WHERE legacy_id IN (SELECT legacy_id FROM cards WHERE legacy_id IS NOT NULL GROUP BY legacy_id HAVING count(*) > 1) ORDER BY card_id",
      ).filter((r) => !localCards.has(String(r.card_id)));
      for (const row of legacyClash) {
        db.prepare("UPDATE cards SET legacy_id = NULL, updated_at = ? WHERE card_id = ?").run(opts.now, row.card_id);
        legacyIdsCleared.push(String(row.card_id));
      }

      // The board row: new cards start past the highest number, whether or not it conflicted.
      const highest = Number(one(db, "SELECT max(number) AS n FROM cards")?.n ?? 0);
      db.prepare("UPDATE board SET next_number = ? WHERE id = 1").run(highest + 1);

      // 8. Mark everything handled, then check what doltlite will not.
      for (const table of conflicts) db.exec(`DELETE FROM dolt_conflicts_${table}`);
      for (const table of violations) db.exec(`DELETE FROM dolt_constraint_violations_${table}`);
      const twice = one(db, "SELECT number FROM cards GROUP BY board_id, number HAVING count(*) > 1");
      if (twice !== undefined) throw new Error(`card number ${String(twice.number)} is used twice after the merge`);
      const legacyTwice = one(db, "SELECT legacy_id FROM cards WHERE legacy_id IS NOT NULL GROUP BY legacy_id HAVING count(*) > 1");
      if (legacyTwice !== undefined) throw new Error(`legacy ID ${String(legacyTwice.legacy_id)} is used twice after the merge`);
      const loop = findCycle(db);
      if (loop !== null) throw new MergeRefusedError("dependency-cycle", "the merged dependencies form a loop", loop);
      const dangling = all(db, "PRAGMA foreign_key_check");
      if (dangling.length > 0) throw new Error(`the merge leaves ${dangling.length} row(s) pointing at nothing, first in ${String(dangling[0]!.table)}`);

      // 9. One board-merged event, later than every event, then needs_human from the whole log.
      const last = one(db, "SELECT max(event_id) AS id FROM events")?.id;
      let eventId = newId("evt", opts.now);
      if (typeof last === "string" && eventId <= last) eventId = nextIdAfter(last);
      const theirHead = String(one(db, "SELECT hash FROM dolt_remote_branches WHERE name = ?", `remotes/${THEIRS}`)?.hash);
      const payload = { base, theirs: theirHead, conflicts, violations, renumbered, legacyIdsCleared, actor: ACTOR };
      db.prepare(
        `INSERT INTO events (event_id, board_id, card_id, kind, name, payload, needs_human, reason, at, actor, actor_reason)
         VALUES (?, ?, NULL, 'board-merged', NULL, ?, 0, NULL, ?, ?, NULL)`,
      ).run(eventId, ours.board_id, JSON.stringify(payload), opts.now, ACTOR);
      rebuildNeedsHumanRows((sql) => db.prepare(sql));

      // 10. One merge commit with two parents: local first, then the box.
      opts.beforeCommit?.();
      const moves = renumbered.map((r) => `; card ${r.from} from the copy is now ${r.to}`).join("");
      const message = `merge (${ACTOR}): board copy ${theirHead.slice(0, 12)} since ${base.slice(0, 12)}${moves}`;
      const commit = String(one(db, "SELECT dolt_commit('-A', '-m', ?, '--author', ?) AS hash", message, AUTHOR)?.hash);
      db.exec("COMMIT");
      return { kind: "merged", base, commit, conflicts, violations, renumbered, legacyIdsCleared };
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Already out of the transaction.
      }
      throw err;
    }
  } finally {
    try {
      removeRemote(db);
    } finally {
      db.close();
    }
  }
}
