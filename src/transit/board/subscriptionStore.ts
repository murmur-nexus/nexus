import type Database from "better-sqlite3";

// The subscriptions part of the lease file (lease migration 6): who is subscribed to the
// board, and each subscriber's queue of deliveries its door has not yet accepted. The
// board service reaches it only through `withLeases`, so busy is retried there. Every
// method is synchronous: one statement, or one `immediate` transaction. `now` is always
// the service's clock, passed in.

/** A subscriber as registered. `K` narrows the event kinds; the board stores them as text. */
export interface Subscriber<K extends string = string> {
  name: string;
  /** `protocol//host`, a loopback capsule address. */
  door: string;
  events: K[];
  registeredAt: number;
  registeredBy: string;
  /** The last board event the subscription pass classified for it; null before any. */
  cursor: string | null;
}

/** A subscriber with its delivery record, as `nexus transit subscribers` shows it. */
export interface SubscriberState<K extends string = string> extends Subscriber<K> {
  delivered: number;
  lastDelivery: { deliveryId: string; taskId: string | null; at: number } | null;
  /** Deliveries queued and not yet accepted. */
  pending: number;
  /** `enqueuedAt` of the oldest pending delivery; null with none. */
  oldestPendingAt: number | null;
  /** When the head of the queue is tried next; null with none pending. */
  nextAttemptAt: number | null;
  /** The current streak of failed attempts; null while none is open. */
  failing: { since: number; attempts: number; lastError: string | null; lastFailedAt: number | null } | null;
  /** Registered with `--operator`: an operator, sent the board's `escalation` events (lease migration 7). */
  operator: boolean;
}

/** One delivery to queue: `deliveryId` is the subscription event's id, `body` its JSON. */
export interface NewDelivery {
  deliveryId: string;
  eventId: string;
  cardId: string | null;
  body: string;
}

/** The head of a subscriber's queue, with the subscriber's door and streak as read in the same statement. */
export interface QueuedDelivery {
  name: string;
  door: string;
  deliveryId: string;
  eventId: string;
  cardId: string | null;
  body: string;
  enqueuedAt: number;
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  /** The subscriber's failed attempts in its current streak. */
  failures: number;
}

/** A streak the subscription pass has still to write to the board's log. */
export type StreakNote =
  | {
      which: "failed";
      name: string;
      door: string;
      since: number;
      attempts: number;
      lastError: string | null;
      /** The head delivery's card and id; null when the queue is empty. */
      cardId: string | null;
      deliveryId: string | null;
    }
  | {
      which: "recovered";
      name: string;
      door: string;
      /** The ended streak's `failing_since`. */
      since: number;
      /** When the delivery that ended it was accepted. */
      at: number;
      attempts: number;
      /** The delivered head's card and id. */
      cardId: string | null;
      deliveryId: string | null;
    };

interface SubscriberRow {
  name: string;
  door: string;
  events: string;
  registered_at: number;
  registered_by: string;
  cursor: string | null;
  delivered: number;
  last_delivery_id: string | null;
  last_task_id: string | null;
  last_delivered_at: number | null;
  failures: number;
  failing_since: number | null;
  last_error: string | null;
  last_failed_at: number | null;
  streak_logged: number;
  recovered_after: number | null;
  recovered_attempts: number | null;
  recovered_card_id: string | null;
  operator: number;
}

interface DeliveryRow {
  name: string;
  delivery_id: string;
  event_id: string;
  card_id: string | null;
  body: string;
  enqueued_at: number;
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
}

function toSubscriber(row: SubscriberRow): Subscriber {
  return {
    name: row.name,
    door: row.door,
    events: JSON.parse(row.events) as string[],
    registeredAt: row.registered_at,
    registeredBy: row.registered_by,
    cursor: row.cursor,
  };
}

export class SubscriptionStore {
  private readonly statements = new Map<string, Database.Statement>();

  constructor(private readonly db: Database.Database) {}

  private stmt(sql: string): Database.Statement {
    let s = this.statements.get(sql);
    if (s === undefined) {
      s = this.db.prepare(sql);
      this.statements.set(sql, s);
    }
    return s;
  }

  private row(name: string): SubscriberRow | null {
    return (this.stmt("SELECT * FROM subscribers WHERE name = ?").get(name) as SubscriberRow | undefined) ?? null;
  }

  /**
   * Registers `name`, or replaces its door and events. A new row's cursor is
   * `registrationEventId`; a replaced row keeps its cursor, counters, streak and
   * pending deliveries, so those go to the new door. `operator` sets or clears
   * the mark.
   */
  subscribe(
    input: { name: string; door: string; events: readonly string[]; actor: string; registrationEventId: string; operator?: boolean },
    now: number,
  ): { subscriber: Subscriber; replaced: boolean } {
    return this.db
      .transaction(() => {
        const before = this.row(input.name);
        const replaced = before !== null;
        const operator = input.operator === true;
        if (replaced) {
          this.stmt(
            `UPDATE subscribers SET door = @door, events = @events, operator = @operator WHERE name = @name`,
          ).run({
            name: input.name,
            door: input.door,
            events: JSON.stringify(input.events),
            operator: operator ? 1 : 0,
          });
        } else {
          this.stmt(
            `INSERT INTO subscribers (name, door, events, registered_at, registered_by, cursor, operator)
             VALUES (@name, @door, @events, @now, @actor, @cursor, @operator)`,
          ).run({
            name: input.name,
            door: input.door,
            events: JSON.stringify(input.events),
            now,
            actor: input.actor,
            cursor: input.registrationEventId,
            operator: operator ? 1 : 0,
          });
        }
        return { subscriber: toSubscriber(this.row(input.name)!), replaced };
      })
      .immediate();
  }

  /** Removes `name` and its pending deliveries. */
  unsubscribe(name: string): { removed: Subscriber | null; dropped: number } {
    return this.db
      .transaction(() => {
        const row = this.row(name);
        if (row === null) return { removed: null, dropped: 0 };
        const { changes } = this.stmt("DELETE FROM deliveries WHERE name = ?").run(name);
        this.stmt("DELETE FROM subscribers WHERE name = ?").run(name);
        return { removed: toSubscriber(row), dropped: changes };
      })
      .immediate();
  }

  /** Every subscriber with its delivery record, by name. */
  listSubscribers(): SubscriberState[] {
    const rows = this.stmt("SELECT * FROM subscribers ORDER BY name").all() as SubscriberRow[];
    return rows.map((row) => {
      const queue = this.stmt(
        `SELECT COUNT(*) AS pending, MIN(enqueued_at) AS oldest,
                (SELECT next_attempt_at FROM deliveries WHERE name = @name ORDER BY rowid LIMIT 1) AS next
           FROM deliveries WHERE name = @name`,
      ).get({ name: row.name }) as { pending: number; oldest: number | null; next: number | null };
      return {
        ...toSubscriber(row),
        delivered: row.delivered,
        lastDelivery:
          row.last_delivery_id === null ? null : { deliveryId: row.last_delivery_id, taskId: row.last_task_id, at: row.last_delivered_at! },
        pending: queue.pending,
        oldestPendingAt: queue.oldest,
        nextAttemptAt: queue.next,
        failing:
          row.failing_since === null
            ? null
            : { since: row.failing_since, attempts: row.failures, lastError: row.last_error, lastFailedAt: row.last_failed_at },
        operator: row.operator === 1,
      };
    });
  }

  /**
   * In one transaction: queues each row not already queued for `name` (by delivery id),
   * due at `now`, and sets its cursor to `cursor`. Does nothing when `name` is gone.
   * Returns how many rows were inserted.
   */
  queueDeliveries(name: string, rows: readonly NewDelivery[], cursor: string | null, now: number): number {
    return this.db
      .transaction(() => {
        if (this.row(name) === null) return 0;
        let inserted = 0;
        const insert = this.stmt(
          // Only a delivery already queued is skipped; any other constraint fails the whole call.
          `INSERT INTO deliveries (name, delivery_id, event_id, card_id, body, enqueued_at, next_attempt_at)
           VALUES (@name, @deliveryId, @eventId, @cardId, @body, @now, @now)
           ON CONFLICT (name, delivery_id) DO NOTHING`,
        );
        for (const r of rows) inserted += insert.run({ name, deliveryId: r.deliveryId, eventId: r.eventId, cardId: r.cardId, body: r.body, now }).changes;
        if (cursor !== null) this.stmt("UPDATE subscribers SET cursor = @cursor WHERE name = @name").run({ name, cursor });
        return inserted;
      })
      .immediate();
  }

  /** The oldest pending delivery of `name`, with its door and streak; null when none or when `name` is gone. */
  nextDelivery(name: string): QueuedDelivery | null {
    const row = this.stmt(
      `SELECT d.*, s.door AS door, s.failures AS failures FROM deliveries d JOIN subscribers s ON s.name = d.name
        WHERE d.name = ? ORDER BY d.rowid LIMIT 1`,
    ).get(name) as (DeliveryRow & { door: string; failures: number }) | undefined;
    if (row === undefined) return null;
    return {
      name: row.name,
      door: row.door,
      deliveryId: row.delivery_id,
      eventId: row.event_id,
      cardId: row.card_id,
      body: row.body,
      enqueuedAt: row.enqueued_at,
      attempts: row.attempts,
      nextAttemptAt: row.next_attempt_at,
      lastError: row.last_error,
      failures: row.failures,
    };
  }

  /**
   * The door accepted the delivery: its row is deleted and the subscriber's counters
   * updated. A streak the pass has logged is kept as a recovery to log; the streak
   * then resets. A vanished row (unsubscribed, or delivered already) is a no-op.
   */
  markDelivered(name: string, deliveryId: string, taskId: string | null, now: number): { delivered: boolean } {
    return this.db
      .transaction(() => {
        const row = this.stmt("SELECT card_id FROM deliveries WHERE name = ? AND delivery_id = ?").get(name, deliveryId) as
          | { card_id: string | null }
          | undefined;
        if (row === undefined) return { delivered: false };
        this.stmt("DELETE FROM deliveries WHERE name = ? AND delivery_id = ?").run(name, deliveryId);
        this.stmt(
          `UPDATE subscribers SET
             delivered = delivered + 1, last_delivery_id = @deliveryId, last_task_id = @taskId, last_delivered_at = @now,
             recovered_after    = CASE WHEN streak_logged = 1 THEN failing_since ELSE recovered_after END,
             recovered_attempts = CASE WHEN streak_logged = 1 THEN failures ELSE recovered_attempts END,
             recovered_card_id  = CASE WHEN streak_logged = 1 THEN @cardId ELSE recovered_card_id END,
             failures = 0, failing_since = NULL, streak_logged = 0
           WHERE name = @name`,
        ).run({ name, deliveryId, taskId, now, cardId: row.card_id });
        return { delivered: true };
      })
      .immediate();
  }

  /** An attempt failed: the row's attempts and error, and the subscriber's streak. Returns the streak's attempts; 0 for a vanished row. */
  markDeliveryFailed(name: string, deliveryId: string, error: string, nextAttemptAt: number, now: number): number {
    return this.db
      .transaction(() => {
        const { changes } = this.stmt(
          `UPDATE deliveries SET attempts = attempts + 1, last_error = @error, next_attempt_at = @nextAttemptAt
            WHERE name = @name AND delivery_id = @deliveryId`,
        ).run({ name, deliveryId, error, nextAttemptAt });
        if (changes === 0) return 0;
        this.stmt(
          `UPDATE subscribers SET failures = failures + 1, last_error = @error, last_failed_at = @now,
                  failing_since = COALESCE(failing_since, @now)
            WHERE name = @name`,
        ).run({ name, error, now });
        return this.row(name)?.failures ?? 0;
      })
      .immediate();
  }

  /** The streaks to log: for each subscriber, its ended streak's recovery first, then an open streak not yet logged. */
  streakNotes(): StreakNote[] {
    const rows = this.stmt(
      "SELECT * FROM subscribers WHERE (failing_since IS NOT NULL AND streak_logged = 0) OR recovered_after IS NOT NULL ORDER BY name",
    ).all() as SubscriberRow[];
    const notes: StreakNote[] = [];
    for (const row of rows) {
      if (row.recovered_after !== null) {
        notes.push({
          which: "recovered",
          name: row.name,
          door: row.door,
          since: row.recovered_after,
          at: row.last_delivered_at ?? row.recovered_after,
          attempts: row.recovered_attempts ?? 0,
          cardId: row.recovered_card_id,
          deliveryId: row.last_delivery_id,
        });
      }
      if (row.failing_since !== null && row.streak_logged === 0) {
        const head = this.stmt("SELECT delivery_id, card_id FROM deliveries WHERE name = ? ORDER BY rowid LIMIT 1").get(row.name) as
          | { delivery_id: string; card_id: string | null }
          | undefined;
        notes.push({
          which: "failed",
          name: row.name,
          door: row.door,
          since: row.failing_since,
          attempts: row.failures,
          lastError: row.last_error,
          cardId: head?.card_id ?? null,
          deliveryId: head?.delivery_id ?? null,
        });
      }
    }
    return notes;
  }

  /**
   * The pass wrote `note` to the board's log. A failed note marks its streak logged;
   * if that streak ended meanwhile, unlogged, its recovery is kept to log instead, so
   * a logged failure is always followed by a recovery. A recovered note is cleared
   * only while it is still the one recorded.
   */
  clearStreakNote(note: StreakNote): void {
    this.db
      .transaction(() => {
        if (note.which === "recovered") {
          this.stmt(
            "UPDATE subscribers SET recovered_after = NULL, recovered_attempts = NULL, recovered_card_id = NULL WHERE name = @name AND recovered_after = @since",
          ).run({ name: note.name, since: note.since });
          return;
        }
        const { changes } = this.stmt("UPDATE subscribers SET streak_logged = 1 WHERE name = @name AND failing_since = @since").run({
          name: note.name,
          since: note.since,
        });
        if (changes > 0) return;
        this.stmt(
          `UPDATE subscribers SET recovered_after = @since, recovered_attempts = @attempts, recovered_card_id = @cardId
            WHERE name = @name AND recovered_after IS NULL AND last_delivered_at IS NOT NULL AND last_delivered_at >= @since`,
        ).run({ name: note.name, since: note.since, attempts: note.attempts, cardId: note.cardId });
      })
      .immediate();
  }
}
