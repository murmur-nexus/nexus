import { createRequire } from "node:module";
import path from "node:path";

import { BoardConstraintError, type ConstraintKind } from "./errors.js";

// The one module that loads `@dolthub/doltlite`, the binding the content file
// lives on (docs/transit/doltlite-contract.md). The binding is node:sqlite
// compatible: no pragma(), pluck() or transaction(), and its errors are plain
// Errors whose message is `<method>: <sqlite errmsg>` with no result code, so
// busy and constraint failures are classified by message here.

/** The build the contract suite proved; any other resolved version is refused at load. */
const DOLTLITE_VERSION = "0.51.4";

interface DoltliteRunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

export interface DoltliteStatement {
  run(...params: unknown[]): DoltliteRunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface DoltliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): DoltliteStatement;
  close(): void;
  readonly isOpen: boolean;
  readonly inTransaction: boolean;
}

interface DoltliteBinding {
  DatabaseSync: new (file: string, options?: { readOnly?: boolean }) => DoltliteDatabase;
}

let binding: DoltliteBinding | null = null;

function loadBinding(): DoltliteBinding {
  if (binding !== null) return binding;
  const require = createRequire(import.meta.url);
  const pkgPath = require.resolve("@dolthub/doltlite/package.json");
  const found = (require(pkgPath) as { version?: unknown }).version;
  if (found !== DOLTLITE_VERSION) {
    throw new Error(
      `@dolthub/doltlite resolved to version ${String(found)} at ${path.dirname(pkgPath)}; ` +
        `this nexus is built for ${DOLTLITE_VERSION} and opens board content with no other`,
    );
  }
  binding = require(path.dirname(pkgPath)) as DoltliteBinding;
  return binding;
}

/**
 * Opens `file` through the binding and sets the busy timeout: the one pragma the
 * contract suite's `openChecked` set. A missing path becomes a new doltlite
 * file, so callers check the path first.
 */
export function openDoltlite(file: string, opts: { busyTimeoutMs: number }): DoltliteDatabase {
  const { DatabaseSync } = loadBinding();
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout = ${Math.trunc(opts.busyTimeoutMs)}`);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/** `doltlite_engine()`: `prolly` for a doltlite file, `orig` for a stock SQLite file. */
export function doltliteEngine(db: DoltliteDatabase): string {
  return String((db.prepare("SELECT doltlite_engine() AS engine").get() as { engine: unknown }).engine);
}

/**
 * The busy-class messages doltlite 0.51.4 gave to an operation that met another
 * connection's lock; equal to tests/doltlite/doltlite.mjs's list, which
 * tests/doltlite/busy.test.ts observes.
 */
export const DOLTLITE_BUSY_MESSAGES: ReadonlyArray<{ operation: string; pattern: string }> = Object.freeze([
  Object.freeze({ operation: "write (UPDATE)", pattern: "database is locked" }),
  Object.freeze({ operation: "dolt_commit, dolt_add", pattern: "database is busy: another connection holds the write lock" }),
  Object.freeze({ operation: "dolt_gc", pattern: "failed to acquire lock for gc" }),
]);

const METHOD_PREFIX = /^[A-Za-z_]+: /;

function messageBody(err: Error): string {
  return err.message.replace(METHOD_PREFIX, "");
}

/** True iff `err` is an Error whose message, after an optional `<method>: ` prefix, contains a busy pattern. */
export function isDoltliteBusy(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const text = messageBody(err).toLowerCase();
  return DOLTLITE_BUSY_MESSAGES.some(({ pattern }) => text.includes(pattern.toLowerCase()));
}

const UNIQUE_PREFIX = "UNIQUE constraint failed: ";

const CONSTRAINT_MESSAGES: ReadonlyArray<{ test: RegExp; constraint: ConstraintKind; sqliteCode: string }> = [
  { test: /^CHECK constraint failed/, constraint: "check", sqliteCode: "SQLITE_CONSTRAINT_CHECK" },
  { test: /^NOT NULL constraint failed/, constraint: "not-null", sqliteCode: "SQLITE_CONSTRAINT_NOTNULL" },
  { test: /^FOREIGN KEY constraint failed/, constraint: "foreign-key", sqliteCode: "SQLITE_CONSTRAINT_FOREIGNKEY" },
  { test: /^cannot store \S+ value in \S+ column/, constraint: "datatype", sqliteCode: "SQLITE_CONSTRAINT_DATATYPE" },
  { test: /^events are append-only/, constraint: "other", sqliteCode: "SQLITE_CONSTRAINT_TRIGGER" },
];

// A duplicate primary key and a unique-index violation read the same through
// this binding; the columns named tell them apart.
function uniqueKind(columns: string, primaryKeyOf: (table: string) => readonly string[] | null): ConstraintKind {
  const named = columns.split(", ").map((c) => c.trim());
  const tables = new Set(named.map((c) => c.slice(0, c.indexOf("."))));
  if (tables.size !== 1 || named.some((c) => c.indexOf(".") <= 0)) return "unique";
  const [table] = tables;
  const pk = primaryKeyOf(table);
  if (pk === null || pk.length !== named.length) return "unique";
  const cols = new Set(named.map((c) => c.slice(table.length + 1)));
  return pk.every((c) => cols.has(c)) ? "primary-key" : "unique";
}

/**
 * Maps a doltlite constraint failure, read from its message, to
 * BoardConstraintError; null for anything else. `primaryKeyOf` gives a table's
 * primary-key columns, or null when it does not know the table.
 */
export function doltliteConstraint(
  err: unknown,
  primaryKeyOf: (table: string) => readonly string[] | null,
): BoardConstraintError | null {
  if (!(err instanceof Error) || err instanceof BoardConstraintError) return null;
  const body = messageBody(err);
  if (body.startsWith(UNIQUE_PREFIX)) {
    const constraint = uniqueKind(body.slice(UNIQUE_PREFIX.length), primaryKeyOf);
    const sqliteCode = constraint === "primary-key" ? "SQLITE_CONSTRAINT_PRIMARYKEY" : "SQLITE_CONSTRAINT_UNIQUE";
    return new BoardConstraintError(constraint, sqliteCode, err.message, err);
  }
  for (const { test, constraint, sqliteCode } of CONSTRAINT_MESSAGES) {
    if (test.test(body)) return new BoardConstraintError(constraint, sqliteCode, err.message, err);
  }
  return null;
}
