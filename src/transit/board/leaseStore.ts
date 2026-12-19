import type Database from "better-sqlite3";

import { isBusyError, toBoardError } from "./busy.js";
import type { WriteGuard } from "./contentStore.js";
import { BoardStaleFenceError, type StaleFenceReason } from "./errors.js";
import type { RunId } from "./leaseInput.js";
import { describeSqliteFile } from "./sqliteFile.js";
import { SubscriptionStore } from "./subscriptionStore.js";
import type { ClaimRequest, ClaimResult, ExpiredLease, Lease, RunToken, SchemaFileReport } from "./types.js";

/** A lease the lease file released on expiry, before the content side decides what it means. */
type LapsedLease = Omit<ExpiredLease, "effect" | "status">;

// The lease file (D1): one permanent row per (card, track), never deleted, so
// its fence only rises (D5). A lease is live while it has a holder and has not
// expired: `daemon_id IS NOT NULL AND expires_at >= now`, the exact negation of
// the claim guard. Every write here is one statement guarded in its WHERE
// clause: the claim on the guard, the stage's concurrency and the project
// capsule ceiling, heartbeat, release and recordRun on key, daemon and fence.
// `now` is always the service's clock (D6), bound as a parameter.

interface LeaseRow {
  card_id: string;
  track: string;
  daemon_id: string | null;
  fence: number;
  acquired_at: number | null;
  expires_at: number | null;
  session_id: string | null;
  formation_id: string | null;
  capsules: number;
  script_id: string | null;
  seized: number;
  memory_expected_bytes: number | null;
  cores_expected_milli: number | null;
  memory_current_bytes: number | null;
}

const LEASE_COLUMNS =
  "card_id, track, daemon_id, fence, acquired_at, expires_at, session_id, formation_id, capsules, script_id, seized, " +
  "memory_expected_bytes, cores_expected_milli, memory_current_bytes";

function toLease(row: LeaseRow): Lease {
  return {
    cardId: row.card_id,
    track: row.track,
    daemonId: row.daemon_id,
    fence: row.fence,
    acquiredAt: row.acquired_at,
    expiresAt: row.expires_at,
    sessionId: row.session_id,
    formationId: row.formation_id,
    scriptId: row.script_id,
    capsules: row.capsules,
    seized: row.seized === 1,
    memoryExpectedBytes: row.memory_expected_bytes,
    coresExpectedMilli: row.cores_expected_milli,
    memoryCurrentBytes: row.memory_current_bytes,
  };
}

/** The liveness rule in code; agrees with `LeaseStore.liveLeases` row for row. */
export function isLeaseLive(lease: Lease, now: number): boolean {
  return lease.daemonId !== null && lease.expiresAt !== null && lease.expiresAt >= now;
}

/** @internal The claim predicate (spec §6.2). The race test's control replaces it with `1`. */
export const CLAIM_GUARD = "(daemon_id IS NULL OR expires_at < @now)";

/**
 * @internal The claim: the only thing that decides who wins. The stage's
 * `concurrency` is counted in the same statement over the distinct other cards
 * holding a live lease on the stage or one of its tracks, and the project
 * ceiling over every live lease on the board except the key's own row, so both
 * hold across every daemon (ADR 0016). `@stage` is the track's stage: the text
 * before its first `.`. `substr`, not LIKE, so `%` and `_` in a stage name
 * match only themselves.
 */
export const CLAIM_SQL = `
UPDATE leases
   SET daemon_id = @daemonId, fence = fence + 1,
       acquired_at = @now, expires_at = @now + @ttlMs,
       session_id = NULL, formation_id = NULL, script_id = NULL, capsules = @capsules, seized = 0,
       memory_expected_bytes = @memoryExpected, cores_expected_milli = @coresExpectedMilli, memory_current_bytes = NULL
 WHERE card_id = @cardId AND track = @track
   AND ${CLAIM_GUARD}
   AND (@stageConcurrency IS NULL OR
        (SELECT COUNT(DISTINCT card_id) FROM leases
          WHERE daemon_id IS NOT NULL AND expires_at >= @now AND card_id <> @cardId
            AND (track = @stage OR substr(track, 1, length(@stage) + 1) = @stage || '.')) < @stageConcurrency)
   AND (@projectMax IS NULL OR
        (SELECT COALESCE(SUM(capsules), 0) FROM leases
          WHERE daemon_id IS NOT NULL AND expires_at >= @now
            AND NOT (card_id = @cardId AND track = @track)) + @capsules <= @projectMax)
RETURNING fence, acquired_at, expires_at
`;

/**
 * @internal Capsules reserved by the live leases in a lease file, all of them
 * (`@daemonId` NULL) or one daemon's. The machine count runs it on every
 * registered lease file, so it shares this liveness rule.
 */
export const CAPSULES_IN_USE_SQL = `
SELECT COALESCE(SUM(capsules), 0) AS total FROM leases
 WHERE daemon_id IS NOT NULL AND expires_at >= @now AND (@daemonId IS NULL OR daemon_id = @daemonId)
`;

/**
 * @internal Every live lease in a lease file whose run carries an expected
 * demand (ADR 0018), with the same liveness rule as CAPSULES_IN_USE_SQL. The
 * machine's memory and CPU rules read it on every registered lease file.
 */
export const RUNNING_DEMAND_SQL = `
SELECT card_id, track, acquired_at, memory_expected_bytes, cores_expected_milli, memory_current_bytes FROM leases
 WHERE daemon_id IS NOT NULL AND expires_at >= @now AND (@daemonId IS NULL OR daemon_id = @daemonId)
   AND memory_expected_bytes IS NOT NULL
 ORDER BY acquired_at, card_id, track
`;

/** A RUNNING_DEMAND_SQL row. */
export interface RunningDemandRow {
  card_id: string;
  track: string;
  acquired_at: number;
  memory_expected_bytes: number;
  cores_expected_milli: number | null;
  memory_current_bytes: number | null;
}

/** Distinct other cards running on `@stage`; the same count the claim makes. */
const STAGE_RUNNING_SQL = `
SELECT COUNT(DISTINCT card_id) AS running FROM leases
 WHERE daemon_id IS NOT NULL AND expires_at >= @now AND card_id <> @cardId
   AND (track = @stage OR substr(track, 1, length(@stage) + 1) = @stage || '.')
`;

/** The stage of a lease track: `Stage` or `Stage.track`. Stage names never contain `.`. */
function stageOfTrack(track: string): string {
  const dot = track.indexOf(".");
  return dot === -1 ? track : track.slice(0, dot);
}

const KEY_HOLDER_GUARD = "card_id = @cardId AND track = @track AND daemon_id = @daemonId AND fence = @fence";

/**
 * @internal The losers' contract (spec §6.2): SQLITE_BUSY and its extended codes
 * mean "not claimed, retry". Anything else is rethrown, mapped by `toBoardError`.
 */
export function claimOutcomeForError(err: unknown): { claimed: false; reason: "busy"; retry: true } {
  if (isBusyError(err)) return { claimed: false, reason: "busy", retry: true };
  throw toBoardError(err);
}

/** Why `current` does not prove `run` is the live holder at `now`, or null when it does. */
function staleReason(run: RunToken, current: Lease | null, now: number): StaleFenceReason | null {
  if (current === null) return "no-lease";
  // A fence below the token's cannot happen (fences only rise); it is reported as advanced.
  if (current.fence !== run.fence) return "fence-advanced";
  if (current.daemonId === null) return "released";
  if (current.daemonId !== run.daemonId) return "not-holder";
  if (current.expiresAt === null || current.expiresAt < now) return "expired";
  return null;
}

function keyParams(run: RunToken): { cardId: string; track: string; daemonId: string; fence: number } {
  return { cardId: run.cardId, track: run.track, daemonId: run.daemonId, fence: run.fence };
}

/** Reads and writes the lease file. Owns `db` and closes it. */
export class LeaseStore {
  private closed = false;
  private readonly claimSql: string;
  private readonly statements = new Map<string, Database.Statement>();

  constructor(
    private readonly db: Database.Database,
    private readonly file: string,
    internals: { claimSql?: string } = {},
  ) {
    this.claimSql = internals.claimSql ?? CLAIM_SQL;
  }

  private assertOpen(): void {
    if (this.closed) throw new TypeError("this board lease store is closed");
  }

  private subscriptionStore: SubscriptionStore | null = null;

  /** The subscribers and their delivery queues, on this file's connection (lease migration 6). */
  get subscriptions(): SubscriptionStore {
    this.assertOpen();
    this.subscriptionStore ??= new SubscriptionStore(this.db);
    return this.subscriptionStore;
  }

  private stmt(sql: string): Database.Statement {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private readRow(cardId: string, track: string): Lease | null {
    const row = this.stmt(`SELECT ${LEASE_COLUMNS} FROM leases WHERE card_id = ? AND track = ?`).get(cardId, track) as
      | LeaseRow
      | undefined;
    return row ? toLease(row) : null;
  }

  getLease(cardId: string, track: string): Lease | null {
    this.assertOpen();
    return this.readRow(cardId, track);
  }

  listLeases(filter: { cardId?: string } = {}): Lease[] {
    this.assertOpen();
    const rows = this.stmt(`SELECT ${LEASE_COLUMNS} FROM leases WHERE (@cardId IS NULL OR card_id = @cardId) ORDER BY card_id, track`).all({
      cardId: filter.cardId ?? null,
    }) as LeaseRow[];
    return rows.map(toLease);
  }

  liveLeases(now: number): Lease[] {
    this.assertOpen();
    const rows = this.stmt(
      `SELECT ${LEASE_COLUMNS} FROM leases WHERE daemon_id IS NOT NULL AND expires_at >= ? ORDER BY card_id, track`,
    ).all(now) as LeaseRow[];
    return rows.map(toLease);
  }

  /**
   * One attempt at the claim, in one `BEGIN IMMEDIATE` transaction: create the
   * key's permanent row if it is new, then the conditional UPDATE. No read
   * decides the outcome; after a loss, a read in the same transaction only names
   * the reason. A busy file is a result (`busy`, retry), never an exception.
   */
  claim(req: ClaimRequest, now: number): ClaimResult {
    this.assertOpen();
    const params = {
      cardId: req.cardId,
      track: req.track,
      daemonId: req.daemonId,
      now,
      ttlMs: req.ttlMs,
      capsules: req.capsules,
      projectMax: req.projectMaxCapsules ?? null,
      stage: stageOfTrack(req.track),
      stageConcurrency: req.stageConcurrency ?? null,
      memoryExpected: req.demand == null ? null : Math.max(0, Math.round(req.demand.memoryBytes)),
      coresExpectedMilli: req.demand == null ? null : Math.max(0, Math.round(req.demand.cores * 1000)),
    };
    try {
      return this.db
        .transaction((): ClaimResult => {
          this.stmt("INSERT INTO leases (card_id, track) VALUES (@cardId, @track) ON CONFLICT DO NOTHING").run({
            cardId: req.cardId,
            track: req.track,
          });
          const won = this.stmt(this.claimSql).get(params) as
            | { fence: number; acquired_at: number; expires_at: number }
            | undefined;
          if (won) {
            return {
              claimed: true,
              run: { cardId: req.cardId, track: req.track, daemonId: req.daemonId, fence: won.fence },
              acquiredAt: won.acquired_at,
              expiresAt: won.expires_at,
            };
          }
          const current = this.readRow(req.cardId, req.track);
          if (current !== null && isLeaseLive(current, now)) return { claimed: false, reason: "held", retry: false };
          if (params.stageConcurrency !== null) {
            const { running } = this.stmt(STAGE_RUNNING_SQL).get(params) as { running: number };
            if (running >= params.stageConcurrency) return { claimed: false, reason: "stage-concurrency", retry: false };
          }
          return { claimed: false, reason: "project-capacity", retry: false };
        })
        .immediate();
    } catch (err) {
      return claimOutcomeForError(err);
    }
  }

  /** Extends the lease while `run` still holds it; `held: false` once it has lost it. */
  heartbeat(run: RunToken, ttlMs: number, now: number): { held: true; expiresAt: number } | { held: false } {
    this.assertOpen();
    const { changes } = this.stmt(`UPDATE leases SET expires_at = @now + @ttlMs WHERE ${KEY_HOLDER_GUARD}`).run({
      ...keyParams(run),
      now,
      ttlMs,
    });
    return changes === 1 ? { held: true, expiresAt: now + ttlMs } : { held: false };
  }

  /**
   * Gives the key up. The row stays, and with it the fence (D5); `acquired_at`,
   * the run id and `capsules` stay as the record of the last run, and count for
   * nothing once `daemon_id` is NULL.
   */
  release(run: RunToken): { released: boolean } {
    this.assertOpen();
    const { changes } = this.stmt(`UPDATE leases SET daemon_id = NULL, expires_at = NULL WHERE ${KEY_HOLDER_GUARD}`).run(
      keyParams(run),
    );
    return { released: changes === 1 };
  }

  /** Writes the memory.current the run's sampler read onto its lease, while `run` holds it live. */
  noteRunUsage(run: RunToken, usage: { memoryCurrentBytes: number }, now: number): { held: boolean } {
    this.assertOpen();
    const { changes } = this.stmt(
      `UPDATE leases SET memory_current_bytes = @memoryCurrent WHERE ${KEY_HOLDER_GUARD} AND expires_at >= @now`,
    ).run({ ...keyParams(run), now, memoryCurrent: Math.max(0, Math.round(usage.memoryCurrentBytes)) });
    return { held: changes === 1 };
  }

  /** Writes the run's id onto the lease while `run` holds it live. */
  recordRun(run: RunToken, id: RunId, now: number): { recorded: boolean } {
    this.assertOpen();
    const { changes } = this.stmt(
      `UPDATE leases SET session_id = @sessionId, formation_id = @formationId, script_id = @scriptId
        WHERE ${KEY_HOLDER_GUARD} AND expires_at >= @now`,
    ).run({ ...keyParams(run), now, sessionId: id.sessionId ?? null, formationId: id.formationId ?? null, scriptId: id.scriptId ?? null });
    return { recorded: changes === 1 };
  }

  /**
   * A person's lease (fcbde9e4 D-4): in one transaction the key becomes
   * `daemonId`'s whoever holds it, live or not. The fence advances by one, so
   * every token issued before is stale at once; `session_id` and
   * `formation_id` are kept, so the row still names the last run. A key never
   * claimed gets its permanent row, at fence 1. `seized` is set, and stays set
   * after release until the next claim, so expiry can tell a person's lease
   * from a run's.
   */
  seize(
    req: { cardId: string; track: string; daemonId: string; ttlMs: number },
    now: number,
  ): { run: RunToken; previous: Lease | null; expiresAt: number } {
    this.assertOpen();
    return this.db
      .transaction(() => {
        const previous = this.readRow(req.cardId, req.track);
        this.stmt("INSERT INTO leases (card_id, track) VALUES (@cardId, @track) ON CONFLICT DO NOTHING").run({
          cardId: req.cardId,
          track: req.track,
        });
        const row = this.stmt(
          `UPDATE leases SET daemon_id = @daemonId, fence = fence + 1, acquired_at = @now, expires_at = @now + @ttlMs, capsules = 0, seized = 1,
                  memory_expected_bytes = NULL, cores_expected_milli = NULL, memory_current_bytes = NULL
            WHERE card_id = @cardId AND track = @track
            RETURNING fence, expires_at`,
        ).get({ cardId: req.cardId, track: req.track, daemonId: req.daemonId, now, ttlMs: req.ttlMs }) as {
          fence: number;
          expires_at: number;
        };
        return {
          run: { cardId: req.cardId, track: req.track, daemonId: req.daemonId, fence: row.fence },
          previous,
          expiresAt: row.expires_at,
        };
      })
      .immediate();
  }

  /**
   * Releases every lease past `expires_at`, in one transaction, and returns what
   * it released as it was before. The content side (`eventId`, `effect`,
   * `status`) is the service's.
   */
  expire(now: number): LapsedLease[] {
    this.assertOpen();
    return this.db
      .transaction((): LapsedLease[] => {
        const rows = this.stmt(
          `SELECT card_id, track, fence, daemon_id, session_id, formation_id, script_id, expires_at, seized FROM leases
            WHERE daemon_id IS NOT NULL AND expires_at < @now ORDER BY card_id, track`,
        ).all({ now }) as Pick<LeaseRow, "card_id" | "track" | "fence" | "daemon_id" | "session_id" | "formation_id" | "script_id" | "expires_at" | "seized">[];
        this.stmt("UPDATE leases SET daemon_id = NULL, expires_at = NULL WHERE daemon_id IS NOT NULL AND expires_at < @now").run({
          now,
        });
        return rows.map((row) => ({
          cardId: row.card_id,
          track: row.track,
          fence: row.fence,
          daemonId: row.daemon_id as string,
          sessionId: row.session_id,
          formationId: row.formation_id,
          scriptId: row.script_id,
          expiresAt: row.expires_at as number,
          seized: row.seized === 1,
          eventId: null,
        }));
      })
      .immediate();
  }

  /**
   * A content-write guard that holds this file's write lock from before the
   * content transaction begins until after it ends, so no claim can advance the
   * fence in between. `enter` throws BoardStaleFenceError, holding nothing, when
   * `run` is not the key's live holder at `now`. The lease transaction never
   * writes; `exit` rolls it back.
   */
  fenceGuard(run: RunToken): WriteGuard {
    return {
      enter: (now) => {
        this.assertOpen();
        this.db.exec("BEGIN IMMEDIATE");
        try {
          const current = this.readRow(run.cardId, run.track);
          const reason = staleReason(run, current, now);
          if (reason !== null) throw new BoardStaleFenceError(run, reason, current);
        } catch (err) {
          if (this.db.inTransaction) this.db.exec("ROLLBACK");
          throw err;
        }
      },
      exit: () => {
        if (this.db.open && this.db.inTransaction) this.db.exec("ROLLBACK");
      },
    };
  }

  describeSchema(): SchemaFileReport {
    this.assertOpen();
    return describeSqliteFile(this.db, "leases", this.file);
  }

  /** Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
