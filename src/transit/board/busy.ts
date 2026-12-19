import { setTimeout as sleep } from "node:timers/promises";

import Database from "better-sqlite3";

import { doltliteConstraint, isDoltliteBusy } from "./doltlite.js";
import { BoardBusyError, BoardConstraintError, type ConstraintKind } from "./errors.js";

// SQLite's "busy" means "not done, retry"; it never means a write was lost
// (D4, spec §8 defect 3). Every board operation runs through `withBusyRetry`, so
// busy is either retried until it succeeds or surfaced as BoardBusyError with
// `applied: false` — never as success, never dropped.

export interface BusyPolicy {
  /** Passed as better-sqlite3's `timeout` and doltlite's `busy_timeout`: how long the busy handler waits inside one attempt. */
  busyTimeoutMs: number;
  /** Total budget across attempts. */
  retryForMs: number;
  /** Sleep between attempts: doubling from `base` up to `max`, with jitter. */
  backoffMs: { base: number; max: number };
  /** Optional hard cap on attempts. */
  maxAttempts?: number;
}

export const DEFAULT_BUSY_POLICY: Readonly<BusyPolicy> = Object.freeze({
  busyTimeoutMs: 1000,
  retryForMs: 30_000,
  backoffMs: Object.freeze({ base: 25, max: 500 }),
});

export function resolveBusyPolicy(overrides: Partial<BusyPolicy> = {}): BusyPolicy {
  const policy: BusyPolicy = {
    busyTimeoutMs: overrides.busyTimeoutMs ?? DEFAULT_BUSY_POLICY.busyTimeoutMs,
    retryForMs: overrides.retryForMs ?? DEFAULT_BUSY_POLICY.retryForMs,
    backoffMs: { ...DEFAULT_BUSY_POLICY.backoffMs, ...overrides.backoffMs },
  };
  if (overrides.maxAttempts !== undefined) policy.maxAttempts = overrides.maxAttempts;
  for (const [name, value] of [
    ["busyTimeoutMs", policy.busyTimeoutMs],
    ["retryForMs", policy.retryForMs],
    ["backoffMs.base", policy.backoffMs.base],
    ["backoffMs.max", policy.backoffMs.max],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError(`busy.${name} must be a non-negative integer, got ${value}`);
    }
  }
  if (policy.maxAttempts !== undefined && (!Number.isSafeInteger(policy.maxAttempts) || policy.maxAttempts < 1)) {
    throw new TypeError(`busy.maxAttempts must be a positive integer, got ${policy.maxAttempts}`);
  }
  return policy;
}

/**
 * True for better-sqlite3's SQLITE_BUSY and its extended codes (SQLITE_BUSY_SNAPSHOT,
 * SQLITE_BUSY_RECOVERY, …), and for doltlite's busy messages, which carry no code.
 */
export function isBusyError(err: unknown): boolean {
  return (err instanceof Database.SqliteError && err.code.startsWith("SQLITE_BUSY")) || isDoltliteBusy(err);
}

/**
 * Runs `run`, re-running it after an async sleep while it fails busy and the
 * budget remains. Out of budget, rejects with BoardBusyError. Any other error is
 * mapped by `toBoardError` and rethrown at once, so a constraint error is never
 * retried.
 */
export async function withBusyRetry<T>(
  run: () => T,
  policy: BusyPolicy,
  onRetry?: (attempt: number, err: unknown) => void,
): Promise<T> {
  const started = performance.now();
  for (let attempt = 1; ; attempt++) {
    try {
      return run();
    } catch (err) {
      if (!isBusyError(err)) throw toBoardError(err);
      if (policy.maxAttempts !== undefined && attempt >= policy.maxAttempts) throw new BoardBusyError(attempt, err);
      const step = Math.min(policy.backoffMs.max, policy.backoffMs.base * 2 ** (attempt - 1));
      const delay = Math.round(step / 2 + Math.random() * (step / 2));
      if (performance.now() - started + delay > policy.retryForMs) throw new BoardBusyError(attempt, err);
      onRetry?.(attempt, err);
      await sleep(delay);
    }
  }
}

const CONSTRAINT_CODES: Record<string, ConstraintKind> = {
  SQLITE_CONSTRAINT_CHECK: "check",
  SQLITE_CONSTRAINT_UNIQUE: "unique",
  SQLITE_CONSTRAINT_PRIMARYKEY: "primary-key",
  SQLITE_CONSTRAINT_FOREIGNKEY: "foreign-key",
  SQLITE_CONSTRAINT_NOTNULL: "not-null",
  SQLITE_CONSTRAINT_DATATYPE: "datatype",
};

/**
 * Maps a binding constraint failure to `BoardConstraintError`: better-sqlite3's
 * by its code, doltlite's by its message. `primaryKeyOf` lets a doltlite UNIQUE
 * failure on a table's primary key read as `primary-key`; without it, it reads
 * as `unique`. Busy errors are `withBusyRetry`'s to handle; anything else is
 * returned unchanged.
 */
export function toBoardError(err: unknown, primaryKeyOf: (table: string) => readonly string[] | null = () => null): unknown {
  if (err instanceof Database.SqliteError && err.code.startsWith("SQLITE_CONSTRAINT")) {
    return new BoardConstraintError(CONSTRAINT_CODES[err.code] ?? "other", err.code, err.message, err);
  }
  return doltliteConstraint(err, primaryKeyOf) ?? err;
}
