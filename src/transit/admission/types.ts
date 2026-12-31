import type { HeldCommit } from "../dependencyMerge.js";
import type { Card, Lease } from "../board/index.js";
import type { Preset, Stage, WorkspaceProvider } from "../preset/index.js";
import type { HostLimits, RunningDemand } from "../resources/fit.js";
import type { HostFacts } from "../resources/host.js";
import type { RunDemand } from "../resources/profile.js";

// The vocabulary of admission (spec §7C): which rules a card meets on its way
// into a stage, in what order, and the one reason it reports when held.

/** The eight rules, in the order they are applied. The first that refuses is the card's reason. */
export const ADMISSION_RULES = [
  "requires",
  "requires-fields",
  "dependencies",
  "epic-slots",
  "touch-lock",
  "stage-slots",
  "workspace-budget",
  "capacity",
] as const;

export type AdmissionRule = (typeof ADMISSION_RULES)[number];

/**
 * - `enter`: the card is about to move forward into the destination. Every
 *   rule but capacity; the workspace budget only when the destination has work;
 *   dependencies not when the destination is a waiting stage
 *   (`deps_must_reach_terminal`), where the card waits idle for them instead.
 * - `dispatch`: an idle card resident in the destination is about to be
 *   claimed. All eight rules; stage slots always pass, the card being resident.
 */
export type AdmissionPoint = "enter" | "dispatch";

export interface AdmissionRequest {
  card: Card;
  destination: Stage;
  point: AdmissionPoint;
  /** Capsules the run would reserve; 0 at `enter`, where capacity is not applied. */
  capsules: number;
  /** A person's move: stage slots do not apply. */
  manual?: boolean;
  /** The provider the run or move would provision from (a track's); default `destination.effectiveWorkspaceProvider`. */
  provider?: WorkspaceProvider;
  /** What the run is expected to need; null or absent for a script, or with host rules off. */
  demand?: RunDemand | null;
}

/** Who holds a workspace of one provider, by card id, or why that could not be counted. */
export type WorkspaceCount = { holders: ReadonlySet<string> } | { problem: string };

/** A current deliverable whose local file does not exist. */
export interface GoneDeliverable {
  kind: string;
  name: string;
  /** `Stage` or `Stage.track`. */
  producedBy: string;
  /** The absolute path that does not exist. */
  path: string;
}

/** What a card holds that admission checks a stage's needs against. */
export interface CardHolding {
  /** Kinds the card holds a current deliverable of, less every kind with a gone deliverable. */
  kinds: ReadonlySet<string>;
  /** Authored fields with a non-blank value. */
  filled: ReadonlySet<string>;
  /** Each authored field with a non-blank value, mapped to that value trimmed: what a stage's `skip_if` reads. */
  values: ReadonlyMap<string, string>;
  /** Current deliverables whose file is gone, in deliverable order; empty when files were not checked. */
  gone: readonly GoneDeliverable[];
}

/** A card's standing wait for the touch lock. */
export interface LockWait {
  /** The id of the event that began the wait. Ids sort in the order they were written. */
  since: string;
  /** The stage the card would enter, or start in when idle; null while a person must resolve something first. */
  next: { destination: Stage; provider: WorkspaceProvider } | null;
}

/** Everything the rules read. Gathered fresh before each decision; the rules never read anything else. */
export interface AdmissionFacts {
  preset: Preset;
  /** Every card on the board, archived ones included. */
  cards: readonly Card[];
  /** Live leases. */
  live: readonly Lease[];
  /**
   * This driver's `--max-capsules` against the machine count, or null when it
   * has none: `inUse` is every Transit driver's capsules on this machine, and
   * `boards` the registered boards with any of them.
   */
  machine: { inUse: number; max: number; boards: number } | null;
  /** By `providerKey`, for every budgeted provider a stage with work uses. */
  workspaces: ReadonlyMap<string, WorkspaceCount>;
  /** By card id, for the cards whose holding was read; empty when no stage has `requires`, `requires_fields` or `skip_if`. */
  holdings: ReadonlyMap<string, CardHolding>;
  /**
   * What the host rules read, or null when they are off: the host's
   * facts, the preset's `capacity:`, every running capsule run with a demand
   * (machine-wide when the machine file is open), and the engine's now.
   */
  host: { facts: HostFacts; limits: HostLimits; running: readonly RunningDemand[]; now: number } | null;
  /** By card id, what each card's branch holds of its dependencies' unmerged work (dependencyMerge.ts). */
  held?: ReadonlyMap<string, readonly HeldCommit[]>;
  /** By card id, the cards waiting for the touch lock; absent leaves waiting time out of the order. */
  lockWaits?: ReadonlyMap<string, LockWait>;
}

/** A card in the way, as a wait names it. */
export interface WaitCard {
  cardId: string;
  number: number;
  title: string;
  stage: string;
  /** Set only for an archived card (one still holding a workspace); absent otherwise. */
  archived?: true;
}

export type CapacityCeiling = "stage" | "project" | "machine" | "memory" | "cpu" | "spacing";

/** Why a card waits: one rule, a plain-language summary, the cards in its way, and what will release it. */
export interface AdmissionWait {
  rule: AdmissionRule;
  summary: string;
  /** Sorted by card number. */
  heldBy: WaitCard[];
  /** Reads after "released": `when …` or `only if …`. */
  release: string;
  /** Set on a `capacity` wait: the first full ceiling. */
  ceiling?: CapacityCeiling;
  /** Set on a `touch-lock` wait only: the card's declared paths that overlap the holders', sorted. */
  paths?: string[];
}

export type AdmissionDecision = { admitted: true } | { admitted: false; wait: AdmissionWait };
