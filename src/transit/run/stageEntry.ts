// Where a card entered a stage: the `workspace-entered` event the tick engine
// writes at a visit's first dispatch, before anything runs in the workspace. A
// rerun of the stage resets the workspace to that commit, so every earlier
// stage's commits survive, and puts back the uncommitted paths saved with it
// (`snapshot`). A backward `mv` resets it to the first entry after the card
// last crossed past the target stage, with the same restore. Pure: reads
// events and transitions only.
import { isEntry, type BoardEvent, type Transition } from "../board/index.js";
import { trackBelongsTo } from "./select.js";

export const STAGE_ENTRY_EVENT = "workspace-entered";

/** At most this many uncommitted paths are stored on a `workspace-entered` event. */
export const STAGE_ENTRY_DIRTY_LIMIT = 20;

export interface StageEntry {
  eventId: string;
  at: number;
  stage: string;
  /** The run's address: `Stage` or `Stage.track`. */
  track: string;
  visit: number;
  workspace: string;
  /** Provider kind. */
  kind: string;
  /** Full object name of HEAD when the card entered. */
  commit: string;
  /** Changed and untracked paths then, or null when they were not read. */
  dirty: number | null;
  /** At most the first `STAGE_ENTRY_DIRTY_LIMIT` of them, sorted. */
  dirtyPaths: string[];
  /** The trust check's refusal, when it refused; else null. */
  untrusted: string | null;
  /** Object name of the saved uncommitted paths, when they were saved; null when not, or for an event older than snapshots. */
  snapshot: string | null;
  /** The ref holding `snapshot`; null when not saved. */
  snapshotRef: string | null;
  /** Why uncommitted paths could not be saved; else null. */
  snapshotError: string | null;
}

/**
 * - `clean`: the card entered with no uncommitted paths.
 * - `restorable`: it entered with some, and they were saved (`snapshot`, `snapshotRef`).
 * - `unrestorable`: it entered with some that were not saved, or not read
 *   (`dirty` null), or the event predates saving them.
 */
export type StageEntryRestore = "clean" | "restorable" | "unrestorable";

export function entryRestore(entry: Pick<StageEntry, "dirty" | "snapshot" | "snapshotRef">): StageEntryRestore {
  if (entry.dirty === 0) return "clean";
  return entry.dirty !== null && entry.dirty > 0 && entry.snapshot !== null && entry.snapshotRef !== null ? "restorable" : "unrestorable";
}

function entryOf(e: BoardEvent): StageEntry | null {
  if (e.kind !== STAGE_ENTRY_EVENT || typeof e.payload !== "object" || e.payload === null) return null;
  const p = e.payload as Record<string, unknown>;
  const str = (v: unknown): v is string => typeof v === "string" && v !== "";
  if (!str(p.stage) || !str(p.track) || !str(p.workspace) || !str(p.kind) || !str(p.commit)) return null;
  if (typeof p.visit !== "number" || !Number.isSafeInteger(p.visit)) return null;
  const dirty = p.dirty === null ? null : typeof p.dirty === "number" && Number.isSafeInteger(p.dirty) && p.dirty >= 0 ? p.dirty : undefined;
  if (dirty === undefined) return null;
  const dirtyPaths = Array.isArray(p.dirtyPaths) ? p.dirtyPaths.filter((x): x is string => typeof x === "string") : [];
  const untrusted = typeof p.untrusted === "string" ? p.untrusted : null;
  const strOrNull = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
  return {
    eventId: e.eventId,
    at: e.at,
    stage: p.stage,
    track: p.track,
    visit: p.visit,
    workspace: p.workspace,
    kind: p.kind,
    commit: p.commit,
    dirty,
    dirtyPaths,
    untrusted,
    snapshot: strOrNull(p.snapshot),
    snapshotRef: strOrNull(p.snapshotRef),
    snapshotError: strOrNull(p.snapshotError),
  };
}

/**
 * The entry a rerun of this stage, visit and workspace path resets to,
 * across all the stage's tracks: the latest one that marks a new base, which
 * `rerun --from-main` writes (`source: "rerun-from-main"`) and the engine
 * writes after each new clone a `fetch: every_run` provider makes
 * (`source: "every-run"`); else the earliest, which the engine wrote at the
 * visit's first dispatch (a fan-out stage's tracks share it). Otherwise the
 * engine writes none once the visit has one, so after a `--from-main` entry
 * there is no later plain engine entry for the visit. Malformed payloads are
 * skipped. `events` oldest first, as `listEvents`
 * returns them.
 */
export function stageEntryOf(
  events: readonly BoardEvent[],
  q: { stage: string; visit: number; workspace: string },
): StageEntry | null {
  let found: StageEntry | null = null;
  for (const e of events) {
    const entry = entryOf(e);
    if (entry === null || entry.stage !== q.stage || entry.visit !== q.visit || entry.workspace !== q.workspace) continue;
    const source = (e.payload as { source?: unknown }).source;
    if (found === null || source === RERUN_FROM_MAIN_SOURCE || source === EVERY_RUN_SOURCE) found = entry;
  }
  return found;
}

/**
 * Every `workspace-entered` event for the workspace at `workspace`, oldest
 * first, across stages, tracks and visits. Malformed payloads are skipped, as
 * `stageEntryOf` skips them. `events` oldest first.
 */
export function workspaceEntries(events: readonly BoardEvent[], workspace: string): StageEntry[] {
  const found: StageEntry[] = [];
  for (const e of events) {
    const entry = entryOf(e);
    if (entry !== null && entry.workspace === workspace) found.push(entry);
  }
  return found;
}

/** Every well-formed `workspace-entered` event, oldest first, whatever its workspace. `events` oldest first. */
export function stageEntries(events: readonly BoardEvent[]): StageEntry[] {
  const found: StageEntry[] = [];
  for (const e of events) {
    const entry = entryOf(e);
    if (entry !== null) found.push(entry);
  }
  return found;
}

/** `workspace-entered`'s `source` on the entry `rerun --from-main` writes at the workspace's new base. */
export const RERUN_FROM_MAIN_SOURCE = "rerun-from-main";

/** `workspace-entered`'s `source` on the entry the engine writes after a `fetch: every_run` provider made a new clone for the run. */
export const EVERY_RUN_SOURCE = "every-run";

/** Whether any run of the stage (a track of it included) was claimed in this visit. */
export function dispatchedInVisit(events: readonly BoardEvent[], q: { stage: string; visit: number }): boolean {
  return events.some((e) => {
    if (e.kind !== "card-claimed" || typeof e.payload !== "object" || e.payload === null) return false;
    const p = e.payload as { visit?: unknown; track?: unknown };
    return p.visit === q.visit && typeof p.track === "string" && trackBelongsTo(p.track, q.stage);
  });
}

/**
 * What a backward move to `target` resets a workspace to: `entry`, the earliest
 * `workspace-entered` event for the path since the card's latest crossing
 * beyond `target`, or null when there is none or a run there was claimed
 * before it; `dispatched`, whether a run there of a stage beyond `target` was
 * claimed since the crossing; `claimedStage`, the stage of the earliest such
 * claim, or null.
 */
export interface EntrySince {
  entry: StageEntry | null;
  dispatched: boolean;
  claimedStage: string | null;
}

/** Where a card was made: its first transition's `fromStage`, or its stage when it has none. */
function originOf(card: { stage: string }, transitions: readonly Transition[]): string | null {
  return transitions.length === 0 ? card.stage : transitions[0].fromStage;
}

/** Entries per stage over `transitions[0, end)`, the origin included, as `countVisits` counts them. */
function visitsBefore(card: { stage: string }, transitions: readonly Transition[], end: number): Map<string, number> {
  const counts = new Map<string, number>();
  const add = (stage: string) => counts.set(stage, (counts.get(stage) ?? 0) + 1);
  const origin = originOf(card, transitions);
  if (origin !== null) add(origin);
  for (let i = 0; i < end; i++) if (isEntry(transitions[i])) add(transitions[i].toStage!);
  return counts;
}

/**
 * The visit counts before the card's latest crossing into the stages `inside`
 * (its latest entry into one of them from a stage outside them), or null when
 * the card never was inside. When there is no such entry and the card was
 * made inside, the origin is the crossing and every count is 0.
 */
function countsBeforeCrossing(
  card: { stage: string },
  transitions: readonly Transition[],
  inside: (stage: string | null) => boolean,
): Map<string, number> | null {
  for (let i = transitions.length - 1; i >= 0; i--) {
    const t = transitions[i];
    if (isEntry(t) && inside(t.toStage) && !inside(t.fromStage)) return visitsBefore(card, transitions, i);
  }
  return inside(originOf(card, transitions)) ? new Map() : null;
}

/** The stage of a claim's run address (`Stage` or `Stage.track`) among `stages`, or null. */
function claimOf(e: BoardEvent, stages: readonly string[]): { stage: string; track: string; visit: number } | null {
  if (e.kind !== "card-claimed" || typeof e.payload !== "object" || e.payload === null) return null;
  const p = e.payload as { visit?: unknown; track?: unknown };
  if (typeof p.visit !== "number" || typeof p.track !== "string") return null;
  const track = p.track;
  const stage = stages.find((s) => trackBelongsTo(track, s));
  return stage === undefined ? null : { stage, track, visit: p.visit };
}

/**
 * Where a backward move to `target` resets the workspace at `workspace`.
 * Beyond `target`: the stages after it in `stages` (preset order). The
 * crossing is the card's latest entry into a stage beyond `target` from one
 * that is not (or its origin, when made beyond it). An event of stage X on
 * visit v is since the crossing when X is beyond `target` and v is above X's
 * visit count before the crossing. `runsIn` says whether a claimed run's
 * address (`Stage` or `Stage.track`) works in this workspace; default every
 * run. The engine writes a visit's entry before its claim, so a claim since
 * the crossing ahead of the first entry is a run from before entries were
 * recorded, whose commits the entry would not cover: `entry` is then null.
 * Compares visit numbers only, never times. `events` and `transitions` oldest
 * first.
 */
export function entryAfterCrossing(
  card: { stage: string },
  transitions: readonly Transition[],
  events: readonly BoardEvent[],
  q: { stages: readonly string[]; target: string; workspace: string; runsIn?: (address: string) => boolean },
): EntrySince {
  const targetAt = q.stages.indexOf(q.target);
  const beyond = (stage: string | null) => stage !== null && targetAt >= 0 && q.stages.indexOf(stage) > targetAt;
  const none: EntrySince = { entry: null, dispatched: false, claimedStage: null };
  const before = countsBeforeCrossing(card, transitions, beyond);
  if (before === null) return none;
  const since = (stage: string, visit: number) => beyond(stage) && visit > (before.get(stage) ?? 0);
  let entry: StageEntry | null = null;
  let claimedStage: string | null = null;
  let claimedFirst = false;
  for (const e of events) {
    const found = entryOf(e);
    if (entry === null && found !== null && found.workspace === q.workspace && since(found.stage, found.visit)) entry = found;
    const claim = claimOf(e, q.stages);
    if (claimedStage === null && claim !== null && since(claim.stage, claim.visit) && (q.runsIn?.(claim.track) ?? true)) {
      claimedStage = claim.stage;
      claimedFirst = entry === null;
    }
  }
  return { entry: claimedFirst ? null : entry, dispatched: claimedStage !== null, claimedStage };
}

/**
 * The transition that began visit `visit` of `stage`, counted as
 * `countVisits` counts; null when that visit is the card's origin or there is
 * no such visit. `transitions` oldest first.
 */
export function visitEntryTransition(
  card: { stage: string },
  transitions: readonly Transition[],
  stage: string,
  visit: number,
): Transition | null {
  let n = originOf(card, transitions) === stage ? 1 : 0;
  if (n === visit) return null;
  for (const t of transitions) {
    if (!isEntry(t) || t.toStage !== stage) continue;
    n++;
    if (n === visit) return t;
  }
  return null;
}

/**
 * Which visit of the card's stage `stage` a rerun undoes, or null for none.
 * A visit dispatched when a run of the stage was claimed in it or the card
 * entered it (`workspace-entered`). With c the stage's current visit: c when
 * it dispatched; else c − 1 when the card came back into the stage by a
 * backward move (`reversed`), visit c − 1 dispatched, and no earlier backward move past the stage undid it (c − 1 is
 * above the stage's visit count before the card's latest crossing into this
 * stage or a later one). `stages` in preset order; `events` and `transitions`
 * oldest first.
 */
export function rerunVisit(
  card: { stage: string },
  transitions: readonly Transition[],
  events: readonly BoardEvent[],
  q: { stages: readonly string[]; stage: string },
): number | null {
  const c = Math.max(1, visitsBefore(card, transitions, transitions.length).get(q.stage) ?? 0);
  // The engine writes the entry before it launches and the claim only after a
  // launch, so an entry with no claim is a dispatch that may still have run.
  const ran = (visit: number) =>
    dispatchedInVisit(events, { stage: q.stage, visit }) ||
    events.some((e) => {
      const entry = entryOf(e);
      return entry !== null && entry.stage === q.stage && entry.visit === visit;
    });
  if (ran(c)) return c;
  let latest: Transition | null = null;
  for (const t of transitions) if (isEntry(t) && t.toStage === q.stage) latest = t;
  if (latest === null || latest.outcome !== "reversed" || c < 2) return null;
  if (!ran(c - 1)) return null;
  const at = q.stages.indexOf(q.stage);
  const from = (stage: string | null) => stage !== null && at >= 0 && q.stages.indexOf(stage) >= at;
  const before = countsBeforeCrossing(card, transitions, from) ?? new Map<string, number>();
  return c - 1 > (before.get(q.stage) ?? 0) ? c - 1 : null;
}
