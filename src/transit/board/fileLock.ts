import Database from "better-sqlite3";

/**
 * Runs `fn` while no other process runs one under the same `lockFile`, and returns what
 * it returns. The lock is a write transaction on an otherwise unused SQLite file: it is
 * synchronous, so a save in an exit handler can take it, and the operating system lets go
 * of it when a process dies. It lives here because SQLite is used only in this folder.
 *
 * Best effort: where the lock cannot be taken within `timeoutMs`, `fn` runs without it.
 */
export function withFileLock<T>(lockFile: string, fn: () => T, timeoutMs = 1000): T {
  let db: Database.Database | undefined;
  let entered = false;
  try {
    db = new Database(lockFile, { timeout: timeoutMs });
    return db.transaction(() => {
      entered = true;
      return fn();
    }).immediate();
  } catch (err) {
    // An error from `fn` itself is the caller's; running it again would do its work twice.
    if (entered) throw err;
    return fn();
  } finally {
    db?.close();
  }
}
