import { isTerminalStage } from "../admission/index.js";
import type { BoardEvent, ReportOutcome } from "../board/index.js";
import type { Preset } from "../preset/index.js";
import type { SubscriptionEvent, SubscriptionEventKind } from "./types.js";

// Which subscription events one stored board event is. Pure: the feed reads the
// card and the report summary and passes them in.

export interface ClassifyContext {
  /** The preset in force when the event is classified. */
  preset: Preset;
  /** The board's project directory. */
  board: string;
  card: SubscriptionEvent["card"];
  /** The summary of the report a `card-reported` names, when there is one. */
  reportSummary?: string | null;
}

type Payload = Record<string, unknown>;

function payloadOf(event: BoardEvent): Payload {
  return typeof event.payload === "object" && event.payload !== null && !Array.isArray(event.payload) ? (event.payload as Payload) : {};
}

function text(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function firstLine(s: string): string {
  return s.split(/\r?\n/)[0];
}

/** The stage of an address: the text before its first `.`. */
function stageOf(address: string): string {
  const dot = address.indexOf(".");
  return dot === -1 ? address : address.slice(0, dot);
}

/** A run's move into `to` leaves the card waiting on a person: not the first stage, not terminal, and nothing runs there. */
function movesIntoWaiting(preset: Preset, to: string): boolean {
  const stage = stageOf(to);
  const index = preset.stages.findIndex((s) => s.name === stage);
  if (index <= 0) return false;
  return preset.stages[index].work.kind === "none" && !isTerminalStage(preset, stage);
}

const OUTCOMES: ReadonlySet<string> = new Set<ReportOutcome>(["success", "rejected", "blocked", "failed"]);

/**
 * The subscription events `event` is, in order: for a `card-stalled`, `stalled`
 * then `needs_human`; otherwise its own kind, then `needs_human` when it raises
 * one; a raise is also an `escalation`, which only an operator is sent. Empty for an event no subscriber can ask for (`card-notified`, the
 * `subscriber-*` kinds, `workspace-*`, `lease-expired`, …). Pure.
 */
export function subscriptionEventsOf(event: BoardEvent, ctx: ClassifyContext): SubscriptionEvent[] {
  const p = payloadOf(event);
  const cardStage = ctx.card?.stage ?? null;
  const out: SubscriptionEvent[] = [];
  const add = (kind: SubscriptionEventKind, address: string | null, reason: string, outcome: ReportOutcome | null = null) => {
    out.push({
      transitEvent: 1,
      id: `${kind}:${event.eventId}`,
      kind,
      board: ctx.board,
      card: event.cardId === null ? null : ctx.card,
      address,
      reason,
      outcome,
      logEntry: { eventId: event.eventId, kind: event.kind, at: event.at },
    });
  };

  switch (event.kind) {
    case "card-stalled":
      add("stalled", text(p.track) ?? cardStage, event.reason ?? text(p.reason) ?? "the card stalled");
      break;
    case "card-awaiting": {
      const confirmedBy = text(p.confirmedBy) ?? "?";
      const timeout = typeof p.confirmationTimeoutSecs === "number" ? ` (times out after ${p.confirmationTimeoutSecs}s)` : "";
      add("waiting", text(p.track) ?? cardStage, `awaiting the "${confirmedBy}" event${timeout}`);
      break;
    }
    case "card-advanced":
    case "card-routed":
    case "card-moved": {
      const to = text(p.to);
      if (to === null) break;
      // A move written by an intervention names the track apart from the stage.
      const track = event.kind === "card-moved" ? text(p.track) : null;
      const address = track === null || to.includes(".") ? to : `${to}.${track}`;
      if (isTerminalStage(ctx.preset, stageOf(to))) {
        add("done", address, `reached "${stageOf(to)}"`);
      } else if ((event.kind === "card-advanced" || event.kind === "card-routed") && movesIntoWaiting(ctx.preset, to)) {
        add("waiting", address, `moved to "${to}", where nothing runs; a person moves it on`);
      }
      break;
    }
    case "card-completed": {
      const stage = text(p.stage) ?? cardStage;
      add("done", stage, `reached "${stage ?? "?"}"`);
      break;
    }
    case "card-reported": {
      const track = text(p.track);
      const outcome = typeof p.outcome === "string" && OUTCOMES.has(p.outcome) ? (p.outcome as ReportOutcome) : null;
      const summary = text(ctx.reportSummary ?? null);
      const tail = summary === null ? "" : `: ${firstLine(summary)}`;
      add("run_finished", track ?? cardStage, `the run at ${track ?? cardStage ?? "?"} ended: ${outcome ?? "unknown"}${tail}`, outcome);
      break;
    }
    case "preset-reloaded":
      add("preset_reloaded", null, `the preset ${text(p.file) ?? "?"} was reloaded`);
      break;
    case "card-capacity-held":
      add("capacity_held", text(p.address), text(p.reason) ?? "held for host capacity");
      break;
  }

  if (event.needsHuman && event.cardId !== null) {
    const reason = event.reason ?? text(p.reason) ?? "the card needs a person";
    add("needs_human", text(p.track) ?? text(p.stage) ?? cardStage, reason);
    add("escalation", text(p.track) ?? text(p.stage) ?? cardStage, reason);
  }
  return out;
}

/** A word a shell reads as one argument: unchanged when it is safe, else in single quotes. */
export function shellWord(s: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The delivery `e` is for the subscriber: an `escalation` event goes only to an operator; null
 * when the subscriber is not one. Every other kind is returned unchanged. Pure.
 */
export function eventForSubscriber(e: SubscriptionEvent, subscriber: { name: string; operator: boolean }): SubscriptionEvent | null {
  if (e.kind !== "escalation") return e;
  return subscriber.operator ? e : null;
}
