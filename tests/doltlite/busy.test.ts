// The busy contract nexus builds on, on the pinned build: an operation that meets a peer's graph
// lock throws a busy-class error within its busy timeout, takes no effect, and succeeds once the
// peer lets go; a refused commit keeps earlier autocommit writes; a commit given a longer busy
// timeout waits for the lock instead. Run with `npm run test:doltlite`.
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { isDoltliteBusy, loadDoltlite, messageOf, openChecked, PINNED } from "./doltlite.mjs";
import type { DoltDatabase } from "./doltlite.mjs";
import { forkHolder, makeScenarioDir, SCENARIO_BUSY_TIMEOUT_MS } from "./lostWrites.mjs";

const binding = loadDoltlite(PINNED.moduleName, PINNED.version);
const BUSY_TIMEOUT_MS = 250;
const MAX_REFUSAL_MS = 1250;
const HOLD_MS = 1500;

/** A fresh database with the cards table and one ctr row, committed. */
function freshDb(dir: string): string {
  const file = path.join(dir, "busy.db");
  const db = openChecked(binding, file, SCENARIO_BUSY_TIMEOUT_MS);
  try {
    db.exec(`CREATE TABLE cards(id TEXT PRIMARY KEY, title TEXT); INSERT INTO cards VALUES('x','t');
      CREATE TABLE ctr(id INTEGER PRIMARY KEY, n INTEGER NOT NULL); INSERT INTO ctr VALUES(1, 0);`);
    db.prepare(`SELECT dolt_commit('-Am','init')`).get();
  } finally {
    db.close();
  }
  return file;
}

const counter = (db: DoltDatabase): number => Number(db.prepare("SELECT n FROM ctr WHERE id=1").get().n);
const logCount = (db: DoltDatabase): number => Number(db.prepare("SELECT count(*) AS c FROM dolt_log").get().c);

/** Runs `sql`, expecting a busy-class refusal within the busy timeout; reports it. */
function expectRefused(t: TestContext, db: DoltDatabase, operation: string, sql: string): void {
  const started = performance.now();
  let caught: unknown;
  try {
    db.prepare(sql).all();
  } catch (err) {
    caught = err;
  }
  const ms = performance.now() - started;
  assert.ok(caught !== undefined, `${operation} did not throw while the lock was held (${ms.toFixed(0)} ms)`);
  const busy = isDoltliteBusy(caught);
  t.diagnostic(`busy op=${operation} elapsed_ms=${ms.toFixed(0)} busy=${busy} message=${JSON.stringify(messageOf(caught))}`);
  assert.ok(busy, `${operation} threw a non-busy error: ${messageOf(caught)}`);
  assert.ok(ms >= BUSY_TIMEOUT_MS && ms <= MAX_REFUSAL_MS, `${operation} refused after ${ms.toFixed(0)} ms, outside ${BUSY_TIMEOUT_MS}–${MAX_REFUSAL_MS}`);
}

/** Runs `sql`, which must succeed now; reports it. */
function expectRetried(t: TestContext, db: DoltDatabase, operation: string, sql: string): void {
  const started = performance.now();
  try {
    db.prepare(sql).all();
  } catch (err) {
    t.diagnostic(`retry op=${operation} FAILED message=${JSON.stringify(messageOf(err))}`);
    throw err;
  }
  t.diagnostic(`retry op=${operation} ok elapsed_ms=${(performance.now() - started).toFixed(0)}`);
}

test("in-process: refused while a peer holds the lock, no effect, then succeeds", (t) => {
  const dir = makeScenarioDir();
  const open: DoltDatabase[] = [];
  try {
    const file = freshDb(dir);
    const c = openChecked(binding, file, BUSY_TIMEOUT_MS);
    open.push(c);
    const h = openChecked(binding, file, SCENARIO_BUSY_TIMEOUT_MS);
    open.push(h);
    const logBefore = logCount(c);

    c.exec("UPDATE ctr SET n=n+1 WHERE id=1");
    c.exec("UPDATE ctr SET n=n+1 WHERE id=1");

    h.exec("BEGIN IMMEDIATE");
    h.exec("UPDATE cards SET title='held' WHERE id='x'");

    expectRefused(t, c, "update", "UPDATE ctr SET n=n+1 WHERE id=1");
    expectRefused(t, c, "dolt_commit", "SELECT dolt_commit('-Am','b')");
    expectRefused(t, c, "dolt_add", "SELECT dolt_add('-A')");
    expectRefused(t, c, "dolt_gc", "SELECT dolt_gc()");

    h.exec("COMMIT");

    const afterRelease = counter(c);
    t.diagnostic(`ctr.n after release=${afterRelease}`);
    assert.equal(afterRelease, 2, "refused operations took effect, or the refused commit dropped earlier autocommit writes");

    expectRetried(t, c, "update", "UPDATE ctr SET n=n+1 WHERE id=1");
    const afterUpdate = counter(c);
    t.diagnostic(`ctr.n after retried update=${afterUpdate}`);
    assert.equal(afterUpdate, 3);

    expectRetried(t, c, "dolt_add", "SELECT dolt_add('-A')");
    expectRetried(t, c, "dolt_commit", "SELECT dolt_commit('-Am','b')");
    const status = c.prepare("SELECT * FROM dolt_status").all();
    const logAfter = logCount(c);
    t.diagnostic(`dolt_status rows after retried commit=${status.length} dolt_log before=${logBefore} after=${logAfter}`);
    assert.deepEqual(status, []);
    assert.equal(logAfter, logBefore + 1);

    expectRetried(t, c, "dolt_gc", "SELECT dolt_gc()");
    const afterGc = counter(c);
    t.diagnostic(`ctr.n after retried gc=${afterGc}`);
    assert.equal(afterGc, 3);
  } finally {
    for (const db of open) {
      try { db.exec("ROLLBACK"); } catch { /* no open transaction */ }
      db.close();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cross-process: a forked holder's lock refuses, then a longer busy timeout waits", async (t) => {
  const rounds = [
    { name: "a", operation: "update", sql: "UPDATE ctr SET n=n+1 WHERE id=1", busyTimeoutMs: BUSY_TIMEOUT_MS, expect: "refused" },
    { name: "b", operation: "dolt_commit", sql: "SELECT dolt_commit('-Am','b')", busyTimeoutMs: BUSY_TIMEOUT_MS, expect: "refused" },
    { name: "c", operation: "dolt_commit", sql: "SELECT dolt_commit('-Am','b')", busyTimeoutMs: 5000, expect: "waits" },
  ] as const;

  for (const round of rounds) {
    const dir = makeScenarioDir();
    const file = freshDb(dir);
    const holder = forkHolder({ moduleName: PINNED.moduleName, version: PINNED.version, file, holdMs: HOLD_MS });
    let stderr = "";
    holder.stderr?.setEncoding("utf8").on("data", (d) => { stderr += d; });
    holder.stdout?.resume();
    const exited = new Promise<number | null>((resolve) => holder.on("exit", (code) => resolve(code)));
    let contender: DoltDatabase | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        holder.on("message", (msg: { type?: string }) => { if (msg?.type === "held") resolve(); });
        void exited.then((code) => reject(new Error(`holder exited (${code}) before holding the lock:\n${stderr}`)));
      });
      contender = openChecked(binding, file, round.busyTimeoutMs);
      if (round.expect === "refused") {
        expectRefused(t, contender, `${round.name}:${round.operation}`, round.sql);
      } else {
        const started = performance.now();
        contender.prepare(round.sql).all();
        const ms = performance.now() - started;
        t.diagnostic(`wait op=${round.name}:${round.operation} busy_timeout=${round.busyTimeoutMs} ok elapsed_ms=${ms.toFixed(0)}`);
        assert.ok(ms >= 1000, `commit succeeded after ${ms.toFixed(0)} ms, so it did not wait for the holder`);
      }
      assert.equal(await exited, 0, `holder failed:\n${stderr}`);
    } finally {
      contender?.close();
      holder.kill("SIGKILL");
      await exited;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});
