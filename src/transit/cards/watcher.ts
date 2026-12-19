import fs from "node:fs";
import path from "node:path";

import type { BoardService } from "../board/index.js";
import { type CardFileInput, type FileOutcome, importCardFiles, isCardFileName, readCardFile } from "./importer.js";
import { sha256Hex } from "../../util.js";
import type { DeclaredCardField } from "./presetFields.js";

// Watches a card folder and imports what changes in it (ADR 0014). One way: it
// reads the folder and never writes, renames or deletes anything in it. A file
// is read only once it has been left alone for `settleMs`, and dot-files and
// names not ending in ".toml" are never read, so a file being written in place,
// or written under a temporary name and renamed, is never half-read.

export interface CardWatcherOptions {
  board: BoardService;
  dir: string;
  /** How long a file must be left alone before it is read. Default 500. */
  settleMs?: number;
  /** How long after a folder event a scan runs; more events reset it. Default 100. */
  debounceMs?: number;
  /** The safety rescan's interval; 0 disables it. Default 2000. */
  rescanMs?: number;
  /** How long a file may wait on a dependency before it is reported refused. Default 5000. */
  unresolvedGraceMs?: number;
  /** Compared with file mtimes. Default `Date.now`. */
  now?: () => number;
  eventPath?: (path: string) => string;
  /** Passed to every import: the preset's card fields, read once by the caller. */
  cardFields?: readonly DeclaredCardField[];
  onReport: (report: WatchReport) => void;
  onError?: (err: unknown) => void;
}

export interface WatchReport {
  /** Created, updated and refused; never unchanged. */
  outcomes: FileOutcome[];
  archived: { path: string; cardId: string; number: number }[];
  /** How many files this scan imported that were already up to date on the board. */
  unchanged: number;
}

export interface CardWatcher {
  readonly dir: string;
  /** The first scan's report, whether or not `onReport` was called for it. */
  readonly firstReport: WatchReport;
  /** Runs one scan now (after any scan in flight) and resolves with its report. */
  scan(): Promise<WatchReport>;
  /** Idempotent. Stops watching and waits for a scan in flight; the board stays open. */
  close(): Promise<void>;
}

export const DEFAULT_WATCH_TIMINGS = Object.freeze({ settleMs: 500, debounceMs: 100, rescanMs: 2000, unresolvedGraceMs: 5000 });

/** Wait this long before retrying after a board error when nothing else would trigger a scan. */
const RETRY_AFTER_ERROR_MS = 1000;

interface PathRecord {
  hash: string;
  /** The card this path last applied to, kept through later refusals. */
  cardId: string | null;
  /** Set while the file waits on an unresolved dependency. */
  waitingSince: number | null;
  /** The unresolved wait has been reported. */
  waitReported: boolean;
}

function emptyReport(): WatchReport {
  return { outcomes: [], archived: [], unchanged: 0 };
}

export async function startCardWatcher(opts: CardWatcherOptions): Promise<CardWatcher> {
  const dir = path.resolve(opts.dir);
  const settleMs = opts.settleMs ?? DEFAULT_WATCH_TIMINGS.settleMs;
  const debounceMs = opts.debounceMs ?? DEFAULT_WATCH_TIMINGS.debounceMs;
  const rescanMs = opts.rescanMs ?? DEFAULT_WATCH_TIMINGS.rescanMs;
  const graceMs = opts.unresolvedGraceMs ?? DEFAULT_WATCH_TIMINGS.unresolvedGraceMs;
  const now = opts.now ?? Date.now;
  const onError = (err: unknown) => {
    try {
      opts.onError?.(err);
    } catch {
      // A failing error handler must not stop the watcher.
    }
  };

  const records = new Map<string, PathRecord>();
  let closed = false;
  let debounceTimer: NodeJS.Timeout | null = null;
  let wakeTimer: NodeJS.Timeout | null = null;
  let wakeAt = Infinity;
  let rescanTimer: NodeJS.Timeout | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  let queued: Promise<WatchReport> | null = null;

  const wakeIn = (ms: number) => {
    if (closed) return;
    const at = Date.now() + Math.max(0, ms);
    if (wakeTimer && at >= wakeAt) return;
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeAt = at;
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      wakeAt = Infinity;
      void requestScan();
    }, Math.max(0, ms));
  };

  // Scans run one at a time; requests made while one runs share the next one.
  const requestScan = (): Promise<WatchReport> => {
    if (closed) return Promise.resolve(emptyReport());
    if (queued) return queued;
    const next = chain.then(() => {
      queued = null;
      return closed ? emptyReport() : scanOnce();
    });
    queued = next;
    chain = next.catch(() => undefined);
    return next;
  };

  async function scanOnce(): Promise<WatchReport> {
    const report = emptyReport();
    try {
      await runScan(report);
    } catch (err) {
      onError(err);
    }
    if (report.outcomes.length > 0 || report.archived.length > 0) {
      try {
        opts.onReport(report);
      } catch (err) {
        onError(err);
      }
    }
    return report;
  }

  async function runScan(report: WatchReport): Promise<void> {
    let names: string[];
    try {
      if (!fs.statSync(dir).isDirectory()) throw new Error("not a directory");
      names = fs.readdirSync(dir);
    } catch {
      onError(new Error(`${dir} is missing; no card is archived`));
      return;
    }

    // Candidates: present, whether settled or young.
    const present = new Set<string>();
    const settled: string[] = [];
    const scanAt = now();
    for (const name of names.filter(isCardFileName).sort()) {
      const full = path.join(dir, name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      present.add(full);
      const age = scanAt - stat.mtimeMs;
      if (age < settleMs) wakeIn(settleMs - age + 1);
      else settled.push(full);
    }

    // Read and hash every settled candidate; select the changed and the waiting.
    const inputs: CardFileInput[] = [];
    const readProblems: FileOutcome[] = [];
    const hashes = new Map<string, string>();
    for (const full of settled) {
      const read = await readCardFile(full);
      const hash = "input" in read ? sha256Hex(read.input.bytes) : `${read.problem.reason}:${read.problem.message}`;
      hashes.set(full, hash);
      const record = records.get(full);
      if (record && record.hash === hash && record.waitingSince === null) continue;
      if ("input" in read) inputs.push(read.input);
      else readProblems.push({ kind: "refused", path: full, problem: read.problem });
    }

    let imported: FileOutcome[] = [];
    let importFailed = false;
    if (inputs.length > 0) {
      try {
        imported = (await importCardFiles(opts.board, inputs, { eventPath: opts.eventPath, cardFields: opts.cardFields })).outcomes;
      } catch (err) {
        // Nothing about these files is recorded, so a later scan retries them.
        importFailed = true;
        onError(err);
        wakeIn(rescanMs > 0 ? Math.min(rescanMs, RETRY_AFTER_ERROR_MS) : RETRY_AFTER_ERROR_MS);
      }
    }
    if (!importFailed) {
      for (const outcome of [...readProblems, ...imported]) {
        const hash = hashes.get(outcome.path)!;
        const previous = records.get(outcome.path);
        if (outcome.kind !== "refused") {
          records.set(outcome.path, { hash, cardId: outcome.cardId, waitingSince: null, waitReported: false });
          if (outcome.kind === "unchanged") report.unchanged++;
          else report.outcomes.push(outcome);
          continue;
        }
        const cardId = previous?.cardId ?? null;
        if (outcome.problem.reason === "unresolved-dependency") {
          const sameWait = previous !== undefined && previous.hash === hash && previous.waitingSince !== null;
          const waitingSince = sameWait ? previous.waitingSince! : scanAt;
          let waitReported = sameWait ? previous.waitReported : false;
          if (!waitReported && scanAt - waitingSince >= graceMs) {
            report.outcomes.push(outcome);
            waitReported = true;
          } else if (!waitReported) {
            wakeIn(waitingSince + graceMs - scanAt);
          }
          records.set(outcome.path, { hash, cardId, waitingSince, waitReported });
          continue;
        }
        if (!previous || previous.hash !== hash || previous.waitingSince !== null) report.outcomes.push(outcome);
        records.set(outcome.path, { hash, cardId, waitingSince: null, waitReported: false });
      }
    }

    // Removed files: archive the card a vanished path last applied to, unless a
    // present file applied to the same card.
    const gone = [...records.keys()].filter((p) => !present.has(p));
    if (gone.length === 0) return;
    const stillOwned = new Set<string>();
    for (const [p, record] of records) if (present.has(p) && record.cardId) stillOwned.add(record.cardId);
    const toArchive = gone.flatMap((p) => {
      const cardId = records.get(p)!.cardId;
      return cardId && !stillOwned.has(cardId) ? [{ path: p, cardId }] : [];
    });
    if (toArchive.length > 0) {
      const eventPath = opts.eventPath ?? ((p: string) => p);
      try {
        const archived = await opts.board.write((tx) => {
          const out: WatchReport["archived"] = [];
          const done = new Set<string>();
          for (const { path: p, cardId } of toArchive) {
            const card = tx.getCard(cardId);
            if (!card || card.archivedAt !== null || done.has(cardId)) continue;
            tx.archiveCard(cardId);
            tx.appendEvent({ cardId, kind: "card-archived", payload: { source: "card-file", path: eventPath(p), reason: "file-removed" } });
            done.add(cardId);
            out.push({ path: p, cardId, number: card.number });
          }
          return out;
        });
        report.archived.push(...archived);
      } catch (err) {
        onError(err);
        wakeIn(rescanMs > 0 ? Math.min(rescanMs, RETRY_AFTER_ERROR_MS) : RETRY_AFTER_ERROR_MS);
        return;
      }
    }
    for (const p of gone) records.delete(p);
  }

  fs.mkdirSync(dir, { recursive: true });
  const fsWatcher = fs.watch(dir, () => {
    if (closed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void requestScan();
    }, debounceMs);
  });
  fsWatcher.on("error", onError);
  if (rescanMs > 0) rescanTimer = setInterval(() => void requestScan(), rescanMs);

  let firstReport: WatchReport;
  try {
    firstReport = await requestScan();
  } catch (err) {
    fsWatcher.close();
    throw err;
  }

  let closing: Promise<void> | null = null;
  return {
    dir,
    firstReport,
    scan: requestScan,
    close() {
      if (!closing) {
        closed = true;
        fsWatcher.close();
        if (debounceTimer) clearTimeout(debounceTimer);
        if (wakeTimer) clearTimeout(wakeTimer);
        if (rescanTimer) clearInterval(rescanTimer);
        debounceTimer = wakeTimer = rescanTimer = null;
        closing = chain.then(() => undefined);
      }
      return closing;
    },
  };
}
