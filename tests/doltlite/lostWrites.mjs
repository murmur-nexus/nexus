// The lost-write scenario engine, ported from the 2026-09-24 spike's playground/node/lostupdate.js,
// and the entry point its worker_threads workers and forked children run (also the busy contract's
// forked lock holder). Plain .mjs so neither needs a TypeScript loader.
//
// A writer is the sole writer of leases row c1 (`fence=fence+1 RETURNING fence`); every returned
// fence must be the previous one + 1, and the final fence must equal the writes acknowledged. A peer
// on another connection to the same file loops a content write plus the pattern under test.
import { fork } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

import { loadDoltlite, messageOf, openChecked } from "./doltlite.mjs";
import { FLOOR_ACKED } from "./verdict.mjs";

const SELF = fileURLToPath(import.meta.url);
const ROLE_FLAG = "--doltlite-role";
/** Every scenario connection's busy timeout, as in the spike. */
export const SCENARIO_BUSY_TIMEOUT_MS = 30_000;
/** Past SECS the writer keeps going until it has FLOOR_ACKED acknowledged writes, up to this long. */
export const FLOOR_GRACE_SECS = 240;
/** Past the writer's cap the parent kills both sides, and the scenario fails. */
export const KILL_GRACE_SECS = 60;
const STOP_FILE = "stop";
const STOP_FILE_POLL_MS = 50;

/** @param {number} ms */
function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** DOLTLITE_CONTRACT_SECS, default 60. */
export function contractSecs() {
  const raw = process.env.DOLTLITE_CONTRACT_SECS;
  if (raw === undefined || raw === "") return 60;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`DOLTLITE_CONTRACT_SECS must be a positive number, got "${raw}"`);
  return n;
}

/** DOLTLITE_CONTRACT_DIR, default os.tmpdir(). */
export function contractDir() {
  return process.env.DOLTLITE_CONTRACT_DIR || os.tmpdir();
}

/** Fresh scenario directory under DOLTLITE_CONTRACT_DIR. */
export function makeScenarioDir() {
  return fs.mkdtempSync(path.join(contractDir(), "doltlite-contract-"));
}

/**
 * The spike's schema: a content table and a lease table, committed.
 * @param {import("./doltlite.mjs").DoltBinding} binding
 * @param {string} file
 */
export function setupSpikeSchema(binding, file) {
  const db = openChecked(binding, file, SCENARIO_BUSY_TIMEOUT_MS);
  try {
    db.exec(`CREATE TABLE cards(id TEXT PRIMARY KEY, title TEXT); INSERT INTO cards VALUES('x','t');
  CREATE TABLE leases(card_id TEXT PRIMARY KEY NOT NULL, daemon_id TEXT, fence INTEGER NOT NULL DEFAULT 0);
  INSERT INTO leases(card_id) VALUES('c1');`);
    db.prepare(`SELECT dolt_commit('-Am','init')`).get();
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------
// Roles: run inside a worker or a forked child.

/**
 * @typedef {{
 *   role: "writer" | "peer", moduleName: string, version: string, file: string, dir: string,
 *   pattern: import("./verdict.mjs").Pattern, secs: number, stopFlag?: SharedArrayBuffer,
 * }} RoleConfig
 */

/** @param {RoleConfig} cfg */
function makeStopSignal(cfg) {
  const stopFile = path.join(cfg.dir, STOP_FILE);
  if (cfg.stopFlag) {
    const flag = new Int32Array(cfg.stopFlag);
    return { raise: () => Atomics.store(flag, 0, 1), raised: () => Atomics.load(flag, 0) === 1 };
  }
  let lastCheck = -Infinity;
  let seen = false;
  return {
    raise: () => fs.writeFileSync(stopFile, ""),
    raised: () => {
      if (seen) return true;
      const now = performance.now();
      if (now - lastCheck < STOP_FILE_POLL_MS) return false;
      lastCheck = now;
      seen = fs.existsSync(stopFile);
      return seen;
    },
  };
}

/**
 * @param {import("./doltlite.mjs").DoltDatabase} db
 * @param {RoleConfig} cfg
 * @param {{ raise(): void }} stop
 */
function writerLoop(db, cfg, stop) {
  const st = db.prepare(`UPDATE leases SET fence=fence+1 WHERE card_id='c1' RETURNING fence`);
  const minMs = cfg.secs * 1000;
  const capMs = (cfg.secs + FLOOR_GRACE_SECS) * 1000;
  let acked = 0, prev = 0, regressions = 0, writerErrors = 0;
  /** @type {{ got: number, after: number } | null} */
  let firstRegression = null;
  /** @type {string | null} */
  let firstWriterError = null;
  const start = performance.now();
  for (;;) {
    const elapsed = performance.now() - start;
    if (elapsed >= capMs || (elapsed >= minMs && acked >= FLOOR_ACKED)) break;
    try {
      const rows = st.all();
      if (rows.length > 0) {
        const got = Number(rows[0].fence);
        acked++;
        if (got !== prev + 1) {
          regressions++;
          firstRegression ??= { got, after: prev };
        }
        prev = got;
      }
    } catch (err) {
      writerErrors++;
      firstWriterError ??= messageOf(err);
    }
    sleepMs(2);
  }
  const ms = performance.now() - start;
  stop.raise();
  return { acked, regressions, firstRegression, writerErrors, firstWriterError, ms };
}

/**
 * @param {import("./doltlite.mjs").DoltDatabase} db
 * @param {RoleConfig} cfg
 * @param {{ raised(): boolean }} stop
 */
function peerLoop(db, cfg, stop) {
  // Prepared afresh on every iteration, as the spike did.
  const vc = {
    content: null,
    add: `SELECT dolt_add('-A')`,
    commit: `SELECT dolt_commit('-Am','b')`,
    gc: `SELECT dolt_gc()`,
  }[cfg.pattern];
  let peerOk = 0, peerErrors = 0, k = 0;
  /** @type {string | null} */
  let firstPeerError = null;
  while (!stop.raised()) {
    try {
      db.exec(`UPDATE cards SET title='t${k++}' WHERE id='x'`);
      if (vc) db.prepare(vc).get();
      else sleepMs(1);
      peerOk++;
    } catch (err) {
      peerErrors++;
      firstPeerError ??= messageOf(err);
    }
  }
  return { peerOk, peerErrors, firstPeerError };
}

/**
 * Opens, reports ready, waits for go, runs the role, closes.
 * @param {RoleConfig} cfg
 * @param {(msg: object) => void} send
 * @param {() => Promise<void>} go
 */
async function runRole(cfg, send, go) {
  const binding = loadDoltlite(cfg.moduleName, cfg.version);
  const db = openChecked(binding, cfg.file, SCENARIO_BUSY_TIMEOUT_MS);
  const stop = makeStopSignal(cfg);
  send({ type: "ready" });
  await go();
  try {
    const out = cfg.role === "writer" ? writerLoop(db, cfg, stop) : peerLoop(db, cfg, stop);
    send({ type: "result", ...out });
  } finally {
    db.close();
  }
}

/**
 * The busy contract's cross-process holder: takes the write lock, says "held", keeps it for
 * holdMs, commits.
 * @param {{ moduleName: string, version: string, file: string, holdMs: number }} cfg
 * @param {(msg: object) => void} send
 */
function runHolder(cfg, send) {
  const binding = loadDoltlite(cfg.moduleName, cfg.version);
  const db = openChecked(binding, cfg.file, SCENARIO_BUSY_TIMEOUT_MS);
  try {
    db.exec("BEGIN IMMEDIATE");
    db.exec(`UPDATE cards SET title='held' WHERE id='x'`);
    send({ type: "held" });
    const until = performance.now() + cfg.holdMs;
    while (performance.now() < until) { /* busy-wait, holding the lock */ }
    db.exec("COMMIT");
    send({ type: "committed" });
  } finally {
    db.close();
  }
}

if (!isMainThread && workerData?.doltliteRole && parentPort) {
  const port = parentPort;
  const cfg = workerData.doltliteRole;
  await runRole(cfg, (msg) => port.postMessage(msg), () => new Promise((resolve) => port.once("message", () => resolve())));
} else if (process.argv[2] === ROLE_FLAG && process.send) {
  const cfg = JSON.parse(process.argv[3]);
  /** @param {object} msg */
  const send = (msg) => process.send?.(msg);
  try {
    if (cfg.role === "holder") runHolder(cfg, send);
    else await runRole(cfg, send, () => new Promise((resolve) => process.once("message", () => resolve())));
    process.disconnect();
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------------------------
// Parent side.

/** Env for forked children: no NODE_TEST_CONTEXT, so a child never acts as a node:test subprocess. */
function childEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

/**
 * Forks this module as the busy contract's lock holder.
 * @param {{ moduleName: string, version: string, file: string, holdMs: number }} cfg
 */
export function forkHolder(cfg) {
  return fork(SELF, [ROLE_FLAG, JSON.stringify({ role: "holder", ...cfg })], {
    execArgv: [],
    env: childEnv(),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
}

/**
 * One side of a scenario, as a worker or a forked child, behind one interface.
 * @param {"threads" | "procs"} shape
 * @param {RoleConfig} cfg
 */
function startSide(shape, cfg) {
  /** @type {(msg: any) => void} */
  let onMessage = () => {};
  let stderr = "";
  /** @type {Promise<{ code: number | null, signal: string | null }>} */
  let exited;
  /** @type {() => void} */
  let go;
  /** @type {() => void} */
  let kill;
  if (shape === "threads") {
    const worker = new Worker(SELF, { workerData: { doltliteRole: cfg }, execArgv: [] });
    worker.on("message", (msg) => onMessage(msg));
    exited = new Promise((resolve) => {
      worker.on("error", (err) => { stderr += `${err.stack ?? err}\n`; });
      worker.on("exit", (code) => resolve({ code, signal: null }));
    });
    go = () => worker.postMessage("go");
    kill = () => { void worker.terminate(); };
  } else {
    const child = fork(SELF, [ROLE_FLAG, JSON.stringify(cfg)], {
      execArgv: [],
      env: childEnv(),
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child.stdout?.setEncoding("utf8").on("data", (d) => { stderr += d; });
    child.stderr?.setEncoding("utf8").on("data", (d) => { stderr += d; });
    child.on("message", (msg) => onMessage(msg));
    exited = new Promise((resolve) => {
      child.on("error", (err) => { stderr += `${err.stack ?? err}\n`; });
      child.on("exit", (code, signal) => resolve({ code, signal }));
    });
    go = () => { child.send("go"); };
    kill = () => { child.kill("SIGKILL"); };
  }
  /** @type {any} */
  let result = null;
  const ready = new Promise((resolve) => {
    onMessage = (msg) => {
      if (msg?.type === "ready") resolve(undefined);
      else if (msg?.type === "result") result = msg;
    };
  });
  return {
    ready, exited, go, kill,
    get result() { return result; },
    get stderr() { return stderr; },
  };
}

/**
 * Runs one lost-write scenario on a fresh database and returns its numbers; throws if a side
 * failed, or had to be killed past the cap.
 * @param {{
 *   build: import("./verdict.mjs").Build, moduleName: string, version: string,
 *   shape: import("./verdict.mjs").Shape, pattern: import("./verdict.mjs").Pattern, secs?: number,
 * }} opts
 * @returns {Promise<import("./verdict.mjs").LostWriteResult>}
 */
export async function runLostWriteScenario(opts) {
  const secs = opts.secs ?? contractSecs();
  const binding = loadDoltlite(opts.moduleName, opts.version);
  const dir = makeScenarioDir();
  const file = path.join(dir, "board.db");
  /** @type {ReturnType<typeof startSide>[]} */
  let sides = [];
  /** @type {NodeJS.Timeout | undefined} */
  let killTimer;
  try {
    setupSpikeSchema(binding, file);
    const stopFlag = opts.shape === "threads" ? new SharedArrayBuffer(4) : undefined;
    /** @param {"writer" | "peer"} role */
    const cfg = (role) => ({
      role, moduleName: opts.moduleName, version: opts.version, file, dir, pattern: opts.pattern, secs, stopFlag,
    });
    const writer = startSide(opts.shape, cfg("writer"));
    const peer = startSide(opts.shape, cfg("peer"));
    sides = [writer, peer];
    // The writer raises stop itself; this covers a writer that died before it could.
    void writer.exited.then(() => {
      if (stopFlag) Atomics.store(new Int32Array(stopFlag), 0, 1);
      else try { fs.writeFileSync(path.join(dir, STOP_FILE), ""); } catch { /* scenario dir already gone */ }
    });

    let killed = false;
    killTimer = setTimeout(() => {
      killed = true;
      for (const side of sides) side.kill();
    }, (secs + FLOOR_GRACE_SECS + KILL_GRACE_SECS) * 1000);

    // Both sides open before either starts, so every acknowledged write overlaps a running peer.
    const bothReady = Promise.all([writer.ready, peer.ready]);
    const firstExit = Promise.race(sides.map((s) => s.exited));
    if ((await Promise.race([bothReady.then(() => true), firstExit.then(() => false)])) === false) {
      for (const side of sides) side.kill();
      await Promise.all(sides.map((s) => s.exited));
      throw new Error(`a side exited before it was ready:\n${writer.stderr}${peer.stderr}`);
    }
    peer.go();
    writer.go();
    const [writerExit, peerExit] = await Promise.all(sides.map((s) => s.exited));
    clearTimeout(killTimer);
    if (killed) throw new Error(`killed at ${secs + FLOOR_GRACE_SECS + KILL_GRACE_SECS}s: a side never finished`);
    if (!writer.result || writerExit.code !== 0) {
      // A writer that died leaves the peer looping until killed; it has exited by now either way.
      throw new Error(`writer failed (exit ${writerExit.code} ${writerExit.signal ?? ""}):\n${writer.stderr}`);
    }
    if (!peer.result || peerExit.code !== 0) {
      throw new Error(`peer failed (exit ${peerExit.code} ${peerExit.signal ?? ""}):\n${peer.stderr}`);
    }

    const reader = openChecked(binding, file, SCENARIO_BUSY_TIMEOUT_MS);
    let final;
    try {
      final = Number(reader.prepare(`SELECT fence FROM leases WHERE card_id='c1'`).get()?.fence);
    } finally {
      reader.close();
    }
    const w = writer.result, p = peer.result;
    return {
      build: opts.build, moduleName: opts.moduleName, version: opts.version,
      shape: opts.shape, pattern: opts.pattern,
      configuredSecs: secs, secs: Math.round(w.ms / 1000), shortRun: secs < 60,
      acked: w.acked, final, regressions: w.regressions, firstRegression: w.firstRegression,
      writerErrors: w.writerErrors, firstWriterError: w.firstWriterError,
      peerOk: p.peerOk, peerErrors: p.peerErrors, firstPeerError: p.firstPeerError,
    };
  } finally {
    clearTimeout(killTimer);
    for (const side of sides) side.kill();
    await Promise.all(sides.map((s) => s.exited));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
