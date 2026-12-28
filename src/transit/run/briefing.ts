import type { BoardEvent, CardField, CardStatus, Deliverable, StageNote } from "../board/index.js";
import { NO_COMMIT_IDENTITY_TEXT } from "../commitIdentity.js";

// The briefing a run receives as its one task (spec §7B.1): the stage's
// template with each placeholder replaced. There is no fallback prompt (§7B.3).

/** The loader's own placeholder pattern (src/transit/preset/templates.ts). */
const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;

export interface BriefingDependency {
  number: number;
  title: string;
  stage: string;
  status: CardStatus;
}

export interface BriefingInput {
  /** The template's text. */
  template: string;
  /** The stage the run is for. */
  stage: string;
  card: { number: number; title: string; epic: string | null };
  fields: readonly CardField[];
  dependencies: readonly BriefingDependency[];
  deliverables: readonly Deliverable[];
  /** Every stage note of the card; only those for `stage` are rendered. */
  notes: readonly StageNote[];
  stageIntent: string | null;
  /** The workspace path, or null for a stage that runs without one. */
  workspace: string | null;
  /** Follows the workspace path: the unmerged work the card builds on. */
  baseText?: string;
  /** The preset's declared deliverable kinds. When given, `{{deliverables.<kind>}}` must name one. */
  deliverableKinds?: readonly string[];
  /** The card's log notes (`log-entry` events), oldest first; absent means none. */
  logNotes?: readonly BriefingLogNote[];
  /** What `{{commit_identity}}` renders (`renderCommitIdentity`); absent renders `NO_COMMIT_IDENTITY_TEXT`. */
  commitIdentityText?: string;
}

/** One `nexus transit log add` note on the card, as `{{notes}}` renders it. */
export interface BriefingLogNote {
  /** When the note was written, in ms. */
  at: number;
  /** The writing command's actor; null when none was recorded. */
  actor: string | null;
  what: string;
}

/** How many of a card's log notes `{{notes}}` shows: the latest ones. */
export const BRIEFING_LOG_NOTES_SHOWN = 20;

const LOG_NOTES_LABEL = "Log notes on this card (nexus transit log add), newest last:";

/**
 * The card's log notes from its board events, in the order given. Keeps only
 * `log-entry` events whose payload `what` is a non-blank string.
 */
export function briefingLogNotes(events: readonly BoardEvent[]): BriefingLogNote[] {
  const notes: BriefingLogNote[] = [];
  for (const event of events) {
    if (event.kind !== "log-entry") continue;
    const payload = event.payload;
    if (typeof payload !== "object" || payload === null) continue;
    const what = (payload as { what?: unknown }).what;
    if (typeof what !== "string" || what.trim() === "") continue;
    notes.push({ at: event.at, actor: event.actor, what });
  }
  return notes;
}

/** A briefing that cannot be composed. The run is never launched. */
export class BriefingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BriefingError";
  }
}

function renderCard(input: BriefingInput): string {
  const lines = [`Card ${input.card.number}: ${input.card.title}`];
  if (input.card.epic !== null && input.card.epic !== "") lines.push(`Epic: ${input.card.epic}`);
  for (const field of input.fields) lines.push(`${field.name}: ${field.value ?? ""}`);
  if (input.dependencies.length === 0) {
    lines.push("Depends on: nothing");
  } else {
    lines.push("Depends on:");
    for (const dep of input.dependencies) lines.push(`- card ${dep.number} "${dep.title}" (${dep.stage}, ${dep.status})`);
  }
  return lines.join("\n");
}

/** Kind `brief` first, then oldest first. */
function renderDeliverables(deliverables: readonly Deliverable[]): string {
  if (deliverables.length === 0) return "none yet";
  const ordered = deliverables
    .map((d, i) => ({ d, i }))
    .sort((a, b) => Number(b.d.kind === "brief") - Number(a.d.kind === "brief") || a.d.at - b.d.at || a.i - b.i)
    .map(({ d }) => d);
  return ordered.map((d) => `- ${d.name} (${d.kind}, from ${d.producedBy}): ${d.uri}`).join("\n");
}

/** The same second-precision UTC stamp as src/transit/intervene/eventLine.ts `utcSecond`. */
function utcSecond(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ") + " UTC";
}

function renderLogNote(note: BriefingLogNote): string {
  const actor = note.actor === null ? "actor not recorded" : note.actor.replace(/[\r\n]+/g, " ");
  const what = note.what.replace(/\r\n|\r|\n/g, "\n  ");
  return `- ${utcSecond(note.at)}, ${actor}: ${what}`;
}

/** Stage notes for `stage`, then the card's latest log notes in their own block. */
function renderNotes(stage: string, notes: readonly StageNote[], logNotes: readonly BriefingLogNote[], cardNumber: number): string {
  const mine = notes.filter((note) => note.stage === stage);
  const stageText = mine.length === 0 ? "none" : mine.map((note) => `- from ${note.originStage}: ${note.body}`).join("\n");
  if (logNotes.length === 0) return stageText;
  const leftOut = Math.max(0, logNotes.length - BRIEFING_LOG_NOTES_SHOWN);
  const lines = [LOG_NOTES_LABEL];
  if (leftOut > 0) {
    const noun = leftOut === 1 ? "log note" : "log notes";
    lines.push(`(${leftOut} older ${noun} left out; nexus transit log --card ${cardNumber} lists every one)`);
  }
  for (const note of logNotes.slice(leftOut)) lines.push(renderLogNote(note));
  return `${stageText}\n\n${lines.join("\n")}`;
}

/**
 * Replaces each placeholder of `input.template` in one pass: text a value
 * inserts is never expanded again. Throws BriefingError for an empty template,
 * an unknown placeholder, or an empty result.
 */
export function composeBriefing(input: BriefingInput): string {
  if (input.template.trim() === "") {
    throw new BriefingError(`stage "${input.stage}" has no briefing template; there is no fallback prompt`);
  }
  // A return superseded these: they stay on the board as history, never in a briefing.
  const current = input.deliverables.filter((d) => d.supersededAt === null);
  const value = (name: string): string => {
    switch (name) {
      case "card":
        return renderCard(input);
      case "deliverables":
        return renderDeliverables(current);
      case "stage_intent":
        return input.stageIntent ?? "";
      case "notes":
        return renderNotes(input.stage, input.notes, input.logNotes ?? [], input.card.number);
      case "workspace":
        if (input.workspace === null) return "none: this stage runs without a workspace";
        return input.baseText ? `${input.workspace}\n${input.baseText}` : input.workspace;
      case "commit_identity":
        return input.commitIdentityText ?? NO_COMMIT_IDENTITY_TEXT;
    }
    if (name.startsWith("deliverables.")) {
      const kind = name.slice("deliverables.".length);
      const known = input.deliverableKinds === undefined ? kind !== "" : input.deliverableKinds.includes(kind);
      if (known) return renderDeliverables(current.filter((d) => d.kind === kind));
    }
    throw new BriefingError(
      `stage "${input.stage}": unknown placeholder {{${name}}} in its briefing template ` +
        "(allowed: card, deliverables, deliverables.<kind>, stage_intent, notes, workspace, commit_identity)",
    );
  };
  const briefing = input.template.replace(PLACEHOLDER, (_match, name: string) => value(name));
  if (briefing.trim() === "") throw new BriefingError(`stage "${input.stage}": its briefing template composed to an empty briefing`);
  return briefing;
}
