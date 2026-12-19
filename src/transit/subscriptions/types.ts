import type { ReportOutcome, Subscriber as BoardSubscriber, SubscriberState as BoardSubscriberState } from "../board/index.js";

// What an operator capsule subscribes to, and what each delivery carries. A
// registration is board state, kept in the lease file (lease migration 6), never
// in the preset.

/**
 * The board events a subscriber can ask for, in the order `--events` lists them. `escalation` is
 * delivered only to operators (`subscribe --operator`): one for each raise of a needs-a-person item.
 */
export const SUBSCRIPTION_EVENT_KINDS = [
  "needs_human",
  "waiting",
  "stalled",
  "run_finished",
  "done",
  "preset_reloaded",
  "capacity_held",
  "escalation",
] as const;

export type SubscriptionEventKind = (typeof SUBSCRIPTION_EVENT_KINDS)[number];

/** The kinds a subscriber that is not an operator gets without `--events`: every kind but `escalation`. */
export const DEFAULT_SUBSCRIPTION_KINDS: readonly SubscriptionEventKind[] = SUBSCRIPTION_EVENT_KINDS.filter((k) => k !== "escalation");

/** The card a subscription event is about, as read when it was queued. */
export interface SubscriptionCard {
  cardId: string;
  /** Null when the card is gone and left no tombstone. */
  number: number | null;
  /** Null for a deleted card. */
  title: string | null;
  /** The card's stage when the event was queued; null for a deleted card. */
  stage: string | null;
}

/**
 * One delivery's payload, sent to the door as JSON in the task text
 * (`formatDeliveryTask`). Field names are a contract with operator capsules.
 */
export interface SubscriptionEvent {
  transitEvent: 1;
  /** `<kind>:<logEntry.eventId>`: stable, so a redelivery has the same id. */
  id: string;
  kind: SubscriptionEventKind;
  /** The board's project directory. */
  board: string;
  card: SubscriptionCard | null;
  address: string | null;
  /** A reason a person can read. */
  reason: string;
  /** The run's outcome, on `run_finished` only; else null. */
  outcome: ReportOutcome | null;
  /** The stored board event this one was classified from. */
  logEntry: { eventId: string; kind: string; at: number };
}

export type Subscriber = BoardSubscriber<SubscriptionEventKind>;
export type SubscriberState = BoardSubscriberState<SubscriptionEventKind>;
