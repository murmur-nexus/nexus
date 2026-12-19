// The board-copy contract a board move (slice 6) rests on, on the pinned doltlite build:
// S1 a stopped board's content file, copied alone, reopens with every card, commit, log entry and
// diff, and none of the host state; S2 a copy taken while a daemon writes is refused or consistent,
// never silently wrong; S3 a copy taken under the content write lock is always complete; S4 an idle
// open board holds no lock on its content file. Recorded in docs/transit/doltlite-contract.md
// ("Board copy"). Run with `npm run test:doltlite`.
//
// tests/support/transitBoard.ts is imported (directly and through transitRun.ts) before any board
// opens: it points NEXUS_TRANSIT_MACHINE_FILE at a temporary file, since this suite does not run
// under scripts/run-tests.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { boardPaths, openBoard, type BoardService, type BusyPolicy } from "../../src/transit/board/index.js";
import { doltLog, fileFingerprint, holdContentWriteLock, makeProject, openRaw } from "../support/transitBoard.js";
import { dmn, makeRunProject, type RunProject } from "../support/transitRun.js";
import { messageOf } from "./doltlite.mjs";
import { contractDir } from "./lostWrites.mjs";
import {
  contentLocksHeld,
  copyContentFile,
  copySecs,
  dumpBoard,
  filesystemType,
  loadAverage,
  readTicked,
  sharesExtents,
} from "./boardCopy.js";
import { classifyCopy, formatCopyLine, isHistoryTail, judgeLiveCopies, logDigest, type CopyObservation, type CopyOutcome } from "./copyVerdict.js";

const SUPPORT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "support");
const TICKER_BUSY: Partial<BusyPolicy> = { busyTimeoutMs: 1000, retryForMs: 30_000 };
const COPY_BUSY: Partial<BusyPolicy> = { busyTimeoutMs: 1000, retryForMs: 2000 };
const MIN_LIVE_COPIES = 100;
const MIN_LOCKED_COPIES = 50;
const MIN_LOCKED_SECS = 10;

function cleanup(...dirs: (string | undefined)[]): void {
  for (const dir of dirs) if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
}

function cleanupProject(p: RunProject | undefined): void {
  if (p !== undefined) cleanup(p.dir, p.workspaceRoot);
}

function scratchDir(name: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(contractDir(), `nexus-boardcopy-${name}-`)));
}

// ── S1 ─────────────────────────────────────────────────────────────────────

test("S1: a stopped board's copy reopens with every card, commit, log entry and diff", { timeout: 15 * 60_000 }, async (t) => {
  const project = makeRunProject({ stages: [{ name: "Design" }, { name: "Work" }, { name: "Review" }, { name: "Done", roster: null }] });
  const copyDir = makeProject("boardcopy-s1-copy");
  try {
    const src = project.dir;
    let h1 = "";
    let gc: Awaited<ReturnType<BoardService["collectGarbage"]>> = null;
    const board = await openBoard({ projectDir: src });
    try {
      // Cards: a dependency, an archived card, a card to delete, fields of every type, unknown keys.
      const ids = await board.write((tx) => {
        const made = [];
        for (let k = 1; k <= 9; k++) made.push(tx.createCard({ title: `card ${k}`, stage: k <= 3 ? "Design" : k <= 6 ? "Work" : "Review", epic: k % 2 ? "api" : null }));
        return made.map((c) => c.cardId);
      });
      const [c1, c2, c3, c4, c5, c6, c7, c8, c9] = ids;
      await board.write((tx) => {
        tx.addDependency(c2, c1);
        tx.addDependency(c3, c1);
        tx.setField(c1, { name: "owner", type: "text", value: "ana" });
        tx.setField(c1, { name: "spec", type: "url", value: "https://example.com/spec" });
        tx.setField(c1, { name: "plan", type: "file", value: "docs/plan.md" });
        tx.setField(c1, { name: "n", type: "number", value: "0" });
        tx.setField(c1, { name: "due", type: "date", value: "2026-12-01" });
        tx.setField(c1, { name: "size", type: "select", value: "M" });
        tx.setField(c2, { name: "empty", type: "text", value: null });
        tx.setUnknownKeys(c4, 'priority = "high"\n[extra]\nnote = "kept as written"\n');
        tx.updateCard(c5, { title: "card 5, renamed", legacyId: "LEG-5" });
      });
      // Reports, deliverables (one superseded), stage notes, transitions, a needs-a-person item.
      await board.write((tx) => {
        const r1 = tx.recordReport({ cardId: c4, stage: "Work", sessionId: "ses_1", outcome: "success", summary: "first pass", visit: 1, extra: { a: 1 } });
        tx.addDeliverable({ cardId: c4, name: "plan", kind: "plan", uri: "plan.md", producedBy: "Work", reportId: r1.reportId });
        tx.putStageNote({ cardId: c4, stage: "Work", originStage: "Review", body: "Add a test." });
        tx.putStageNote({ cardId: c4, stage: "Design", originStage: "Work", body: "Name it." });
        tx.moveCard(c4, { stage: "Review" });
        tx.recordTransition({ cardId: c4, fromStage: "Work", toStage: "Review", outcome: "advanced", reportId: r1.reportId, reportOutcome: "success", sessionId: "ses_1", actor: dmn(1) });
      });
      await board.write((tx) => {
        const back = tx.recordTransition({ cardId: c4, fromStage: "Review", toStage: "Work", outcome: "routed", exit: "return_to", actor: dmn(1) });
        tx.moveCard(c4, { stage: "Work" });
        tx.supersedeDeliverables(c4, ["Work"], back.transitionId);
        const r2 = tx.recordReport({ cardId: c4, stage: "Work", sessionId: "ses_2", outcome: "success", visit: 2 });
        tx.addDeliverable({ cardId: c4, name: "plan-2", kind: "plan", uri: "plan2.md", producedBy: "Work", reportId: r2.reportId });
        tx.setCardStatus(c6, "stalled");
        tx.appendEvent({ cardId: c6, kind: "card-stalled", needsHuman: true, reason: "the run failed" });
      });
      await board.write((tx) => {
        tx.moveCard(c7, { stage: "Done" });
        tx.recordTransition({ cardId: c7, fromStage: "Review", toStage: "Done", outcome: "manual", actor: "robin via nexus transit mv" });
        tx.archiveCard(c7);
      });
      await board.write((tx) => tx.deleteCard(c9, { actor: "robin via nexus transit rm" }));
      await board.recordRunProfile({
        cardId: c4, stage: "Work", address: "Work", capsuleKey: "manifest:abc", runId: "ses_1", fence: 1,
        startedAt: Date.now() - 60_000, endedAt: Date.now(), memoryPeakBytes: 1_200_000_000, cpuUsec: 30_000_000, rampMs: 12_000, unmeasured: null,
      });
      await board.appendLogEntry({ what: "paused the board for the move" });
      await board.appendLogEntry({ what: "card 8 waits on the vendor", cardId: c8 });

      // A subscription, registered as runSubscribeCommand does, with one queued delivery.
      const door = "http://127.0.0.1:47123";
      const actor = "robin via nexus transit subscribe";
      const registration = await board.write((tx) =>
        tx.appendEvent({ cardId: null, kind: "subscriber-registered", payload: { name: "ops", door, events: ["stalled"], replaced: false, actor }, needsHuman: false }),
      );
      await board.subscribe({ name: "ops", door, events: ["stalled"], actor, registrationEventId: registration.eventId });
      const stalled = (await board.listEvents({ cardId: c6 })).find((e) => e.kind === "card-stalled")!;
      assert.equal(
        await board.queueDeliveries("ops", [{ deliveryId: `stalled:${stalled.eventId}`, eventId: stalled.eventId, cardId: c6, body: JSON.stringify({ card: 6 }) }], stalled.eventId),
        1,
      );
      // A lease claimed and released.
      const claim = await board.claim({ cardId: c5, track: "Work", daemonId: dmn(1), ttlMs: 60_000, capsules: 1 });
      assert.ok(claim.claimed, JSON.stringify(claim));
      assert.deepEqual(await board.release(claim.run), { released: true });

      // Over 200 commits, each write its own; h1 between them; GC; 20 more.
      for (let i = 1; i <= 210; i++) {
        await board.write((tx) => {
          if (i % 3 === 0) tx.moveCard(c8, { stage: i % 2 ? "Work" : "Review" });
          else tx.setField(i % 2 ? c1 : c5, { name: "n", type: "number", value: String(i) });
        });
        if (i === 70) h1 = (await board.history({ limit: 1 })).commits[0].hash;
      }
      gc = await board.collectGarbage();
      assert.notEqual(gc, null, "collectGarbage found the board held");
      for (let i = 1; i <= 25; i++) await board.write((tx) => tx.setField(c3, { name: "after-gc", type: "number", value: String(i) }));
    } finally {
      await board.close();
    }
    // A last batch under deferred history, never committed.
    const deferred = await openBoard({ projectDir: src, history: { mode: "deferred", action: "tick", actor: "daemon dmn_test" } });
    try {
      await deferred.write((tx) => {
        const c = tx.findCardByNumber(2)!;
        tx.setField(c.cardId, { name: "pending", type: "text", value: "not committed" });
        tx.moveCard(c.cardId, { stage: "Work" });
        tx.appendEvent({ cardId: c.cardId, kind: "card-advanced", payload: { from: "Design", to: "Work" } });
      });
    } finally {
      await deferred.close();
    }

    const srcContent = boardPaths(src).contentFile;
    const srcPrint = fileFingerprint(srcContent);
    const srcLog = doltLog(srcContent);
    let srcDump, srcAtH1;
    const source = await openBoard({ projectDir: src, mustExist: true });
    try {
      assert.equal((await source.history()).uncommitted, true, "the deferred batch is uncommitted");
      srcDump = await dumpBoard(source);
      srcAtH1 = await source.boardLog({ at: h1 });
    } finally {
      await source.close();
    }
    assert.deepEqual(fileFingerprint(srcContent), srcPrint, "reading the source changed its bytes");
    assert.ok(srcLog.length > 200, `${srcLog.length} commits`);

    const copied = copyContentFile(src, copyDir, "whole");
    assert.deepEqual(fs.readdirSync(path.dirname(copied)), ["content.doltlite"], "the copy is the content file alone");
    const copyPrint = fileFingerprint(copied);
    assert.deepEqual(copyPrint, srcPrint, "the copy is byte for byte the source");
    const fsType = filesystemType(path.dirname(copied));
    const reflinked = sharesExtents(copied);

    const copy = await openBoard({ projectDir: copyDir, mustExist: true });
    try {
      assert.deepEqual(await dumpBoard(copy), srcDump);
      assert.deepEqual(doltLog(copied), srcLog);
      assert.equal((await copy.history()).uncommitted, true);
      assert.deepEqual(await copy.boardLog({ at: h1 }), srcAtH1);
      assert.deepEqual(await copy.listLeases(), []);
      assert.deepEqual(await copy.listSubscribers(), []);
      assert.ok((await copy.boardLog()).some((item) => item.event.kind === "subscriber-registered"), "the registration event is board content");
    } finally {
      await copy.close();
    }
    assert.deepEqual(fileFingerprint(copied), copyPrint, "opening the copy changed its bytes");

    // A write on the copy lands on top of the copied head; the source is untouched.
    const copiedHead = srcLog[0].hash;
    const again = await openBoard({ projectDir: copyDir, mustExist: true });
    try {
      await again.appendLogEntry({ what: "moved here" });
      const after = await again.history();
      assert.notEqual(after.commits[0].hash, copiedHead);
      assert.equal(after.commits[1].hash, copiedHead);
      assert.equal(after.commits.length, srcLog.length + 1);
      assert.equal(after.uncommitted, false, "the write's commit took the copied pending batch with it");
      const old = await again.resolveCommit(copiedHead);
      assert.equal(old.kind, "found");
    } finally {
      await again.close();
    }
    const raw = openRaw(copied, { readOnly: true });
    let parent: string | null;
    try {
      const newHead = (raw.prepare("SELECT commit_hash FROM dolt_log LIMIT 1").get() as { commit_hash: string }).commit_hash;
      parent = (raw.prepare("SELECT parent_hash FROM dolt_commit_ancestors WHERE commit_hash = ? AND parent_index = 0").get(newHead) as { parent_hash: string } | undefined)?.parent_hash ?? null;
    } finally {
      raw.close();
    }
    assert.equal(parent, copiedHead, "dolt_commit_ancestors names the copied head as the new commit's parent");
    assert.deepEqual(fileFingerprint(srcContent), srcPrint, "writing the copy changed the source");

    t.diagnostic(
      `boardcopy S1: commits=${srcLog.length} gc=${JSON.stringify(gc)} size=${copyPrint.size} fs=${fsType} ` +
        `whole_copy_shares_extents=${reflinked} cards=${srcDump.cards.length} events=${srcDump.events.length} ` +
        `parent_query=dolt_commit_ancestors load=${loadAverage()}`,
    );
  } finally {
    cleanupProject(project);
    cleanup(copyDir);
  }
});

// ── The ticker, for S2 and S3 ──────────────────────────────────────────────

interface TickerCounts {
  passes: number;
  acked: number;
  writeFailures: number;
  commits: number;
  nullCommits: number;
  commitFailures: number;
  gcCollected: number;
  gcBusy: number;
  gcFailures: number;
}

interface Ticker {
  project: RunProject;
  stop(): Promise<TickerCounts>;
  kill(): void;
}

/** Seeds cards 1–55 as transitBoard.historyConcurrency.test.ts does and starts historyTicker.ts. */
async function startTicker(): Promise<Ticker> {
  const project = makeRunProject({ stages: ["Inbox", "Next", "P", "Q"].map((name) => ({ name, roster: null })), workspace: "none" });
  const seed = await openBoard({ projectDir: project.dir });
  try {
    await seed.write((tx) => {
      for (let k = 1; k <= 50; k++) tx.createCard({ title: `card ${k}`, stage: "Inbox" });
      for (let k = 51; k <= 55; k++) tx.createCard({ title: `card ${k}`, stage: "P" });
    });
  } finally {
    await seed.close();
  }
  const stopFile = path.join(project.dir, "stop");
  const child: ChildProcess = spawn(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), path.join(SUPPORT, "historyTicker.ts"), project.dir, stopFile, JSON.stringify(TICKER_BUSY)],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let out = "";
  let err = "";
  child.stdout!.on("data", (c) => (out += c));
  child.stderr!.on("data", (c) => (err += c));
  const done = new Promise<TickerCounts>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(JSON.parse(out.trim()) as TickerCounts) : reject(new Error(`historyTicker.ts exited ${code}: ${err}`))));
  });
  done.catch(() => {});
  return {
    project,
    stop() {
      fs.writeFileSync(stopFile, "");
      return done;
    },
    kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    },
  };
}

/** Waits until the ticker has acknowledged `passes` writes, read through `board`. */
async function waitForPasses(board: BoardService, passes: number): Promise<void> {
  const until = Date.now() + 60_000;
  while ((await readTicked(board)) < passes) {
    if (Date.now() > until) throw new Error(`the ticker did not reach ${passes} passes in 60 s`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Opens a copy and reads it; every throw is recorded, not raised. */
async function observe(copyProject: string, n0: number): Promise<CopyObservation> {
  let board: BoardService;
  try {
    board = await openBoard({ projectDir: copyProject, mustExist: true, busy: COPY_BUSY });
  } catch (err) {
    return { opened: false, error: messageOf(err) };
  }
  let readError: string | null = null;
  let nCopy: number | null = null;
  let hashes: string[] = [];
  try {
    nCopy = await readTicked(board);
    hashes = (await board.history()).commits.map((c) => c.hash);
    // Without the per-card history scans: at the ticker's commit rate they would make each copy
    // take many seconds (docs/transit/doltlite-contract.md, "Board copy").
    await dumpBoard(board, { cardHistory: false });
  } catch (err) {
    readError = messageOf(err);
  } finally {
    await board.close().catch((err: unknown) => {
      readError ??= `close: ${messageOf(err)}`;
    });
  }
  return { opened: true, readError, n0, nCopy, head: hashes[0] ?? null, logLength: hashes.length, logDigest: logDigest(hashes) };
}

// ── S2 ─────────────────────────────────────────────────────────────────────

test("S2: a copy taken while a daemon writes is refused or consistent, never silently wrong", { timeout: 30 * 60_000 }, async (t) => {
  const secs = copySecs();
  const ticker = await startTicker();
  const scratch = scratchDir("s2");
  const kept: string[] = [];
  try {
    const source = await openBoard({ projectDir: ticker.project.dir, busy: TICKER_BUSY });
    const methods = ["whole", "chunked"] as const;
    const runs: Record<(typeof methods)[number], { copies: number; overlaps: number; ms: number; nStart: number; nEnd: number; obs: { dir: string | null; obs: CopyObservation }[] }> = {
      whole: { copies: 0, overlaps: 0, ms: 0, nStart: 0, nEnd: 0, obs: [] },
      chunked: { copies: 0, overlaps: 0, ms: 0, nStart: 0, nEnd: 0, obs: [] },
    };
    let counts: TickerCounts;
    let finalLog: string[];
    let finalN: number;
    try {
      await waitForPasses(source, 5);
      for (const method of methods) {
        const run = runs[method];
        const started = performance.now();
        run.nStart = await readTicked(source);
        for (let i = 0; performance.now() - started < secs * 1000 || run.copies < MIN_LIVE_COPIES; i++) {
          const dir = path.join(scratch, `${method}-${i}`);
          const n0 = await readTicked(source);
          copyContentFile(ticker.project.dir, dir, method);
          const nAfter = await readTicked(source);
          if (nAfter !== n0) run.overlaps++;
          const obs = await observe(dir, n0);
          run.copies++;
          // History only grows and n only rises, so a copy consistent with the source as it is now
          // is consistent with its final state too; any other copy stays on disk until it is judged.
          const now = { log: (await source.history()).commits.map((c) => c.hash), n: await readTicked(source) };
          const provisional = classifyCopy(obs, now).outcome;
          if (provisional !== "silently-wrong") cleanup(dir);
          run.obs.push({ dir: provisional === "silently-wrong" ? dir : null, obs });
        }
        run.nEnd = await readTicked(source);
        run.ms = Math.round(performance.now() - started);
      }
      counts = await ticker.stop();
      finalLog = (await source.history()).commits.map((c) => c.hash);
      finalN = await readTicked(source);
    } finally {
      await source.close();
    }

    assert.equal(finalN, counts.acked, `the source's n is every acknowledged pass (${JSON.stringify(counts)})`);
    let verdictWrong = false;
    for (const method of methods) {
      const run = runs[method];
      const tally: Record<CopyOutcome, number> = { refused: 0, consistent: 0, "silently-wrong": 0 };
      let firstRefusal: string | null = null;
      let firstWrong: string | null = null;
      for (const { dir, obs } of run.obs) {
        const { outcome, reason } = classifyCopy(obs, { log: finalLog, n: finalN });
        tally[outcome]++;
        if (outcome === "refused") firstRefusal ??= reason;
        if (outcome === "silently-wrong") {
          firstWrong ??= reason;
          if (dir !== null) kept.push(dir);
          t.diagnostic(`boardcopy S2 kept silently wrong copy ${dir ?? "(deleted)"}: ${reason}`);
        } else if (dir !== null) {
          cleanup(dir);
        }
      }
      t.diagnostic(
        formatCopyLine({ scenario: "S2", method, secs: Math.round(run.ms / 1000), copies: run.copies, overlaps: run.overlaps, tally, firstRefusal, firstWrong }),
      );
      t.diagnostic(`boardcopy S2 ${method}: n ${run.nStart} -> ${run.nEnd} during the copying`);
      assert.ok(run.nEnd > run.nStart, `the ticker acknowledged no write during the ${method} copying`);
      assert.ok(run.overlaps >= 1, `no ${method} copy overlapped a write`);
      if (judgeLiveCopies(tally).verdict !== "refused-or-consistent") verdictWrong = true;
    }
    t.diagnostic(`boardcopy S2 ticker ${JSON.stringify(counts)} final_commits=${finalLog.length} load=${loadAverage()}`);
    assert.ok(counts.gcCollected >= 1, `no GC ran: ${JSON.stringify(counts)}`);
    assert.equal(verdictWrong, false, `a copy taken while a daemon writes opened wrong; kept: ${kept.join(", ")}`);
  } finally {
    ticker.kill();
    await ticker.stop().catch(() => {});
    cleanupProject(ticker.project);
    if (kept.length === 0) cleanup(scratch);
  }
});

// ── S3 ─────────────────────────────────────────────────────────────────────

test("S3: a copy taken under the write lock is always complete", { timeout: 15 * 60_000 }, async (t) => {
  const ticker = await startTicker();
  const scratch = scratchDir("s3");
  try {
    const source = await openBoard({ projectDir: ticker.project.dir, busy: TICKER_BUSY });
    const copies: { head: string; logLength: number; digest: string }[] = [];
    let counts: TickerCounts;
    let finalLog: string[];
    let ms = 0;
    try {
      await waitForPasses(source, 5);
      const started = performance.now();
      for (let i = 0; performance.now() - started < MIN_LOCKED_SECS * 1000 || copies.length < MIN_LOCKED_COPIES; i++) {
        const dir = path.join(scratch, `locked-${i}`);
        const hold = holdContentWriteLock(source.paths.contentFile);
        let n: number;
        let head: string;
        try {
          n = await readTicked(source);
          head = (await source.history({ limit: 1 })).commits[0].hash;
          copyContentFile(ticker.project.dir, dir, "chunked");
        } finally {
          hold.release();
        }
        const copy = await openBoard({ projectDir: dir, mustExist: true, busy: COPY_BUSY });
        try {
          assert.equal(await readTicked(copy), n, `copy ${i}: n`);
          const hashes = (await copy.history()).commits.map((c) => c.hash);
          assert.equal(hashes[0], head, `copy ${i}: head`);
          copies.push({ head, logLength: hashes.length, digest: logDigest(hashes) });
        } finally {
          await copy.close();
        }
        cleanup(dir);
      }
      ms = Math.round(performance.now() - started);
      counts = await ticker.stop();
      finalLog = (await source.history()).commits.map((c) => c.hash);
    } finally {
      await source.close();
    }
    for (const [i, c] of copies.entries()) assert.ok(isHistoryTail(c.head, c.logLength, c.digest, finalLog), `copy ${i}'s history is not a tail of the final one`);
    t.diagnostic(
      `boardcopy scenario=S3 method=chunked-under-lock secs=${Math.round(ms / 1000)} copies=${copies.length} complete=${copies.length} ` +
        `gc_busy=${counts.gcBusy} ticker=${JSON.stringify(counts)} load=${loadAverage()}`,
    );
    assert.equal(counts.writeFailures, 0, JSON.stringify(counts));
    assert.equal(counts.commitFailures, 0, JSON.stringify(counts));
  } finally {
    ticker.kill();
    await ticker.stop().catch(() => {});
    cleanupProject(ticker.project);
    cleanup(scratch);
  }
});

// ── S4 ─────────────────────────────────────────────────────────────────────

test(
  "S4: an idle open board holds no lock on its content file",
  { timeout: 60_000, skip: process.platform !== "linux" ? "reads /proc/locks" : false },
  async (t) => {
    const project = makeProject("boardcopy-s4");
    try {
      const board = await openBoard({ projectDir: project });
      try {
        await board.write((tx) => tx.createCard({ title: "one", stage: "Inbox" }));
        await board.listCards();
        assert.deepEqual(contentLocksHeld(board.paths.contentFile), [], "an idle open board holds a lock");
        const hold = holdContentWriteLock(board.paths.contentFile);
        let held: string[];
        try {
          held = contentLocksHeld(board.paths.contentFile);
        } finally {
          hold.release();
        }
        assert.ok(held.length > 0, "BEGIN IMMEDIATE holds no lock");
        assert.deepEqual(contentLocksHeld(board.paths.contentFile), [], "a released write lock left a lock");
        const ino = (f: string) => fs.statSync(f).ino;
        t.diagnostic(
          `boardcopy S4: idle=[] held=${JSON.stringify(held)} content_ino=${ino(board.paths.contentFile)} ` +
            `sidecar_ino=${ino(path.join(board.paths.dir, ".content.doltlite-lock"))} released=[]`,
        );
      } finally {
        await board.close();
      }
    } finally {
      cleanup(project);
    }
  },
);
