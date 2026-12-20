import fs from "node:fs";
import path from "node:path";

import { isEntry, type BoardEvent, type BoardService, type Card, type NeedsHumanItem } from "./board/index.js";
import { BOARD_TOOL_ACTOR } from "./boardTool/identity.js";
import { protectedMoveRefusal } from "./boardTool/protect.js";
import { shellQuote } from "./host/shell.js";
import { cleanText } from "./cleanText.js";
import { forwardRefusal, readForwardFacts, type ForwardFacts } from "./forwardMove.js";
import { cardJson, type CardJson } from "./json.js";
import { grantFromManifest } from "./operator/grant.js";
import {
  addressOf,
  applyUnblock,
  CHECK_RAISE_TAIL_MARKER,
  checkRaiseTail,
  effectiveUnblock,
  renderUnblockCommand,
  type Preset,
  type Stage,
  type TaggedCommand,
  type UnblockSituation,
} from "./preset/index.js";
import { newestByAddress, unreadyAddresses, unreadyCauses, type UnreadyCause } from "./readiness/unready.js";
import { isResolvedStalled, resolvedSince, type ResolvedCard } from "./resolved.js";
import { namedRestart, readRestartFacts, restartCandidates, restartLine, restartRefusal, stallReason, type RestartFacts } from "./restartOffer.js";
import { utcMinute } from "./run/progress.js";
import { isEffectRaiseKind } from "./run/effect.js";
import { selectCandidates } from "./run/select.js";
import { readSelectInput } from "./run/selectInput.js";
import { POST_CONDITIONS_FAILED } from "./run/verdict.js";
import { findWaiting, readStatusPreset, readWaitingFacts, waitingDetail, type StatusPreset, type WaitingFacts } from "./waiting.js";
import { wayEffect } from "./wayEffects.js";

// The needs list: every point on a Transit board where only a person moves a
// card forward, each with the exact `nexus transit …` commands that move it on,
// and every capsule stage the board's recorded verdicts say cannot start, one
// item per cause, each with mur's fix and the cards it holds.
// `status`, `status --json`, `needs`, `needs --json` and the board
// tool's `needs` verb all print this one list; none filters, reorders or
// rewords it. Everything here but `readNeeds` and `readOperatorProtect` is
// pure; nothing writes and nothing runs mur: a stage's verdict is the one a
// driver recorded, never one worked out in this shell. Kept off the intervention
// planner, which pulls workspace providers
// onto `status`'s path: a stalled card's forward move is checked against the
// board-only admission rules (./forwardMove.ts) instead, and its `restart`
// lines against the board's own records of where it worked
// (./restartOffer.ts), with no git, fetch or workspace provider.

type NeedKind = "stalled" | "needs-person" | "effect" | "confirm" | "manual" | "protected" | "unready";

/** The kinds in the order items of one `since` are listed. */
export const NEED_KINDS: readonly NeedKind[] = ["stalled", "needs-person", "effect", "confirm", "manual", "protected", "unready"];

interface NeedItem {
  kind: NeedKind;
  /** Null on an `unready` item, which is about stages and not a card. */
  card: Card | null;
  /** The open needs-a-person item's latest raise; null when the item is not one. */
  eventId: string | null;
  /** Epoch ms. */
  since: number;
  /** One line, cleaned, no newline. */
  why: string;
  /**
   * At least one, each a complete shell line with no placeholder: the
   * preset's unblock commands for the card's stage first, filled in for the
   * card, then the built-in `nexus transit …` lines the preset did not hide.
   * On an `unready` item, the one that checks again; mur's fix is free text
   * and is in `unready.fixes`.
   */
  commands: string[];
  /**
   * One per command, in the same order: what it keeps and drops
   * (`wayEffect`) for a card item, what it does for an `unready` one.
   */
  effects: (string | null)[];
  /**
   * What the list does not offer and why: on a stalled item, each forward
   * move `mv` would refuse, or one `FORWARD_MV_WHAT` entry when the preset
   * was not read or lacks the card's stage, and the `restart` line the stall's
   * reason names when it does not qualify. Empty on every other item.
   */
  notOffered: NotOffered[];
  /** On an `unready` item, and only there: what stops the stages, and the cards each holds. */
  unready?: UnreadyNeed;
}

/** A cause, each of its stages with the cards held there by card number. */
interface UnreadyNeed extends Omit<UnreadyCause, "stages"> {
  stages: (UnreadyCause["stages"][number] & { cards: readonly Card[] })[];
}

/** A command the list leaves out, and the reason. */
export interface NotOffered {
  /** The exact command left out, or `FORWARD_MV_WHAT`. */
  what: string;
  /** For a refused move, the line `mv` refuses with. */
  why: string;
}

/** `NotOffered.what` when the list cannot name the forward move at all. */
export const FORWARD_MV_WHAT = "the forward mv";

/** An item before its `effects` and `notOffered` are worked out (`withEffects`, or `stalledOffer` for a stalled one). */
type BareItem = Omit<NeedItem, "effects" | "notOffered" | "unready">;

export interface NeedsView {
  items: NeedItem[];
  /** Why some waits could not be worked out (the preset did not load); null when all were. */
  notComputed: string | null;
}

interface NeedJson {
  kind: NeedKind;
  card: CardJson | null;
  eventId: string | null;
  since: number;
  why: string;
  commands: string[];
  /** `NeedItem.effects`. */
  effects: (string | null)[];
  /** `NeedItem.notOffered`. */
  notOffered: NotOffered[];
  /** On an `unready` need only; absent on every other. */
  unready?: UnreadyJson;
}

/** `NeedItem.unready`, stored values whole. */
interface UnreadyJson {
  verdict: "refused" | "unchecked";
  host: string;
  code: string | null;
  block: string | null;
  subject: string | null;
  message: string;
  fixes: string[];
  stages: { address: string; stage: string; track: string | null; capsule: string; checkedAt: number; cards: CardJson[] }[];
}

export interface NeedsJson {
  needs: NeedJson[];
  notComputed: string | null;
}

export const NEEDS_HEADER = "needs you";
export const NOTHING_NEEDS_YOU = "nothing needs you";
export const NEEDS_NOT_COMPUTED = "some waits were not computed";

/** Who created a card, when a capsule did it through the board tool. */
export const CAPSULE_ACTOR = BOARD_TOOL_ACTOR;

/** Stage name to the names of the operators whose grant protects it, sorted. */
type OperatorProtect = ReadonlyMap<string, readonly string[]>;

// ── operator protect ────────────────────────────────────────────────────────

/** The stages each operator's grant protects, from its murmur.yaml text; a manifest without a grant the board tool accepts is skipped. Pure. */
export function operatorProtect(manifests: readonly { name: string; text: string }[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const { name, text } of manifests) {
    const read = grantFromManifest(text);
    if (!read.ok) continue;
    for (const stage of read.grant.protect) {
      const names = out.get(stage) ?? [];
      if (!names.includes(name)) names.push(name);
      out.set(stage, names);
    }
  }
  for (const names of out.values()) names.sort();
  return out;
}

/** The project's operator folders: `<project>/.nexus/transit/operators/<name>/`. */
function operatorsDir(projectDir: string): string {
  return path.join(projectDir, ".nexus", "transit", "operators");
}

/**
 * {@link operatorProtect} of every `<project>/.nexus/transit/operators/<name>/murmur.yaml`
 * that is a regular file and reads; a missing folder is an empty map.
 */
export function readOperatorProtect(projectDir: string): Map<string, string[]> {
  const dir = operatorsDir(projectDir);
  let names: string[];
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    return new Map();
  }
  const manifests: { name: string; text: string }[] = [];
  for (const name of names) {
    const file = path.join(dir, name, "murmur.yaml");
    try {
      if (!fs.lstatSync(file).isFile()) continue;
      manifests.push({ name, text: fs.readFileSync(file, "utf8") });
    } catch {
      // Missing or unreadable: no grant.
    }
  }
  return operatorProtect(manifests);
}

// ── commands ────────────────────────────────────────────────────────────────

function stageOf(preset: Preset, name: string): Stage | undefined {
  return preset.stages.find((s) => s.name === name);
}

/** The stage after the card's in preset order; null at the last stage, at a stage the preset lacks, or with no preset. */
function followingStage(preset: Preset | null, stage: string): Stage | null {
  if (preset === null) return null;
  const from = stageOf(preset, stage);
  if (from === undefined) return null;
  return preset.stages[from.index + 1] ?? null;
}

/**
 * The `mv` lines that move the card one stage on: to the next stage in preset
 * order; for a branch stage to its `default_track`, or with none one line per
 * track in preset order; a fan-out stage by its name. Empty at the last stage,
 * at a stage the preset lacks, or with no preset. Pure.
 */
export function forwardMoves(preset: Preset | null, card: Pick<Card, "number" | "stage">): string[] {
  return forwardTargets(preset, card).map((address) => mvLine(card, address));
}

/** The addresses {@link forwardMoves} moves the card to, in its order. */
function forwardTargets(preset: Preset | null, card: Pick<Card, "stage">): string[] {
  const to = followingStage(preset, card.stage);
  if (to === null) return [];
  if (to.work.kind === "tracks" && to.work.mode === "branch") {
    if (to.work.defaultTrack !== null) return [addressOf(to.name, to.work.defaultTrack)];
    return to.work.tracks.map((t) => addressOf(to.name, t.name));
  }
  return [to.name];
}

function mvLine(card: Pick<Card, "number">, address: string): string {
  return `nexus transit ${shellQuote(["mv", String(card.number), address])}`;
}

/**
 * What moves a stalled card on, in `resolvedMoves`'s order with exact targets:
 * retry (left out when the preset lacks the stage or it runs nothing, since
 * retry refuses there), each forward move, and park.
 */
function stalledMoves(preset: Preset | null, card: Pick<Card, "number" | "stage">): TaggedCommand[] {
  const n = card.number;
  const stage = preset === null ? undefined : stageOf(preset, card.stage);
  const retry: TaggedCommand[] = preset === null || (stage !== undefined && stage.work.kind !== "none") ? [{ suggestion: "retry", command: `nexus transit retry ${n}` }] : [];
  return [...retry, ...forwardTagged(preset, card), { suggestion: "park", command: `nexus transit park ${n}` }];
}

/** {@link forwardMoves}, each tagged `mv`. */
function forwardTagged(preset: Preset | null, card: Pick<Card, "number" | "stage">): TaggedCommand[] {
  return forwardMoves(preset, card).map((command) => ({ suggestion: "mv", command }));
}

/** `nexus transit event <name> --card <n>` for the stage's confirming event, when the preset's stage has one. */
function confirmCommand(preset: Preset | null, card: Pick<Card, "number" | "stage">): TaggedCommand[] {
  const stage = preset === null ? undefined : stageOf(preset, card.stage);
  return stage?.confirmedBy == null ? [] : [{ suggestion: "event", command: `nexus transit event ${stage.confirmedBy} --card ${card.number}` }];
}

/**
 * A card item's commands: the preset's unblock commands for the card's stage
 * in `situation`, then the built-ins it does not hide (`applyUnblock`). With no
 * preset, the built-ins alone, or `resolve <n>` when there are none.
 */
function cardCommands(preset: Preset | null, card: Pick<Card, "number" | "cardId" | "stage">, builtins: readonly TaggedCommand[], situation: UnblockSituation = "wait"): string[] {
  const stage = preset === null ? undefined : stageOf(preset, card.stage);
  return applyUnblock(builtins, effectiveUnblock(stage, situation), card);
}

/** What `stalledOffer` knows beyond the preset and the card. */
interface StalledContext {
  /** The stall's reason (or the item's `why`); one holding POST_CONDITIONS_FAILED says the stage's post_conditions failed. */
  reason?: string | null;
  /** The board facts forward moves are checked against; absent or null offers them unchecked. */
  forward?: ForwardFacts | null;
  /** Why no preset was read, when it was not; default `the preset was not read`. */
  presetWhy?: string | null;
  /** The board facts `restart` lines are checked against (`readRestartFacts`); absent or null offers none. */
  restart?: RestartFacts | null;
}

/**
 * Everything the list says of a stalled card, worked out in one place: the
 * commands it offers (`cardCommands` of `stalledMoves`), each with what it
 * keeps and drops (`wayEffect` in the stalled situation), and what it does not
 * offer. A forward move `forwardRefusal` refuses is left out and listed with
 * `mv`'s refusal, unless the stage's unblock hides `mv`, which leaves it out
 * silently; the preset's own unblock commands are offered as written. With no
 * preset, or a stage the preset lacks, the forward move cannot be named: one
 * `FORWARD_MV_WHAT` entry says why.
 *
 * Given `context.restart`, it also offers `nexus transit restart <n> <stage>`
 * for each earlier stage `restartRefusal` (board-only checks, no git) does not
 * refuse, nearest first, after the forward moves. When the stall's reason
 * holds that line for this card (`namedRestart`), the named stage comes first
 * among the built-ins, before `retry`, if it qualifies, and is listed as not
 * offered with its refusal if it does not, unless the stage's unblock hides
 * `restart`. Without `context.restart` no restart line is offered or listed.
 * Pure.
 */
export function stalledOffer(
  preset: Preset | null,
  card: Card,
  context: StalledContext = {},
): { ways: { command: string; effect: string }[]; notOffered: NotOffered[] } {
  const stage = preset === null ? undefined : stageOf(preset, card.stage);
  const notOffered: NotOffered[] = [];
  const refused = new Set<string>();
  if (preset === null) {
    notOffered.push({ what: FORWARD_MV_WHAT, why: context.presetWhy ?? "the preset was not read" });
  } else if (stage === undefined) {
    notOffered.push({ what: FORWARD_MV_WHAT, why: `stage "${card.stage}" is not in the preset ${preset.file}` });
  } else if (context.forward != null) {
    const hidden = effectiveUnblock(stage, "wait").hide.has("mv");
    for (const address of forwardTargets(preset, card)) {
      const why = forwardRefusal(preset, card, address, context.forward);
      if (why === null) continue;
      const what = mvLine(card, address);
      refused.add(what);
      if (!hidden) notOffered.push({ what, why });
    }
  }
  const moves = stalledMoves(preset, card).filter((b) => !(b.suggestion === "mv" && refused.has(b.command)));
  const builtins = withRestarts(preset, stage, card, context, moves, notOffered);
  const way = { stalled: { postConditionsFailed: (context.reason ?? "").includes(POST_CONDITIONS_FAILED) } };
  const ways = cardCommands(preset, card, builtins).map((command) => ({ command, effect: wayEffect(preset, card, command, way) }));
  return { ways, notOffered };
}

/**
 * `moves` (`stalledMoves`, refused forward moves dropped) with the restart
 * lines in their places: the line the stall's reason names first, when it
 * qualifies; the other qualifying ones after the last `mv`. Pushes the named
 * line's refusal, or why it cannot be checked, to `notOffered` unless the
 * stage hides `restart`. `moves` unchanged with no restart facts.
 */
function withRestarts(
  preset: Preset | null,
  stage: Stage | undefined,
  card: Card,
  context: StalledContext,
  moves: readonly TaggedCommand[],
  notOffered: NotOffered[],
): TaggedCommand[] {
  const facts = context.restart ?? null;
  if (facts === null) return [...moves];
  const hidden = effectiveUnblock(stage, "wait").hide.has("restart");
  const named = namedRestart(stallReason(facts) ?? context.reason ?? "", card);
  if (preset === null || stage === undefined) {
    if (named !== null && !hidden) {
      const why = preset === null ? (context.presetWhy ?? "the preset was not read") : `stage "${card.stage}" is not in the preset ${preset.file}`;
      notOffered.push({ what: restartLine(card, named), why });
    }
    return [...moves];
  }
  let lead: TaggedCommand[] = [];
  if (named !== null) {
    const why = restartRefusal(preset, card, named, facts);
    if (why === null) lead = [{ suggestion: "restart", command: restartLine(card, named) }];
    else if (!hidden) notOffered.push({ what: restartLine(card, named), why });
  }
  const offered: TaggedCommand[] = restartCandidates(preset, card, facts)
    .map((address) => ({ suggestion: "restart" as const, command: restartLine(card, address) }))
    .filter((r) => !lead.some((l) => l.command === r.command));
  const at = moves.findIndex((m) => m.suggestion === "park");
  const split = at === -1 ? moves.length : at;
  return [...lead, ...moves.slice(0, split), ...offered, ...moves.slice(split)];
}

// ── protection ──────────────────────────────────────────────────────────────

/**
 * Why only a person moves the card on, when some operator's grant refuses its
 * forward move as `protected-stage`: the stage the refusal is about (the card's
 * own when it is protected, else the first protected stage the move enters or
 * passes) and the operators protecting it. Null otherwise; an operator whose
 * grant protects a stage the preset lacks (`bad-grant`) protects nothing here.
 */
export function protectedBy(preset: Preset | null, card: Pick<Card, "number" | "stage">, protect: OperatorProtect): { stage: string; operators: string[] } | null {
  if (preset === null || protect.size === 0) return null;
  const to = followingStage(preset, card.stage);
  if (to === null) return null;
  const stages = preset.stages.map((s) => s.name);
  const byOperator = new Map<string, string[]>();
  for (const [stage, names] of protect) {
    for (const name of names) byOperator.set(name, [...(byOperator.get(name) ?? []), stage]);
  }
  const refusing = new Set<string>();
  for (const [name, list] of byOperator) {
    const refusal = protectedMoveRefusal(stages, card.stage, to.name, list, { card: card.number });
    if (refusal?.code === "protected-stage") refusing.add(name);
  }
  if (refusing.size === 0) return null;
  const protectedHere = (stage: string) => (protect.get(stage) ?? []).some((n) => refusing.has(n));
  const from = stages.indexOf(card.stage);
  let stage: string | null = protectedHere(card.stage) ? card.stage : null;
  for (let i = from + 1; stage === null && i <= to.index; i++) if (protectedHere(stages[i])) stage = stages[i];
  if (stage === null) return null;
  const s = stage;
  return { stage: s, operators: [...(protect.get(s) ?? [])].filter((n) => refusing.has(n)).sort() };
}

// ── the list ────────────────────────────────────────────────────────────────

/** A card that passed the capsule-created rule's preset-free checks; `at` is its `card-created` time. */
interface CreatedFact {
  card: Card;
  at: number;
}

/** What the board's recorded verdicts hold back. */
interface UnreadyFacts {
  /** `unreadyCauses`; empty when the preset did not load. */
  causes: readonly UnreadyCause[];
  /** By address, the cards the engine would claim there were the capsule ready. */
  held: ReadonlyMap<string, readonly Card[]>;
}

/** Everything the list is worked out from, gathered by `readNeeds`. */
export interface NeedsFacts {
  now: number;
  /** The open needs-a-person items (`board.needsHuman()`). */
  items: readonly NeedsHumanItem[];
  /** Stalled cards whose item was resolved. */
  resolved: readonly ResolvedCard[];
  /** `readWaitingFacts`'s candidates. */
  waiting: readonly WaitingFacts[];
  /** First-stage candidates a capsule created. */
  created: readonly CreatedFact[];
  /** The preset as read; null when nothing needed it. Must be given when `waiting` or `created` is not empty, or `unready` is given. */
  preset: StatusPreset | null;
  protect: OperatorProtect;
  /** The raise event ids, among `items`, that a confirm_check wrote on an awaiting card (`isCheckRaise`); absent is none. */
  checkRaises?: ReadonlySet<string>;
  /** What a stalled card's forward moves are checked against (`readForwardFacts`); absent or null offers them unchecked. */
  forward?: ForwardFacts | null;
  /** By card id: what a stalled card's `restart` lines are checked against (`readRestartFacts`); a card absent offers none. */
  restart?: ReadonlyMap<string, RestartFacts>;
  /** Given when some address's newest recorded verdict is not ready; absent or null is none. */
  unready?: UnreadyFacts | null;
}

/** Whether `event` is a confirm_check's raise: an `error` event whose payload holds a `check` object (the tick engine's `raiseCheck`). Pure. */
export function isCheckRaise(event: Pick<BoardEvent, "kind" | "payload">): boolean {
  if (event.kind !== "error") return false;
  const p = event.payload;
  if (typeof p !== "object" || p === null || Array.isArray(p)) return false;
  const check = (p as Record<string, unknown>).check;
  return typeof check === "object" && check !== null && !Array.isArray(check);
}

/**
 * A check raise's why: the stored reason's first line with what follows its
 * last CHECK_RAISE_TAIL_MARKER rewritten from the current preset's
 * `"check-failed"` block, so a raise written before a command was hidden never
 * shows it. Unchanged with no preset, without the marker, or at a stage the
 * preset no longer confirms.
 */
function checkRaiseWhy(preset: Preset | null, card: Card, line: string): string {
  const at = line.lastIndexOf(CHECK_RAISE_TAIL_MARKER);
  if (preset === null || at === -1) return line;
  const stage = stageOf(preset, card.stage);
  if (stage === undefined || stage.confirmedBy === null) return line;
  const effective = effectiveUnblock(stage, "check-failed");
  const tail = checkRaiseTail({
    confirmedBy: stage.confirmedBy,
    number: card.number,
    commands: effective.commands.map((c) => renderUnblockCommand(c, card)),
    hideEvent: effective.hide.has("event"),
  });
  return line.slice(0, at) + cleanText(tail);
}

/** The first line of `text`, cleaned and trimmed; `fallback` when blank. */
function oneLine(text: string, fallback: string): string {
  const first = cleanText(text.split(/\r?\n/)[0] ?? "").trim();
  return first === "" ? fallback : first;
}

function manualOrProtected(
  preset: Preset | null,
  card: Card,
  base: { eventId: string | null; since: number; why: string },
  protect: OperatorProtect,
): BareItem {
  const commands = cardCommands(preset, card, forwardTagged(preset, card));
  const by = protectedBy(preset, card, protect);
  if (by === null) return { kind: "manual", card, ...base, commands };
  const why = `${base.why}; only a person moves it on: "${cleanText(by.stage)}" is protected in the grant of operator ${by.operators.map(cleanText).join(", ")}`;
  return { kind: "protected", card, ...base, why, commands };
}

/**
 * A missed or unmeasurable effect's commands: the preset's `effect.unblock`
 * commands, filled in for the card, then `nexus transit resolve <n>` unless
 * hidden. Never empty.
 */
function effectCommands(preset: Preset | null, card: Pick<Card, "number" | "cardId">): string[] {
  const unblock = preset?.effect?.unblock ?? null;
  const resolve: TaggedCommand = { suggestion: "resolve", command: `nexus transit resolve ${card.number}` };
  return applyUnblock([resolve], { commands: unblock?.commands ?? [], hide: new Set(unblock?.hide ?? []) }, card);
}

/** A stalled item: its commands, effects and not-offered entries from `stalledOffer`, read with `why` as the stall's reason. */
function stalledItem(preset: Preset | null, card: Card, base: { eventId: string | null; since: number; why: string }, context: StalledContext): NeedItem {
  const { ways, notOffered } = stalledOffer(preset, card, { ...context, reason: base.why });
  return { kind: "stalled", card, ...base, commands: ways.map((w) => w.command), effects: ways.map((w) => w.effect), notOffered };
}

function personItem(
  preset: Preset | null,
  item: NeedsHumanItem,
  protect: OperatorProtect,
  checkRaises: ReadonlySet<string>,
  stalled: StalledContext,
): BareItem | NeedItem {
  const { card } = item;
  const base = { eventId: item.eventId, since: item.since };
  if (card.status === "stalled") {
    const why = oneLine(item.reason, `stalled at ${cleanText(card.stage)}`);
    return stalledItem(preset, card, { ...base, why }, stalled);
  }
  const line = oneLine(item.reason, `needs a person at ${cleanText(card.stage)}`);
  if (isEffectRaiseKind(item.kind)) return { kind: "effect", card, ...base, why: line, commands: effectCommands(preset, card) };
  if (item.kind === "card-held") return manualOrProtected(preset, card, { ...base, why: line }, protect);
  if (card.status === "awaiting") {
    const builtins = [...confirmCommand(preset, card), ...forwardTagged(preset, card)];
    if (checkRaises.has(item.eventId)) {
      const why = checkRaiseWhy(preset, card, line);
      return { kind: "confirm", card, ...base, why, commands: cardCommands(preset, card, builtins, "check-failed") };
    }
    return { kind: "confirm", card, ...base, why: line, commands: cardCommands(preset, card, builtins) };
  }
  const resolve: TaggedCommand = { suggestion: "resolve", command: `nexus transit resolve ${card.number}` };
  return { kind: "needs-person", card, ...base, why: line, commands: cardCommands(preset, card, [resolve]) };
}

/**
 * `item` with its `effects` (each command's `wayEffect`) and an empty `notOffered`. A stalled item,
 * already worked out by `stalledOffer`, is returned as it is.
 */
function withEffects(preset: Preset | null, item: BareItem | NeedItem): NeedItem {
  if ("notOffered" in item) return item;
  if (item.card === null) return { ...item, effects: item.commands.map(() => null), notOffered: [] };
  const card = item.card;
  return { ...item, effects: item.commands.map((command) => wayEffect(preset, card, command)), notOffered: [] };
}

/** What an `unready` item's one command does, printed under it. */
const DOCTOR_EFFECT =
  "checks every capsule again from this shell and changes nothing on the board; the item goes once a driver's next check finds the capsule ready (a running daemon checks at least once a minute)";

/** `text` on one line: each line break a space, then cleaned. */
function flat(text: string): string {
  return cleanText(text.replace(/\r\n|\r|\n/g, " "));
}

/** The item for one cause: its stages each with the cards `held` there. */
function unreadyItem(cause: UnreadyCause, held: UnreadyFacts["held"]): NeedItem {
  const what = cause.code === null ? cause.message : `${cause.code} ${cause.message}`;
  return {
    kind: "unready",
    card: null,
    eventId: null,
    since: cause.since,
    why: flat(`${cause.verdict} on ${cause.host}: ${what}`),
    commands: ["nexus transit doctor"],
    effects: [DOCTOR_EFFECT],
    notOffered: [],
    unready: { ...cause, stages: cause.stages.map((s) => ({ ...s, cards: [...(held.get(s.address) ?? [])].sort((a, b) => a.number - b.number) })) },
  };
}

function compareItems(a: NeedItem, b: NeedItem): number {
  if (a.since !== b.since) return a.since - b.since;
  const k = NEED_KINDS.indexOf(a.kind) - NEED_KINDS.indexOf(b.kind);
  if (k !== 0) return k;
  const an = a.card?.number ?? Number.POSITIVE_INFINITY;
  const bn = b.card?.number ?? Number.POSITIVE_INFINITY;
  if (an !== bn) return an < bn ? -1 : 1;
  return 0;
}

/** The list from gathered facts, in its one order: `since`, then kind, then card number (no card last). Pure. */
export function needsFrom(facts: NeedsFacts): NeedsView {
  const loaded = facts.preset;
  const preset = loaded !== null && loaded.ok ? loaded.preset : null;
  const stalled: StalledContext = { forward: facts.forward ?? null, presetWhy: loaded === null || loaded.ok ? null : loaded.why };
  const items: (BareItem | NeedItem)[] = [];

  for (const item of facts.items) {
    items.push(personItem(preset, item, facts.protect, facts.checkRaises ?? new Set(), { ...stalled, restart: facts.restart?.get(item.card.cardId) ?? null }));
  }
  for (const { card, since } of facts.resolved) {
    const why = "its needs-a-person item was resolved, but nothing runs a stalled card until a person moves it on";
    items.push(stalledItem(preset, card, { eventId: null, since, why }, { ...stalled, restart: facts.restart?.get(card.cardId) ?? null }));
  }

  let notComputed: string | null = null;
  const unready = facts.unready ?? null;
  if (facts.waiting.length > 0 || facts.created.length > 0 || unready !== null) {
    if (loaded === null) notComputed = "the preset was not read";
    else if (!loaded.ok) notComputed = loaded.why;
  }
  if (preset !== null) {
    for (const w of findWaiting(preset, facts.waiting)) {
      const { card } = w;
      if (w.kind === "manual") {
        items.push(manualOrProtected(preset, card, { eventId: null, since: w.since, why: `"${cleanText(card.stage)}" runs nothing and moves on by hand` }, facts.protect));
      } else if (w.kind === "awaiting") {
        if (w.confirmedAt !== null) continue;
        const event: TaggedCommand = { suggestion: "event", command: `nexus transit event ${w.confirmedBy} --card ${card.number}` };
        const commands = cardCommands(preset, card, [event, ...forwardTagged(preset, card)]);
        items.push({ kind: "confirm", card, eventId: null, since: w.since, why: cleanText(waitingDetail(w, facts.now)), commands });
      } else {
        const commands = cardCommands(preset, card, forwardTagged(preset, card));
        items.push({ kind: "confirm", card, eventId: null, since: w.since, why: cleanText(waitingDetail(w, facts.now)), commands });
      }
    }
    const first = preset.stages[0];
    for (const { card, at } of facts.created) {
      if (first === undefined || card.stage !== first.name || first.work.kind !== "none") continue;
      const why = `a capsule created it in "${cleanText(card.stage)}", which runs nothing; it moves on by hand`;
      items.push(manualOrProtected(preset, card, { eventId: null, since: at, why }, facts.protect));
    }
    for (const cause of unready?.causes ?? []) items.push(unreadyItem(cause, unready!.held));
  }

  return { items: items.map((item) => withEffects(preset, item)).sort(compareItems), notComputed };
}

/**
 * Whether the card passes the capsule-created rule before the preset is read:
 * idle, not running, not archived, no open item, never entered a stage, and
 * created by a capsule. Pure.
 */
function isCapsuleCreatedCandidate(
  card: Pick<Card, "cardId" | "status" | "running" | "archivedAt">,
  open: ReadonlySet<string>,
  hasEntry: boolean,
  createdBy: string | null,
): boolean {
  if (card.status !== "idle" || card.running || card.archivedAt !== null || open.has(card.cardId) || hasEntry) return false;
  return createdBy !== null && CAPSULE_ACTOR.test(createdBy);
}

/**
 * The cards waiting at each capsule address: the engine's own candidates
 * (`selectCandidates`) whose executor runs a capsule, by address.
 */
async function heldCards(board: BoardService, preset: Preset): Promise<Map<string, Card[]>> {
  const held = new Map<string, Card[]>();
  for (const { card, address, executor } of selectCandidates(await readSelectInput(board, preset)).candidates) {
    if (executor.type === "roster") held.set(address, [...(held.get(address) ?? []), card]);
  }
  return held;
}

/**
 * Gathers the facts through `board` and works the list out. The preset is
 * read at most once, and only when some fact needs it: from `opts.preset`
 * when given (status's shared lazy reader), else `readStatusPreset(presetFile)`.
 * Writes nothing and spawns no process.
 */
export async function readNeeds(
  board: BoardService,
  opts: { projectDir: string; presetFile: string; now: number; preset?: () => Promise<StatusPreset> },
): Promise<NeedsView> {
  let loaded: Promise<StatusPreset> | undefined;
  const preset = () => (loaded ??= (opts.preset ?? (() => readStatusPreset(opts.presetFile)))());
  const items = await board.needsHuman();

  const open = new Set(items.map((item) => item.cardId));
  const cards = await board.listCards();
  const resolved: ResolvedCard[] = [];
  const created: CreatedFact[] = [];
  for (const card of cards) {
    if (isResolvedStalled(card, open)) {
      resolved.push({ card, since: resolvedSince(card, await board.listEvents({ cardId: card.cardId })) });
      continue;
    }
    if (card.status !== "idle" || card.running || card.archivedAt !== null || open.has(card.cardId)) continue;
    const transitions = await board.listTransitions(card.cardId);
    if (transitions.some(isEntry)) continue;
    const createdEvent = (await board.listEvents({ cardId: card.cardId, kinds: ["card-created"] })).at(0);
    if (createdEvent === undefined) continue;
    if (isCapsuleCreatedCandidate(card, open, false, createdEvent.actor)) created.push({ card, at: createdEvent.at });
  }
  const waiting = await readWaitingFacts(board);

  const verdicts = await board.stageReadiness();
  const someUnready = [...newestByAddress(verdicts).values()].some((r) => r.verdict !== "ready");

  const needsPreset =
    someUnready ||
    waiting.length > 0 ||
    created.length > 0 ||
    resolved.length > 0 ||
    items.some((i) => i.card.status === "stalled" || i.card.status === "awaiting" || i.kind === "card-held" || isEffectRaiseKind(i.kind));
  const read = needsPreset ? await preset() : loaded === undefined ? null : await loaded;
  const anyStalled = resolved.length > 0 || items.some((i) => i.card.status === "stalled");
  const forward = read !== null && read.ok && anyStalled ? await readForwardFacts(board, read.preset) : null;
  const restart = new Map<string, RestartFacts>();
  if (read !== null && read.ok) {
    const stalledCards = [...items.filter((i) => i.card.status === "stalled").map((i) => i.card), ...resolved.map((r) => r.card)];
    for (const card of stalledCards) if (!restart.has(card.cardId)) restart.set(card.cardId, await readRestartFacts(board, card));
  }
  const checkRaises = new Set<string>();
  for (const item of items) {
    if (item.card.status !== "awaiting" || item.kind !== "error") continue;
    const raise = (await board.listEvents({ cardId: item.cardId })).find((e) => e.eventId === item.eventId);
    if (raise !== undefined && isCheckRaise(raise)) checkRaises.add(item.eventId);
  }
  let unready: UnreadyFacts | null = null;
  if (someUnready) {
    const causes = read !== null && read.ok ? unreadyCauses(unreadyAddresses(verdicts, read.preset, opts.projectDir)) : [];
    unready = { causes, held: read !== null && read.ok && causes.length > 0 ? await heldCards(board, read.preset) : new Map() };
  }
  return needsFrom({ now: opts.now, items, resolved, waiting, created, preset: read, protect: readOperatorProtect(opts.projectDir), checkRaises, forward, restart, unready });
}

// ── text and JSON ───────────────────────────────────────────────────────────

function itemHeader(item: NeedItem): string {
  const since = `since ${utcMinute(item.since)}`;
  if (item.unready !== undefined) {
    const stages = item.unready.stages.map((s) => cleanText(s.address));
    return `stage${stages.length === 1 ? "" : "s"} ${stages.join(", ")}  ${item.kind}  ${since}`;
  }
  // Every item but an `unready` one is a card's.
  const card = item.card!;
  return `card ${card.number}  ${cleanText(card.stage)}  ${item.kind}  ${since}  ${cleanText(card.title)}`;
}

/** An `unready` item's own lines: one `Fix:` line per fix, then one line per stage with its capsule and the cards it holds. */
function unreadyLines(unready: UnreadyNeed): string[] {
  return [
    ...unready.fixes.map((fix) => `    Fix: ${flat(fix)}`),
    ...unready.stages.map((s) => {
      const holds = s.cards.length === 0 ? "no card" : s.cards.map((c) => `card ${c.number}`).join(", ");
      return `    ${cleanText(s.address)}  ${cleanText(s.capsule)}  holds ${holds}`;
    }),
  ];
}

/**
 * The list as text: `nothing needs you` alone when it is empty and every wait
 * was worked out; else `needs you` (when there is an item), then per item a
 * header, its `why` indented four spaces, an `unready` item's fixes and stages
 * (`unreadyLines`) and one `    $ <command>` line per command, each followed by its effect (what it keeps and drops) indented six
 * spaces when it has one, then one `    not offered: <what>: <why>` line per
 * command it leaves out; then, when some waits were not worked out, why. Pure.
 */
export function formatNeeds(view: NeedsView): string {
  if (view.items.length === 0 && view.notComputed === null) return `${NOTHING_NEEDS_YOU}\n`;
  const lines: string[] = [];
  if (view.items.length > 0) lines.push(NEEDS_HEADER);
  for (const item of view.items) {
    lines.push(itemHeader(item), `    ${item.why}`);
    if (item.unready !== undefined) lines.push(...unreadyLines(item.unready));
    item.commands.forEach((c, i) => {
      lines.push(`    $ ${c}`);
      const effect = item.effects[i] ?? null;
      if (effect !== null) lines.push(`      ${effect}`);
    });
    for (const line of notOfferedLines(item.notOffered)) lines.push(line);
  }
  if (view.notComputed !== null) lines.push(`${NEEDS_NOT_COMPUTED}: ${cleanText(view.notComputed)}`);
  return `${lines.join("\n")}\n`;
}

/** One `    not offered: <what>: <why>` line per entry, each part cleaned. `formatNeeds` and `show` print them. Pure. */
export function notOfferedLines(entries: readonly NotOffered[]): string[] {
  return entries.map((e) => `    not offered: ${cleanText(e.what)}: ${cleanText(e.why)}`);
}

function unreadyJson(u: UnreadyNeed): UnreadyJson {
  return {
    verdict: u.verdict,
    host: u.host,
    code: u.code,
    block: u.block,
    subject: u.subject,
    message: u.message,
    fixes: [...u.fixes],
    stages: u.stages.map((s) => ({ address: s.address, stage: s.stage, track: s.track, capsule: s.capsule, checkedAt: s.checkedAt, cards: s.cards.map((c) => cardJson(c)) })),
  };
}

/** `needs --json`'s document, and `status --json`'s `needsYou`. Stored values whole; `why` is the cleaned line. Pure. */
export function needsJson(view: NeedsView): NeedsJson {
  return {
    needs: view.items.map((item) => ({
      kind: item.kind,
      card: item.card === null ? null : cardJson(item.card),
      eventId: item.eventId,
      since: item.since,
      why: item.why,
      commands: [...item.commands],
      effects: [...item.effects],
      notOffered: item.notOffered.map((e) => ({ what: e.what, why: e.why })),
      ...(item.unready === undefined ? {} : { unready: unreadyJson(item.unready) }),
    })),
    notComputed: view.notComputed,
  };
}

