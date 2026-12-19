// Loading, the engine-checked open and the busy classifier for the doltlite contract suite
// (docs/transit/doltlite-contract.md). Plain .mjs so worker_threads workers and forked children
// load it with no TypeScript loader.
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);

/** The build under test. */
export const PINNED = Object.freeze({ build: "pinned", moduleName: "@dolthub/doltlite", version: "0.51.4" });
/** The positive control: the build the 2026-09-24 spike saw lose writes through this binding. */
export const CONTROL = Object.freeze({ build: "control", moduleName: "doltlite-control", version: "0.50.12" });

/**
 * @typedef {{ get(...params: unknown[]): any, all(...params: unknown[]): any[], run(...params: unknown[]): any }} DoltStatement
 * @typedef {{ prepare(sql: string): DoltStatement, exec(sql: string): void, close(): void }} DoltDatabase
 * @typedef {{ DatabaseSync: new (file: string) => DoltDatabase }} DoltBinding
 */

/**
 * Loads one doltlite build and refuses it unless its package.json says `expectedVersion`.
 * @param {string} moduleName
 * @param {string} expectedVersion
 * @returns {{ DatabaseSync: DoltBinding["DatabaseSync"], version: string, resolvedPath: string }}
 */
export function loadDoltlite(moduleName, expectedVersion) {
  const pkgPath = require.resolve(`${moduleName}/package.json`);
  const found = require(pkgPath).version;
  if (found !== expectedVersion) {
    throw new Error(`doltlite build ${moduleName} is ${found}, expected ${expectedVersion}`);
  }
  const resolvedPath = path.dirname(pkgPath);
  const { DatabaseSync } = require(resolvedPath);
  return { DatabaseSync, version: found, resolvedPath };
}

/**
 * Opens `file`, refuses anything that is not a doltlite prolly database, then sets the busy timeout.
 * @param {DoltBinding} binding
 * @param {string} file
 * @param {number} busyTimeoutMs
 * @returns {DoltDatabase}
 */
export function openChecked(binding, file, busyTimeoutMs) {
  const db = new binding.DatabaseSync(file);
  try {
    let engine;
    try {
      engine = db.prepare("SELECT doltlite_engine() AS v").get()?.v;
    } catch (err) {
      throw new Error(`${file}: doltlite_engine() is missing, so this is not doltlite (stock SQLite?): ${messageOf(err)}`);
    }
    if (engine !== "prolly") {
      throw new Error(`${file}: doltlite_engine() returned ${JSON.stringify(engine)}, expected "prolly"`);
    }
    db.exec(`PRAGMA busy_timeout=${Math.trunc(busyTimeoutMs)}`);
    return db;
  } catch (err) {
    try { db.close(); } catch { /* already unusable */ }
    throw err;
  }
}

/**
 * The busy-class messages doltlite 0.51.4 gave, through this binding, to an operation that met
 * another connection's graph lock (tests/doltlite/busy.test.ts observes each one). The binding
 * throws a plain Error with no result code, so busy is classified by message.
 * @type {ReadonlyArray<{ operation: string, pattern: string }>}
 */
export const DOLTLITE_BUSY_MESSAGES = Object.freeze([
  Object.freeze({ operation: "write (UPDATE)", pattern: "database is locked" }),
  Object.freeze({ operation: "dolt_commit, dolt_add", pattern: "database is busy: another connection holds the write lock" }),
  Object.freeze({ operation: "dolt_gc", pattern: "failed to acquire lock for gc" }),
]);

/**
 * True iff `err` is an Error whose message, after any leading `<method>: ` prefix the binding
 * adds, contains one of DOLTLITE_BUSY_MESSAGES' patterns (case-insensitive).
 * @param {unknown} err
 * @returns {boolean}
 */
export function isDoltliteBusy(err) {
  if (!(err instanceof Error)) return false;
  const text = err.message.replace(/^[A-Za-z_]+: /, "").toLowerCase();
  return DOLTLITE_BUSY_MESSAGES.some(({ pattern }) => text.includes(pattern.toLowerCase()));
}

/** @param {unknown} err */
export function messageOf(err) {
  return err instanceof Error ? err.message : String(err);
}
