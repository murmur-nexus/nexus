import { countVisits, type Card, type Lease, type Report, type VisitCounts } from "../board/index.js";
import {
  addressOf,
  type Executor,
  type MergeQueueExecutor,
  type Preset,
  type RosterExecutor,
  type ScriptExecutor,
  type Stage,
  type Track,
  type WorkspaceProvider,
} from "../preset/index.js";
import { currentTrack } from "./addressing.js";
import type { ChatHolder } from "./chatHold.js";
import { latestTrackResults } from "./join.js";

// Which keys a tick may claim, furthest along first. A key is one card at one
// address: the stage, or `Stage.track`. Pure.

export type RunnableRoster = RosterExecutor["roster"];

export type RunMode = "single" | "branch" | "fan_out";

export interface Candidate {
  card: Card;
  stage: Stage;
  /** The track this key runs, or null for a stage without tracks. */
  track: Track | null;
  /** The lease key: `addressOf(stage, track)`. */
  address: string;
  mode: RunMode;
  /** A mur roster, or a script on a stage or a track. */
  executor: (RosterExecutor & { roster: RunnableRoster }) | ScriptExecutor | MergeQueueExecutor;
  /** The track's effective workspace provider, or the stage's. */
  provider: WorkspaceProvider;
  /** The card's visit to `stage` this run belongs to. */
  visit: number;
}

export interface SkippedCard {
  card: Card;
  /** The card's stage name, whether or not the preset has it. */
  stage: string;
  reason: string;
}

export interface Selection {
  candidates: Candidate[];
  skipped: SkippedCard[];
}

export interface SelectInput {
  preset: Preset;
  cards: readonly Card[];
  live: readonly Lease[];
  /** Ids of cards with an open needs_human item: none is a candidate until a person resolves it. */
  needsHuman: ReadonlySet<string>;
  /** Per card id; a card without an entry is taken to have no transitions. */
  visits?: ReadonlyMap<string, VisitCounts>;
  /** Per card id, the reports of a fan-out card in its current stage, oldest first. */
  reports?: ReadonlyMap<string, readonly Report[]>;
  /** Live chat holds by card id (`chatHolds`): a held card is skipped until its chat is left. */
  chatHeld?: ReadonlyMap<string, ChatHolder>;
}

/** Whether a lease `track` is the stage itself or one of its tracks. */
export function trackBelongsTo(track: string, stage: string): boolean {
  return track === stage || track.startsWith(`${stage}.`);
}

/** Cards running at `stage` according to `live`, one per card however many tracks it holds. */
export function runningAtStage(live: readonly Lease[], stage: string): number {
  return new Set(live.filter((lease) => trackBelongsTo(lease.track, stage)).map((lease) => lease.cardId)).size;
}

function runnable(executor: Executor): Candidate["executor"] {
  return executor;
}

/**
 * The candidates among `cards`: idle, not archived, with no open needs_human item and no chat hold, at a stage of the preset
 * where something runs. A single or branch stage yields one key for a card
 * that is not running; a fan-out stage yields each track with no live key and
 * no result this visit. Ordered by stage index descending, then position, then
 * number, then track declaration order. A roster or a script runs alike, on a
 * stage or on a track. Cards that cannot be dispatched (a stage missing from
 * the preset, a chat hold, a branch with no track to take, a fan-out whose
 * tracks have all ended) are `skipped`; a stage where nothing runs is passed
 * over without a word.
 */
export function selectCandidates(input: SelectInput): Selection {
  const running = new Set(input.live.map((lease) => lease.cardId));
  const liveKeys = new Set(input.live.map((lease) => `${lease.cardId}\n${lease.track}`));
  const stages = new Map(input.preset.stages.map((stage) => [stage.name, stage]));
  const candidates: Candidate[] = [];
  const skipped: SkippedCard[] = [];
  for (const card of input.cards) {
    if (card.status !== "idle" || card.archivedAt !== null || input.needsHuman.has(card.cardId)) continue;
    const chat = input.chatHeld?.get(card.cardId);
    if (chat !== undefined) {
      skipped.push({ card, stage: card.stage, reason: `in a chat (nexus pid ${chat.pid}); the tick runs it once that chat is left` });
      continue;
    }
    const stage = stages.get(card.stage);
    if (stage === undefined) {
      if (!card.running && !running.has(card.cardId)) {
        skipped.push({ card, stage: card.stage, reason: `stage "${card.stage}" is not in the preset` });
      }
      continue;
    }
    const work = stage.work;
    if (work.kind === "none") continue;
    const counts = input.visits?.get(card.cardId) ?? countVisits(card, []);
    const visit = counts.current.visit;
    const skip = (reason: string) => skipped.push({ card, stage: stage.name, reason });

    if (work.kind === "tracks" && work.mode === "fan_out") {
      const resulted = new Set(latestTrackResults(input.reports?.get(card.cardId) ?? [], stage.name, visit).map((r) => r.track));
      const isLive = (t: Track) => liveKeys.has(`${card.cardId}\n${t.address}`);
      if (work.tracks.every((t) => resulted.has(t.name)) && !work.tracks.some(isLive)) {
        skip(`every track of visit ${visit} has ended`);
        continue;
      }
      for (const track of work.tracks) {
        if (isLive(track) || resulted.has(track.name)) continue;
        candidates.push({
          card,
          stage,
          track,
          address: track.address,
          mode: "fan_out",
          executor: runnable(track.executor),
          provider: track.effectiveWorkspaceProvider,
          visit,
        });
      }
      continue;
    }

    if (card.running || running.has(card.cardId)) continue;
    if (work.kind === "single") {
      candidates.push({
        card,
        stage,
        track: null,
        address: addressOf(stage.name),
        mode: "single",
        executor: runnable(work.executor),
        provider: stage.effectiveWorkspaceProvider,
        visit,
      });
      continue;
    }

    const chosen = currentTrack(stage, counts);
    if ("problem" in chosen) {
      skip(chosen.problem);
      continue;
    }
    const track = chosen.track!;
    candidates.push({
      card,
      stage,
      track,
      address: track.address,
      mode: "branch",
      executor: runnable(track.executor),
      provider: track.effectiveWorkspaceProvider,
      visit,
    });
  }
  candidates.sort(
    (a, b) => b.stage.index - a.stage.index || a.card.position - b.card.position || a.card.number - b.card.number,
  );
  return { candidates, skipped };
}
