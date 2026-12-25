// Domain types of a Transit board, as the board service hands them out. Every
// value is plain JSON-serialisable so a transport can carry it unchanged. Times
// are integer epoch milliseconds from the clock the service binds (D6).

import type { MachineCapsuleBudget } from "./capacity.js";
import type { NeedsHumanEntry } from "./needsHuman.js";
import type { HostLimits } from "../resources/fit.js";
import type { MemberResources } from "../resources/limitsReached.js";

export interface BoardPaths {
  /** The project directory, resolved. */
  projectDir: string;
  /** `<projectDir>/.nexus/transit`: the board's process (preset, templates, capsules, cards, documents) and, under `board/`, its state. */
  transitDir: string;
  /** `<transitDir>/.gitignore`, written on open when nothing is there and never rewritten; it keeps the board's runtime state out of git. */
  gitignoreFile: string;
  /** `<projectDir>/.nexus/transit/board` */
  dir: string;
  /** `<dir>/content.doltlite`, the content store: a doltlite database with a commit per tick and per command write. */
  contentFile: string;
  /** `<dir>/leases.sqlite`, the lease file (D1). */
  leaseFile: string;
  /** `<dir>/gc.json`, when the daemon last collected the content file's garbage. */
  gcStampFile: string;
  /** `<dir>/cap.json`, the board's cap on cards started and tokens spent (src/transit/run/cap.ts); host-local, absent for no cap. */
  capFile: string;
  /** `<dir>/moved-out.json`, the marker `nexus transit board backup --move` leaves on the copy it moved out (./movedOut.ts). */
  movedOutFile: string;
  /** `<dir>/target.json`, the record `nexus transit target provision` keeps for a board it made (src/transit/target/record.ts). */
  targetFile: string;
}

/** No `claimed` or `running`: whether a card runs is derived from its leases (D2). */
export type CardStatus = "idle" | "awaiting" | "stalled" | "blocked" | "complete" | "parked";
export type FieldType = "text" | "url" | "file" | "number" | "date" | "select";
export type ReportOutcome = "success" | "rejected" | "blocked" | "failed";
/** `routed`: a move by an `on_outcome` exit, to any stage or track, forward, back or in place. */
export type TransitionOutcome = "advanced" | "stalled" | "reversed" | "manual" | "routed";
/** How an `on_outcome` exit was written. */
export type TransitionExit = "to" | "return_to";

export interface StoredCard {
  cardId: string;
  boardId: string;
  number: number;
  title: string;
  stage: string;
  status: CardStatus;
  position: number;
  epic: string | null;
  legacyId: string | null;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  /** Card ids this card depends on, sorted. */
  dependsOn: string[];
  /**
   * The repository paths the card declares it will change (src/transit/touches.ts):
   * sorted, de-duplicated, empty for no declaration. Board state, never card-file
   * state: set by `nexus transit touches` and a stage's `touches_from`.
   */
  touches: string[];
}

export interface Card extends StoredCard {
  /**
   * True while any lease on any track of the card is held and unexpired and the
   * card's stored status is `idle`, worked out at read time (D2). A live lease
   * on a non-idle card is a leftover (a holder's missing release, or a person's
   * command in progress or dead), not a run.
   */
  running: boolean;
}

export interface NewCard {
  /** `crd_` followed by a UUID v7 in simple form; minted when absent. */
  cardId?: string;
  title: string;
  stage: string;
  status?: CardStatus;
  position?: number;
  epic?: string | null;
  legacyId?: string | null;
  dependsOn?: string[];
}

export interface CardField {
  name: string;
  type: FieldType;
  value: string | null;
}

export interface Report {
  reportId: string;
  cardId: string;
  stage: string;
  sessionId: string | null;
  formationId: string | null;
  scriptId: string | null;
  outcome: ReportOutcome;
  summary: string | null;
  extra: unknown;
  /** The track name the run was for, or null for a stage without tracks. */
  track: string | null;
  /** The card's visit to `stage` the run belonged to; null on rows from before visits were recorded. */
  visit: number | null;
  at: number;
}

export interface NewReport {
  cardId: string;
  stage: string;
  sessionId?: string | null;
  formationId?: string | null;
  scriptId?: string | null;
  outcome: ReportOutcome;
  summary?: string | null;
  extra?: unknown;
  track?: string | null;
  visit?: number | null;
}

export interface Deliverable {
  deliverableId: string;
  cardId: string;
  name: string;
  kind: string;
  uri: string;
  producedBy: string;
  reportId: string;
  at: number;
  /** When a routed backward move superseded it (epoch ms); null while it is current. */
  supersededAt: number | null;
  /** The transition that superseded it; null while it is current. */
  supersededBy: string | null;
  /** What the file held when it was attached. All null on a row attached before content migration 8. */
  content: DeliverableContent;
}

/**
 * What a deliverable's file held when a run attached it: never the content
 * itself, only its hash and size, and on a git workspace the blob and commit
 * that hold those bytes. `sha256` and `contentNote` are never both null on a
 * row recorded since content migration 8; both null means the row predates it.
 */
export interface DeliverableContent {
  /** Lowercase hex sha256 of the file's bytes. */
  sha256: string | null;
  /** The file's size in bytes; set without `sha256` when the file was too large to hash. */
  size: number | null;
  /** Why there is no `sha256`. */
  contentNote: string | null;
  /** The git object id of those bytes (`git hash-object`); never written into the repository. */
  gitBlob: string | null;
  /** The workspace's HEAD, when HEAD held exactly those bytes at that path. */
  gitCommit: string | null;
  /** Why there is no `gitCommit`. */
  commitNote: string | null;
}

export interface NewDeliverable {
  cardId: string;
  name: string;
  kind: string;
  uri: string;
  producedBy: string;
  reportId: string;
  /** Defaults to all null. */
  content?: DeliverableContent;
}

export interface StageNote {
  cardId: string;
  stage: string;
  originStage: string;
  body: string;
  at: number;
}

export interface NewStageNote {
  cardId: string;
  stage: string;
  originStage: string;
  body: string;
}

export interface Transition {
  transitionId: string;
  cardId: string;
  fromStage: string | null;
  /** The track the card was on in `fromStage`, or null. */
  fromTrack: string | null;
  toStage: string | null;
  /** The track the card is on in `toStage`, or null. */
  toTrack: string | null;
  outcome: TransitionOutcome;
  /** Set on a `routed` move: how its exit was written. A `to_chosen` move records `to`. */
  exit: TransitionExit | null;
  /** On a move a `to_chosen` exit made: the id of the deliverable whose `Track:` line chose it. The row may since be gone. */
  chosenBy: string | null;
  /** The report whose outcome made this move, when one run's report did. */
  reportId: string | null;
  /**
   * The outcome that made an `advanced` or `routed` move: the run's report, or a
   * fan_out join's. Null on every other move, and on rows from before content
   * schema v12 ("routed outcome"). An exit's `max_rounds` counts its rounds from it.
   */
  reportOutcome: ReportOutcome | null;
  sessionId: string | null;
  formationId: string | null;
  scriptId: string | null;
  resultSummary: string | null;
  actor: string;
  at: number;
}

export interface NewTransition {
  cardId: string;
  fromStage: string | null;
  fromTrack?: string | null;
  toStage: string | null;
  toTrack?: string | null;
  outcome: TransitionOutcome;
  exit?: TransitionExit | null;
  chosenBy?: string | null;
  reportId?: string | null;
  /** Default null. */
  reportOutcome?: ReportOutcome | null;
  sessionId?: string | null;
  formationId?: string | null;
  scriptId?: string | null;
  resultSummary?: string | null;
  actor: string;
}

export interface BoardEvent {
  /** `evt_` followed by a UUID v7; strictly increasing in commit order, so it is also the cursor. */
  eventId: string;
  boardId: string;
  cardId: string | null;
  kind: string;
  name: string | null;
  payload: unknown;
  needsHuman: boolean;
  /** Why a person is needed, on a `needs_human` raise; may be set on other events too. */
  reason: string | null;
  at: number;
  /**
   * Who wrote the row: the board history's actor of the command or driver that
   * wrote it. Null on a row written before the board recorded it (content
   * schema v10). A payload's own `actor` field is separate and unchanged.
   */
  actor: string | null;
  /** Why the writing command was run: its `--reason`, else null. Never the needs_human `reason`. */
  actorReason: string | null;
}

export interface NewEvent {
  cardId?: string | null;
  /** A kind of src/transit/board/events.ts, or `domain`. */
  kind: string;
  /** Required on a `domain` event, and only there. */
  name?: string | null;
  payload?: unknown;
  /** A raise needs a card and a non-blank reason: `reason`, else `payload.reason`. */
  needsHuman?: boolean;
  reason?: string | null;
}

/** One permanent row per `(cardId, track)` (D5). `daemonId` null means unclaimed. */
export interface Lease {
  cardId: string;
  /** The stage name, or `stage.track` for a track. */
  track: string;
  daemonId: string | null;
  fence: number;
  acquiredAt: number | null;
  expiresAt: number | null;
  sessionId: string | null;
  formationId: string | null;
  scriptId: string | null;
  /** Capsules reserved by the claim that set this row: the roster's declared member count. */
  capsules: number;
  /**
   * True when a person's command took the key (`seize`), false when a driver
   * claimed it. Kept after release until the next claim.
   */
  seized: boolean;
  /** The run's expected peak memory, written by the claim; null for a script, a seize, or host rules off. */
  memoryExpectedBytes: number | null;
  /** The run's expected cores, in thousandths; null as `memoryExpectedBytes` is. */
  coresExpectedMilli: number | null;
  /** The memory.current its sampler last read; null until measured. */
  memoryCurrentBytes: number | null;
}

/** Proof of one successful claim. Every lease write and fenced content write is checked against it. */
export interface RunToken {
  cardId: string;
  track: string;
  daemonId: string;
  fence: number;
}

export interface ClaimRequest {
  cardId: string;
  /** The stage name, or `stage.track` for a track. */
  track: string;
  /** `dmn_` followed by 32 lowercase hex digits. */
  daemonId: string;
  ttlMs: number;
  /** The roster's declared member count, 0 for a script; reserved against both ceilings. */
  capsules: number;
  /** Project max_concurrent_capsules; null or absent = no ceiling. */
  projectMaxCapsules?: number | null;
  /** The stage's `concurrency`, in distinct cards running on the track's stage; null or absent = no cap. */
  stageConcurrency?: number | null;
  /** The machine count (`--max-capsules`): the claim is counted and made under its lock. */
  machine?: MachineCapsuleBudget;
  /**
   * What the run is expected to need, written onto the lease. With a machine
   * budget that reads the host, the memory and CPU rules are checked against it under the
   * machine lock. Null or absent for a script, or with host rules off. `measured` is
   * whether the expectation comes from measured runs: an unmeasured one may pass the
   * memory rule on an idle machine (the idle-host rule), a measured one never does.
   */
  demand?: { memoryBytes: number; cores: number; measured: boolean } | null;
  /** The preset's `capacity:` the claim-time memory and CPU rules use; default DEFAULT_HOST_LIMITS. */
  hostLimits?: HostLimits;
}

/** A lost race or a busy file is a result, never an exception. `retry` is true only for `busy`. */
export type ClaimResult =
  | { claimed: true; run: RunToken; acquiredAt: number; expiresAt: number }
  | { claimed: false; reason: ClaimRefusal; retry: boolean };

/**
 * Why a claim was refused, classified in this order after a loss: `held`, `stage-concurrency`, `project-capacity`.
 * `machine-capacity`, `memory` and `cpu` come from the machine budget, before the board's own claim.
 */
export type ClaimRefusal = "held" | "busy" | "stage-concurrency" | "project-capacity" | "machine-capacity" | "memory" | "cpu";

/** What one capsule run used (`run_profiles`). Measured values and `unmeasured` exclude each other. */
export interface RunProfile {
  profileId: string;
  cardId: string;
  stage: string;
  /** `Stage` or `Stage.track`. */
  address: string;
  /** `capsuleKeyOf(roster)`: `roster:<sha256>` (`manifest:<sha256>` and `installed:<capsule>@<version>` on profiles kept before rosters). */
  capsuleKey: string;
  /** The session or formation id. */
  runId: string;
  fence: number;
  /** Epoch ms. */
  startedAt: number;
  endedAt: number;
  memoryPeakBytes: number | null;
  cpuUsec: number | null;
  rampMs: number | null;
  /** Why the run was not measured; null when it was. */
  unmeasured: string | null;
  /**
   * Whether the measured run was counted as its whole Murmur scope (`murmur-<pid>-<n>.scope`),
   * the supervisor's helper processes included. Null for an unmeasured run and for a run
   * recorded before content schema v14.
   */
  wholeScope: boolean | null;
  /**
   * The most CPU the measured run used between two samples, in thousandths of a core. Null for
   * an unmeasured run, for one with no two samples to compare, and for a run recorded before
   * content schema v15.
   */
  peakCoresMilli: number | null;
  /**
   * The most processes of the measured run at a sample that its figures do not count, because
   * they were outside its own Murmur scopes. Null for an unmeasured run, for one that left none
   * out, and for a run recorded before content schema v16.
   */
  leftOutProcesses: number | null;
  /** The most memory those processes held at a sample; null with `leftOutProcesses`, and when no sample could read it. */
  leftOutBytes: number | null;
  /**
   * What each session of the run reached of its limits, by roster member, as mur recorded it;
   * a session with no figures is left out. Null when no session's record gave any, which reads
   * `not recorded`, and for a run recorded before content schema v17. Independent of `unmeasured`,
   * which is about nexus's own readings.
   */
  resourcesUsed: MemberResources[] | null;
}

/** The fields a new profile may leave out; absent means null. */
type OptionalProfileField = "wholeScope" | "peakCoresMilli" | "leftOutProcesses" | "leftOutBytes" | "resourcesUsed";

export type NewRunProfile = Omit<RunProfile, "profileId" | OptionalProfileField> & Partial<Pick<RunProfile, OptionalProfileField>>;

export interface ExpiredLease {
  cardId: string;
  track: string;
  fence: number;
  daemonId: string;
  sessionId: string | null;
  formationId: string | null;
  scriptId: string | null;
  expiresAt: number;
  /** Whether a person's command held the lease (`Lease.seized`). */
  seized: boolean;
  /** What the expiry did to the card (`expiryEffect`). */
  effect: ExpiryEffect;
  /** The card's status after the expiry's write, or null when the card is not on the board. */
  status: CardStatus | null;
  /** The `lease-expired` event, or null when the card is not on the board. */
  eventId: string | null;
}

/**
 * What a lease's expiry did to its card. `stalled`: a run's lease lapsed while
 * the card was idle in its stage, so the run never reported an end and the card
 * is stalled for a person. `freed`: the card was idle and is free to claim again
 * (a person's lease, or idle in another stage). `kept`: the card keeps its
 * non-idle status (or is archived). `gone`: the card is not on the board.
 */
export type ExpiryEffect = "stalled" | "freed" | "kept" | "gone";

export interface BoardInfo {
  boardId: string;
  createdAt: number;
  paths: BoardPaths;
}

export interface SchemaFileReport {
  file: "content" | "leases" | "machine" | "waits";
  path: string;
  journalMode: string;
  applicationId: number;
  userVersion: number;
  tables: {
    name: string;
    strict: boolean;
    columns: { name: string; type: string; notNull: boolean; primaryKey: boolean }[];
  }[];
}

/** `[content, leases]` */
export type SchemaReport = SchemaFileReport[];

/** `resolveNeedsHuman`'s answer. The card itself never moves. */
export type ResolveResult =
  | { resolved: true; event: BoardEvent; entry: NeedsHumanEntry }
  | { resolved: false; reason: "not-raised" }
  /** An `eventId` was given and the open item has since been raised again by a later event. */
  | { resolved: false; reason: "superseded"; entry: NeedsHumanEntry };

/** How `settleAwaiting` treats the `awaiting` cards of one `advance_on: external_confirmation` stage. */
export interface AwaitingRule {
  stage: string;
  /** The domain event name that confirms a card, matched on `kind = "domain"` events carrying the card's id. */
  confirmedBy: string;
  /** Null: wait for ever. */
  timeoutSecs: number | null;
  /**
   * Where a confirmed card goes; null completes it in place. `maxVisits` is the
   * next stage's `max_visits`: a confirmation that would pass it stalls the card.
   */
  next: { stage: string; position: "top" | "bottom"; maxVisits: number | null } | null;
  /**
   * Card ids admission refuses entry into `next`. A confirmed card here that
   * the visit cap lets through is set `complete` in place, with a
   * `card-waiting` event and no transition.
   */
  hold?: string[];
}

export type SettledAwaiting =
  | {
      kind: "confirmed";
      cardId: string;
      number: number;
      stage: string;
      /** Null when completed in place, or when held. */
      to: string | null;
      eventId: string;
      /** True when the card was held out of `next` by admission. */
      waiting: boolean;
    }
  | { kind: "timed-out"; cardId: string; number: number; stage: string; waitedMs: number }
  | {
      kind: "capped";
      cardId: string;
      number: number;
      stage: string;
      /** The stage the confirmation would have moved the card to. */
      to: string;
      /** Times the card has entered `to` so far. */
      visits: number;
      maxVisits: number;
      /** The stall's reason, as recorded on the card. */
      reason: string;
    };

// ── Board history: read from the doltlite commits ─────────────

/** One doltlite commit, as `dolt_log` holds it. */
export interface BoardLogEntry {
  /** The full 40-hex hash, lower case. */
  hash: string;
  /** `dolt_log.committer`: the actor the commit names. */
  author: string;
  email: string;
  /** `dolt_log.date` read as UTC, epoch ms at second resolution. */
  at: number;
  message: string;
}

/**
 * One entry of the board's log (`BoardService.boardLog`): a stored event with
 * the number of the card it names. Not a commit; that is BoardLogEntry.
 */
export interface BoardLogItem {
  event: BoardEvent;
  /** The named card's number, a deleted card's included; null for an event with no card. */
  number: number | null;
}

export type CommitLookup = { kind: "found"; entry: BoardLogEntry } | { kind: "unknown" } | { kind: "ambiguous"; hashes: string[] };

/** A card as one commit held it, or as it is now. Running, workspaces and admission are not kept in history. */
export interface CardSnapshot {
  /** `dependsOn` sorted, as `getCard` returns it. */
  card: StoredCard;
  /** The cards row's `deleted_at`. */
  deletedAt: number | null;
  /** By name. */
  fields: CardField[];
  /** The cards it depends on as they were at the same commit, a deleted one's tombstone included; by number. */
  dependencies: StoredCard[];
  /** Superseded ones included, oldest first. */
  deliverables: Deliverable[];
  /** By stage, then origin stage. */
  notes: StageNote[];
  open: NeedsHumanEntry | null;
  /** Oldest first. */
  transitions: Transition[];
  lastReport: Report | null;
  /** The card's last 10 events at that commit, oldest first. */
  recentEvents: BoardEvent[];
}

/** One of mur doctor's errors as a `stage-readiness` event records it: mur's own fields, verbatim. */
export interface ReadinessFinding {
  code: string;
  block: string;
  subject: string | null;
  message: string;
  fix: string;
}

/** A `stage-readiness` event's payload: an address's readiness on one host. */
export interface StageReadinessInput {
  /** The stage, or `Stage.track`. */
  address: string;
  stage: string;
  /** The track name, or null for a stage without tracks. */
  track: string | null;
  host: string;
  verdict: "ready" | "refused" | "unchecked";
  /** The capsule's label. */
  capsule: string;
  /** Mur doctor's errors, in its order; empty unless refused. */
  errors: ReadinessFinding[];
  /** How many warnings doctor gave. */
  warnings: number;
  /** Why doctor gave no document, for unchecked; else null. */
  reason: string | null;
}

/** A stored `stage-readiness` event: its payload, its id and when it was written. `actor` is the driver's daemon id. */
export interface StageReadinessRecord extends StageReadinessInput {
  actor: string | null;
  eventId: string;
  at: number;
}

/** A stored `preset-content-recorded` event. */
export interface PresetContentRecord {
  host: string;
  /** `sha256:<hex>`. */
  digest: string;
  files: { path: string; sha256: string | null }[];
  actor: string | null;
  eventId: string;
  at: number;
}
