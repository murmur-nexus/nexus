import type { MovedOutMarker } from "./movedOut.js";
import type { Lease, RunToken } from "./types.js";

export type BoardErrorKind = "busy" | "constraint" | "not-found" | "file" | "stale-fence" | "moved-out";
/** `needs-human`: a card set `stalled` in a write that raised no needs_human for it (spec §9). */
export type ConstraintKind =
  | "check"
  | "unique"
  | "primary-key"
  | "foreign-key"
  | "not-null"
  | "datatype"
  | "needs-human"
  | "other";
/** `not-doltlite` is for the content file, `not-sqlite` and `not-wal` for the lease file. */
export type BoardFileReason =
  | "missing"
  | "empty"
  | "not-sqlite"
  | "not-doltlite"
  | "wrong-application"
  | "newer-schema"
  | "not-wal";

export class BoardError extends Error {
  readonly kind: BoardErrorKind;

  constructor(kind: BoardErrorKind, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.kind = kind;
  }
}

/** A write that ran out of busy retries. Nothing it did was committed, so it is safe to retry. */
export class BoardBusyError extends BoardError {
  declare readonly kind: "busy";
  readonly applied = false as const;
  readonly attempts: number;

  constructor(attempts: number, cause: unknown) {
    super(
      "busy",
      `the board database stayed busy for ${attempts} attempt${attempts === 1 ? "" : "s"}; ` +
        "the write was not applied and is safe to retry",
      { cause },
    );
    this.attempts = attempts;
  }
}

export class BoardConstraintError extends BoardError {
  declare readonly kind: "constraint";
  readonly constraint: ConstraintKind;
  readonly sqliteCode: string;

  constructor(constraint: ConstraintKind, sqliteCode: string, message: string, cause: unknown) {
    super("constraint", `board constraint failed (${constraint}): ${message}`, { cause });
    this.constraint = constraint;
    this.sqliteCode = sqliteCode;
  }
}

export class BoardNotFoundError extends BoardError {
  declare readonly kind: "not-found";
  readonly entity: "card" | "commit";
  readonly id: string;

  constructor(entity: "card" | "commit", id: string) {
    super("not-found", `no ${entity} ${id} on this board`);
    this.entity = entity;
    this.id = id;
  }
}

export type StaleFenceReason = "no-lease" | "fence-advanced" | "released" | "not-holder" | "expired";

function staleFenceText(run: RunToken, reason: StaleFenceReason, current: Lease | null): string {
  switch (reason) {
    case "no-lease":
      return "the key has never been claimed";
    case "fence-advanced":
      return `the key was claimed again since (current fence ${current?.fence})`;
    case "released":
      return `the lease was released (current fence ${current?.fence}, no holder)`;
    case "not-holder":
      return `daemon ${current?.daemonId} holds it, not ${run.daemonId} (current fence ${current?.fence})`;
    case "expired":
      return `the lease expired at ${current?.expiresAt} (current fence ${current?.fence})`;
  }
}

/**
 * A fenced write whose run no longer holds its lease. Nothing was written: the
 * run's result is stale and must be dropped, not retried.
 */
export class BoardStaleFenceError extends BoardError {
  declare readonly kind: "stale-fence";
  readonly run: RunToken;
  readonly reason: StaleFenceReason;
  readonly current: Lease | null;

  constructor(run: RunToken, reason: StaleFenceReason, current: Lease | null) {
    super(
      "stale-fence",
      `card ${run.cardId} track "${run.track}": the run with fence ${run.fence} no longer holds its lease ` +
        `(${reason}: ${staleFenceText(run, reason, current)}); its write was not applied — drop this result`,
    );
    this.run = { ...run };
    this.reason = reason;
    this.current = current;
  }
}

/**
 * A write on a copy of a board that `nexus transit board backup --move` moved out
 * (`board/moved-out.json`, `marker`). Nothing was written. The message names the backup.
 */
export class BoardMovedOutError extends BoardError {
  declare readonly kind: "moved-out";
  readonly marker: MovedOutMarker;

  constructor(marker: MovedOutMarker, message: string) {
    super("moved-out", message);
    this.marker = marker;
  }
}

const FILE_REASON_TEXT: Record<BoardFileReason, string> = {
  missing: "does not exist or is not a directory",
  empty: "is empty (0 bytes), so it is not a board file",
  "not-sqlite": 'is not a SQLite file (its first 16 bytes are not "SQLite format 3\\0")',
  "not-doltlite": 'is not a doltlite file (its first 4 bytes are not "CTLD")',
  "wrong-application": "is a database that belongs to something else",
  "newer-schema": "was written by a newer version of this code",
  "not-wal": "could not be put in WAL journal mode",
};

/** A board file refused on open. A refused file is never written. */
export class BoardFileError extends BoardError {
  declare readonly kind: "file";
  readonly path: string;
  readonly reason: BoardFileReason;

  constructor(path: string, reason: BoardFileReason, detail?: string, message?: string) {
    super("file", message ?? `${path} ${FILE_REASON_TEXT[reason]}${detail ? ` (${detail})` : ""}; refusing to open it`);
    this.path = path;
    this.reason = reason;
  }
}
