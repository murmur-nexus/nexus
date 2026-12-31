import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MurCapabilityError } from "murmur-sdk-ts";

import { providerKey } from "../preset/index.js";
import { DEFAULT_MAX_RESETS } from "../preset/types.js";
import {
  admit,
  checkRule,
  formatWait,
  isFinished,
  inTouchSpan,
  queuedOverlaps,
  holdingOf,
  skipRuleHolds,
  moveInFacts,
  withHolding,
  waitsForTakenLock,
  type AdmissionFacts,
  type AdmissionRequest,
  type AdmissionWait,
} from "../admission/index.js";
import {
  awaitingSince,
  BoardStaleFenceError,
  confirmationOf,
  countVisits,
  leaseLeftCardRunning,
  positionFor,
  type AwaitingRule,
  type BoardService,
  type Card,
  type ClaimRefusal,
  type ContentTx,
  type Deliverable,
  type DeliverableContent,
  type Lease,
  type MachineCapsuleBudget,
  type Report,
  type ReportOutcome,
  type RunToken,
  type StoredCard,
} from "../board/index.js";
import {
  defaultRunStopDeps,
  machineOnce,
  scriptStopState,
  stopRun,
  type RunStopDeps,
  type RunStopResult,
  type RunStopState,
} from "../intervene/stop.js";
import {
  addressOf,
  effectiveUnblock,
  formatSkipRule,
  parseAddress,
  skipRulePayload,
  renderUnblockCommand,
  type ConfirmCheck,
  type MergeQueueExecutor,
  type Preset,
  type RosterExecutor,
  type ScriptExecutor,
  type Stage,
  type Track,
  type WorkspaceProvider as PresetWorkspaceProvider,
  providerAt,
} from "../preset/index.js";
import {
  commitIdentityKey,
  DEFAULT_COMMIT_IDENTITY,
  formatGitPerson,
  renderCommitIdentity,
  resolveCommitIdentity,
  type ResolvedCommitIdentity,
} from "../commitIdentity.js";
import {
  createWorkspaceProvider,
  WorkspaceError,
  type CommitIdentityResult,
  type ProvisionResult,
  type StartPointTip,
  type WorkspaceEntryPoint,
  type WorkspaceFileCommit,
  type WorkspaceHandle,
  type WorkspaceProvider,
  type WorkspacePushResult,
  GitCloneProvider,
  type WorkspaceRebaseResult,
  type BoardFilesResult,
} from "../workspace/index.js";
import {
  MAX_RAISES_PER_VISIT,
  RunSampler,
  SAMPLE_EVERY_MS,
  capsuleKeyOf,
  formatGB,
  formatSize,
  hostMostMemoryBytes,
  isAutoMemory,
  raisedMemoryBytes,
  wantedMemoryBytes,
  writeLearnedLimit,
  learnedLimitsFile,
  type CgroupReader,
  type HostFacts,
  type HostProbe,
  type LaunchMemory,
  type MemberResources,
  type RunDemand,
  type RunUsage,
} from "../resources/index.js";
import { countMemoryLimitKills, readResourcesUsed } from "../trace/traceFile.js";
import { limitSource } from "../presetPackage/limitParameters.js";
import { defaultPresetLibrary } from "../presetPackage/source.js";
import { shownPath } from "../readiness/capsules.js";
import { shellQuote } from "../host/shell.js";
import { LaunchMemoryResolver, learnedProblemText } from "./launchMemory.js";
import {
  PARENT_RESET_EVENT,
  parentResetReason,
  PARENT_PIN_EVENT,
  pinsFor,
  owesStartPoint,
  staleness,
  type Judged,
} from "./parentPins.js";
import {
  baseText,
  DEPENDENCY_MERGED_EVENT,
  DEPENDENCY_NOTE,
  DEPENDENCY_REBUILD_EVENT,
  DEPENDENCY_REBUILT_EVENT,
  DEPENDENCY_RELEASED_EVENT,
  dependencyNames,
  owesDiscard,
  rebuiltCommits,
  heldCommits,
  lastPush,
  leftMergeText,
  scriptMergeReason,
  type LeftMerge,
  DEPENDENCY_CONFLICT_EVENT,
  shippingGate,
  stacksDependencies,
  TOUCH_STACKED_EVENT,
  unshippableReason,
  type HeldCommit,
} from "../dependencyMerge.js";
import { currentTrack } from "./addressing.js";
import {
  checkOut,
  checkStarted,
  HOLD_KINDS,
  queueCheckKey,
  readTargetTip,
  standingHold,
  TRUNK_KINDS,
  trunkPassed,
  trunkRunDir,
  enteredAt,
  inQueueOrder,
  isPast,
  landCandidate,
  landedBefore,
  lastQueueEvent,
  MERGE_QUEUE_EVENT,
  mergeQueueOf,
  prepareCandidate,
  QUEUE_CHECK_SCRIPT,
  QUEUE_TARGET_REF,
  builtOnto,
  isAncestor,
  removeRunDir,
  type Prepared,
} from "./mergeQueue.js";
import { cardWorkspacePaths, goneRequiredPath, requiredKinds } from "./deliverableFiles.js";
import { chainBelow } from "./queueOrder.js";
import { demandFor, gatherAdmissionFacts, promotionOf, reservationFor, WorkspaceHolders, type ChosenBy, type Promotion } from "./admit.js";
import { BriefingError, briefingLogNotes, composeBriefing, type BriefingDependency } from "./briefing.js";
import {
  CHECK_RAISE_EVERY,
  CheckSchedule,
  checkRaiseReason,
  hostConfirmCheckRunner,
  judgeCheck,
  type CheckResult,
  type ConfirmCheckEnd,
  type ConfirmCheckRunner,
} from "./confirmCheck.js";
import { transitContextId } from "./contextId.js";
import { cardEffect, EFFECT_EVENT_KINDS, effectExtra, effectRaiseReason, measureEffect, type EffectOutcome } from "./effect.js";
import { prepareLaunchRoster } from "./launchRoster.js";
import { MUR_RELEASES, ROSTER_LEAD_FOLDER_MUR } from "./murCheck.js";
import { memberSettings, readRoster, RosterReadError, type MemberSettings } from "../preset/rosterMembers.js";
import { daemonIdFor } from "./driverLock.js";
import {
  firstErrorLine,
  rosterEntryMember,
  sdkRunLauncher,
  type LaunchedRun,
  type LaunchedRunId,
  type RunEnd,
  type RunLauncher,
} from "./launcher.js";
import { ACTIVE_KINDS, type ReconcileStop, type TickEntry, type TickReport } from "./report.js";
import { joinSummary, latestTrackResults, resolveJoin } from "./join.js";
import { checkPostConditions, resolveDeliverableUri } from "./postConditions.js";
import { deliverableWorkspacePath, recordDeliverableContent } from "./deliverableContent.js";
import { defaultProbes, preflightStallReason, runPreflight, type PreflightCache, type PreflightProbeFn } from "./preflight.js";
import { sdkReportReader, type ReportLocation, type ReportRead, type RunReportReader } from "./reports.js";
import {
  keptBranchOf,
  presetProviders,
  releaseWorkspaces,
  shelveWorkspaces,
  workspaceUnshelvedPayload,
  type ReleaseWorkspacesOptions,
} from "./release.js";
import { FETCH_FAILED_EVENT, fetchFailedReason, standingFetchFailure } from "./fetchWait.js";
import {
  lastPushedCommit,
  PUSH_FAILED_EVENT,
  pushFailedAddress,
  pushFailedReason,
  PUSHED_EVENT,
  RESTORED_EVENT,
  resumesFromRemote,
  standingPushFailure,
} from "./pushWait.js";
import { COMMITS_NOT_REWRITTEN_EVENT, COMMITS_REWRITTEN_EVENT, standingIdentitySkipReason } from "./identityEvents.js";
import { exitFor, exitOwner, keepTrackReason, lastRunTrack, routeRun, supersededProducers, visitCapRefusal, type RouteDecision } from "./route.js";
import { readTrackChoice, type TrackChoice } from "./chosenTrack.js";
import { roundCapRefusal, roundsUsed } from "./rounds.js";
import {
  createScriptDeliverablesFile,
  hostScriptLauncher,
  scriptDeliverablesPath,
  scriptEnv,
  scriptOutputPath,
  type LaunchedScript,
  type ScriptLauncher,
} from "./script.js";
import { readScriptDeliverables } from "./scriptDeliverables.js";
import { readRefusalNote } from "./refusal.js";
import { TOUCH_WAITING_EVENT, standingLockWait } from "./lockWait.js";
import { readTouchesFrom, type TouchesFromRead } from "./touchesFrom.js";
import { selectCandidates, trackBelongsTo, type Candidate, type RunMode, type RunnableRoster } from "./select.js";
import { readSelectInput } from "./selectInput.js";
import type { StageReadinessView } from "../readiness/types.js";
import { boardRunsCost } from "../trace/boardCost.js";
import { loadCardRunRecords } from "../trace/runs.js";
import { sweepBuildOutput, type SweepInput } from "./buildOutput.js";
import { largestFolders, sizeStopOf, sizeStopText } from "./sizeCeiling.js";
import { CAPPED_EVENT, CapFileError, createCapGate, type CapGate } from "./cap.js";
import { EVERY_RUN_SOURCE, STAGE_ENTRY_DIRTY_LIMIT, STAGE_ENTRY_EVENT, stageEntryOf } from "./stageEntry.js";
import {
  REBASE_CONFLICT_EVENT,
  REBASED_EVENT,
  rebaseConflictReason,
  rebaseFailedReason,
  rebaseRefusedReason,
  rewrittenList,
} from "./rebaseOnStart.js";
import { BOARD_FILES_EVENT, BOARD_FILES_LIMIT, boardFilesStallReason } from "./boardFiles.js";
import {
  guardVerdict,
  guardLeftMerge,
  guardTouchesFrom,
  judgeRun,
  judgeScript,
  NO_ATTACHMENTS,
  reportAttachments,
  verdictHistory,
  type ReportAttachments,
  type RunVerdict,
} from "./verdict.js";
import { errorMessage } from "../../util.js";

// One tick is one pass over the board (spec §7): reconcile (the first tick
// only), reap, expire, check, settle, promote, select, admit, claim, preflight,
// provision, compose, dispatch. Check runs each due confirm_check and records
// its stage's `confirmed_by` event on exit 0, so the settle after it confirms. Reconcile stops each run a crashed driver left
// in flight and stalls its card; the old run is never relaunched or resumed.
// Under `parent_reset`, a step before settle sends a card whose parent moved
// back to the earliest stage that waited for it (parentPins.ts), and no run is
// launched or routed, and no card moved on, while its work is stale.
// Expiry never sets a card idle: a run's lease that lapses while its card is
// idle in its stage stalls the card, since its run never reported an end.
// A run's end is judged by its capsule's task report, read by the session id
// transit launched (verdict.ts); a script
// stage's `apply` runs on the host through script.ts and is judged by its exit
// status. A `remove_build_output` stage's run has its build output removed
// (buildOutput.ts) once it is judged and before its result is written. A card moves forward into a stage, or is claimed there,
// only when admission (spec §7C) lets it; otherwise it reports one reason.
// The engine reaches board state only through the BoardService, and every
// content write after a claim goes through `writeFenced`, so a run that has lost
// its lease changes nothing.

/** `executor.timeout_secs` when a stage sets none. */
export const DEFAULT_TIMEOUT_SECS = 300;
/** A lease lives this long past its run's deadline; mur's wind-down after a deadline is bounded at 20 s. */
export const LEASE_GRACE_MS = 60_000;
/** How long reconcile holds a revived lease while it stalls the card. */
export const RECONCILE_TTL_MS = 60_000;
/** How long a run's lease is extended for while its build output is removed. */
export const SWEEP_LEASE_MS = 30 * 60_000;

const RESULT_SUMMARY_MAX = 2000;

/** How often `drain` looks at a merge queue while its checks run. */
const QUEUE_POLL_MS = 1000;
/** How often origin is asked whether a failing trunk has moved, while a card is held on it. */
const TRUNK_POLL_MS = 15_000;
/** The origin of the stage note a parent reset leaves. */
const PARENT_RESET_NOTE = "parent-reset";
const BRIEFING_DIR = "nexus-transit-briefings";

export interface TickEngineOptions {
  board: BoardService;
  preset: Preset;
  projectDir: string;
  /** Default `sdkRunLauncher({ murBinary })`. */
  launcher?: RunLauncher;
  /** Default `daemonIdFor(projectDir)`. */
  daemonId?: string;
  /**
   * Epoch ms for run ends and for when each confirm_check is due. The board
   * keeps its own clock for everything it stores. Default `Date.now`.
   */
  clock?: () => number;
  machine?: MachineCapsuleBudget | null;
  /** Default LEASE_GRACE_MS. */
  leaseGraceMs?: number;
  /** Default TRUNK_POLL_MS. */
  trunkPollMs?: number;
  /** Default `createWorkspaceProvider`. */
  workspace?: typeof createWorkspaceProvider;
  murBinary?: string;
  /** Where each run's task report is, and what it says. Default `sdkReportReader({ murBinary })`. */
  reports?: RunReportReader;
  /** Runs one preflight probe once. Default `defaultProbes({ mur: murBinary })`. */
  preflight?: PreflightProbeFn;
  /** Waits between preflight attempts. Default a timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Runs a script stage's `apply` and ends an inherited script. Default `hostScriptLauncher()`. */
  scripts?: ScriptLauncher;
  /**
   * Stops an orphaned run on reconcile. Default `defaultRunStopDeps(murBinary)`;
   * each given function replaces its default. An inherited script is ended by
   * `scripts.stop`, not `stopScript`.
   */
  stops?: Partial<RunStopDeps>;
  /** Runs a stage's confirm_check. Default `hostConfirmCheckRunner()`. */
  checks?: ConfirmCheckRunner;
  /** Runs a card's effect measure after a successful run of the `measure_effect` stage. Default `hostConfirmCheckRunner()`. */
  measures?: ConfirmCheckRunner;
  /** Removes an ended run's build output, for a `remove_build_output` stage. Default `sweepBuildOutput`. */
  sweep?: typeof sweepBuildOutput;
  /**
   * Reads the host for the memory and CPU admission rules. Null (the
   * default) leaves them off: admission is by count alone, as before them.
   */
  host?: HostProbe | null;
  /** Measures each capsule run from its cgroups while it runs. Null (the default) measures nothing: every profile is `not sampled`. */
  cgroups?: CgroupReader | null;
  /** How often a running capsule is sampled; default SAMPLE_EVERY_MS. */
  sampleEveryMs?: number;
  /**
   * Whether each capsule address may be claimed on this host (readiness/gate.ts). A
   * capsule candidate it holds is reported `unready` and not claimed; a script candidate
   * is never asked. Absent, nothing is held.
   */
  readiness?: StageReadinessView;
  /**
   * Board tokens (input + output) the cap gate compares with cap.json's `maxTokens`, read at
   * most once per dispatch pass and only when a card could be held for tokens. Default: the
   * board's runs summed as `nexus transit cost` sums them. Never called without a cap.json.
   */
  capTokensUsed?: () => Promise<number>;
  /**
   * Where the package a board was installed from is found when its own folder is gone, for
   * the parameter behind a capsule's memory limit (`limitSource`). Default `defaultPresetLibrary()`.
   */
  presetLibrary?: string | null;
}

/** One run this engine launched and has not yet reaped. */
export interface InFlightRun {
  cardId: string;
  number: number;
  stage: string;
  /** The track name, or null for a stage without tracks. */
  track: string | null;
  address: string;
  /** The card's visit to `stage` the run belongs to. */
  visit: number;
  mode: RunMode;
  fence: number;
  runId: LaunchedRunId;
  /** The session whose task report decides the run: the formation's entry member's. Null for a script. */
  reportSessionId: string | null;
  contextId: string | null;
  deadlineSecs: number;
  ended: Promise<RunEnd>;
  /** True once the run has ended; the next tick or drain reaps it. */
  done: boolean;
}

export interface TickEngine {
  readonly daemonId: string;
  tick(): Promise<TickReport>;
  inFlight(): InFlightRun[];
  /** Resolves when any in-flight run has ended, at once if one already has. With nothing in flight it never resolves. */
  whenAnyRunEnds(): Promise<void>;
  /** Waits for every in-flight run to end, then reaps and routes them. */
  drain(): Promise<TickReport>;
  /** Later ticks still reconcile, reap, expire and settle, and claim nothing. */
  stopDispatching(): void;
  /**
   * While held, ticks claim and launch nothing (script stages included) and do everything
   * else as before, so runs in flight end and are judged. Undone by `holdDispatching(false)`;
   * stopDispatching still wins.
   */
  holdDispatching(held: boolean): void;
  /**
   * Later ticks decide with `preset`; a run already in flight is judged and
   * routed by the preset it was dispatched under. Call it only between ticks.
   */
  usePreset(preset: Preset): void;
}

/** A script report's `extra.deliverables`: its deliverables file, how many it attached, and why it was refused. Null: not read. */
interface ScriptDeliverablesRecord {
  file: string;
  attached: number;
  problems: string[];
}

interface Flight {
  key: string;
  run: RunToken;
  cardId: string;
  number: number;
  stage: Stage;
  track: Track | null;
  /** The preset the run was dispatched under: it judges the run and chooses its exit. `stage` is one of its stages. */
  preset: Preset;
  visit: number;
  mode: RunMode;
  launched: LaunchedRun;
  briefingFile: string | null;
  /** The conflicted merge left in the clone for this run, or null: its success counts only once that merge is committed. */
  leftMerge: (LeftMerge & { provider: GitCloneProvider; handle: WorkspaceHandle }) | null;
  contextId: string | null;
  deadlineSecs: number;
  /** Where the run's task report is, as located at dispatch; null for a script. */
  location: ReportLocation | null;
  /** The run's workspace path; relative deliverable uris resolve against it. */
  workspace: string | null;
  /** A script run's output file; null for a capsule or team run. */
  scriptOutput: string | null;
  /** A script run's deliverables file ($TRANSIT_DELIVERABLES); null for a capsule or team run. */
  scriptDeliverables: string | null;
  end: RunEnd | null;
  /** The profile key of the capsule it runs; null for a script. */
  capsuleKey: string | null;
  /** The memory limit the roster's lead launched with; null for a script or a roster with an installed member (launchMemory.ts). */
  launchMemory: LaunchMemory | null;
  /** How many members the roster has, as read at dispatch; null for a script. */
  memberCount: number | null;
  /** What its samples saw, once its profile was recorded; null when it was not sampled. */
  usage?: RunUsage | null;
  /** What its reap does about a kill at its memory limit, once decided, so a reap that is retried does not decide again. */
  memoryPlan?: MemoryPlan | null;
  /** What its stall says of the size ceiling it was stopped at, once measured, so a reap that is retried does not measure again. */
  sizeStop?: string;
  /** Epoch ms, by the engine clock, when it launched. */
  startedAt: number;
  /** Set once its profile has been recorded (or decided against), so a reap that is retried does not record it twice. */
  profiled: boolean;
  /** What committing its deliverables and pushing the card's branch said, once done, so a reap that is retried does neither twice. */
  published: TickEntry[] | null;
  /**
   * The card's measured effect, once decided, so a reap that is retried neither
   * runs the measure again nor writes a second record: undefined is not yet
   * decided, null is nothing to measure.
   */
  effect?: EffectOutcome | null;
  /**
   * The effect's measure once started, which the reap does not wait for: the
   * result write happens on a later pass, once it has settled, from the
   * judgement read before it started.
   */
  measuring?: PendingMeasure;
  /**
   * The removal of its build output once started, which the reap does not wait
   * for either: the result is written on a later pass, from what was read before
   * the removal, and a write that is retried does not remove again.
   */
  sweeping?: PendingSweep;
  /** A merge_queue run's place in its queue; null for every other run. */
  queue: QueueSlot | null;
}

/** What a merge_queue run was built from, and how far its result has got. */
interface QueueSlot {
  prepared: Prepared;
  /** The run has ended behind another card, and its `tested` event is written. */
  held: boolean;
  /** Set once the run is at the head of its queue and its result is decided: whether the target now holds its work. */
  landed: boolean | null;
  /** Why the target refused the push; the run is then a failure. */
  refused: string | null;
  /** The check run again on what the candidate was built on, to tell whose failure it is; null when none is running. */
  trunk: { launched: LaunchedScript; runDir: string; commit: string; check: string } | null;
  /** Set while another run's check of that same commit is awaited instead. */
  awaiting: Promise<void> | null;
}

/** A run the kernel killed a process of at its memory limit, and which signal saw it. */
interface MemoryHit {
  by: "cgroup" | "trace" | "both";
  oomKills: number;
  /** The largest memory.peak sampled; null when never measured. */
  peakBytes: number | null;
}

/**
 * What a reap does about a memory hit, decided before its result write. `raise`: the limit
 * learned, and the `memory-raised` event written with the result. `rerun`: the route
 * decision is replaced, and the card stays idle at its stage to run it again. `text`: why
 * the limit was not raised, or not run again, added to a stall's reason, else a warning;
 * `stall` makes the route decision a stall.
 */
interface MemoryPlan {
  launch: LaunchMemory;
  hit: MemoryHit | null;
  raise: { fromBytes: number; toBytes: number; raisesThisVisit: number | null } | null;
  rerun: boolean;
  stall: boolean;
  text: string | null;
}

/** What a run's reap read before its result write. */
interface RunJudgement {
  read: ReportRead | null;
  verdict: RunVerdict;
  attachments: ReportAttachments;
  scriptDeliverables: ScriptDeliverablesRecord | null;
  touches: TouchesFromRead | null;
}

/**
 * A measure in progress. `done` never rejects and resolves once `settled` is
 * set; the judgement and profile notes are those of the pass that started it.
 */
interface PendingMeasure {
  done: Promise<void>;
  settled: { value: EffectOutcome } | { error: unknown } | null;
  judged: RunJudgement;
  profileNotes: TickEntry[];
}

/** A removal of build output in progress: `done` never rejects, and resolves once `problems` is set. The rest is what the pass that started it had read. */
interface PendingSweep {
  done: Promise<void>;
  problems: string[] | null;
  judged: RunJudgement;
  profileNotes: TickEntry[];
  contents: DeliverableContent[];
  choice: TrackChoice | null;
}

/** Where a stall, route or advance is written from: the card's stage and track, and what made the move. */
interface MoveFrom {
  run: RunToken;
  number: number;
  stage: Stage | string;
  /** The card's track in its stage: a branch track's name, else null. */
  track: string | null;
  /** The run's id columns; empty for a move no single run made. */
  cols: RunColumns;
  /** The report whose outcome made the move, if one did. */
  reportId: string | null;
}

/** What an ended run still waits for before its result is written; undefined when nothing is pending. */
function pendingWork(flight: Flight): Promise<void> | undefined {
  return flight.sweeping?.done ?? flight.measuring?.done ?? trunkWait(flight);
}

/** The trunk check an ended queue run waits for, or undefined. */
function trunkWait(flight: Flight): Promise<void> | undefined {
  return flight.queue?.trunk?.launched.ended.then(() => undefined) ?? flight.queue?.awaiting ?? undefined;
}

type RunColumns =
  | { sessionId: string }
  | { formationId: string }
  | { scriptId: string }
  | { sessionId?: undefined; formationId?: undefined; scriptId?: undefined };

/** `card-stalled`'s `cap`: a stage's `max_visits`, or an exit's `max_rounds`. */
type CapPayload =
  | { stage: string; visits: number; maxVisits: number; to: string }
  | { exit: string; outcome: ReportOutcome; rounds: number; maxRounds: number; to: string };

/** Why a result was not applied, though the run still held its lease. */
type Fenced = "card-moved" | "card-changed" | "parent-moved";

function flightKey(cardId: string, address: string, fence: number): string {
  return `${cardId}\n${address}\n${fence}`;
}

function trackName(resolved: { track: Track | null } | { problem: string }): string | null {
  return "track" in resolved ? (resolved.track?.name ?? null) : null;
}

function message(err: unknown): string {
  return errorMessage(err);
}

type CardRef = { cardId: string; number: number; stage: string };

/** An `external_confirmation` stage with a confirm_check. */
type CheckedStage = Stage & { confirmedBy: string; confirmCheck: ConfirmCheck };

/** The `waiting` entry for `wait`: at `dispatch` when `to` is null, else at `enter`. */
function waitingEntry(ref: CardRef, address: string, wait: AdmissionWait, to: string | null): TickEntry {
  return { kind: "waiting", ...ref, address, rule: wait.rule, point: to === null ? "dispatch" : "enter", to, wait, reason: formatWait(wait) };
}

/** A capacity refusal from the claim itself, when the facts read after it no longer show a full ceiling. */
function claimRefusalWait(reason: ClaimRefusal): AdmissionWait {
  return { rule: "capacity", summary: `the claim was refused: ${reason}`, heldBy: [], release: "when runs end" };
}

function runIdText(id: { sessionId?: string | null; formationId?: string | null; scriptId?: string | null }): string | null {
  return id.sessionId ?? id.formationId ?? id.scriptId ?? null;
}

/** The session, formation or script id column of a report or transition. */
function runColumns(id: LaunchedRunId): { sessionId: string } | { formationId: string } | { scriptId: string } {
  if (id.sessionId !== undefined) return { sessionId: id.sessionId };
  if (id.formationId !== undefined) return { formationId: id.formationId };
  return { scriptId: id.scriptId };
}

/** `defaultRunStopDeps(murBinary)`, with each function `given` names in its place; an undefined entry keeps the default. */
function runStops(murBinary: string | undefined, given: Partial<RunStopDeps> = {}): RunStopDeps {
  const d = defaultRunStopDeps(murBinary);
  return {
    readMachine: given.readMachine ?? d.readMachine,
    stopCapsule: given.stopCapsule ?? d.stopCapsule,
    stopFormation: given.stopFormation ?? d.stopFormation,
    stopScript: given.stopScript ?? d.stopScript,
  };
}

/** Why reconcile stalled a card whose capsule or team run `runId` (null: none recorded) it found in flight. */
function reconcileReason(runId: string | null, fence: number, stop: { state: RunStopState; lines: readonly string[] } | null): string {
  if (runId === null || stop === null) {
    return `the transit driver restarted while a run was in flight (fence ${fence}; no run id was recorded, so it could not be stopped); it was not resumed. The run ends by its deadline at the latest.`;
  }
  const head = `the transit driver restarted while run ${runId} was in flight (fence ${fence});`;
  switch (stop.state) {
    case "stopped":
      return `${head} transit stopped it, and it was not resumed.`;
    case "already-ended":
      return `${head} it had already ended, and it was not resumed.`;
    case "not-stopped":
      return `${head} transit could not stop it (${stopDetail(stop.lines)}), and it was not resumed. It may still be running: mur ps lists it, and mur stop ${runId} ends it.`;
  }
}

function stopDetail(lines: readonly string[]): string {
  return lines.map((l) => l.trim()).filter((l) => l !== "").join(" ") || "no reason was given";
}

/**
 * Why reconcile released a lease of its own daemon id without stalling the
 * card: the card already had another status (a stall written before the release
 * that never came, or a later person's write), so it was left as it was.
 */
function reconcileReleasedReason(
  lease: { scriptId: string | null },
  runId: string | null,
  fence: number,
  stop: { state: RunStopState; lines: readonly string[] } | null,
  card: { status: string; stage: string },
): string {
  const tail = `the card was already ${card.status} in ${card.stage}, so it was left as it was.`;
  if (lease.scriptId !== null) {
    return `the transit driver restarted holding the lease of script ${lease.scriptId} (fence ${fence}); ${stopDetail(stop?.lines ?? [])}; ${tail}`;
  }
  if (runId === null || stop === null) {
    return `the transit driver restarted holding a lease with no run id (fence ${fence}), so nothing could be stopped; ${tail}`;
  }
  const head = `the transit driver restarted holding the lease of run ${runId} (fence ${fence});`;
  switch (stop.state) {
    case "stopped":
      return `${head} transit stopped it; ${tail}`;
    case "already-ended":
      return `${head} it had already ended; ${tail}`;
    case "not-stopped":
      return `${head} transit could not stop it (${stopDetail(stop.lines)}); mur ps lists it, and mur stop ${runId} ends it; ${tail}`;
  }
}

/** The run id column a lease row names, or none. */
function leaseColumns(lease: { sessionId: string | null; formationId: string | null; scriptId: string | null }): RunColumns {
  if (lease.sessionId !== null) return { sessionId: lease.sessionId };
  if (lease.formationId !== null) return { formationId: lease.formationId };
  if (lease.scriptId !== null) return { scriptId: lease.scriptId };
  return {};
}

function truncate(text: string): string {
  const chars = [...text];
  return chars.length <= RESULT_SUMMARY_MAX ? text : `${chars.slice(0, RESULT_SUMMARY_MAX - 1).join("")}…`;
}

/**
 * Why a launch failed, in one line: for a mur whose `mur run --roster` takes no `--workdir` or
 * `--context`, the release that has them; else mur's first `error[E-…]` line when the error
 * carries captured stderr.
 */
function launchFailure(err: unknown): string {
  if (err instanceof MurCapabilityError && (err.capability === "roster-workdir" || err.capability === "roster-context")) {
    const flag = err.capability === "roster-workdir" ? "workdir" : "context";
    return `this mur's \`mur run --roster\` takes no --${flag}; a roster stage needs mur ${ROSTER_LEAD_FOLDER_MUR} or later (${MUR_RELEASES})`;
  }
  const stderr = (err as { stderr?: unknown } | null)?.stderr;
  if (Array.isArray(stderr)) {
    const line = firstErrorLine(stderr.filter((l): l is string => typeof l === "string"));
    if (line !== null) return line;
  }
  const text = message(err);
  return firstErrorLine(text.split("\n")) ?? text.split("\n")[0];
}

/** The file `uri` names as a one-element list, or none when it names no local file. */
function localPath(uri: string, workspace: string | null): string[] {
  const resolved = resolveDeliverableUri(uri, workspace);
  return "path" in resolved ? [resolved.path] : [];
}

function sweepWarning(stage: string, number: number | null, runId: string | null, problem: string): TickEntry {
  const card = number === null ? "" : `card ${number}: `;
  return { kind: "warning", stage, message: `${card}build output of run ${runId ?? "(not recorded)"} was left behind: ${problem}` };
}

/** What `reports.extra.report` records of a read. */
function readRecord(read: ReportRead, sessionId: string): Record<string, unknown> {
  switch (read.state) {
    case "no-store":
      return { state: read.state, sessionId, path: null, problem: read.problem };
    case "refused":
      return { state: read.state, sessionId, path: read.path, refusal: { reason: read.reason, message: read.message } };
    default: {
      const report = read.report;
      if (report.state !== "concluded") return { state: read.state, sessionId, path: report.path };
      return {
        state: read.state,
        sessionId,
        path: report.path,
        revision: report.revision,
        reportedAt: report.reportedAt.getTime(),
        outcome: report.outcome,
        summary: report.summary,
      };
    }
  }
}

/** The capsule's own progress notes, as `reports.extra.progress` records them; null when it filed none. */
function progressRecord(read: ReportRead): { count: number; lastAt: number; lastNote: string } | null {
  if (read.state !== "concluded" && read.state !== "progress-only") return null;
  const report = read.report;
  if (report.state === "never-reported" || report.notes.length === 0) return null;
  const last = report.notes[report.notes.length - 1];
  return { count: report.progressCount, lastAt: last.at.getTime(), lastNote: last.note };
}

const timer = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** `<os.tmpdir()>/nexus-transit-briefings/<cardId>-<first 8 hex of sha256(address)>-<fence>.md` */
export function briefingFilePath(cardId: string, address: string, fence: number): string {
  const hash = createHash("sha256").update(address).digest("hex").slice(0, 8);
  return path.join(os.tmpdir(), BRIEFING_DIR, `${cardId}-${hash}-${fence}.md`);
}

function writeBriefingFile(file: string, briefing: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  fs.writeFileSync(file, briefing, { mode: 0o600 });
}

function removeFile(file: string | null): void {
  if (file === null) return;
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Nothing there to remove: its directory is not one.
  }
}

/**
 * The report-store cache key of a mur roster: its entry member's manifest for a `source:` lead,
 * else its capsule scoped to the roster's directory. Null when the roster cannot be read.
 */
function rosterLocationKey(dir: string, file: string): string | null {
  try {
    const entry = rosterEntryMember(file);
    if (entry.form === "source") return entry.manifest;
    return `installed\n${entry.capsule}@${entry.version}\n${dir}`;
  } catch {
    return null;
  }
}

const NOT_YET: unique symbol = Symbol("not ended");

/** The run's end if `ended` has already settled, without waiting for it. */
async function settledEnd(ended: Promise<RunEnd>): Promise<RunEnd | typeof NOT_YET> {
  // Both are settled or one is: a settled `ended` wins because it comes first.
  return Promise.race([ended, Promise.resolve(NOT_YET)]);
}

/**
 * What a result write decides admission from: the facts read before it, and
 * whether a deliverable of a required kind has lost its file (`holdingOf`'s
 * `gonePath`), for the card the run was on. Built outside the transaction,
 * which cannot await.
 */
type ResultFacts = AdmissionFacts & { gonePath: ReturnType<typeof goneRequiredPath> };

class Engine implements TickEngine {
  readonly daemonId: string;
  /** Per card id, the dependency state `rebuildDropped` last found nothing dropped in. */
  private readonly judgedDropped = new Map<string, string>();
  private readonly board: BoardService;
  private preset: Preset;
  private readonly projectDir: string;
  private readonly launcher: RunLauncher;
  private readonly machine: MachineCapsuleBudget | null;
  private readonly leaseGraceMs: number;
  private readonly workspace: typeof createWorkspaceProvider;
  private readonly boardId: string;
  private readonly reports: RunReportReader;
  private readonly preflight: PreflightProbeFn;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly scripts: ScriptLauncher;
  private readonly stops: RunStopDeps;
  private readonly checks: ConfirmCheckRunner;
  private readonly measures: ConfirmCheckRunner;
  private readonly sweep: typeof sweepBuildOutput;
  private readonly clock: () => number;
  private readonly schedule = new CheckSchedule();
  private readonly flights = new Map<string, Flight>();
  private readonly providers = new Map<string, Promise<WorkspaceProvider | null>>();
  /**
   * The board's commit identity, resolved at the start of every tick and
   * drain from the current preset and the project checkout's git config; null
   * with `commit_identity: false`.
   */
  private commitIdentity: ResolvedCommitIdentity | null = null;
  /**
   * Report stores found, keyed by manifest path, by `installed\n<capsule>@<version>\n<projectDir>`
   * for an installed capsule, or by the same with its entry member's capsule and the roster's
   * directory for a mur roster; a failure is asked again next time.
   */
  private readonly locations = new Map<string, ReportLocation>();
  /** Stages whose unchecked preflight probe has been warned about. */
  private readonly preflightWarned = new Set<string>();
  private readonly holders: WorkspaceHolders;
  private reconciled = false;
  /**
   * Cards whose push of the card's branch to origin failed and stands
   * (`push: stage`): retried every tick, and passed over by the release pass.
   * Seeded from the board once, on the first retry pass.
   */
  private readonly pushPending = new Set<string>();
  private pushSeeded = false;
  /** Cards the retry pass of this tick tried to push, so dispatch does not report the same wait twice. */
  private readonly pushTried = new Set<string>();
  private dispatching = true;
  private held = false;
  private readonly host: HostProbe | null;
  private readonly cgroups: CgroupReader | null;
  private readonly sampler: RunSampler | null;
  private readonly readiness: StageReadinessView | null;
  private readonly capTokensUsed: () => Promise<number>;
  private readonly launchMemory: LaunchMemoryResolver;
  private readonly presetLibrary: string | null;
  /** The cap gate of the dispatch pass in progress; null outside one, and without a cap. */
  private capGate: CapGate | null = null;
  /** Per merge_queue stage, the card this dispatch pass left waiting at the queue's tail: nothing passes it. */
  private readonly queueDeferred = new Map<string, number>();
  /** Per merge_queue stage with a held card, the target's tip as last read from origin. */
  private readonly trunkTips = new Map<string, { at: number; tip: string | null }>();
  private readonly trunkPollMs: number;

  constructor(opts: TickEngineOptions, boardId: string, daemonId: string) {
    this.board = opts.board;
    this.preset = opts.preset;
    this.projectDir = opts.projectDir;
    this.daemonId = daemonId;
    this.boardId = boardId;
    this.launcher = opts.launcher ?? sdkRunLauncher({ murBinary: opts.murBinary, clock: opts.clock });
    this.machine = opts.machine ?? null;
    this.leaseGraceMs = opts.leaseGraceMs ?? LEASE_GRACE_MS;
    this.trunkPollMs = opts.trunkPollMs ?? TRUNK_POLL_MS;
    this.workspace = opts.workspace ?? createWorkspaceProvider;
    this.reports = opts.reports ?? sdkReportReader({ murBinary: opts.murBinary });
    this.preflight = opts.preflight ?? defaultProbes(opts.murBinary === undefined ? {} : { mur: opts.murBinary });
    this.sleep = opts.sleep ?? timer;
    this.scripts = opts.scripts ?? hostScriptLauncher();
    this.stops = runStops(opts.murBinary, opts.stops);
    this.checks = opts.checks ?? hostConfirmCheckRunner();
    this.measures = opts.measures ?? hostConfirmCheckRunner();
    this.sweep = opts.sweep ?? sweepBuildOutput;
    this.clock = opts.clock ?? Date.now;
    this.holders = new WorkspaceHolders((spec) => this.providerFor(spec));
    this.host = opts.host ?? null;
    this.cgroups = opts.cgroups ?? null;
    this.readiness = opts.readiness ?? null;
    this.presetLibrary = opts.presetLibrary === undefined ? defaultPresetLibrary() : opts.presetLibrary;
    this.launchMemory = new LaunchMemoryResolver(this.board.paths.transitDir, this.presetLibrary);
    this.capTokensUsed =
      opts.capTokensUsed ??
      (async () => {
        const cost = await boardRunsCost(this.board);
        return cost.total.inputTokens + cost.total.outputTokens;
      });
    this.sampler =
      this.cgroups === null
        ? null
        : new RunSampler({
            reader: this.cgroups,
            clock: this.clock,
            everyMs: opts.sampleEveryMs ?? SAMPLE_EVERY_MS,
            onSample: (key, usage) => this.noteUsage(key, usage),
          });
  }

  /** What a sample saw goes onto the run's lease, where the machine's memory rule reads it. Never throws. */
  private noteUsage(key: string, usage: RunUsage): void {
    const flight = this.flights.get(key);
    if (flight === undefined || usage.memoryCurrentBytes === null || this.board.closed) return;
    this.board.noteRunUsage(flight.run, { memoryCurrentBytes: usage.memoryCurrentBytes }).catch(() => undefined);
  }

  /** Clears the sampler's interval once nothing is in flight. */
  private settleSampler(): void {
    if (this.sampler !== null && this.flights.size === 0) this.sampler.stop();
  }

  inFlight(): InFlightRun[] {
    return [...this.flights.values()].map((f) => ({
      cardId: f.cardId,
      number: f.number,
      stage: f.stage.name,
      track: f.track?.name ?? null,
      address: f.run.track,
      visit: f.visit,
      mode: f.mode,
      fence: f.run.fence,
      runId: f.launched.runId,
      reportSessionId: f.launched.reportSessionId,
      contextId: f.contextId,
      deadlineSecs: f.deadlineSecs,
      ended: f.launched.ended,
      done: f.end !== null && f.queue?.held !== true && trunkWait(f) === undefined,
    }));
  }

  whenAnyRunEnds(): Promise<void> {
    // A run held behind another in its merge queue has ended and waits; only the others can change anything.
    const flights = [...this.flights.values()].filter((f) => f.queue?.held !== true);
    if (flights.length === 0) return new Promise<void>(() => undefined);
    // An ended run whose effect is being measured, or whose build output is being removed, is ready again once that settles.
    return Promise.race(flights.map((f) => pendingWork(f) ?? f.launched.ended.then(() => undefined)));
  }

  stopDispatching(): void {
    this.dispatching = false;
    this.settleSampler();
  }

  holdDispatching(held: boolean): void {
    this.held = held;
  }

  usePreset(preset: Preset): void {
    this.preset = preset;
    this.preflightWarned.clear();
  }

  async drain(): Promise<TickReport> {
    const entries: TickEntry[] = [];
    // A merge queue's leases are renewed, and its cards watched, while its runs go on.
    while ([...this.flights.values()].some((f) => f.queue !== null)) {
      let waited: NodeJS.Timeout | undefined;
      await Promise.race([this.whenAnyRunEnds(), new Promise<void>((resolve) => (waited = setTimeout(resolve, QUEUE_POLL_MS)))]);
      clearTimeout(waited);
      await this.resolveIdentity();
      entries.push(...(await this.reap()));
    }
    await Promise.all([...this.flights.values()].map((f) => f.launched.ended));
    await this.resolveIdentity();
    entries.push(...(await this.reap()));
    // A run whose effect that reap began measuring, or whose build output it began removing, writes its result
    // once that settles (it may have already). One run can have both, one after the other.
    for (;;) {
      const pending = [...this.flights.values()].flatMap((f) => pendingWork(f) ?? []);
      if (pending.length === 0) break;
      await Promise.all(pending);
      entries.push(...(await this.reap()));
    }
    this.settleSampler();
    return this.report(entries);
  }

  /** Resolves `commitIdentity` against the current preset and the project checkout, so a reload or a config change counts from now on. */
  private async resolveIdentity(): Promise<void> {
    this.commitIdentity = await resolveCommitIdentity(this.preset.commitIdentity ?? DEFAULT_COMMIT_IDENTITY, this.projectDir);
  }

  async tick(): Promise<TickReport> {
    const entries: TickEntry[] = [];
    this.holders.reset();
    await this.resolveIdentity();
    if (!this.reconciled) {
      this.reconciled = true;
      entries.push(...(await this.reconcile()));
    }
    entries.push(...(await this.reap()));
    entries.push(...(await this.expire()));
    entries.push(...(await this.resetStale()));
    entries.push(...(await this.rebuildDropped()));
    if (this.dispatching) entries.push(...(await this.check()));
    entries.push(...(await this.settle()));
    entries.push(...(await this.retryPushes()));
    await this.promote(entries);
    await this.release(entries);
    if (this.dispatching && !this.held) await this.dispatch(entries);
    return this.report(entries);
  }

  private report(entries: TickEntry[]): TickReport {
    this.settleSampler();
    return { entries, idle: this.flights.size === 0 && !entries.some((e) => ACTIVE_KINDS.has(e.kind)) };
  }

  // ── Reconcile ───────────────────────────────────────────────────────────

  /**
   * Restart is reconciliation, not resumption (spec §7): every lease this
   * daemon id still holds belongs to a run a previous driver launched, which
   * the dead driver can no longer bound. Each held lease's run is stopped first,
   * all at once: a capsule through its session stop, a team through `mur stop`,
   * a script by ending its process group. Only then is each card stalled, under
   * a lease heartbeat again, since a stop can outlast RECONCILE_TTL_MS, and its
   * lease released. The old run is never relaunched or resumed, whatever its
   * stop did; the reason says which it was. A card that no longer reads as its
   * run left it (not idle in the lease's stage: a stall written before a
   * release that never came, or a person's write since) is left as it was and
   * only its lease is released (`stalled: false`). On a `remove_build_output`
   * stage, the stopped run's build output is removed before that.
   */
  private async reconcile(): Promise<TickEntry[]> {
    const mine = (await this.board.listLeases()).filter(
      (l) => l.daemonId === this.daemonId && !this.flights.has(flightKey(l.cardId, l.track, l.fence)),
    );
    const held: typeof mine = [];
    for (const lease of mine) {
      const run: RunToken = { cardId: lease.cardId, track: lease.track, daemonId: this.daemonId, fence: lease.fence };
      if ((await this.board.heartbeat(run, RECONCILE_TTL_MS)).held) held.push(lease);
    }
    const machine = machineOnce(this.stops);
    const stops = await Promise.all(
      held.map((lease): Promise<RunStopResult | null> => {
        const address = lease.track;
        if (lease.scriptId !== null) {
          const runId = lease.scriptId;
          return this.scripts.stop(runId).then(
            (report) => {
              const state = scriptStopState(report);
              return { address, runId, state, ended: state !== "not-stopped", lines: [report.line] };
            },
            (err: unknown) => ({ address, runId, state: "not-stopped", ended: false, lines: [message(err)] }),
          );
        }
        const runId = lease.sessionId ?? lease.formationId;
        if (runId === null) return Promise.resolve(null);
        return stopRun({ address, runId }, this.stops, machine).catch(
          (err: unknown): RunStopResult => ({ address, runId, state: "not-stopped", ended: false, lines: [message(err)] }),
        );
      }),
    );

    const entries: TickEntry[] = [];
    // The stage is the current preset's: the preset the run was dispatched under went with its driver.
    const sweeps = held.map((lease) => this.preset.stages.find((s) => s.removeBuildOutput && s.name === parseAddress(lease.track).stage));
    if (sweeps.some((stage) => stage !== undefined)) {
      // All at once, so every lease has to outlast the longest removal.
      const left = await Promise.all(
        held.map(async (lease, i) => {
          const run: RunToken = { cardId: lease.cardId, track: lease.track, daemonId: this.daemonId, fence: lease.fence };
          const owned = (await this.board.heartbeat(run, SWEEP_LEASE_MS)).held;
          return sweeps[i] === undefined ? [] : this.sweepReconciled(lease, sweeps[i], stops[i]!, owned);
        }),
      );
      entries.push(...left.flat());
    }
    for (const [i, lease] of held.entries()) {
      const run: RunToken = { cardId: lease.cardId, track: lease.track, daemonId: this.daemonId, fence: lease.fence };
      if (!(await this.board.heartbeat(run, RECONCILE_TTL_MS)).held) continue;
      const runId = runIdText(lease);
      const stopped = stops[i]!;
      const stop: ReconcileStop = stopped === null ? "no-run-id" : stopped.state;
      // A queue run changes nothing until it lands, and a landing is found again: the card stays in its queue.
      const queued = this.preset.stages.find((s) => s.name === lease.track);
      if (queued !== undefined && mergeQueueOf(queued) !== null && stop !== "not-stopped") {
        const card = await this.board.findCard({ cardId: lease.cardId });
        if (card !== null && leaseLeftCardRunning(card, lease)) {
          const reason = "the transit driver restarted while its merge queue run was in flight; it is tested again";
          await this.board.write((tx) =>
            tx.appendEvent({
              cardId: lease.cardId,
              kind: MERGE_QUEUE_EVENT,
              payload: { state: "requeued", stage: queued.name, reason, actor: this.daemonId },
              needsHuman: false,
            }),
          );
          await this.board.release(run);
          entries.push({ kind: "requeued", cardId: card.cardId, number: card.number, stage: card.stage, address: lease.track, reason });
          continue;
        }
      }
      const reason =
        lease.scriptId !== null
          ? `the transit driver restarted while script ${lease.scriptId} was in flight (fence ${lease.fence}); it was not resumed: ${stopped.lines[0]}`
          : reconcileReason(runId, lease.fence, stopped);
      let card: { number: number; stage: string; stalled: boolean; reason: string } | null;
      try {
        card = await this.board.writeFenced(run, (tx) => {
          const found = tx.getCard(lease.cardId);
          if (found === null) return null;
          // A card that no longer reads as its run left it already says what
          // happened (its stall was written before a release that never came,
          // or a person acted since); stalling it again would raise a second item.
          if (!leaseLeftCardRunning(found, lease)) {
            const released = reconcileReleasedReason(lease, runId, lease.fence, stopped, found);
            return { number: found.number, stage: found.stage, stalled: false, reason: released };
          }
          const cols = leaseColumns(lease);
          this.writeStall(tx, { run, number: found.number, stage: found.stage, track: this.branchTrackOf(found.stage, lease.track), cols, reportId: null }, reason);
          return { number: found.number, stage: found.stage, stalled: true, reason };
        });
      } catch (err) {
        if (err instanceof BoardStaleFenceError) continue;
        throw err;
      }
      await this.board.release(run);
      if (card !== null) {
        entries.push({
          kind: "reconciled",
          cardId: lease.cardId,
          number: card.number,
          stage: card.stage,
          runId,
          fence: lease.fence,
          reason: card.reason,
          stop,
          stalled: card.stalled,
        });
      }
    }
    return entries;
  }

  /**
   * Removes the build output of a run a previous driver left in flight, with the
   * sessions its start event recorded. Nothing while the run may still be going.
   * The entries are warnings about what is left behind. Never rejects.
   */
  private async sweepReconciled(lease: Lease, stage: Stage, stop: RunStopResult | null, owned: boolean): Promise<TickEntry[]> {
    const runId = runIdText(lease);
    const { cardId } = lease;
    let number: number | null = null;
    let problems: string[];
    try {
      number = (await this.board.findCard({ cardId }))?.number ?? null;
      if (stop === null || !stop.ended) {
        problems = ["the run could not be stopped, so nothing was removed"];
      } else {
        const record = (await loadCardRunRecords(this.board, { cardId })).find((r) => r.runId === runId);
        // A driver that died right after the launch recorded the run on its lease and wrote no start event.
        const unrecorded = lease.sessionId === null ? [] : [{ sessionId: lease.sessionId, recordsDir: null }];
        const sessions = lease.scriptId !== null ? [] : (record?.sessions ?? unrecorded);
        const spec = providerAt(stage, parseAddress(lease.track).track);
        const workspace = owned && spec.type === "tmpdir" ? await this.holders.workspacePath(spec, cardId, lease.track) : null;
        problems = await this.sweepProblems({ sessions, workspace, keep: await this.attachedFiles(this.preset, cardId) });
        if (lease.formationId !== null && sessions.length === 0) problems.push("the sessions of the team were not recorded");
      }
    } catch (err) {
      problems = [message(err)];
    }
    return problems.map((problem) => sweepWarning(stage.name, number, runId, problem));
  }

  // ── Reap ────────────────────────────────────────────────────────────────

  private async reap(): Promise<TickEntry[]> {
    const entries: TickEntry[] = [];
    for (const flight of [...this.flights.values()]) {
      if (flight.queue !== null) continue;
      const end = flight.end ?? (await settledEnd(flight.launched.ended));
      if (end === NOT_YET) continue;
      flight.end = end;
      entries.push(...(await this.reapOne(flight, end)));
    }
    entries.push(...(await this.reapQueues()));
    return entries;
  }

  // ── Merge queue ─────────────────────────────────────────────────────────

  /** The runs of the merge_queue stage `stage`, in queue order: the order they were launched in, head first. */
  private queueAt(stage: string): Flight[] {
    return [...this.flights.values()].filter((f) => f.queue !== null && f.stage.name === stage);
  }

  /**
   * For each queue: drops the first run whose card no longer stands where it was,
   * and every run behind it; then applies results from the head, one at a time,
   * landing each that passed. A card that does not land takes the runs behind it
   * with it, since their candidates hold its work.
   */
  private async reapQueues(): Promise<TickEntry[]> {
    const entries: TickEntry[] = [];
    const stages = new Set([...this.flights.values()].filter((f) => f.queue !== null).map((f) => f.stage.name));
    for (const stage of stages) {
      let chain = this.queueAt(stage);
      for (const [i, flight] of chain.entries()) {
        const gone = await this.leftQueue(flight, chain.slice(0, i));
        if (gone === null) continue;
        entries.push(...(await this.requeue([flight], gone, "left")));
        entries.push(...(await this.requeue(chain.slice(i + 1), `card ${flight.number} ahead of it left the queue`)));
        chain = chain.slice(0, i);
        break;
      }
      for (const flight of chain) {
        const end = flight.end ?? (await settledEnd(flight.launched.ended));
        if (end !== NOT_YET) flight.end = end;
      }
      while (chain.length > 0) {
        const head = chain[0];
        const slot = head.queue!;
        if (head.end === null) break;
        if (slot.landed === null) {
          const fault = await this.trunkFault(head, head.end, entries);
          if (fault === "unknown") {
            // Whatever the answer, the card does not land, and what is behind it holds its work.
            entries.push(...(await this.requeue(chain.slice(1), `card ${head.number} ahead of it did not pass`)));
            chain = [head];
            break;
          }
          if (fault !== null) {
            entries.push(...(await this.requeue([head], fault.reason, "held", fault)));
            entries.push(...(await this.requeue(chain.slice(1), `card ${head.number} ahead of it left the queue`)));
            // A tip read before this hold may be older than the commit held on.
            this.trunkTips.clear();
            chain = [];
            break;
          }
          const passed = head.end.exitCode === 0 && head.end.stoppedByTransit === null;
          slot.landed = false;
          if (passed && slot.prepared.kind === "ready") {
            // The pushes of the cards ahead took time: a person may have moved this one meanwhile.
            const gone = await this.leftQueue(head, []);
            if (gone !== null) {
              slot.landed = null;
              entries.push(...(await this.requeue([head], gone, "left")));
              entries.push(...(await this.requeue(chain.slice(1), `card ${head.number} ahead of it left the queue`)));
              chain = [];
              break;
            }
            const landing = await landCandidate(slot.prepared);
            if (landing.kind === "moved") {
              slot.landed = null;
              entries.push(...(await this.requeue(chain, `${slot.prepared.target} moved while the card was tested`)));
              chain = [];
              break;
            }
            if (landing.kind === "refused") slot.refused = landing.reason;
            else slot.landed = true;
          } else if (passed && slot.prepared.kind === "contained") {
            slot.landed = await this.containedByQueue(head.cardId, slot.prepared);
          }
        }
        if (slot.landed && stacksDependencies(head.stage)) await this.releaseLanded(head.cardId, slot.prepared);
        entries.push(...(await this.reapOne(head, head.end)));
        if (this.flights.has(head.key)) break;
        chain = chain.slice(1);
        removeRunDir(slot.prepared.runDir);
        if (!slot.landed) {
          const conflict = slot.prepared.kind === "conflict";
          await this.board.write((tx) =>
            tx.appendEvent({
              cardId: head.cardId,
              kind: MERGE_QUEUE_EVENT,
              payload: { state: "left", stage, target: slot.prepared.target, reason: "it did not land", ...(conflict ? { conflict } : {}), actor: this.daemonId },
              needsHuman: false,
            }),
          );
          entries.push(...(await this.requeue(chain, `card ${head.number} ahead of it left the queue`)));
          chain = [];
          break;
        }
        const commit = slot.prepared.kind === "ready" ? slot.prepared.candidate : slot.prepared.tip;
        await this.board.write((tx) =>
          tx.appendEvent({
            cardId: head.cardId,
            kind: MERGE_QUEUE_EVENT,
            payload: {
              state: "landed",
              stage,
              target: slot.prepared.target,
              commit,
              // Only a tested candidate tells anything of how the check fares on its commit.
              ...(slot.prepared.kind === "ready" ? { check: queueCheckKey(mergeQueueOf(head.stage)!) } : {}),
              actor: this.daemonId,
            },
            needsHuman: false,
          }),
        );
        this.trunkTips.clear();
        entries.push({ kind: "landed", cardId: head.cardId, number: head.number, stage, address: head.run.track, target: slot.prepared.target, commit });
      }
      for (const [i, flight] of chain.entries()) {
        const slot = flight.queue!;
        if (flight.end === null || slot.held || i === 0) continue;
        slot.held = true;
        await this.board.write((tx) =>
          tx.appendEvent({
            cardId: flight.cardId,
            kind: MERGE_QUEUE_EVENT,
            payload: { state: "tested", stage, target: slot.prepared.target, fence: flight.run.fence, ahead: chain[i - 1].number, actor: this.daemonId },
            needsHuman: false,
          }),
        );
      }
    }
    return entries;
  }

  /**
   * Whether the head's failed check is the trunk's doing: null when it is not (or
   * the run did not fail its check), "unknown" while the trunk is being checked,
   * else the hold. The trunk is what the candidate was built on, and each commit
   * is checked once.
   */
  private async trunkFault(flight: Flight, end: RunEnd, entries: TickEntry[]): Promise<"unknown" | { reason: string; trunk: string; check: string } | null> {
    const slot = flight.queue!;
    const { prepared } = slot;
    const executor = mergeQueueOf(flight.stage)!;
    const check = queueCheckKey(executor);
    const trunk = prepared.base;
    const at = `${prepared.target} at ${trunk.slice(0, 12)}`;
    slot.awaiting = null;
    if (slot.trunk === null) {
      const failed = end.stoppedByTransit === "deadline" || (end.stoppedByTransit === null && end.exitCode !== 0);
      if (!failed || prepared.kind !== "ready" || !checkStarted(prepared)) return null;
      const known = trunkPassed(await this.board.listEvents({ kinds: TRUNK_KINDS }), trunk, check);
      if (known === null) {
        // Another queue's head may be having the same commit checked.
        const other = [...this.flights.values()].find((f) => f.queue?.trunk?.commit === trunk && f.queue.trunk.check === check);
        if (other !== undefined) {
          slot.awaiting = trunkWait(other)!;
          return "unknown";
        }
        const problem = await this.checkTrunk(flight, prepared, executor, check);
        if (problem === null) return "unknown";
        entries.push({ kind: "warning", stage: flight.stage.name, message: `card ${flight.number}: the check could not be run on ${at} alone, so its failure counts as the card's: ${problem}` });
        return null;
      }
      if (known) return null;
    } else {
      const done = await settledEnd(slot.trunk.launched.ended);
      if (done === NOT_YET) return "unknown";
      removeRunDir(slot.trunk.runDir);
      slot.trunk = null;
      // The lease named the trunk's script while it ran.
      await this.board.recordRun(flight.run, flight.launched.runId);
      // Killed, by `stop` or from outside: that says nothing about the trunk.
      if (done.stoppedByTransit !== "deadline" && done.signal !== null) return null;
      const passed = done.exitCode === 0 && done.stoppedByTransit === null;
      await this.board.write((tx) =>
        tx.appendEvent({
          cardId: flight.cardId,
          kind: MERGE_QUEUE_EVENT,
          payload: { state: "trunk-checked", stage: flight.stage.name, target: prepared.target, trunk, check, passed, actor: this.daemonId },
          needsHuman: false,
        }),
      );
      if (passed) return null;
    }
    return { trunk, check, reason: `${at} fails its own check, so the queue is held until ${prepared.target} moves` };
  }

  /** Starts the queue's check on what the candidate was built on, under the card's lease. Returns why it did not start, or null. */
  private async checkTrunk(flight: Flight, prepared: Prepared & { kind: "ready" }, executor: MergeQueueExecutor, check: string): Promise<string | null> {
    const card = (await this.board.findCard({ cardId: flight.cardId }))!;
    const fields = await this.board.getFields(card.cardId);
    const runDir = trunkRunDir(prepared);
    const output = flight.scriptOutput!.replace(/\.log$/, "-trunk.log");
    const trunk = prepared.base;
    let launched: LaunchedScript;
    try {
      await checkOut(prepared.repo, runDir, trunk);
      launched = await this.scripts.launch({
        script: QUEUE_CHECK_SCRIPT,
        cwd: flight.workspace ?? this.projectDir,
        env: {
          ...scriptEnv(card, fields, flight.workspace, process.env, null, null, this.commitIdentity),
          TRANSIT_CHECK: executor.check,
          TRANSIT_PRECHECK: "",
          TRANSIT_CANDIDATE_DIR: runDir,
          TRANSIT_CANDIDATE: trunk,
          TRANSIT_BASE_COMMIT: trunk,
          TRANSIT_TARGET_COMMIT: trunk,
          TRANSIT_CONFLICT: "",
        },
        deadlineSecs: flight.deadlineSecs,
        outputFile: output,
      });
    } catch (err) {
      removeRunDir(runDir);
      return message(err);
    }
    flight.queue!.trunk = { launched, runDir, commit: trunk, check };
    // A driver that restarts, and `stop`, end the script the lease names.
    await this.board.recordRun(flight.run, launched.runId);
    await this.board.write((tx) =>
      tx.appendEvent({
        cardId: flight.cardId,
        kind: MERGE_QUEUE_EVENT,
        payload: {
          state: "checking-trunk",
          stage: flight.stage.name,
          target: prepared.target,
          fence: flight.run.fence,
          trunk,
          check,
          output,
          reason: `its check failed; the check is running on ${prepared.target} at ${trunk.slice(0, 12)} alone`,
          actor: this.daemonId,
        },
        needsHuman: false,
      }),
    );
    return null;
  }

  /** Why a card held on a failing trunk stays out of the queue, or null once the trunk has moved. */
  private async trunkHold(candidate: Candidate, executor: MergeQueueExecutor): Promise<string | null> {
    const hold = standingHold(await this.board.listEvents({ cardId: candidate.card.cardId, kinds: HOLD_KINDS }), queueCheckKey(executor));
    if (hold === null) return null;
    let seen = this.trunkTips.get(candidate.stage.name);
    if (seen === undefined || this.clock() - seen.at >= this.trunkPollMs) {
      const provider = await this.providerFor(candidate.provider).catch(() => null);
      seen = { at: this.clock(), tip: provider === null ? null : await readTargetTip(provider, executor.target) };
      this.trunkTips.set(candidate.stage.name, seen);
    }
    return seen.tip === null || seen.tip === hold.trunk ? hold.reason : null;
  }

  /**
   * Why `flight` no longer stands in its queue, or null while it does; renews its
   * lease. A card a person moved, stopped or parked, one whose lease is gone, and
   * one given a dependency that has not landed has left, unless the stage
   * stacks dependencies and that card is `ahead` of it. (Admission keeps a card
   * out of a stage's runs until its dependencies are past the stage, or in a
   * stacking queue with it.)
   */
  private async leftQueue(flight: Flight, ahead: readonly Flight[]): Promise<string | null> {
    const held = await this.board.heartbeat(flight.run, flight.deadlineSecs * 1000 + this.leaseGraceMs);
    if (!held.held) return "its run lost its lease";
    const stands = await this.board.write((tx) => {
      const now = tx.getCard(flight.cardId);
      if (now === null || now.archivedAt !== null || now.status !== "idle" || now.stage !== flight.stage.name) return false;
      return countVisits(now, tx.listTransitions(flight.cardId)).current.visit === flight.visit && !this.staleWork(tx, now);
    });
    if (!stands) return "it is no longer where its run found it";
    for (const id of await this.board.listDependencies(flight.cardId)) {
      const dep = await this.board.findCard({ cardId: id });
      if (dep !== null && dep.archivedAt === null && !isPast(this.preset, flight.stage, dep)) {
        if (stacksDependencies(flight.stage) && ahead.some((f) => f.cardId === id)) continue;
        return `it depends on card ${dep.number}, which has not landed`;
      }
    }
    return null;
  }

  /**
   * Whether the target holds the card's work because this queue put it there: a
   * candidate built for the card is in the target (a push whose result was never
   * written). A branch that simply holds nothing new has not landed anything.
   */
  private async containedByQueue(cardId: string, prepared: Prepared): Promise<boolean> {
    for (const event of await this.board.listEvents({ cardId, kinds: [MERGE_QUEUE_EVENT] })) {
      const { candidate } = event.payload as { candidate?: unknown };
      if (typeof candidate === "string" && (await landedBefore(prepared.repo, candidate, prepared.tip))) return true;
    }
    return false;
  }

  /**
   * A card queued behind its dependency holds that card's commits until both
   * have landed. They are released before the card's result is applied, which
   * moves it past the shipping gate.
   */
  private async releaseLanded(cardId: string, prepared: Prepared): Promise<void> {
    const commit = prepared.kind === "ready" ? prepared.candidate : prepared.tip;
    for (const h of heldCommits(await this.board.listEvents({ cardId }))) {
      if (!(await isAncestor(prepared.repo, h.commit, commit))) continue;
      await this.board.write((tx) =>
        tx.appendEvent({ cardId, kind: DEPENDENCY_RELEASED_EVENT, payload: { commit: h.commit, how: "landed", actor: this.daemonId }, needsHuman: false }),
      );
    }
  }

  /**
   * Ends each run, drops its result and releases its lease. The card is left as
   * it is: still in the queue's stage it is tested again.
   */
  private async requeue(
    flights: readonly Flight[],
    reason: string,
    state: "requeued" | "left" | "held" = "requeued",
    held: { trunk: string; check: string } | null = null,
  ): Promise<TickEntry[]> {
    const entries: TickEntry[] = [];
    for (const flight of flights) {
      await flight.launched.stop();
      const end = await flight.launched.ended;
      const slot = flight.queue!;
      removeRunDir(slot.prepared.runDir);
      if (slot.trunk !== null) {
        await slot.trunk.launched.stop();
        removeRunDir(slot.trunk.runDir);
      }
      await this.board.write((tx) => {
        if (tx.getCard(flight.cardId) === null) return;
        tx.appendEvent({
          cardId: flight.cardId,
          kind: "script-done",
          payload: {
            track: flight.run.track,
            fence: flight.run.fence,
            ...runColumns(flight.launched.runId),
            exitCode: end.exitCode,
            signal: end.signal,
            stoppedByTransit: end.stoppedByTransit,
            endedAt: end.endedAt,
          },
        });
        tx.appendEvent({
          cardId: flight.cardId,
          kind: MERGE_QUEUE_EVENT,
          payload: { state, stage: flight.stage.name, target: slot.prepared.target, ...(held === null ? {} : { trunk: held.trunk, check: held.check }), reason, actor: this.daemonId },
          needsHuman: false,
        });
      });
      this.forget(flight);
      await this.board.release(flight.run);
      entries.push({ kind: "requeued", cardId: flight.cardId, number: flight.number, stage: flight.stage.name, address: flight.run.track, reason });
    }
    return entries;
  }

  /** A card at a queue's stage that is not tested yet: the entry, and an event when the reason is new. */
  private async queued(ref: CardRef, address: string, target: string, reason: string): Promise<TickEntry> {
    const last = lastQueueEvent(await this.board.listEvents({ cardId: ref.cardId, kinds: [MERGE_QUEUE_EVENT] }));
    if (last?.state !== "waiting" || last.reason !== reason) {
      await this.board.write((tx) =>
        tx.appendEvent({
          cardId: ref.cardId,
          kind: MERGE_QUEUE_EVENT,
          payload: { state: "waiting", stage: ref.stage, target, reason, actor: this.daemonId },
          needsHuman: false,
        }),
      );
    }
    return { kind: "queued", ...ref, address, reason };
  }

  /** Why a card may not join its queue now, or null. */
  private async queueHold(candidate: Candidate, live: readonly Lease[]): Promise<string | null> {
    const { stage } = candidate;
    const chain = this.queueAt(stage.name);
    const behind = this.queueDeferred.get(stage.name);
    if (behind !== undefined) return `waits behind card ${behind}, which is tested once the cards ahead of it have landed`;
    // A run that has already failed leaves the queue, so anything built behind it now would be thrown away.
    const failed = chain.find((f) => f.queue!.prepared.kind === "conflict" || (f.end !== null && (f.end.exitCode !== 0 || f.end.stoppedByTransit !== null)));
    if (failed !== undefined) return `waits for card ${failed.number}, which did not pass, to leave the queue`;
    if (live.some((l) => l.track === stage.name && !chain.some((f) => f.cardId === l.cardId))) {
      return "waits for a run this driver did not launch to end";
    }
    if (stacksDependencies(stage)) {
      for (const id of candidate.card.dependsOn) {
        const dep = await this.board.findCard({ cardId: id });
        if (dep === null || dep.archivedAt !== null || isPast(this.preset, stage, dep) || chain.some((f) => f.cardId === id)) continue;
        return `waits for card ${dep.number}, which it depends on, to join the queue`;
      }
    }
    return null;
  }

  /** `candidates` with each merge_queue stage's cards in the order they join it. */
  private async queueOrdered(candidates: readonly Candidate[]): Promise<Candidate[]> {
    const out = [...candidates];
    for (const stage of this.preset.stages) {
      if (mergeQueueOf(stage) === null) continue;
      const places = out.flatMap((c, i) => (c.stage.name === stage.name ? [i] : []));
      if (places.length < 2) continue;
      const entered = new Map<string, number>();
      for (const i of places) entered.set(out[i].card.cardId, enteredAt(out[i].card, await this.board.listTransitions(out[i].card.cardId)));
      const ordered = inQueueOrder(places.map((i) => out[i]), (c) => c.card, entered);
      for (const [n, i] of places.entries()) out[i] = ordered[n];
    }
    return out;
  }

  /**
   * Builds the card's candidate behind the queue and starts its check, from a
   * claimed and provisioned key. A card that conflicts with the target is run as
   * a failure at once; one that conflicts only with cards ahead of it waits.
   */
  private async launchQueued(input: {
    candidate: Candidate;
    preset: Preset;
    run: RunToken;
    executor: MergeQueueExecutor;
    provider: WorkspaceProvider;
    handle: WorkspaceHandle;
    deadlineSecs: number;
    ttlMs: number;
  }): Promise<TickEntry> {
    const { candidate, run, executor, provider, handle } = input;
    const { card, stage, address } = candidate;
    const ref = { cardId: card.cardId, number: card.number, stage: stage.name };
    const ahead = this.queueAt(stage.name).at(-1);
    let prepared: Prepared;
    try {
      const built = ahead?.queue!.prepared;
      prepared = await prepareCandidate({
        provider,
        handle,
        target: executor.target,
        card,
        ahead: built === undefined ? null : builtOnto(built),
        fence: run.fence,
        identity: this.commitIdentity,
      });
      if (prepared.kind === "conflict" && ahead === undefined) {
        await provider.importRef!(handle, prepared.repo, `refs/nexus-transit/target/${card.cardId}`, QUEUE_TARGET_REF);
      }
    } catch (err) {
      if (err instanceof WorkspaceError && err.reason === "fetch-failed") return this.fetchWait(run, ref, address, null, err.message);
      return this.stallClaimed(run, ref, null, `the merge candidate could not be built: ${message(err)}`);
    }
    if (prepared.kind === "conflict" && ahead !== undefined) {
      await this.board.release(run);
      this.queueDeferred.set(stage.name, card.number);
      return this.queued(ref, address, executor.target, `conflicts with the cards ahead of it in ${prepared.paths.join(", ")}; it is tried again once they have landed`);
    }

    const script =
      prepared.kind === "ready" ? QUEUE_CHECK_SCRIPT : prepared.kind === "conflict" ? 'printf "%s\\n" "$TRANSIT_CONFLICT" >&2; exit 1' : "exit 0";
    const env: NodeJS.ProcessEnv = {
      TRANSIT_CHECK: executor.check,
      TRANSIT_PRECHECK: executor.precheck ?? "",
      TRANSIT_CANDIDATE_DIR: prepared.runDir ?? "",
      TRANSIT_CANDIDATE: prepared.kind === "ready" ? prepared.candidate : "",
      TRANSIT_BASE_COMMIT: prepared.base,
      TRANSIT_TARGET_COMMIT: prepared.tip,
      TRANSIT_CONFLICT:
        prepared.kind === "conflict"
          ? `the card does not merge into ${executor.target} at ${prepared.tip}: conflicts in ${prepared.paths.join(", ")}. ` +
            `That commit is in the card's clone as ${QUEUE_TARGET_REF}. Finish the merge in progress in the workspace, ` +
            `or if there is none run git merge ${QUEUE_TARGET_REF}, then resolve and commit.`
          : "",
    };
    const entry = await this.launchScript({
      candidate,
      preset: input.preset,
      run,
      executor: { type: "script", apply: script, reverse: "", timeoutSecs: executor.timeoutSecs },
      handle,
      deadlineSecs: input.deadlineSecs,
      ttlMs: input.ttlMs,
      env,
      queue: { prepared, held: false, landed: null, refused: null, trunk: null, awaiting: null },
    });
    if (entry.kind !== "dispatched") {
      removeRunDir(prepared.runDir);
      return entry;
    }
    await this.board.write((tx) =>
      tx.appendEvent({
        cardId: card.cardId,
        kind: MERGE_QUEUE_EVENT,
        payload: {
          state: "entered",
          stage: stage.name,
          target: executor.target,
          fence: run.fence,
          base: prepared.base,
          head: prepared.head,
          ...(prepared.kind === "ready" ? { candidate: prepared.candidate } : {}),
          ...(prepared.kind === "conflict" ? { conflict: true } : {}),
          ...(ahead === undefined ? {} : { ahead: ahead.number }),
          actor: this.daemonId,
        },
        needsHuman: false,
      }),
    );
    return entry;
  }

  /** The verdict of a queue run, from how its check ended and what the target then took. */
  private async judgeQueued(flight: Flight, id: string, end: RunEnd): Promise<RunJudgement> {
    const slot = flight.queue!;
    const { stage } = flight;
    const judged = judgeScript({ scriptId: id, stage: stage.name, end, deadlineSecs: flight.deadlineSecs, outputFile: flight.scriptOutput! });
    const { target } = slot.prepared;
    const where = `its output is in ${flight.scriptOutput}`;
    let outcome: ReportOutcome;
    let summary: string;
    if (slot.landed === true) {
      outcome = "success";
      summary = `passed the merge queue and is in ${target}; ${where}`;
    } else if (slot.refused !== null) {
      outcome = "failed";
      summary = `passed its check, but ${target} refused the push: ${slot.refused}`;
    } else if (end.stoppedByTransit !== null) {
      outcome = "failed";
      summary = judged.summary;
    } else if (end.exitCode === 0) {
      outcome = "failed";
      summary = `the card's branch holds nothing that is not already in ${target}, so there is nothing to land; was the work committed?`;
    } else {
      outcome = "rejected";
      const conflict = slot.prepared.kind === "conflict";
      summary = `${conflict ? "conflicts with" : "did not pass the merge queue for"} ${target}${end.firstError === null ? "" : `: ${end.firstError}`}; ${where}`;
    }
    const verdict: RunVerdict = { outcome, source: "script", summary, reported: null, postConditions: null };
    const back = exitFor({ stage, track: null }, outcome);
    const notes =
      outcome === "success" || back?.kind !== "route"
        ? []
        : [{ stage: back.to.stage, body: `${summary}\n${await readRefusalNote(flight.scriptOutput!, stage.name)}` }];
    return { read: null, verdict, attachments: { deliverables: [], notes, dropped: [] }, scriptDeliverables: null, touches: null };
  }

  /**
   * The run's verdict and what its report attaches, read before the result
   * write. A script files no report: its exit status decides, and after an
   * exit 0 the lines it wrote to its deliverables file are what it attaches,
   * all of them or, when one does not check, none and a failure. Either way
   * post_conditions check this run's attachments.
   */
  private async judge(flight: Flight, id: string, end: RunEnd): Promise<RunJudgement> {
    const { stage } = flight;
    if (flight.queue !== null) return this.judgeQueued(flight, id, end);
    if (flight.scriptOutput !== null) {
      // A script stage (not a script track) whose rejected exit routes takes its refusal exit as that outcome.
      const back = flight.track === null ? exitFor({ stage, track: null }, "rejected") : undefined;
      const refusalRoutes = back?.kind === "route";
      const judged = { scriptId: id, stage: flight.run.track, end, deadlineSecs: flight.deadlineSecs, outputFile: flight.scriptOutput, refusalRoutes };
      let verdict = judgeScript(judged);
      if (verdict.outcome === "rejected" && back?.kind === "route") {
        const note = await readRefusalNote(flight.scriptOutput, flight.run.track);
        const attachments: ReportAttachments = { deliverables: [], notes: [{ stage: back.to.stage, body: note }], dropped: [] };
        return { read: null, verdict, attachments, scriptDeliverables: null, touches: null };
      }
      if (verdict.outcome !== "success") return { read: null, verdict, attachments: NO_ATTACHMENTS, scriptDeliverables: null, touches: null };
      const file = flight.scriptDeliverables!;
      const checked = await readScriptDeliverables(file, {
        kinds: flight.preset.deliverableKinds.map((k) => k.name),
        produces: stage.produces,
        stage: stage.name,
        workspace: flight.workspace,
      });
      if (!checked.ok) {
        verdict = judgeScript({ ...judged, deliverableProblems: checked.problems });
        return { read: null, verdict, attachments: NO_ATTACHMENTS, scriptDeliverables: { file, attached: 0, problems: checked.problems }, touches: null };
      }
      const attachments: ReportAttachments = { deliverables: checked.deliverables, notes: [], dropped: [] };
      if (stage.postConditions.length > 0) {
        const failures = await checkPostConditions({ conditions: stage.postConditions, deliverables: attachments.deliverables, workspace: flight.workspace });
        verdict = guardVerdict(verdict, failures);
      }
      const touches = await this.touchesFrom(flight, verdict, attachments);
      verdict = guardTouchesFrom(verdict, touches?.kind === "refused" ? touches.problem : null);
      return { read: null, verdict, attachments, scriptDeliverables: { file, attached: attachments.deliverables.length, problems: [] }, touches };
    }
    const read = await this.reports.read(flight.location!, flight.launched.reportSessionId!);
    let verdict = judgeRun({ runId: id, end, deadlineSecs: flight.deadlineSecs, stage: stage.name, requireReport: stage.requireReport, read });
    const sizeStop = verdict.outcome === "failed" ? sizeStopOf(end.firstError) : null;
    if (sizeStop !== null) {
      const { workspace, number: cardNumber } = flight;
      flight.sizeStop ??= sizeStopText({ stop: sizeStop, workspace, sizes: workspace === null ? null : await largestFolders(workspace), cardNumber });
      verdict = { ...verdict, summary: `${flight.sizeStop}. ${verdict.summary}` };
    }
    const attachments = read.state === "concluded" && read.report.state === "concluded" ? reportAttachments(flight.preset, read.report) : NO_ATTACHMENTS;
    if (verdict.outcome === "success") verdict = guardLeftMerge(verdict, await this.leftMergeProblem(flight));
    if (verdict.outcome === "success" && stage.postConditions.length > 0) {
      const failures = await checkPostConditions({ conditions: stage.postConditions, deliverables: attachments.deliverables, workspace: flight.workspace });
      verdict = guardVerdict(verdict, failures);
    }
    const touches = await this.touchesFrom(flight, verdict, attachments);
    verdict = guardTouchesFrom(verdict, touches?.kind === "refused" ? touches.problem : null);
    return { read, verdict, attachments, scriptDeliverables: null, touches };
  }

  /** The stage's `touches_from` read, after a run still `success` once post_conditions applied; null when nothing is read. */
  private async touchesFrom(flight: Flight, verdict: RunVerdict, attachments: ReportAttachments): Promise<TouchesFromRead | null> {
    const kind = flight.stage.touchesFrom;
    if (kind === null || verdict.outcome !== "success") return null;
    return readTouchesFrom({ deliverableKind: kind, deliverables: attachments.deliverables, workspace: flight.workspace });
  }

  /**
   * One content record per attached deliverable, in order: the file's hash and
   * size, and on a git workspace the blob and commit that hold it. Never
   * rejects, and changes nothing a run decides: a failure is a note on the row.
   */
  private async deliverableContents(flight: Flight, attachments: ReportAttachments): Promise<DeliverableContent[]> {
    if (attachments.deliverables.length === 0) return [];
    let fileCommit: ((relPath: string) => Promise<WorkspaceFileCommit | null>) | null = null;
    try {
      const provider = await this.providerFor(providerAt(flight.stage, flight.track?.name ?? null));
      if (provider !== null) {
        const handle = provider.locate({ cardId: flight.cardId, stage: flight.run.track });
        fileCommit = (relPath) => provider.fileCommit(handle, relPath);
      }
    } catch (err) {
      // The note says why no commit was looked for.
      const why = new Error(`the workspace provider could not be made: ${message(err)}`);
      fileCommit = () => Promise.reject(why);
    }
    const contents: DeliverableContent[] = [];
    for (const d of attachments.deliverables) {
      contents.push(await recordDeliverableContent({ uri: d.uri, workspace: flight.workspace, fileCommit }));
    }
    return contents;
  }

  /**
   * Records what a capsule run used, once, whether or not its result is then
   * applied. Not for a script, nor a run Transit stopped by hand
   * (`stop`): its usage says nothing about the stage. A failed write is a warning, and so
   * is a session whose limits could not be read.
   */
  private async recordProfile(flight: Flight, end: RunEnd, id: string): Promise<TickEntry[]> {
    if (flight.profiled) return [];
    flight.profiled = true;
    const usage = this.sampler?.finish(flight.key) ?? null;
    flight.usage = usage;
    if (flight.capsuleKey === null || end.stoppedByTransit === "stop") return [];
    const measured = usage !== null && usage.measured && usage.memoryPeakBytes !== null;
    const { resourcesUsed, notes } = await this.readLimitsReached(flight, id);
    try {
      await this.board.recordRunProfile({
        cardId: flight.cardId,
        stage: flight.stage.name,
        address: flight.run.track,
        capsuleKey: flight.capsuleKey,
        runId: id,
        fence: flight.run.fence,
        startedAt: flight.startedAt,
        endedAt: Math.max(flight.startedAt, end.endedAt),
        memoryPeakBytes: measured ? usage.memoryPeakBytes : null,
        cpuUsec: measured ? usage.cpuUsec : null,
        rampMs: measured ? usage.rampMs : null,
        unmeasured: measured ? null : (usage?.unmeasured ?? "not sampled"),
        wholeScope: measured ? usage.wholeScope : null,
        peakCoresMilli: measured && usage.peakCores !== null ? Math.round(usage.peakCores * 1000) : null,
        leftOutProcesses: measured ? (usage.leftOut?.processes ?? null) : null,
        leftOutBytes: measured ? (usage.leftOut?.memoryBytes ?? null) : null,
        resourcesUsed,
      });
      return notes;
    } catch (err) {
      return [...notes, { kind: "warning", stage: flight.stage.name, message: `the run profile of ${id} was not recorded: ${message(err)}` }];
    }
  }

  /**
   * What each session of an ended run reached of its limits, from its trace; null when none gave
   * figures. A trace that is there and cannot be read is a `limits-not-read` event and a warning,
   * and changes nothing else of the run. Never rejects.
   */
  private async readLimitsReached(flight: Flight, id: string): Promise<{ resourcesUsed: MemberResources[] | null; notes: TickEntry[] }> {
    const resourcesUsed: MemberResources[] = [];
    const notes: TickEntry[] = [];
    const stage = flight.stage.name;
    const address = flight.run.track;
    for (const { member, sessionId, recordsDir } of flight.launched.sessions) {
      if (recordsDir === null) continue;
      const read = await readResourcesUsed(recordsDir);
      if (read.kind === "read") resourcesUsed.push({ member, used: read.used });
      if (read.kind !== "unreadable") continue;
      const { path, why } = read;
      notes.push({
        kind: "warning",
        stage,
        message: `card ${flight.number}: the limits run ${id} reached at ${address} were not read${member === null ? "" : ` for ${member}`}: ${why} (${path})`,
      });
      const payload = { track: address, stage, visit: flight.visit, fence: flight.run.fence, runId: id, member, sessionId, path, why };
      try {
        await this.board.write((tx) => tx.appendEvent({ cardId: flight.cardId, kind: "limits-not-read", payload, needsHuman: false }));
      } catch {
        // The card is gone or the board is busy: the warning says it all.
      }
    }
    return { resourcesUsed: resourcesUsed.length === 0 ? null : resourcesUsed, notes };
  }

  private async reapOne(flight: Flight, end: RunEnd): Promise<TickEntry[]> {
    const { run, stage, track, visit, mode } = flight;
    const id = runIdText(flight.launched.runId)!;
    const card = { cardId: flight.cardId, number: flight.number, stage: stage.name };
    // While its effect is measured or its build output removed, the run is judged once: a later pass writes what the first read.
    const earlier = flight.sweeping ?? flight.measuring;
    const profileNotes = earlier?.profileNotes ?? (await this.recordProfile(flight, end, id));
    const judged = earlier?.judged ?? (await this.judge(flight, id, end));
    const { read, verdict, attachments, scriptDeliverables, touches } = judged;
    // Committed (commit_deliverables) and pushed (push: stage) before the
    // content rows are read, so the rows name the new commit. Neither changes
    // the verdict, the route or the report.
    flight.published ??= await this.publish(flight, end, attachments);
    const published = flight.published;
    const { outcome, summary } = verdict;
    // Measured before the write, once: its record joins the run's own result
    // write. The measure is not waited for, so it holds up neither the other
    // runs' reaps nor the tick; until it settles this run writes nothing.
    if (flight.effect === undefined) {
      if (flight.measuring === undefined) {
        const started = await this.startMeasure(flight, judged, profileNotes);
        if (started === null) flight.effect = null;
        else flight.measuring = started;
      }
      const pending = flight.measuring;
      if (pending !== undefined) {
        if (pending.settled === null) return [];
        if ("error" in pending.settled) {
          // Never expected (measureEffect never rejects); the next pass measures again.
          flight.measuring = undefined;
          throw pending.settled.error;
        }
        flight.effect = pending.settled.value;
      }
    }
    const effect = flight.effect ?? null;
    // What each attached file holds, read before the write: the write's callback is synchronous.
    const contents = flight.sweeping?.contents ?? (await this.deliverableContents(flight, attachments));
    // A to_chosen exit's choice, read before the write for the same reason. A
    // fan_out's exits are its join's, never chosen (validate.ts refuses them).
    let choice: TrackChoice | null = flight.sweeping?.choice ?? null;
    const exit = mode === "fan_out" ? undefined : exitFor({ stage, track }, outcome);
    if (exit?.kind === "chosen" && flight.sweeping === undefined) {
      choice = await readTrackChoice({
        exit,
        outcome,
        owner: exitOwner({ stage, track }, outcome),
        deliverables: attachments.deliverables,
        workspace: flight.workspace,
        summary,
      });
    }
    // Last before the write: every file of the run has been read, and no other
    // run of the card can start in the workspace until the lease is released.
    if (stage.removeBuildOutput) {
      flight.sweeping ??= await this.startSweep(flight, { judged, profileNotes, contents, choice });
      if (flight.sweeping.problems === null) return [];
    }
    // The route the write takes, decided here too (routeRun is pure): a run killed at its
    // memory limit may replace it, and what that does is read and learned before the write.
    const decided = mode === "fan_out" ? null : routeRun(flight.preset, { stage, track }, outcome, summary, choice);
    if (flight.memoryPlan === undefined) flight.memoryPlan = await this.planMemory(flight, end, outcome, decided);
    const plan = flight.memoryPlan;
    const entries: TickEntry[] = [
      {
        kind: "ended",
        ...card,
        address: run.track,
        runId: id,
        exitCode: end.exitCode,
        signal: end.signal,
        firstError: end.firstError,
        stoppedByTransit: end.stoppedByTransit,
        deadlineSecs: flight.deadlineSecs,
        summary,
        verdict: {
          outcome,
          source: verdict.source,
          guarded: (verdict.postConditions?.failures.length ?? 0) > 0,
          ...(scriptDeliverables !== null && scriptDeliverables.problems.length > 0 ? { deliverablesRefused: true } : {}),
        },
      },
      ...profileNotes,
      ...published,
      ...(flight.sweeping?.problems ?? []).map((problem) => sweepWarning(stage.name, flight.number, id, problem)),
    ];
    const cols = runColumns(flight.launched.runId);
    // Read before the write: admission decides a forward move inside it, from these.
    const factsRead = await this.facts();
    // A declaration this run sets is the one its own forward move is admitted with.
    const admissionFacts =
      touches?.kind === "set"
        ? { ...factsRead, cards: factsRead.cards.map((c) => (c.cardId === flight.cardId ? { ...c, touches: touches.entries } : c)) }
        : factsRead;
    const facts: ResultFacts = {
      ...admissionFacts,
      gonePath: goneRequiredPath(
        requiredKinds(admissionFacts.preset),
        await cardWorkspacePaths(admissionFacts.preset, flight.cardId, (spec, cardId, at) => this.holders.workspacePath(spec, cardId, at)),
      ),
    };
    let result: { fenced: Fenced } | { entries: TickEntry[] };
    try {
      result = await this.board.writeFenced(run, (tx): { fenced: Fenced } | { entries: TickEntry[] } => {
        // The result fence: the card must still be where the run found it.
        const now = tx.getCard(flight.cardId);
        if (now === null) return { fenced: "card-changed" };
        const counts = countVisits(now, tx.listTransitions(flight.cardId));
        if (
          now.stage !== stage.name ||
          counts.current.visit !== visit ||
          (mode === "branch" && trackName(currentTrack(stage, counts)) !== track!.name)
        ) {
          return { fenced: "card-moved" };
        }
        if (now.archivedAt !== null || now.status !== "idle") return { fenced: "card-changed" };
        // A result about work a parent's move made stale is not applied; the next pass resets the card.
        if (this.staleWork(tx, now)) return { fenced: "parent-moved" };

        const ended = { exitCode: end.exitCode, signal: end.signal, stoppedByTransit: end.stoppedByTransit };
        const memoryLimit =
          plan === null
            ? {}
            : {
                memoryLimit: {
                  bytes: plan.launch.bytes,
                  source: plan.launch.source,
                  reached: plan.hit === null ? null : { by: plan.hit.by, oomKills: plan.hit.oomKills, peakBytes: plan.hit.peakBytes },
                },
              };
        const done = { track: run.track, fence: run.fence, ...cols, ...ended, endedAt: end.endedAt, ...memoryLimit };
        tx.appendEvent({
          cardId: flight.cardId,
          kind: "sessionId" in cols ? "capsule-done" : "formationId" in cols ? "formation-stop" : "script-done",
          payload: done,
        });
        const extra =
          read === null
            ? {
                source: verdict.source,
                exitCode: end.exitCode,
                signal: end.signal,
                stoppedByTransit: end.stoppedByTransit,
                stderr: end.firstError,
                output: flight.scriptOutput,
                postConditions: verdict.postConditions,
                deliverables: scriptDeliverables,
                ...verdictHistory(attachments),
                ...(effect === null ? {} : { effect: effectExtra(effect) }),
              }
            : {
                source: verdict.source,
                exitCode: end.exitCode,
                signal: end.signal,
                firstError: end.firstError,
                stoppedByTransit: end.stoppedByTransit,
                report: readRecord(read, flight.launched.reportSessionId!),
                progress: progressRecord(read),
                postConditions: verdict.postConditions,
                dropped: attachments.dropped,
                ...verdictHistory(attachments),
                ...(effect === null ? {} : { effect: effectExtra(effect) }),
              };
        const report = tx.recordReport({
          cardId: flight.cardId,
          stage: stage.name,
          ...cols,
          outcome,
          summary,
          extra,
          track: track?.name ?? null,
          visit,
        });
        // The run's address is where its attachments come from: `Stage`, or `Stage.track`.
        const attached = attachments.deliverables.map((d, i) =>
          tx.addDeliverable({
            cardId: flight.cardId,
            name: d.name,
            kind: d.kind,
            uri: d.uri,
            producedBy: run.track,
            reportId: report.reportId,
            content: contents[i],
          }),
        );
        if (touches?.kind === "set") tx.setCardTouches(flight.cardId, touches.entries);
        // A success settles what this address asked of other stages before; what it asks now stands.
        if (outcome === "success") tx.clearStageNotes(flight.cardId, { originStage: run.track });
        // Kept until a run succeeds, so a retry is told to merge too.
        if (outcome === "success" && this.preset.parentReset !== null) tx.clearStageNotes(flight.cardId, { stage: stage.name, originStage: PARENT_RESET_NOTE });
        if (outcome === "success" && stage.index < (shippingGate(this.preset)?.index ?? 0)) tx.clearStageNotes(flight.cardId, { stage: stage.name, originStage: DEPENDENCY_NOTE });
        for (const note of attachments.notes) {
          tx.putStageNote({ cardId: flight.cardId, stage: note.stage, originStage: run.track, body: note.body });
        }
        tx.appendEvent({
          cardId: flight.cardId,
          kind: "card-reported",
          payload: {
            track: run.track,
            fence: run.fence,
            visit,
            reportId: report.reportId,
            outcome,
            exitCode: end.exitCode,
            signal: end.signal,
            firstError: end.firstError,
            source: verdict.source,
            reportState: read?.state ?? null,
            revision: verdict.reported?.revision ?? null,
            deliverables: attachments.deliverables.length,
            notesFor: attachments.notes.map((n) => n.stage),
            // A script's refusal: the note it leaves on the stage it sends the card back to.
            ...(verdict.source === "script" && outcome === "rejected" ? { note: attachments.notes[0]?.body ?? null } : {}),
          },
          needsHuman: false,
        });
        // Before the route, so a raise the route writes (held, stalled) names the item; the effect never changes the route.
        const measured = effect === null ? [] : [this.recordEffect(tx, flight, effect, report.reportId)];
        const from: MoveFrom = {
          run,
          number: flight.number,
          stage,
          track: mode === "branch" ? track!.name : null,
          cols,
          reportId: report.reportId,
        };
        // A fan_out track's raise only learns: the join routes as before, and anything else is a warning.
        const memoryWarning = (text: string): TickEntry => ({ kind: "warning", stage: stage.name, message: `card ${flight.number} at ${run.track}: ${text}` });
        const raised = (): TickEntry[] => (plan?.raise == null ? [] : [this.writeRaised(tx, flight, plan, outcome)]);
        if (mode === "fan_out") {
          return {
            entries: [...measured, ...this.applyJoin(tx, flight, from, facts), ...raised(), ...(plan?.text == null ? [] : [memoryWarning(plan.text)])],
          };
        }
        // Run again at the raised limit: the card stays idle at its stage and visit, as a retry leaves it.
        if (plan?.rerun === true) return { entries: [...measured, ...raised()] };
        // More to merge: the card stays idle at its stage and visit, and its next run takes the next commit.
        if (outcome === "success" && (flight.leftMerge?.pending.length ?? 0) > 0) {
          const next = `card ${flight.number}: the merge of ${flight.leftMerge!.commit.slice(0, 12)} is finished; ${stage.name} runs again to merge ${flight.leftMerge!.pending.map((c) => c.slice(0, 12)).join(", ")}`;
          return { entries: [...measured, ...raised(), { kind: "warning", stage: stage.name, message: next }] };
        }
        let decision = decided!;
        const notes: TickEntry[] = [];
        if (plan?.text != null) {
          if (plan.stall) decision = { kind: "stall", reason: `${decision.kind === "stall" ? decision.reason : summary}; ${plan.text}` };
          else if (decision.kind === "stall") decision = { ...decision, reason: `${decision.reason}; ${plan.text}` };
          else notes.push(memoryWarning(plan.text));
        }
        return { entries: [...measured, this.applyDecision(tx, flight, from, decision, outcome, summary, facts, attached), ...raised(), ...notes] };
      });
    } catch (err) {
      // Any other failure leaves the run in flight, so the next pass writes its result.
      if (!(err instanceof BoardStaleFenceError)) throw err;
      this.forget(flight);
      entries.push({ kind: "fenced-out", ...card, address: run.track, runId: id, reason: err.reason });
      return entries;
    }
    this.forget(flight);
    await this.board.release(run);
    if ("fenced" in result) {
      entries.push({ kind: "fenced-out", ...card, address: run.track, runId: id, reason: result.fenced });
    } else {
      for (const message of attachments.dropped) entries.push({ kind: "warning", stage: stage.name, message });
      if (touches?.kind === "none") {
        entries.push({
          kind: "warning",
          stage: stage.name,
          message: `card ${flight.number}: ${run.track} attached no ${touches.deliverableKind} deliverable for touches_from, so its touch declaration is unchanged`,
        });
      }
      entries.push(...result.entries);
    }
    return entries;
  }

  /**
   * Whether the kernel killed a process of the roster's lead at its memory limit, the only
   * limit the board raises: the lead's trace names `cgroup_memory_bytes` as the limit a command
   * hit, or, for a one member roster, its cgroups' `oom_kill` went up while it ran. The sampler
   * watches the whole `mur run --roster` process tree, which cannot tell members apart, so a
   * team's cgroup count is not read; nor is a peer's trace, whose kill is at the peer's own
   * limit. Null when neither saw a kill of the lead.
   */
  private async memoryHitOf(flight: Flight): Promise<MemoryHit | null> {
    const cgroup = flight.memberCount === 1 ? (flight.usage?.oomKills ?? null) : null;
    let trace = 0;
    for (const session of flight.launched.sessions) {
      if (!session.entry || session.recordsDir === null) continue;
      trace += (await countMemoryLimitKills(session.recordsDir)) ?? 0;
    }
    const byCgroup = cgroup !== null && cgroup > 0;
    const byTrace = trace > 0;
    if (!byCgroup && !byTrace) return null;
    return {
      by: byCgroup && byTrace ? "both" : byCgroup ? "cgroup" : "trace",
      oomKills: Math.max(cgroup ?? 0, trace),
      peakBytes: flight.usage?.memoryPeakBytes ?? null,
    };
  }

  /**
   * The `memory-raised` events with `rerun` of this visit at the run's address, after the
   * card's newest retry, rerun or restart, oldest first.
   */
  private async raisesThisVisit(flight: Flight): Promise<{ fromBytes: number; toBytes: number }[]> {
    const events = await this.board.listEvents({ cardId: flight.cardId });
    let from = 0;
    events.forEach((e, i) => {
      if (e.kind === "card-retried" || e.kind === "card-rerun" || e.kind === "card-restarted") from = i + 1;
    });
    const raises: { fromBytes: number; toBytes: number }[] = [];
    for (const e of events.slice(from)) {
      const p = (e.payload ?? {}) as Record<string, unknown>;
      if (e.kind !== "memory-raised" || p.rerun !== true || p.track !== flight.run.track || p.visit !== flight.visit) continue;
      raises.push({ fromBytes: Number(p.fromBytes), toBytes: Number(p.toBytes) });
    }
    return raises;
  }

  /**
   * What the reap of a run whose lead's limit can be raised does about it, decided before the result
   * write; null for any other run. With no kill the plan changes nothing. A kill at an `auto`
   * limit raises it (`raisedMemoryBytes`) and learns it, here, before the write; a run that
   * failed or would stall then runs again, at most MAX_RAISES_PER_VISIT times a visit. A kill
   * at any other limit, or one the board cannot raise, adds why to a stall's reason, or
   * stalls a run that would have run again; otherwise it is a warning.
   */
  private async planMemory(flight: Flight, end: RunEnd, outcome: ReportOutcome, decided: RouteDecision | null): Promise<MemoryPlan | null> {
    const launch = flight.launchMemory;
    if (launch === null) return null;
    const hit = end.stoppedByTransit === "stop" ? null : await this.memoryHitOf(flight);
    const plan: MemoryPlan = { launch, hit, raise: null, rerun: false, stall: false, text: null };
    if (hit === null) return plan;
    const wouldRerun = flight.mode !== "fan_out" && (outcome === "failed" || decided?.kind === "stall");
    const limit = formatSize(launch.bytes);
    const peak = hit.peakBytes === null ? "not measured" : formatGB(hit.peakBytes);
    let facts: HostFacts | null = null;
    try {
      facts = this.host?.read() ?? null;
    } catch {
      facts = null;
    }
    const capacity = flight.preset.capacity;
    const hostMost = facts === null ? null : hostMostMemoryBytes(facts, capacity);
    const raised = hostMost === null || hostMost <= 0 ? null : raisedMemoryBytes({ limitBytes: launch.bytes, peakBytes: hit.peakBytes, hostMostBytes: hostMost });
    if (!isAutoMemory(launch.source)) {
      const toBytes = raised?.kind === "raise" ? raised.toBytes : wantedMemoryBytes(launch.bytes, hit.peakBytes);
      plan.text = this.fixedLimitText(launch, toBytes, limit, peak);
      return plan;
    }
    if (raised === null) {
      plan.text = `the run reached its memory limit of ${limit}, and the host's memory is not known, so the board does not raise it`;
      plan.stall = wouldRerun;
      return plan;
    }
    if (raised.kind === "at-host-most") {
      plan.text =
        `the run reached its memory limit of ${limit}, all this host can give (${formatSize(facts!.memTotalBytes)} less capacity.memory_reserve ${capacity.memoryReserveText}): ` +
        "the project needs a machine with more memory";
      plan.stall = wouldRerun;
      return plan;
    }
    const earlier = wouldRerun ? await this.raisesThisVisit(flight) : [];
    if (earlier.length >= MAX_RAISES_PER_VISIT) {
      const steps = [earlier[0].fromBytes, ...earlier.slice(0, MAX_RAISES_PER_VISIT).map((r) => r.toBytes)].map(formatSize);
      const last = steps[steps.length - 1];
      plan.text =
        `the run reached its memory limit of ${limit} again (peak ${peak}); the board raised it twice in this visit (${steps.join(" → ")}) and raises it no further on its own, ` +
        `in case the stage leaks memory: nexus transit retry ${flight.number} runs it again at ${last} and allows two more raises`;
      plan.stall = true;
      return plan;
    }
    const written =
      launch.capsule === null
        ? { ok: false as const, file: learnedLimitsFile(this.board.paths.transitDir), why: `${launch.manifest} has no name: to key it by` }
        : writeLearnedLimit(this.board.paths.transitDir, flight.run.track, launch.capsule, { limitBytes: raised.toBytes, reachedBytes: launch.bytes });
    if (!written.ok) {
      plan.text = `the run reached its memory limit of ${limit}, and the learned limit could not be written to ${written.file}: ${written.why}`;
      plan.stall = wouldRerun;
      return plan;
    }
    plan.raise = { fromBytes: launch.bytes, toBytes: raised.toBytes, raisesThisVisit: wouldRerun ? earlier.length + 1 : null };
    plan.rerun = wouldRerun;
    return plan;
  }

  /** Why the board leaves a limit that is not `auto`, and what raises it to `toBytes`. */
  private fixedLimitText(launch: LaunchMemory, toBytes: number, limit: string, peak: string): string {
    const head = `the run reached its memory limit of ${limit} (peak ${peak}) and the kernel killed a process in it`;
    if (launch.parameter.kind === "set") {
      const name = launch.parameter.parameter.name;
      const source = limitSource(this.board.paths.transitDir, { library: this.presetLibrary }).source;
      const how =
        source === null
          ? `install the preset again with --set ${name}=${toBytes}`
          : `${shellQuote(["nexus", "transit", "preset", "install", source, "--project", this.projectDir, "--set", `${name}=${toBytes}`])} raises it`;
      return `${head}; ${name} was set with --set, so the board leaves it: ${how}`;
    }
    return `${head}; set capabilities.resources.cgroup_memory_bytes: ${toBytes} in ${shownPath(launch.manifest, this.projectDir)}`;
  }

  /** Appends `memory-raised` for `plan`'s raise, and returns its entry. */
  private writeRaised(tx: ContentTx, flight: Flight, plan: MemoryPlan, outcome: ReportOutcome): TickEntry {
    const raise = plan.raise!;
    const hit = plan.hit!;
    tx.appendEvent({
      cardId: flight.cardId,
      kind: "memory-raised",
      payload: {
        track: flight.run.track,
        stage: flight.stage.name,
        visit: flight.visit,
        fence: flight.run.fence,
        runId: runIdText(flight.launched.runId),
        capsule: plan.launch.capsule,
        fromBytes: raise.fromBytes,
        toBytes: raise.toBytes,
        peakBytes: hit.peakBytes,
        by: hit.by,
        oomKills: hit.oomKills,
        outcome,
        rerun: plan.rerun,
        raisesThisVisit: raise.raisesThisVisit,
      },
      needsHuman: false,
    });
    return {
      kind: "memory-raised",
      cardId: flight.cardId,
      number: flight.number,
      stage: flight.stage.name,
      address: flight.run.track,
      fromBytes: raise.fromBytes,
      toBytes: raise.toBytes,
      peakBytes: hit.peakBytes,
      rerun: plan.rerun,
    };
  }

  /**
   * Starts measuring the card's effect after this run, or returns null when
   * nothing is measured: the stage does not set `measure_effect`, the
   * dispatching preset has no `effect:`, the run (after its guards) did not
   * succeed, a fan_out run, the card states no effect, or the run has lost its
   * lease. The run's lease is first extended to cover the measure's timeout.
   * The measure runs in the run's workspace (else the project directory) with
   * the card's fields in its environment, as a script's, and writes its record
   * file; its `done` resolves once its `settled` is set.
   */
  private async startMeasure(flight: Flight, judged: RunJudgement, profileNotes: TickEntry[]): Promise<PendingMeasure | null> {
    const effect = flight.preset.effect;
    if (!flight.stage.measureEffect || effect === null || judged.verdict.outcome !== "success" || flight.mode === "fan_out") return null;
    const fields = await this.board.getFields(flight.cardId);
    const stated = cardEffect(fields);
    if (stated.state === "none") return null;
    // A card gone since the run ended is fenced out by the result write.
    const card = await this.board.findCard({ cardId: flight.cardId });
    if (card === null) return null;
    // A lease already lost is fenced out by the result write, unmeasured.
    if (!(await this.board.heartbeat(flight.run, effect.timeoutSecs * 1000 + this.leaseGraceMs)).held) return null;
    const pending: PendingMeasure = { done: Promise.resolve(), settled: null, judged, profileNotes };
    pending.done = measureEffect({
      effect,
      stated,
      card,
      address: flight.run.track,
      visit: flight.visit,
      fence: flight.run.fence,
      projectDir: this.projectDir,
      cwd: flight.workspace ?? this.projectDir,
      env: scriptEnv(card, fields, flight.workspace, process.env, null, flight.track?.name ?? null, this.commitIdentity),
      runner: this.measures,
      now: this.clock,
    }).then(
      (value) => {
        pending.settled = { value };
      },
      (error: unknown) => {
        pending.settled = { error };
      },
    );
    return pending;
  }

  /**
   * Starts removing the build output an ended run left: from its sessions, and
   * from its workspace when that is a tmpdir and the run still holds its lease,
   * which is first extended to cover the removal. A run that lost its lease is
   * fenced out by the result write, and another run may be using the workspace.
   */
  private async startSweep(flight: Flight, read: Omit<PendingSweep, "done" | "problems">): Promise<PendingSweep> {
    const { stage, workspace } = flight;
    const attached = read.judged.attachments.deliverables.flatMap((d) => localPath(d.uri, workspace));
    const keep = [...attached, ...(await this.attachedFiles(flight.preset, flight.cardId))];
    const { held } = await this.board.heartbeat(flight.run, SWEEP_LEASE_MS);
    const own = held && providerAt(stage, flight.track?.name ?? null).type === "tmpdir";
    const pending: PendingSweep = { ...read, done: Promise.resolve(), problems: null };
    pending.done = this.sweepProblems({ sessions: flight.launched.sessions, workspace: own ? workspace : null, keep }).then((problems) => {
      pending.problems = problems;
    });
    return pending;
  }

  /** Runs the removal and gives its problems. Never rejects: a removal never changes what becomes of the run. */
  private async sweepProblems(input: SweepInput): Promise<string[]> {
    try {
      return (await this.sweep(input)).problems;
    } catch (err) {
      return [message(err)];
    }
  }

  /** The local files the card's earlier runs attached: admission asks whether they are still there, so a removal keeps them. */
  private async attachedFiles(preset: Preset, cardId: string): Promise<string[]> {
    const deliverables = await this.board.listDeliverables(cardId);
    if (deliverables.length === 0) return [];
    const workspaces = await cardWorkspacePaths(preset, cardId, (spec, card, at) => this.holders.workspacePath(spec, card, at));
    return deliverables.flatMap((d) => localPath(d.uri, workspaces.get(d.producedBy) ?? null));
  }

  /** Inside the run's result write: the `effect` deliverable and the `effect-*` event, which raises needs_human unless the effect was met. */
  private recordEffect(tx: ContentTx, flight: Flight, effect: EffectOutcome, reportId: string): TickEntry {
    const { run } = flight;
    const r = effect.record;
    const deliverable = tx.addDeliverable({
      cardId: flight.cardId,
      name: "effect",
      kind: "effect",
      uri: effect.file,
      producedBy: run.track,
      reportId,
      content: effect.content,
    });
    const reason = effectRaiseReason(r);
    tx.appendEvent({
      cardId: flight.cardId,
      kind: EFFECT_EVENT_KINDS[r.result],
      payload: {
        stage: flight.stage.name,
        track: run.track,
        fence: run.fence,
        visit: flight.visit,
        reportId,
        deliverableId: deliverable.deliverableId,
        claim: r.claim,
        expected: r.expected,
        measure: r.measure,
        command: r.command,
        measured: r.measured,
        result: r.result,
        exitCode: r.exitCode,
        signal: r.signal,
        timedOut: r.timedOut,
        why: r.why,
        file: effect.file,
        actor: this.daemonId,
      },
      needsHuman: reason !== null,
      ...(reason === null ? {} : { reason }),
    });
    return {
      kind: "measured",
      cardId: flight.cardId,
      number: flight.number,
      stage: flight.stage.name,
      address: run.track,
      result: r.result,
      measure: r.measure,
      measured: r.measured,
      expected: r.expected,
      why: r.why,
      raised: reason !== null,
    };
  }

  /**
   * After a run that `stop` did not end: commits its attached deliverables in
   * its git-clone workspace when the stage sets `commit_deliverables`, then
   * pushes the card's branch when the provider does (`push: stage`). A refusal
   * or failure is an entry, never a throw, and never changes the verdict.
   */
  private async publish(flight: Flight, end: RunEnd, attachments: ReportAttachments): Promise<TickEntry[]> {
    // A queue run leaves the card's branch as it was tested.
    if (end.stoppedByTransit === "stop" || flight.queue !== null) return [];
    const address = flight.run.track;
    const stageName = flight.stage.name;
    let provider: WorkspaceProvider | null;
    let handle: WorkspaceHandle;
    try {
      provider = await this.providerFor(providerAt(flight.stage, flight.track?.name ?? null));
      if (provider === null) return [];
      handle = provider.locate({ cardId: flight.cardId, stage: address });
    } catch {
      // The provider could not be made or could not say where the workspace is: deliverableContents notes it on each row.
      return [];
    }
    const entries: TickEntry[] = [];
    if (flight.stage.commitDeliverables && attachments.deliverables.length > 0 && provider.kind === "git-clone") {
      const paths: string[] = [];
      for (const d of attachments.deliverables) {
        const rel = await deliverableWorkspacePath(d.uri, flight.workspace);
        if (rel !== null && !paths.includes(rel)) paths.push(rel);
      }
      if (paths.length > 0) {
        try {
          const committed = await provider.commitFiles(handle, paths, `transit: ${address} deliverables for card ${flight.number}`);
          if (committed?.outcome === "refused") {
            entries.push({ kind: "warning", stage: stageName, message: `the deliverables of ${address} were not committed: ${committed.reason}` });
          }
        } catch (err) {
          entries.push({ kind: "warning", stage: stageName, message: `the deliverables of ${address} were not committed: ${message(err)}` });
        }
      }
    }
    const ref = { cardId: flight.cardId, number: flight.number, stage: stageName };
    entries.push(...(await this.applyIdentity(provider, handle, ref, address)));
    entries.push(...(await this.pushCard(provider, handle, ref, address)));
    return entries;
  }

  /**
   * Makes the card's unpushed commits carry the board's commit identity
   * (`applyCommitIdentity`) and records what happened: a `commits-rewritten`
   * event and entry, or a `commits-not-rewritten` event and a warning, written
   * only when its reason differs from the standing one. Each event in its own
   * write, not under a run's fence. Nothing when the provider rewrites nothing.
   * Never throws and never changes the verdict, the route or the push.
   */
  private async applyIdentity(
    provider: WorkspaceProvider,
    handle: WorkspaceHandle,
    ref: { cardId: string; number: number; stage: string },
    address: string,
  ): Promise<TickEntry[]> {
    let result: CommitIdentityResult | null;
    try {
      result = await provider.applyCommitIdentity(handle);
    } catch (err) {
      return [{ kind: "warning", stage: ref.stage, message: `card ${ref.number}'s commits were left as made: ${message(err)}` }];
    }
    if (result === null || result.outcome === "unchanged") return [];
    const actor = this.daemonId;
    const identity = this.commitIdentity;
    if (result.outcome === "rewritten") {
      const done = result;
      await this.board.write((tx) => {
        if (tx.getCard(ref.cardId) === null) return;
        tx.appendEvent({
          cardId: ref.cardId,
          kind: COMMITS_REWRITTEN_EVENT,
          payload: {
            stage: address,
            branch: done.branch,
            from: done.from,
            to: done.to,
            rewritten: done.rewritten,
            author: identity === null ? null : formatGitPerson(identity.author),
            trailer: identity?.trailer ?? null,
            actor,
          },
          needsHuman: false,
        });
      });
      return [{ kind: "commits-rewritten", ...ref, address, branch: done.branch, rewritten: done.rewritten, from: done.from, to: done.to }];
    }
    const skipped = result;
    if (standingIdentitySkipReason(await this.board.listEvents({ cardId: ref.cardId })) === skipped.reason) return [];
    await this.board.write((tx) => {
      if (tx.getCard(ref.cardId) === null) return;
      tx.appendEvent({
        cardId: ref.cardId,
        kind: COMMITS_NOT_REWRITTEN_EVENT,
        payload: { stage: address, branch: skipped.branch, pending: skipped.pending, reason: skipped.reason, actor },
        needsHuman: false,
      });
    });
    return [{ kind: "warning", stage: ref.stage, message: `card ${ref.number}'s commits were left as made: ${skipped.reason}` }];
  }

  /**
   * Pushes the card's branch through `provider` and records what happened: a
   * `workspace-pushed` and a `pushed` entry, or a `workspace-push-failed`
   * (unless the standing failure already says the same) and a `push-waiting`
   * entry. Each event in its own write, not under a run's fence, so a result
   * that is fenced out still records its push. Nothing when the provider does
   * not push. Keeps `pushPending` in step.
   */
  private async pushCard(
    provider: WorkspaceProvider,
    handle: WorkspaceHandle,
    ref: { cardId: string; number: number; stage: string },
    address: string,
  ): Promise<TickEntry[]> {
    const events = await this.board.listEvents({ cardId: ref.cardId });
    const lastPushed = lastPushedCommit(events);
    let result: WorkspacePushResult | null;
    try {
      result = await provider.push(handle, { lastPushed });
    } catch (err) {
      return [{ kind: "warning", stage: ref.stage, message: `the card's branch was not pushed: ${message(err)}` }];
    }
    if (result === null) return [];
    const actor = this.daemonId;
    if (result.outcome === "pushed") {
      const pushed = result;
      await this.board.write((tx) => {
        if (tx.getCard(ref.cardId) === null) return;
        tx.appendEvent({
          cardId: ref.cardId,
          kind: PUSHED_EVENT,
          payload: {
            stage: address,
            branch: pushed.branch,
            url: pushed.url,
            commit: pushed.commit,
            forced: pushed.forced,
            unchanged: pushed.unchanged,
            actor,
          },
          needsHuman: false,
        });
      });
      this.pushPending.delete(ref.cardId);
      return [{
        kind: "pushed",
        ...ref,
        address,
        branch: pushed.branch,
        url: pushed.url,
        commit: pushed.commit,
        forced: pushed.forced,
        unchanged: pushed.unchanged,
        replaced: pushed.forced ? lastPushed : null,
      }];
    }
    const failed = result;
    const standing = standingPushFailure(events);
    if (standing === null || pushFailedReason(standing) !== failed.reason) {
      await this.board.write((tx) => {
        if (tx.getCard(ref.cardId) === null) return;
        tx.appendEvent({
          cardId: ref.cardId,
          kind: PUSH_FAILED_EVENT,
          payload: { stage: address, branch: failed.branch, url: failed.url, reason: failed.reason, actor },
          needsHuman: false,
        });
      });
    }
    this.pushPending.add(ref.cardId);
    return [{ kind: "push-waiting", ...ref, address, reason: failed.reason }];
  }

  /**
   * Whether any stage or track of the current preset pushes the card's branch
   * (`git-clone` with `push: stage`). Reads the preset only.
   */
  private presetPushes(): boolean {
    return presetProviders(this.preset).some((spec) => spec.type === "git-clone" && spec.config?.push === "stage");
  }

  /**
   * Whether `address` resolves, in the current preset, to a provider spec
   * that pushes the card's branch (`git-clone` with `push: stage`). Reads the
   * preset only.
   */
  private pushesAt(address: string | null): boolean {
    if (address === null) return false;
    const parsed = parseAddress(address);
    const stage = this.preset.stages.find((s) => s.name === parsed.stage);
    if (stage === undefined) return false;
    const spec = providerAt(stage, parsed.track);
    return spec.type === "git-clone" && spec.config?.push === "stage";
  }

  /**
   * Tries again every pending push: of each card whose push failed and still
   * stands, that is not running, holds no live lease and has no run in flight
   * here. A card whose failure no longer stands is dropped; one whose
   * failure's address no longer resolves to a pushing provider is left
   * standing and not tried. One card's failure never fails the pass. On the
   * first pass, seeds the pending cards from the board.
   */
  private async retryPushes(): Promise<TickEntry[]> {
    this.pushTried.clear();
    if (!this.pushSeeded && this.presetPushes()) {
      this.pushSeeded = true;
      for (const card of await this.board.listCards()) {
        if (card.archivedAt !== null) continue;
        if (standingPushFailure(await this.board.listEvents({ cardId: card.cardId })) !== null) this.pushPending.add(card.cardId);
      }
    }
    if (this.pushPending.size === 0) return [];
    const cards = new Map((await this.board.listCards()).map((c) => [c.cardId, c]));
    const live = new Set((await this.board.liveLeases()).map((l) => l.cardId));
    const flying = new Set([...this.flights.values()].map((f) => f.cardId));
    const entries: TickEntry[] = [];
    for (const cardId of [...this.pushPending]) {
      const card = cards.get(cardId);
      if (card === undefined || card.archivedAt !== null) {
        this.pushPending.delete(cardId);
        continue;
      }
      if (card.running || live.has(cardId) || flying.has(cardId)) continue;
      try {
        const standing = standingPushFailure(await this.board.listEvents({ cardId }));
        if (standing === null) {
          this.pushPending.delete(cardId);
          continue;
        }
        const address = pushFailedAddress(standing);
        if (address === null || !this.pushesAt(address)) continue;
        const parsed = parseAddress(address);
        const stage = this.preset.stages.find((s) => s.name === parsed.stage)!;
        const provider = await this.providerFor(providerAt(stage, parsed.track));
        if (provider === null) continue;
        this.pushTried.add(cardId);
        const handle = provider.locate({ cardId, stage: address });
        const ref = { cardId, number: card.number, stage: card.stage };
        entries.push(...(await this.applyIdentity(provider, handle, ref, address)));
        entries.push(...(await this.pushCard(provider, handle, ref, address)));
      } catch (err) {
        entries.push({ kind: "warning", stage: card.stage, message: `card ${card.number}'s push was not tried again: ${message(err)}` });
      }
    }
    return entries;
  }

  private forget(flight: Flight): void {
    this.flights.delete(flight.key);
    this.sampler?.finish(flight.key);
    removeFile(flight.briefingFile);
  }

  /**
   * A fan-out track's report is written: resolve the join over every track of
   * this visit. Only the write that commits the last track's report moves the
   * card; until then it stays idle where it is. The join, and the exit it
   * takes, are those of the preset `flight` was dispatched under.
   */
  private applyJoin(tx: ContentTx, flight: Flight, from: MoveFrom, facts: ResultFacts): TickEntry[] {
    const stage = from.stage as Stage;
    const track = flight.track!.name;
    const visit = flight.visit;
    const card = { cardId: from.run.cardId, number: from.number, stage: stage.name };
    // validate.ts puts `join` on the stage after every fan_out, and a fan_out is never last.
    const join = flight.preset.stages[stage.index + 1].join!;
    const results = latestTrackResults(tx.listReports(card.cardId, { stage: stage.name }), stage.name, visit);
    const resolution = resolveJoin(stage, join, results);
    if (resolution.kind === "pending") {
      return [{ kind: "joining", ...card, address: from.run.track, track, waitingOn: resolution.waitingOn }];
    }
    const passed = resolution.kind === "passed";
    const outcome: ReportOutcome = passed ? "success" : resolution.outcome;
    tx.appendEvent({
      cardId: card.cardId,
      kind: "card-joined",
      payload: {
        stage: stage.name,
        join,
        visit,
        passed,
        outcome,
        tracks: resolution.results.map((r) => ({ track: r.track, outcome: r.outcome, reportId: r.reportId })),
      },
      needsHuman: false,
    });
    const summary = joinSummary(stage, join, resolution);
    const decision = routeRun(flight.preset, { stage, track: null }, outcome, summary);
    // The join's move is the stage's, not one run's: no report id and no run id.
    const joinFrom: MoveFrom = { ...from, track: null, cols: {}, reportId: null };
    return [
      {
        kind: "joined",
        ...card,
        join,
        passed,
        tracks: resolution.results.map((r) => ({ track: r.track, outcome: r.outcome })),
      },
      this.applyDecision(tx, flight, joinFrom, decision, outcome, summary, facts),
    ];
  }

  /**
   * Writes `decision` for a card at `from`. A route by an exit that has used
   * its `max_rounds` on this trip, or an advance or route that would enter its
   * target more times than the target's `max_visits`, stalls the card where it
   * is instead; the round cap is checked first. An advance or forward route admission refuses leaves
   * the card `complete` where it is, waiting for the promote step.
   *
   * `decision` was made under the preset `flight` was dispatched under, and a
   * route's target index is resolved there. The card enters the target as the
   * current preset has it, found by name; when the current preset no longer
   * has that stage, or that branch track, the card stalls where it is.
   *
   * A `to_chosen` route records `exit: "to"` and the choosing deliverable's id
   * (its row in `attached`, the run's deliverables as just written); its events
   * say `to_chosen` and carry `chosenBy`. A `keep_track` return takes the track
   * of the card's latest report at the target stage, read here, inside the write.
   */
  private applyDecision(
    tx: ContentTx,
    flight: Flight,
    from: MoveFrom,
    decision: RouteDecision,
    outcome: ReportOutcome,
    summary: string,
    facts: ResultFacts,
    attached: readonly Deliverable[] = [],
  ): TickEntry {
    const cardId = from.run.cardId;
    const stage = from.stage as Stage;
    const card = { cardId, number: from.number, stage: stage.name };
    const base = { track: from.run.track, fence: from.run.fence, ...from.cols };
    switch (decision.kind) {
      case "advance":
      case "route": {
        const planned = decision.kind === "advance" ? decision.to : flight.preset.stages[decision.to.stageIndex];
        let toTrack = decision.kind === "advance" ? decision.track : decision.to.track;
        if (decision.kind === "route" && decision.keepTrack) {
          const kept = this.keptTrack(tx, cardId, planned.name);
          if (kept.kind === "none") {
            const owner = from.track === null || flight.track === null ? stage.name : exitOwner({ stage, track: flight.track }, outcome);
            const reason = keepTrackReason(outcome, owner, planned.name, summary);
            this.writeStall(tx, from, reason);
            return { kind: "stalled", ...card, reason };
          }
          toTrack = kept.track;
        }
        const chosen = decision.kind === "route" && decision.chosenBy !== null ? attached[decision.chosenBy.index] : undefined;
        const chosenBy: ChosenBy | null =
          chosen === undefined ? null : { deliverableId: chosen.deliverableId, name: chosen.name, kind: chosen.kind, uri: chosen.uri };
        const to = addressOf(planned.name, toTrack);
        const target = this.currentStage(planned.name, toTrack);
        if (target === null) {
          const reason = `the preset was reloaded while run ${runIdText(flight.launched.runId)} was in flight, and "${to}" — where its result sends the card — is no longer in it`;
          this.writeStall(tx, from, reason);
          return { kind: "stalled", ...card, reason };
        }
        const transitions = tx.listTransitions(cardId);
        if (decision.kind === "route" && decision.cap !== null) {
          // The round cap comes first; it and its count are the dispatching preset's, as the decision is.
          const cap = decision.cap;
          const used = roundsUsed(flight.preset, cap, transitions);
          const capped = roundCapRefusal(cap, used, summary);
          if (capped !== null) {
            this.writeStall(tx, from, capped, { exit: cap.owner, outcome: cap.outcome, rounds: used, maxRounds: cap.maxRounds, to: cap.to.address });
            return { kind: "stalled", ...card, reason: capped };
          }
        }
        const visits = countVisits(tx.getCard(cardId)!, transitions).byStage[target.name] ?? 0;
        const refusal = visitCapRefusal(target, visits, summary);
        if (refusal !== null) {
          this.writeStall(tx, from, refusal, { stage: target.name, visits, maxVisits: target.maxVisits!, to });
          return { kind: "stalled", ...card, reason: refusal };
        }
        // Backward and self routes are not admitted: admission gates forward moves only.
        const self = facts.cards.find((c) => c.cardId === cardId);
        if ((decision.kind === "advance" || decision.direction === "forward") && self !== undefined) {
          const provider = providerAt(target, toTrack);
          // The facts were read before this write, which has just attached the run's deliverables.
          const current = withHolding(facts, cardId, holdingOf(tx.listDeliverables(cardId), tx.getFields(cardId), facts.gonePath));
          const admission = admit({ card: self, destination: target, point: "enter", capsules: 0, provider }, current);
          if (!admission.admitted) {
            const route =
              decision.kind === "route" ? { exit: decision.exit, direction: decision.direction, ...(chosenBy === null ? {} : { chosenBy }) } : {};
            tx.setCardStatus(cardId, "complete");
            tx.appendEvent({
              cardId,
              kind: "card-waiting",
              payload: {
                from: addressOf(stage.name, from.track),
                to,
                rule: admission.wait.rule,
                reason: formatWait(admission.wait),
                ...route,
                ...base,
              },
              needsHuman: false,
            });
            return waitingEntry(card, stage.name, admission.wait, to);
          }
        }
        tx.moveCard(cardId, { stage: target.name, position: positionFor(tx, target.name, target.newCardPosition) });
        if (tx.getCard(cardId)?.status !== "idle") tx.setCardStatus(cardId, "idle");
        const transition = tx.recordTransition({
          cardId,
          fromStage: stage.name,
          fromTrack: from.track,
          toStage: target.name,
          toTrack,
          outcome: decision.kind === "advance" ? "advanced" : "routed",
          // The exit column admits to and return_to: a chosen move is a to: move to the chosen address.
          exit: decision.kind === "route" ? (decision.exit === "to_chosen" ? "to" : decision.exit) : null,
          chosenBy: chosenBy?.deliverableId ?? null,
          reportId: from.reportId,
          reportOutcome: outcome,
          ...from.cols,
          resultSummary: truncate(summary),
          actor: this.daemonId,
        });
        if (decision.kind === "advance") {
          tx.appendEvent({ cardId, kind: "card-advanced", payload: { from: stage.name, to: target.name, ...base }, needsHuman: false });
          return { kind: "advanced", ...card, to };
        }
        const superseded: { superseded?: number } = {};
        if (decision.direction === "back") {
          // The stage being left is included: its assessment is history now, and its findings travel as notes.
          const producers = supersededProducers(flight.preset.stages, stage.index, planned.index, tx.listDeliverables(cardId));
          superseded.superseded = tx.supersedeDeliverables(cardId, producers, transition.transitionId);
        }
        tx.appendEvent({
          cardId,
          kind: "card-routed",
          payload: {
            from: addressOf(stage.name, from.track),
            to,
            exit: decision.exit,
            direction: decision.direction,
            ...(chosenBy === null ? {} : { chosenBy }),
            outcome,
            reportId: from.reportId,
            visit: visits + 1,
            ...superseded,
          },
          needsHuman: false,
        });
        return {
          kind: "routed",
          ...card,
          to,
          exit: decision.exit,
          direction: decision.direction,
          chosenBy: chosenBy === null ? null : { kind: chosenBy.kind, name: chosenBy.name },
        };
      }
      case "complete":
        tx.setCardStatus(cardId, "complete");
        tx.appendEvent({ cardId, kind: "card-completed", payload: { stage: stage.name, ...base }, needsHuman: false });
        return { kind: "completed", ...card };
      case "await":
        tx.setCardStatus(cardId, "awaiting");
        tx.appendEvent({
          cardId,
          kind: "card-awaiting",
          payload: { confirmedBy: decision.confirmedBy, confirmationTimeoutSecs: decision.confirmationTimeoutSecs, ...base },
          needsHuman: false,
        });
        return { kind: "awaiting", ...card, confirmedBy: decision.confirmedBy, confirmationTimeoutSecs: decision.confirmationTimeoutSecs };
      case "hold":
        tx.setCardStatus(cardId, "complete");
        tx.appendEvent({
          cardId,
          kind: "card-held",
          payload: { stage: stage.name, ...base },
          needsHuman: true,
          reason: `"${stage.name}" finished and its advance_on is manual: a person decides where card ${from.number} goes next`,
        });
        return { kind: "held", ...card };
      case "stall":
        this.writeStall(tx, from, decision.reason);
        return { kind: "stalled", ...card, reason: decision.reason };
    }
  }

  /**
   * The track a `keep_track` return to `stageName` enters: the one the card's
   * latest report there ran, when the current preset's stage still has it as a
   * branch track; else that stage's `default_track`. `none` when neither is
   * there. A stage the current preset no longer has, or that is no longer a
   * branch stage, enters with no track, and `currentStage` decides.
   */
  private keptTrack(tx: ContentTx, cardId: string, stageName: string): { kind: "track"; track: string | null } | { kind: "none" } {
    const work = this.preset.stages.find((s) => s.name === stageName)?.work;
    if (work === undefined || work.kind !== "tracks" || work.mode !== "branch") return { kind: "track", track: null };
    const last = lastRunTrack(tx.listReports(cardId, { stage: stageName }), stageName);
    if (last !== null && work.tracks.some((t) => t.name === last)) return { kind: "track", track: last };
    return work.defaultTrack === null ? { kind: "none" } : { kind: "track", track: work.defaultTrack };
  }

  /** The current preset's stage `name`, when it has one and, for a non-null `track`, that track as a branch track; else null. */
  private currentStage(name: string, track: string | null): Stage | null {
    const stage = this.preset.stages.find((s) => s.name === name);
    if (stage === undefined) return null;
    if (track === null) return stage;
    const { work } = stage;
    return work.kind === "tracks" && work.mode === "branch" && work.tracks.some((t) => t.name === track) ? stage : null;
  }

  /** The card's track for a stall at `stage` by a run on `address`: the branch track's name, else null. */
  private branchTrackOf(stage: string, address: string): string | null {
    const parsed = parseAddress(address);
    const at = this.preset.stages.find((s) => s.name === stage);
    if (parsed.stage !== stage || at === undefined || at.work.kind !== "tracks" || at.work.mode !== "branch") return null;
    return parsed.track;
  }

  /** Status `stalled`, a `stalled` transition in place, and `card-stalled` raising needs_human. */
  private writeStall(tx: ContentTx, from: MoveFrom, reason: string, cap?: CapPayload): void {
    const cardId = from.run.cardId;
    const stage = typeof from.stage === "string" ? from.stage : from.stage.name;
    tx.setCardStatus(cardId, "stalled");
    tx.recordTransition({
      cardId,
      fromStage: stage,
      fromTrack: from.track,
      toStage: stage,
      toTrack: from.track,
      outcome: "stalled",
      reportId: from.reportId,
      ...from.cols,
      resultSummary: truncate(reason),
      actor: this.daemonId,
    });
    tx.appendEvent({
      cardId,
      kind: "card-stalled",
      payload: { reason, ...(cap === undefined ? {} : { cap }), track: from.run.track, fence: from.run.fence, ...from.cols },
      needsHuman: true,
      reason,
    });
  }

  /**
   * Writes `workspace-entered` for the visit's first dispatch into `handle`,
   * before anything runs there: what a rerun of the stage resets to, and the
   * saved uncommitted paths it puts back. A save that fails is recorded
   * (`snapshotError`) and the dispatch goes on. A second
   * dispatch in the same visit (a crash re-dispatch, another track) finds the
   * event and writes none. With `startedOver` (a `fetch: every_run` provider
   * made a new clone for this run) it writes one every time, marked
   * `source: "every-run"`, so a rerun resets to the clone the run had. Null to
   * go on; else the entry to return, launching nothing.
   */
  private async recordStageEntry(
    run: RunToken,
    ref: { cardId: string; number: number; stage: string },
    stallTrack: string | null,
    candidate: Candidate,
    provider: WorkspaceProvider,
    handle: WorkspaceHandle,
    startedOver: ProvisionResult["startedOver"] | null,
  ): Promise<TickEntry | null> {
    const q = { stage: candidate.stage.name, visit: candidate.visit, workspace: handle.path };
    const fresh = startedOver ?? null;
    if (fresh === null && stageEntryOf(await this.board.listEvents({ cardId: ref.cardId }), q) !== null) return null;
    let entry: WorkspaceEntryPoint | null;
    try {
      entry = await provider.entryPoint(handle, { keep: { address: candidate.address, visit: candidate.visit } });
    } catch (err) {
      return this.stallClaimed(run, ref, stallTrack, `the workspace's entry point could not be read: ${message(err)}`);
    }
    if (entry === null) return null;
    const point = entry;
    try {
      await this.board.writeFenced(run, (tx) => {
        if (fresh === null && stageEntryOf(tx.listEvents({ cardId: ref.cardId }), q) !== null) return;
        tx.appendEvent({
          cardId: ref.cardId,
          kind: STAGE_ENTRY_EVENT,
          payload: {
            stage: q.stage,
            track: candidate.address,
            visit: q.visit,
            workspace: handle.path,
            kind: handle.kind,
            commit: point.commit,
            dirty: point.dirty === null ? null : point.dirty.length,
            dirtyPaths: (point.dirty ?? []).slice(0, STAGE_ENTRY_DIRTY_LIMIT),
            untrusted: point.untrusted,
            snapshot: point.snapshot?.id ?? null,
            snapshotRef: point.snapshot?.ref ?? null,
            snapshotError: point.snapshotError,
            ...(fresh === null ? {} : { source: EVERY_RUN_SOURCE, startPoint: fresh.startPoint, replaced: fresh.replaced }),
          },
          needsHuman: false,
        });
      });
    } catch (err) {
      if (err instanceof BoardStaleFenceError) return { kind: "fenced-out", ...ref, address: candidate.address, runId: null, reason: err.reason };
      throw err;
    }
    return null;
  }

  /**
   * `rebase_on_start`, and the first run in each of the card's clones after a
   * parent reset: reads the start point's tip now (`startPointTip`) and moves
   * the clone onto it (`rebase`), before the stage entry is recorded, so a
   * rerun of the stage resets to the rebased HEAD. A fetch that fails waits as
   * a provisioning fetch does; `current` writes nothing;
   * `adopted`, `moved` and `rebased` write `workspace-rebased` and a
   * `rebased` tick entry to `notes`; a conflict writes
   * `workspace-rebase-conflict` and, under the same fenced write, stalls or
   * leaves the run a note to merge, as `onConflict` says; a refusal or an
   * error stalls. To go on: `took` when the clone holds the tip or the run is
   * told to merge it, `kept` when the provider has no start point to take.
   * Else the entry to return, launching nothing.
   */
  private async rebaseOnStart(
    run: RunToken,
    ref: { cardId: string; number: number; stage: string },
    stallTrack: string | null,
    candidate: Candidate,
    provider: WorkspaceProvider,
    handle: WorkspaceHandle,
    notes: TickEntry[],
    onConflict: "stall" | "note",
  ): Promise<TickEntry | "took" | "kept"> {
    const address = candidate.address;
    let tip: StartPointTip | null;
    try {
      tip = await provider.startPointTip(handle);
    } catch (err) {
      if (err instanceof WorkspaceError && err.reason === "fetch-failed") return this.fetchWait(run, ref, address, stallTrack, err.message);
      return this.stallClaimed(run, ref, stallTrack, rebaseFailedReason(message(err)));
    }
    if (tip === null) return "kept";
    let result: WorkspaceRebaseResult | null;
    try {
      result = await provider.rebase(handle, { onto: tip.commit });
    } catch (err) {
      return this.stallClaimed(run, ref, stallTrack, rebaseFailedReason(message(err)));
    }
    if (result === null) return "kept";
    if (result.outcome === "current") return "took";
    if (result.outcome === "refused") return this.stallClaimed(run, ref, stallTrack, rebaseRefusedReason(tip.startPoint, result.message));
    const where = { stage: candidate.stage.name, track: address, path: handle.path, startPoint: tip.startPoint, source: tip.source, from: tip.from, ref: tip.ref };

    if (result.outcome === "conflict" && onConflict === "note") {
      // After a parent reset the run goes ahead on the clone as it was, told to merge: a stage can resolve what a rebase cannot.
      const conflict = result;
      try {
        await this.board.writeFenced(run, (tx) => {
          tx.appendEvent({
            cardId: ref.cardId,
            kind: REBASE_CONFLICT_EVENT,
            payload: { ...where, previousBase: conflict.previousBase, tip: conflict.tip, at: conflict.at, paths: conflict.paths, actor: this.daemonId },
            needsHuman: false,
          });
          tx.putStageNote({
            cardId: ref.cardId,
            stage: candidate.stage.name,
            originStage: PARENT_RESET_NOTE,
            body:
              `A card this one depends on was redone. This branch does not hold ${tip.startPoint} at ${conflict.tip}: ` +
              `merge that commit (refs/remotes/nexus-transit/start-point) and resolve the conflicts in ${conflict.paths.join(", ")}.`,
          });
        });
      } catch (err) {
        if (err instanceof BoardStaleFenceError) return { kind: "fenced-out", ...ref, address, runId: null, reason: err.reason };
        throw err;
      }
      notes.push({ kind: "warning", stage: ref.stage, message: `card ${ref.number} does not rebase onto ${tip.startPoint} after its reset; its run is told to merge it` });
      return "took";
    }

    if (result.outcome === "conflict") {
      const conflict = result;
      const reason = rebaseConflictReason({
        startPoint: tip.startPoint,
        tip: conflict.tip,
        from: tip.from,
        at: conflict.at,
        paths: conflict.paths,
        path: handle.path,
        number: ref.number,
        address,
      });
      try {
        await this.board.writeFenced(run, (tx) => {
          tx.appendEvent({
            cardId: ref.cardId,
            kind: REBASE_CONFLICT_EVENT,
            payload: { ...where, previousBase: conflict.previousBase, tip: conflict.tip, at: conflict.at, paths: conflict.paths, actor: this.daemonId },
            needsHuman: false,
          });
          tx.appendEvent({
            cardId: ref.cardId,
            kind: "error",
            payload: { stage: ref.stage, track: run.track, fence: run.fence, message: reason },
          });
          this.writeStall(tx, { run, number: ref.number, stage: ref.stage, track: stallTrack, cols: {}, reportId: null }, reason);
        });
      } catch (err) {
        if (err instanceof BoardStaleFenceError) return { kind: "fenced-out", ...ref, address, runId: null, reason: err.reason };
        throw err;
      }
      await this.board.release(run);
      return { kind: "stalled", ...ref, reason };
    }

    const moved = result;
    const previousHead = moved.outcome === "adopted" ? moved.head : moved.previousHead;
    const commits = moved.outcome === "rebased" ? moved.commits : [];
    const payload = {
      ...where,
      outcome: moved.outcome,
      previousBase: moved.previousBase,
      base: moved.base,
      previousHead,
      head: moved.head,
      commits: commits.length,
      rewritten: rewrittenList(commits),
      skipped: moved.outcome === "rebased" ? moved.skipped.length : 0,
      carried: (moved.outcome === "adopted" ? [] : moved.carried).slice(0, STAGE_ENTRY_DIRTY_LIMIT),
      tracking: moved.tracking,
      actor: this.daemonId,
    };
    try {
      await this.board.writeFenced(run, (tx) => {
        tx.appendEvent({ cardId: ref.cardId, kind: REBASED_EVENT, payload, needsHuman: false });
      });
    } catch (err) {
      if (err instanceof BoardStaleFenceError) return { kind: "fenced-out", ...ref, address, runId: null, reason: err.reason };
      throw err;
    }
    notes.push({
      kind: "rebased",
      ...ref,
      address,
      startPoint: tip.startPoint,
      base: moved.base,
      previousBase: moved.previousBase,
      outcome: moved.outcome,
      commits: commits.length,
    });
    return "took";
  }

  /**
   * `board_files`: copies the board's files into the card's clone before the
   * run. A change writes one `board-files-refreshed` event and a `refreshed`
   * tick entry; nothing changed writes nothing; a refusal or failure stalls
   * the card before anything runs.
   */
  private async refreshBoardFiles(
    run: RunToken,
    ref: { cardId: string; number: number; stage: string },
    stallTrack: string | null,
    candidate: Candidate,
    preset: Preset,
    provider: WorkspaceProvider,
    handle: WorkspaceHandle,
    notes: TickEntry[],
  ): Promise<TickEntry | null> {
    const address = candidate.address;
    let result: BoardFilesResult | null;
    try {
      result = await provider.refreshBoardFiles(
        handle,
        preset.boardFiles.map(({ source, from, to }) => ({ source, from, to })),
      );
    } catch (err) {
      return this.stallClaimed(run, ref, stallTrack, boardFilesStallReason(message(err), ref.number));
    }
    if (result === null) return null;
    if (result.outcome === "refused") return this.stallClaimed(run, ref, stallTrack, boardFilesStallReason(result.message, ref.number));
    if (result.files.length === 0) return null;
    const files = result.files;
    const payload = {
      stage: candidate.stage.name,
      track: address,
      path: handle.path,
      files: files.slice(0, BOARD_FILES_LIMIT),
      count: files.length,
      actor: this.daemonId,
    };
    try {
      await this.board.writeFenced(run, (tx) => {
        tx.appendEvent({ cardId: ref.cardId, kind: BOARD_FILES_EVENT, payload, needsHuman: false });
      });
    } catch (err) {
      if (err instanceof BoardStaleFenceError) return { kind: "fenced-out", ...ref, address, runId: null, reason: err.reason };
      throw err;
    }
    notes.push({ kind: "refreshed", ...ref, address, files: files.map((f) => f.to) });
    return null;
  }

  /** An `error` event for what went wrong before the run, then the stall, under the fence; then releases the claim. */
  private async stallClaimed(
    run: RunToken,
    card: { cardId: string; number: number; stage: string },
    track: string | null,
    reason: string,
    cols: RunColumns = {},
  ): Promise<TickEntry> {
    try {
      await this.board.writeFenced(run, (tx) => {
        tx.appendEvent({
          cardId: card.cardId,
          kind: "error",
          payload: { stage: card.stage, track: run.track, fence: run.fence, message: reason },
        });
        this.writeStall(tx, { run, number: card.number, stage: card.stage, track, cols, reportId: null }, reason);
      });
    } catch (err) {
      if (err instanceof BoardStaleFenceError) {
        return { kind: "fenced-out", ...card, address: run.track, runId: runIdText(cols), reason: err.reason };
      }
      throw err;
    }
    await this.board.release(run);
    return { kind: "stalled", ...card, reason };
  }

  /**
   * A workspace that could not fetch its start point from origin: no stall and
   * no change to the card. Under the fence, a `workspace-fetch-failed` event,
   * unless the standing one at this address already says the same; then
   * releases the claim, so the next tick selects the card and tries again.
   */
  private async fetchWait(
    run: RunToken,
    card: { cardId: string; number: number; stage: string },
    address: string,
    track: string | null,
    reason: string,
  ): Promise<TickEntry> {
    const standing = standingFetchFailure(await this.board.listEvents({ cardId: card.cardId }), address);
    if (standing === null || fetchFailedReason(standing) !== reason) {
      try {
        await this.board.writeFenced(run, (tx) => {
          tx.appendEvent({
            cardId: card.cardId,
            kind: FETCH_FAILED_EVENT,
            payload: { stage: address, track, reason, actor: this.daemonId },
          });
        });
      } catch (err) {
        if (err instanceof BoardStaleFenceError) return { kind: "fenced-out", ...card, address, runId: null, reason: err.reason };
        throw err;
      }
    }
    await this.board.release(run);
    return { kind: "fetch-waiting", ...card, address, reason };
  }

  // ── Dependency merge ────────────────────────────────────────────────────

  /**
   * `merge_dependencies`: merges each unmerged dependency's last pushed commit
   * (`takeDeps`) and then the start point into the clone, recording each
   * dependency commit before it is merged. To go on: `took` when the clone holds
   * them all, or the conflicted merge that `leaveMerge` leaves for a model run;
   * a script stalls on one.
   */
  private async mergeOnStart(
    run: RunToken,
    ref: { cardId: string; number: number; stage: string },
    stallTrack: string | null,
    candidate: Candidate,
    provider: GitCloneProvider,
    handle: WorkspaceHandle,
    onConflict: "stall" | "note",
    takeDeps: boolean,
  ): Promise<TickEntry | "took" | LeftMerge> {
    const address = candidate.address;
    try {
      const tip = await provider.startPointTip(handle);
      const deps: HeldCommit[] = [];
      for (const depId of takeDeps ? candidate.card.dependsOn : []) {
        const dep = await this.board.findCard({ cardId: depId });
        // An archived dependency is cancelled or merged; either way nothing more of it is taken.
        if (dep === null || dep.archivedAt !== null) continue;
        const pushed = lastPush(await this.board.listEvents({ cardId: depId }));
        if (pushed === null) continue;
        try {
          if ((await provider.fetchDependency(handle, { ...pushed, startTip: tip.commit })) === "contained") continue;
        } catch (err) {
          // A finished dependency's branch may be deleted after its merge; taking nothing is always safe.
          if (err instanceof WorkspaceError && err.reason === "fetch-failed" && isFinished(this.preset, dep)) continue;
          throw err;
        }
        deps.push({ cardId: depId, number: dep.number, ...pushed });
      }
      const held = new Map(heldCommits(await this.board.listEvents({ cardId: ref.cardId })).map((h) => [h.commit, h]));
      await this.board.writeFenced(run, (tx) => {
        for (const d of deps) {
          if (held.has(d.commit)) continue;
          tx.appendEvent({
            cardId: ref.cardId,
            kind: DEPENDENCY_MERGED_EVENT,
            payload: { ...d, stage: candidate.stage.name, actor: this.daemonId },
            needsHuman: false,
          });
        }
      });
      const result = await provider.mergeCommits(handle, { deps: deps.map((d) => d.commit), startTip: tip.commit, known: [...held.keys()] });
      if (result.outcome === "merged") {
        // A note from an earlier conflict names commits that no longer need merging.
        await this.board.writeFenced(run, (tx) => {
          tx.clearStageNotes(ref.cardId, { stage: candidate.stage.name, originStage: DEPENDENCY_NOTE });
        });
        return "took";
      }
      if (result.outcome === "refused") return this.stallClaimed(run, ref, stallTrack, `the card's dependencies could not be merged: ${result.message}`);
      const { begun, commit, paths, pending } = result;
      const number = deps.find((d) => d.commit === commit)?.number ?? held.get(commit)?.number ?? null;
      const left: LeftMerge = { commit, number, paths, pending, begun };
      if (onConflict === "stall") return this.stallClaimed(run, ref, stallTrack, scriptMergeReason(ref, left, handle.path));
      return left;
    } catch (err) {
      if (err instanceof BoardStaleFenceError) return { kind: "fenced-out", ...ref, address, runId: null, reason: err.reason };
      if (err instanceof WorkspaceError && err.reason === "fetch-failed") return this.fetchWait(run, ref, address, stallTrack, err.message);
      return this.stallClaimed(run, ref, stallTrack, `the card's dependencies could not be merged: ${message(err)}`);
    }
  }

  /**
   * Leaves the merge of `left` in the clone and the note that tells the run to
   * finish it. Called after the stage entry is recorded, so a rerun resets to
   * the branch before the merge and never puts files with conflict markers
   * back. Null to go on; else the entry to return, launching nothing.
   */
  private async leaveMerge(
    run: RunToken,
    ref: { cardId: string; number: number; stage: string },
    stallTrack: string | null,
    candidate: Candidate,
    provider: GitCloneProvider,
    handle: WorkspaceHandle,
    notes: TickEntry[],
    left: LeftMerge,
  ): Promise<TickEntry | null> {
    try {
      const refused = left.begun ? null : await provider.beginMerge(handle, left.commit);
      if (refused !== null) return this.stallClaimed(run, ref, stallTrack, refused);
      const { commit, number, paths, pending } = left;
      await this.board.writeFenced(run, (tx) => {
        tx.putStageNote({ cardId: ref.cardId, stage: candidate.stage.name, originStage: DEPENDENCY_NOTE, body: leftMergeText(left) });
        tx.appendEvent({
          cardId: ref.cardId,
          kind: DEPENDENCY_CONFLICT_EVENT,
          payload: { commit, number, paths, pending, stage: candidate.stage.name, track: candidate.address, visit: candidate.visit, workspace: handle.path, actor: this.daemonId },
          needsHuman: false,
        });
      });
      notes.push({ kind: "warning", stage: ref.stage, message: `card ${ref.number}: commit ${commit.slice(0, 12)} does not merge cleanly; its run finishes the merge` });
      return null;
    } catch (err) {
      if (err instanceof BoardStaleFenceError) return { kind: "fenced-out", ...ref, address: candidate.address, runId: null, reason: err.reason };
      return this.stallClaimed(run, ref, stallTrack, `the card's dependencies could not be merged: ${message(err)}`);
    }
  }

  /** Why the merge left for this run is not finished, or null. */
  private async leftMergeProblem(flight: Flight): Promise<string | null> {
    const left = flight.leftMerge;
    if (left === null) return null;
    let why: string | null;
    try {
      why = await left.provider.unfinishedMerge(left.handle, left.commit);
    } catch (err) {
      why = `it could not be checked: ${message(err)}`;
    }
    return why === null ? null : `the merge of commit ${left.commit} left in the workspace is not finished: ${why}`;
  }

  /**
   * At the shipping gate or later: releases the held commits that landed or
   * left the branch, and stalls the card while any is left that the queued card
   * `ahead` of it does not carry. Null to go on.
   */
  private async shipCheck(
    run: RunToken,
    ref: { cardId: string; number: number; stage: string },
    stallTrack: string | null,
    candidate: Candidate,
    provider: GitCloneProvider,
    handle: WorkspaceHandle,
    ahead: Prepared | undefined,
  ): Promise<TickEntry | null> {
    const held = heldCommits(await this.board.listEvents({ cardId: ref.cardId }));
    if (held.length === 0) return null;
    try {
      const tip = await provider.startPointTip(handle);
      const state = await provider.dependencyState(handle, { commits: held.map((h) => h.commit), startTip: tip.commit });
      await this.board.writeFenced(run, (tx) => {
        for (const [commit, how] of state) {
          if (how === "held") continue;
          tx.appendEvent({ cardId: ref.cardId, kind: DEPENDENCY_RELEASED_EVENT, payload: { commit, how, actor: this.daemonId }, needsHuman: false });
        }
      });
      const left: HeldCommit[] = [];
      for (const h of held) {
        if (state.get(h.commit) !== "held") continue;
        // The card is tested on the card ahead of it, and lands only once that one has.
        if (ahead !== undefined && (await isAncestor(ahead.repo, h.commit, builtOnto(ahead)))) continue;
        left.push(h);
      }
      if (left.length === 0) return null;
      if (this.preset.onDroppedDependency === "rebuild") {
        const dropped = await this.droppedCommits(candidate.card, left, provider, handle);
        if (dropped.length > 0) {
          const entry = await this.board.writeFenced(run, (tx) => this.rebuildCard(tx, ref.cardId, dropped));
          if (entry !== null) {
            await this.board.release(run);
            return entry;
          }
        }
      }
      return this.stallClaimed(run, ref, stallTrack, unshippableReason(ref, left, tip.startPoint, handle.path));
    } catch (err) {
      if (err instanceof BoardStaleFenceError) return { kind: "fenced-out", ...ref, address: candidate.address, runId: null, reason: err.reason };
      if (err instanceof WorkspaceError && err.reason === "fetch-failed") return this.fetchWait(run, ref, candidate.address, stallTrack, err.message);
      return this.stallClaimed(run, ref, stallTrack, `what the card holds of its dependencies could not be checked: ${message(err)}`);
    }
  }

  // ── Rebuild without a dropped dependency ──────────────────────────────

  /**
   * The `held` commits (each still on the card's branch and not in the start
   * point) that can no longer land: their card left `depends_on` or is gone, or
   * its pushed branch no longer has them. None at all when a dependency still
   * named is archived: a cancelled one leaves the card to stall, not to be
   * rebuilt and shipped without it.
   */
  private async droppedCommits(card: Card, held: readonly HeldCommit[], provider: GitCloneProvider, handle: WorkspaceHandle): Promise<HeldCommit[]> {
    const dropped: HeldCommit[] = [];
    const stacked = new Set(
      (await this.board.listEvents({ cardId: card.cardId, kinds: [TOUCH_STACKED_EVENT] })).map((e) => (e.payload as { cardId: string }).cardId),
    );
    for (const h of held) {
      if (!card.dependsOn.includes(h.cardId)) {
        dropped.push(h);
        continue;
      }
      const dep = await this.board.findCard({ cardId: h.cardId });
      if (dep === null) dropped.push(h);
      else if (dep.archivedAt !== null) {
        if (!stacked.has(h.cardId)) return [];
        dropped.push(h);
      } else {
        const pushed = lastPush(await this.board.listEvents({ cardId: h.cardId }));
        if (pushed === null || pushed.commit === h.commit) continue;
        if (!(await provider.builtOn(handle, { branch: pushed.branch, latest: pushed.commit, commit: h.commit }))) dropped.push(h);
      }
    }
    return dropped;
  }

  /**
   * Under `on_dropped_dependency: rebuild`, sends back each card that holds a
   * dropped commit. Git is read only when the board shows a reason to, once per
   * state of the card and its dependencies. A card that waits for a person is
   * left alone, and one whose clone is not here is judged at the shipping stage.
   */
  private async rebuildDropped(): Promise<TickEntry[]> {
    const merging = this.preset.stages.find((s) => s.mergeDependencies);
    if (this.preset.onDroppedDependency !== "rebuild" || merging === undefined) return [];
    const flying = [...this.flights.values()];
    const elsewhere = new Set(
      (await this.board.liveLeases())
        .filter((l) => !flying.some((f) => f.cardId === l.cardId && f.run.fence === l.fence && f.run.track === l.track))
        .map((l) => l.cardId),
    );
    const entries: TickEntry[] = [];
    for (const card of await this.board.listCards()) {
      if (card.archivedAt !== null || elsewhere.has(card.cardId) || isFinished(this.preset, card)) continue;
      if (card.status === "stalled" || card.status === "parked" || card.status === "blocked") continue;
      const events = await this.board.listEvents({ cardId: card.cardId });
      const done = rebuiltCommits(events);
      const held = heldCommits(events).filter((h) => !done.has(h.commit));
      if (held.length === 0) continue;
      const state: string[] = [];
      let suspect = false;
      for (const h of held) {
        const dep = await this.board.findCard({ cardId: h.cardId });
        const pushed = dep === null ? null : lastPush(await this.board.listEvents({ cardId: h.cardId }));
        const named = card.dependsOn.includes(h.cardId);
        suspect ||= !named || dep === null || dep.archivedAt !== null || (pushed !== null && pushed.commit !== h.commit);
        state.push(`${h.commit} ${named} ${dep?.archivedAt ?? ""} ${pushed?.commit ?? ""}`);
      }
      const key = state.join("\n");
      if (!suspect || this.judgedDropped.get(card.cardId) === key) continue;
      try {
        const provider = await this.providerFor(merging.effectiveWorkspaceProvider);
        if (!(provider instanceof GitCloneProvider)) continue;
        const handle = provider.locate({ cardId: card.cardId, stage: merging.name });
        if ((await provider.describe(handle)).state !== "present") continue;
        const tip = await provider.startPointTip(handle);
        const now = await provider.dependencyState(handle, { commits: held.map((h) => h.commit), startTip: tip.commit });
        const dropped = await this.droppedCommits(card, held.filter((h) => now.get(h.commit) === "held"), provider, handle);
        if (dropped.length === 0) {
          this.judgedDropped.set(card.cardId, key);
          continue;
        }
        const entry = await this.board.write((tx) => this.rebuildCard(tx, card.cardId, dropped));
        if (entry === null) continue;
        entries.push(entry);
        // The card has a new visit, so whatever a stopped run still reports is fenced out when it is reaped.
        await Promise.all(flying.filter((f) => f.cardId === card.cardId && f.end === null).map((f) => f.launched.stop()));
      } catch (err) {
        entries.push({ kind: "warning", stage: card.stage, message: `what card ${card.number} holds of its dependencies was not checked: ${message(err)}` });
      }
    }
    return entries;
  }

  /**
   * Sends the card back to the first merging stage, or leaves it in an earlier
   * one, for a new visit whose clone starts from the start point. Past
   * `max_resets` rebuilds it stalls where it is instead.
   */
  private rebuildCard(tx: ContentTx, cardId: string, dropped: readonly HeldCommit[]): TickEntry | null {
    const card = tx.getCard(cardId);
    if (card === null || card.archivedAt !== null) return null;
    const from = this.preset.stages.find((s) => s.name === card.stage);
    const merging = this.preset.stages.find((s) => s.mergeDependencies);
    if (from === undefined || merging === undefined) return null;
    const ref = { cardId, number: card.number, stage: card.stage };
    const rebuilds = tx.listEvents({ cardId, kinds: [DEPENDENCY_REBUILD_EVENT] }).length + 1;
    const maxRebuilds = this.preset.parentReset?.maxResets ?? DEFAULT_MAX_RESETS;
    const fromTrack = countVisits(card, tx.listTransitions(cardId)).current.track;
    const why = `card ${card.number} holds commits of ${dependencyNames(dropped)} that can no longer land`;
    if (rebuilds > maxRebuilds) {
      const reason = `${why}; this is rebuild ${rebuilds} and max_resets is ${maxRebuilds}`;
      tx.setCardStatus(cardId, "stalled");
      tx.recordTransition({ cardId, fromStage: from.name, fromTrack, toStage: from.name, toTrack: fromTrack, outcome: "stalled", resultSummary: truncate(reason), actor: this.daemonId });
      tx.appendEvent({ cardId, kind: "card-stalled", payload: { reason }, needsHuman: true, reason });
      return { kind: "stalled", ...ref, reason };
    }
    const to = from.index > merging.index ? merging : from;
    const kept = this.keptTrack(tx, cardId, to.name);
    const toTrack = kept.kind === "track" ? kept.track : null;
    tx.moveCard(cardId, { stage: to.name, position: to.name === card.stage ? card.position : positionFor(tx, to.name, to.newCardPosition) });
    if (card.status !== "idle") tx.setCardStatus(cardId, "idle");
    const transition = tx.recordTransition({
      cardId,
      fromStage: from.name,
      fromTrack,
      toStage: to.name,
      toTrack,
      outcome: "routed",
      resultSummary: truncate(why),
      actor: this.daemonId,
    });
    const producers = supersededProducers(this.preset.stages, from.index, to.index, tx.listDeliverables(cardId));
    const superseded = tx.supersedeDeliverables(cardId, producers, transition.transitionId);
    tx.clearStageNotes(cardId, { originStage: PARENT_RESET_NOTE });
    tx.clearStageNotes(cardId, { originStage: DEPENDENCY_NOTE });
    tx.appendEvent({
      cardId,
      kind: DEPENDENCY_REBUILD_EVENT,
      payload: {
        from: from.name,
        to: to.name,
        commits: dropped.map((h) => h.commit),
        dependencies: dropped.map((h) => h.number),
        rebuilds,
        maxRebuilds,
        superseded,
        actor: this.daemonId,
      },
      needsHuman: false,
    });
    return { kind: "warning", stage: from.name, message: `${why}; its work is discarded and it is built again from "${to.name}"` };
  }

  /** Resets the clone for a pending rebuild. Null to go on; else the entry to return. */
  private async discardForRebuild(
    run: RunToken,
    ref: { cardId: string; number: number; stage: string },
    stallTrack: string | null,
    candidate: Candidate,
    provider: GitCloneProvider,
    handle: WorkspaceHandle,
  ): Promise<TickEntry | null> {
    try {
      const tip = await provider.startPointTip(handle);
      const previous = await provider.discardWork(handle, tip.commit);
      await this.board.writeFenced(run, (tx) => {
        tx.appendEvent({
          cardId: ref.cardId,
          kind: DEPENDENCY_REBUILT_EVENT,
          payload: { stage: candidate.stage.name, workspace: handle.path, previous, base: tip.commit, actor: this.daemonId },
          needsHuman: false,
        });
      });
      return null;
    } catch (err) {
      if (err instanceof BoardStaleFenceError) return { kind: "fenced-out", ...ref, address: candidate.address, runId: null, reason: err.reason };
      if (err instanceof WorkspaceError && err.reason === "fetch-failed") return this.fetchWait(run, ref, candidate.address, stallTrack, err.message);
      return this.stallClaimed(run, ref, stallTrack, `the card's clone could not be reset for a rebuild: ${message(err)}`);
    }
  }

  // ── Parent reset ────────────────────────────────────────────────────────

  /** Under `parent_reset`, whether a parent's move made the card's work stale. */
  private staleWork(tx: ContentTx, card: StoredCard): boolean {
    return this.preset.parentReset !== null && staleness(this.preset, tx, card) !== null;
  }

  /**
   * Under `parent_reset`, sends each card whose work is stale back to the
   * earliest stale stage, supersedes what it produced from there on, and stops
   * its runs. A stalled, parked or blocked card stays so. A finished card is
   * not moved and is raised to a person, once. More than `max_resets` resets
   * stall the card. A card leased to someone else is left for a later tick.
   */
  private async resetStale(): Promise<TickEntry[]> {
    const config = this.preset.parentReset;
    if (config === null) return [];
    const flying = [...this.flights.values()];
    const others = new Set(
      (await this.board.liveLeases())
        .filter((l) => !flying.some((f) => f.cardId === l.cardId && f.run.fence === l.fence && f.run.track === l.track))
        .map((l) => l.cardId),
    );
    const listed = (await this.board.listCards()).filter((c) => c.archivedAt === null && c.dependsOn.length > 0 && !others.has(c.cardId));
    if (listed.length === 0) return [];
    // Judged in one transaction, which writes nothing: most ticks find no stale card.
    const stale = await this.board.write((tx) => {
      const judged: Judged = new Map();
      return listed.filter((c) => {
        const now = tx.getCard(c.cardId);
        return now !== null && staleness(this.preset, tx, now, judged) !== null;
      });
    });
    const entries: TickEntry[] = [];
    for (const { cardId } of stale) {
      const entry = await this.board.write((tx) => this.resetCard(tx, cardId, config.maxResets));
      if (entry === null) continue;
      entries.push(entry);
      if (entry.kind !== "parent-reset" || entry.to === null) continue;
      // The card has a new visit, so whatever a stopped run still reports is fenced out when it is reaped.
      await Promise.all(flying.filter((f) => f.cardId === cardId && f.end === null).map((f) => f.launched.stop()));
    }
    return entries;
  }

  private resetCard(tx: ContentTx, cardId: string, maxResets: number): TickEntry | null {
    const card = tx.getCard(cardId);
    if (card === null || card.archivedAt !== null) return null;
    const stale = staleness(this.preset, tx, card);
    if (stale === null) return null;
    const ref = { cardId, number: card.number, stage: card.stage };
    const parents = stale.parents.map((p) => ({ ...p }));
    const past = tx.listEvents({ cardId, kinds: [PARENT_RESET_EVENT] }).filter((e) => (e.payload as { to?: unknown }).to !== null);

    if (isFinished(this.preset, card)) {
      const reason = parentResetReason(card, stale, null);
      tx.appendEvent({
        cardId,
        kind: PARENT_RESET_EVENT,
        payload: { from: card.stage, to: null, parents, resets: past.length, maxResets, superseded: 0, actor: this.daemonId },
        needsHuman: true,
        reason,
      });
      return { kind: "parent-reset", ...ref, to: null, reason };
    }

    const to = stale.stage;
    const from = this.preset.stages.find((s) => s.name === card.stage)!;
    const resets = past.length + 1;
    const over = resets > maxResets;
    const reason = parentResetReason(card, stale, to.name) + (over ? `; this is reset ${resets} and max_resets is ${maxResets}` : "");
    const keeps = card.status === "stalled" || card.status === "parked" || card.status === "blocked";
    const open = tx.listNeedsHuman({ cardId })[0];
    const fromTrack = countVisits(card, tx.listTransitions(cardId)).current.track;
    const kept = this.keptTrack(tx, cardId, to.name);
    const toTrack = kept.kind === "track" ? kept.track : null;

    tx.moveCard(cardId, { stage: to.name, position: to.name === card.stage ? card.position : positionFor(tx, to.name, to.newCardPosition) });
    if (!keeps && card.status !== "idle") tx.setCardStatus(cardId, "idle");
    const move = { cardId, fromStage: card.stage, fromTrack, toStage: to.name, toTrack, resultSummary: truncate(reason), actor: this.daemonId };
    const transition = tx.recordTransition({ ...move, outcome: "routed" });
    const producers = supersededProducers(this.preset.stages, from.index, to.index, tx.listDeliverables(cardId));
    const superseded = tx.supersedeDeliverables(cardId, producers, transition.transitionId);
    tx.clearStageNotes(cardId, { originStage: PARENT_RESET_NOTE });
    // A kept card's item was closed by the move: it is raised again with what it said.
    const raise = keeps && open !== undefined ? open.reason : null;
    tx.appendEvent({
      cardId,
      kind: PARENT_RESET_EVENT,
      payload: { from: card.stage, to: to.name, parents, resets, maxResets, superseded, actor: this.daemonId },
      needsHuman: raise !== null,
      ...(raise === null ? {} : { reason: raise }),
    });
    if (over && card.status !== "parked") {
      tx.setCardStatus(cardId, "stalled");
      tx.recordTransition({ ...move, fromStage: to.name, fromTrack: toTrack, outcome: "stalled" });
      tx.appendEvent({ cardId, kind: "card-stalled", payload: { reason }, needsHuman: true, reason });
    }
    return { kind: "parent-reset", ...ref, to: to.name, reason };
  }

  /**
   * The `parent-pinned` event before a run, under the run's fence. False once
   * written; else the claim is released and the entry to return, launching
   * nothing: the card's work is stale, or a parent is no longer past the stage.
   * `tookStartPoint`: the path of the clone this run settles the start point
   * for that a reset left due, or null.
   */
  private async pinParents(
    run: RunToken,
    ref: { cardId: string; number: number; stage: string },
    candidate: Candidate,
    tookStartPoint: string | null,
  ): Promise<false | TickEntry | null> {
    const dependencies = await this.board.listDependencies(ref.cardId);
    const commits = new Map<string, string | null>();
    for (const id of dependencies) commits.set(id, lastPushedCommit(await this.board.listEvents({ cardId: id })));
    let pinned: boolean;
    try {
      pinned = await this.board.writeFenced(run, (tx) => {
        if (!this.stillCandidate(tx, candidate)) return false;
        const pins = pinsFor(this.preset, tx, tx.getCard(ref.cardId)!, candidate.stage);
        if (pins === null) return false;
        tx.appendEvent({
          cardId: ref.cardId,
          kind: PARENT_PIN_EVENT,
          payload: {
            stage: candidate.stage.name,
            track: candidate.address,
            visit: candidate.visit,
            fence: run.fence,
            parents: pins.map((p) => ({ ...p, commit: commits.get(p.cardId) ?? null })),
            ...(tookStartPoint !== null ? { tookStartPoint } : {}),
          },
          needsHuman: false,
        });
        return true;
      });
    } catch (err) {
      if (err instanceof BoardStaleFenceError) return { kind: "fenced-out", ...ref, address: candidate.address, runId: null, reason: err.reason };
      throw err;
    }
    if (pinned) return false;
    await this.board.release(run);
    return null;
  }

  // ── Expire and settle ───────────────────────────────────────────────────

  private async expire(): Promise<TickEntry[]> {
    const entries: TickEntry[] = [];
    for (const lease of await this.board.expire({ actor: this.daemonId })) {
      const card = lease.eventId === null ? null : await this.board.findCard({ cardId: lease.cardId });
      entries.push({
        kind: "expired",
        cardId: lease.cardId,
        number: card?.number ?? null,
        stage: card?.stage ?? parseAddress(lease.track).stage,
        track: lease.track,
        fence: lease.fence,
        daemonId: lease.daemonId,
        runId: runIdText(lease),
        effect: lease.effect,
        status: lease.status,
      });
    }
    return entries;
  }

  // ── Check ───────────────────────────────────────────────────────────────

  /**
   * Runs each due confirm_check, all at once: one per awaiting, unarchived card
   * with no live run in an `external_confirmation` stage of the current preset
   * that has a check, whose current wait has no confirmation yet. Exit 0
   * records the stage's `confirmed_by` domain event on the card, through the
   * same board call `nexus transit event` makes; nothing here moves, stalls or
   * completes a card, and no workspace is provisioned. Every
   * CHECK_RAISE_EVERY-th failure in a row raises a person, unless the card
   * already has an open needs_human item.
   */
  private async check(): Promise<TickEntry[]> {
    const stages = new Map<string, CheckedStage>();
    for (const stage of this.preset.stages) {
      if (stage.advanceOn !== "external_confirmation" || stage.confirmedBy === null || stage.confirmCheck === null) continue;
      stages.set(stage.name, { ...stage, confirmedBy: stage.confirmedBy, confirmCheck: stage.confirmCheck });
    }
    const now = this.clock();
    const watched: string[] = [];
    const due: { card: Card; stage: CheckedStage; key: string }[] = [];
    if (stages.size > 0) {
      for (const card of await this.board.listCards({ status: "awaiting" })) {
        const stage = stages.get(card.stage);
        if (stage === undefined || card.archivedAt !== null || card.running) continue;
        const events = await this.board.listEvents({ cardId: card.cardId });
        const anchor = awaitingSince(card, events);
        if (confirmationOf(events, stage.confirmedBy, anchor.eventId) !== null) continue;
        const key = `${anchor.eventId ?? `since:${anchor.at}`}\n${stage.confirmCheck.command}`;
        watched.push(card.cardId);
        if (this.schedule.due(card.cardId, key, now, stage.confirmCheck.everySecs)) due.push({ card, stage, key });
      }
    }
    this.schedule.retain(watched);
    return Promise.all(due.map((d) => this.checkOne(d.card, d.stage, d.key, now)));
  }

  /** Where a card's check runs: its present workspace under its current stage's provider, else the project directory. */
  private async checkPlace(card: Card, stage: Stage): Promise<{ cwd: string; workspace: string | null } | { failure: string }> {
    const counts = countVisits(card, await this.board.listTransitions(card.cardId));
    const track = trackName(currentTrack(stage, counts));
    let provider: WorkspaceProvider | null;
    try {
      provider = await this.providerFor(providerAt(stage, track));
    } catch (err) {
      return { failure: `the workspace provider could not be made: ${message(err)}` };
    }
    if (provider !== null) {
      const handle = provider.locate({ cardId: card.cardId, stage: addressOf(stage.name, track) });
      const described = await provider.describe(handle).catch(() => null);
      if (described?.state === "present") return { cwd: handle.path, workspace: handle.path };
    }
    return { cwd: this.projectDir, workspace: null };
  }

  private async checkOne(card: Card, stage: CheckedStage, key: string, now: number): Promise<TickEntry> {
    const check = stage.confirmCheck;
    let end: ConfirmCheckEnd | null = null;
    let result: CheckResult;
    const place = await this.checkPlace(card, stage);
    if ("failure" in place) {
      result = { result: "failed", failure: place.failure };
    } else {
      const env = scriptEnv(card, await this.board.getFields(card.cardId), place.workspace, process.env, null, null, this.commitIdentity);
      end = await this.checks({ command: check.command, cwd: place.cwd, env, timeoutSecs: check.timeoutSecs }).catch(
        (err): ConfirmCheckEnd => ({ exitCode: 127, signal: null, timedOut: false, stdout: "", stderr: message(err) }),
      );
      result = judgeCheck(end, check.timeoutSecs);
    }
    let eventId: string | null = null;
    if (result.result === "confirmed") {
      const note = result.note;
      try {
        const recorded = await this.board.appendDomainEvent(
          { name: stage.confirmedBy, cardId: card.cardId, payload: { note, actor: this.daemonId, source: "confirm_check", stage: stage.name }, note },
          { needsHumanNames: this.preset.domainEvents.needsHuman },
        );
        eventId = recorded.event.eventId;
      } catch (err) {
        result = { result: "failed", failure: `the "${stage.confirmedBy}" event could not be recorded: ${message(err)}` };
      }
    }
    const failures = this.schedule.record(card.cardId, key, result, now);
    let raised = false;
    if (result.result === "failed" && failures % CHECK_RAISE_EVERY === 0) {
      // A raise that could not be written is tried again CHECK_RAISE_EVERY failures later.
      raised = await this.raiseCheck(card, stage, failures, result.failure).catch(() => false);
    }
    return {
      kind: "checked",
      cardId: card.cardId,
      number: card.number,
      stage: stage.name,
      confirmedBy: stage.confirmedBy,
      result: result.result,
      exitCode: end?.exitCode ?? null,
      signal: end?.signal ?? null,
      timedOut: end?.timedOut ?? false,
      note: result.result === "confirmed" ? result.note : null,
      failure: result.result === "failed" ? result.failure : null,
      eventId,
      failures,
      raised,
      everySecs: check.everySecs,
    };
  }

  /** Raises a person for a failing check, in one write: only while the card still waits at `stage` and has no open needs_human item. */
  private async raiseCheck(card: Card, stage: CheckedStage, failures: number, lastFailure: string): Promise<boolean> {
    const unblock = effectiveUnblock(stage, "check-failed");
    const reason = checkRaiseReason({
      confirmedBy: stage.confirmedBy,
      stage: stage.name,
      number: card.number,
      failures,
      lastFailure,
      everySecs: stage.confirmCheck.everySecs,
      commands: unblock.commands.map((c) => renderUnblockCommand(c, card)),
      hideEvent: unblock.hide.has("event"),
    });
    const payload = {
      stage: stage.name,
      confirmedBy: stage.confirmedBy,
      check: { command: stage.confirmCheck.command, failures: this.schedule.recentFailures(card.cardId) },
    };
    return this.board.write((tx) => {
      const now = tx.getCard(card.cardId);
      if (now === null || now.status !== "awaiting" || now.stage !== stage.name || now.archivedAt !== null) return false;
      if (tx.listNeedsHuman({ cardId: card.cardId }).length > 0) return false;
      tx.appendEvent({ cardId: card.cardId, kind: "error", payload, needsHuman: true, reason });
      return true;
    });
  }

  private async settle(): Promise<TickEntry[]> {
    const rules: AwaitingRule[] = [];
    const waits = new Map<string, { wait: AdmissionWait; to: string }>();
    let facts: AdmissionFacts | null = null;
    for (const stage of this.preset.stages) {
      if (stage.advanceOn !== "external_confirmation" || stage.confirmedBy === null) continue;
      const next = this.preset.stages[stage.index + 1];
      const rule: AwaitingRule = {
        stage: stage.name,
        confirmedBy: stage.confirmedBy,
        timeoutSecs: stage.confirmationTimeoutSecs,
        next: next === undefined ? null : { stage: next.name, position: next.newCardPosition, maxVisits: next.maxVisits },
      };
      if (next !== undefined) {
        // Every awaiting card in admission order, as if each admitted one had
        // already moved; which of them are confirmed only the settle write knows.
        facts ??= await this.facts();
        const provider = providerAt(next, next.work.kind === "tracks" && next.work.mode === "branch" ? next.work.defaultTrack : null);
        const hold: string[] = [];
        const awaiting = facts.cards
          .filter((c) => c.stage === stage.name && c.status === "awaiting" && c.archivedAt === null)
          .sort((a, b) => a.position - b.position || a.number - b.number);
        for (const card of awaiting) {
          const admission = admit({ card, destination: next, point: "enter", capsules: 0, provider }, facts);
          if (admission.admitted) {
            facts = moveInFacts(facts, card.cardId, next.name);
          } else {
            hold.push(card.cardId);
            waits.set(card.cardId, { wait: admission.wait, to: next.name });
          }
        }
        if (hold.length > 0) rule.hold = hold;
      }
      rules.push(rule);
    }
    if (rules.length === 0) return [];
    // A parent can move while a confirm_check runs, after this tick's resets: the next tick resets the card.
    const settled = await this.board.settleAwaiting(rules, this.daemonId, (tx, card) => this.staleWork(tx, card));
    return settled.flatMap((s): TickEntry[] => {
      if (s.kind === "confirmed") {
        const confirmed: TickEntry = { kind: "confirmed", cardId: s.cardId, number: s.number, stage: s.stage, to: s.to, eventId: s.eventId };
        const held = s.waiting ? waits.get(s.cardId) : undefined;
        return held === undefined ? [confirmed] : [confirmed, waitingEntry(s, s.stage, held.wait, held.to)];
      }
      if (s.kind === "capped") return [{ kind: "stalled", cardId: s.cardId, number: s.number, stage: s.stage, reason: s.reason }];
      const rule = rules.find((r) => r.stage === s.stage)!;
      return [{
        kind: "timed-out",
        cardId: s.cardId,
        number: s.number,
        stage: s.stage,
        waitedMs: s.waitedMs,
        reason: `no "${rule.confirmedBy}" event in ${rule.timeoutSecs}s`,
      }];
    });
  }

  // ── Promote ─────────────────────────────────────────────────────────────

  /**
   * Moves each `complete` card waiting to leave its stage into the stage its
   * refused move was for (`promotionOf`) once admission lets it, furthest along
   * first. Among cards equally far along `queue_order` decides, then position
   * and number. A card refused stays where it is and reports why, unless this
   * tick already reported the same reason for it. A card with an open
   * needs_human item stays put, as it does at dispatch, until a person resolves
   * it.
   */
  private async promote(entries: TickEntry[]): Promise<void> {
    const live = new Set((await this.board.liveLeases()).map((l) => l.cardId));
    const needsHuman = new Set((await this.board.needsHuman()).map((item) => item.cardId));
    const lastIndex = this.preset.stages.length - 1;
    const ready: { card: Card; promotion: Promotion }[] = [];
    for (const card of await this.board.listCards({ status: "complete" })) {
      if (card.running || live.has(card.cardId) || needsHuman.has(card.cardId)) continue;
      const index = this.preset.stages.find((s) => s.name === card.stage)?.index;
      // Nothing leaves the last stage, so its cards' events are not read.
      if (index === undefined || index === lastIndex) continue;
      const promotion = promotionOf(this.preset, card, await this.board.listEvents({ cardId: card.cardId }));
      if (promotion !== null) ready.push({ card, promotion });
    }
    const chain =
      this.preset.queueOrder === "longest_chain"
        ? chainBelow(await this.board.listCards(), (c) => isFinished(this.preset, c))
        : new Map<string, number>();
    ready.sort(
      (a, b) =>
        b.promotion.from.index - a.promotion.from.index ||
        (chain.get(b.card.cardId) ?? 0) - (chain.get(a.card.cardId) ?? 0) ||
        a.card.position - b.card.position ||
        a.card.number - b.card.number,
    );
    for (const { card, promotion } of ready) {
      const { from, fromTrack, to, toTrack, route } = promotion;
      const ref = { cardId: card.cardId, number: card.number, stage: from.name };
      const address = addressOf(to.name, toTrack);
      const facts = await this.facts();
      const current = facts.cards.find((c) => c.cardId === card.cardId);
      if (current === undefined || current.status !== "complete" || current.stage !== from.name) continue;
      const request: AdmissionRequest = { card: current, destination: to, point: "enter", capsules: 0, provider: providerAt(to, toTrack) };
      const admission = admit(request, facts);
      if (!admission.admitted) {
        await this.noteLockWait(request, admission.wait, facts, address);
        const reason = formatWait(admission.wait);
        const reported = entries.some((e) => e.kind === "waiting" && e.cardId === card.cardId && e.reason === reason);
        if (!reported) entries.push(waitingEntry(ref, from.name, admission.wait, address));
        continue;
      }
      const entry = await this.board.write((tx): TickEntry | null => {
        const now = tx.getCard(card.cardId);
        if (now === null || now.status !== "complete" || now.stage !== from.name || now.archivedAt !== null) return null;
        if (this.staleWork(tx, now)) return null;
        const visits = countVisits(now, tx.listTransitions(card.cardId)).byStage[to.name] ?? 0;
        const refusal = visitCapRefusal(to, visits, `the card waited complete in ${from.name}`);
        if (refusal !== null) {
          tx.setCardStatus(card.cardId, "stalled");
          tx.recordTransition({
            cardId: card.cardId,
            fromStage: from.name,
            fromTrack,
            toStage: from.name,
            toTrack: fromTrack,
            outcome: "stalled",
            resultSummary: truncate(refusal),
            actor: this.daemonId,
          });
          tx.appendEvent({
            cardId: card.cardId,
            kind: "card-stalled",
            payload: { reason: refusal, cap: { stage: to.name, visits, maxVisits: to.maxVisits!, to: address } },
            needsHuman: true,
            reason: refusal,
          });
          return { kind: "stalled", ...ref, reason: refusal };
        }
        tx.moveCard(card.cardId, { stage: to.name, position: positionFor(tx, to.name, to.newCardPosition) });
        tx.setCardStatus(card.cardId, "idle");
        // The choice was read and recorded when the move was refused; the file is not read again.
        const chosenBy = route?.chosenBy ?? null;
        const chosenRow =
          chosenBy === null
            ? null
            : (tx.listDeliverables(card.cardId, { includeSuperseded: true }).find((d) => d.deliverableId === chosenBy.deliverableId) ?? null);
        tx.recordTransition({
          cardId: card.cardId,
          fromStage: from.name,
          fromTrack,
          toStage: to.name,
          toTrack,
          outcome: route === null ? "advanced" : "routed",
          exit: route === null ? null : route.exit === "to_chosen" ? "to" : route.exit,
          chosenBy: chosenRow?.deliverableId ?? null,
          actor: this.daemonId,
        });
        if (route === null) {
          tx.appendEvent({ cardId: card.cardId, kind: "card-advanced", payload: { from: from.name, to: to.name, afterWaiting: true }, needsHuman: false });
          return { kind: "advanced", ...ref, to: address };
        }
        tx.appendEvent({
          cardId: card.cardId,
          kind: "card-routed",
          payload: {
            from: addressOf(from.name, fromTrack),
            to: address,
            exit: route.exit,
            direction: route.direction,
            ...(chosenBy === null ? {} : { chosenBy }),
            visit: visits + 1,
            afterWaiting: true,
          },
          needsHuman: false,
        });
        return {
          kind: "routed",
          ...ref,
          to: address,
          exit: route.exit,
          direction: route.direction,
          chosenBy: chosenBy === null ? null : { kind: chosenBy.kind, name: chosenBy.name },
        };
      });
      if (entry !== null) entries.push(entry);
    }
  }

  /**
   * Tears down the workspaces of cards at a `release_workspace` stage, and
   * shelves those of parked cards, dispatching or not. A freed workspace is
   * counted out at once, so the dispatch that follows can use its budget place
   * in the same tick.
   */
  private async release(entries: TickEntry[]): Promise<void> {
    const opts: ReleaseWorkspacesOptions = {
      board: this.board,
      preset: this.preset,
      providerFor: (spec) => this.providerFor(spec),
      actor: this.daemonId,
      inFlight: new Set([...this.flights.values()].map((f) => f.cardId)),
      pushPending: this.pushPending,
    };
    const done = await releaseWorkspaces(opts);
    // A parked card's clone goes to its provider's shelf, freeing its budget place.
    done.push(...(await shelveWorkspaces(opts)));
    entries.push(...done);
    if (done.some((e) => e.kind === "released" || e.kind === "shelved")) this.holders.reset();
  }

  /**
   * Records that a card started waiting for the touch lock, once per wait: the
   * entry's place in the log decides who gets the lock first.
   */
  private async noteLockWait(request: AdmissionRequest, wait: AdmissionWait, facts: AdmissionFacts, to: string): Promise<void> {
    const { card } = request;
    if (facts.lockWaits?.has(card.cardId) || !waitsForTakenLock(request, wait, facts)) return;
    await this.board.write((tx) => {
      const now = tx.getCard(card.cardId);
      if (now === null || now.stage !== card.stage || now.status !== card.status || now.archivedAt !== null) return;
      if (standingLockWait(tx.listEvents({ cardId: card.cardId })) !== null) return;
      tx.appendEvent({
        cardId: card.cardId,
        kind: TOUCH_WAITING_EVENT,
        payload: { from: card.stage, to, reason: formatWait(wait), actor: this.daemonId },
        needsHuman: false,
      });
    });
  }

  private facts(): Promise<AdmissionFacts> {
    return gatherAdmissionFacts({
      board: this.board,
      preset: this.preset,
      machine: this.machine,
      holders: this.holders,
      host: this.host,
      now: this.clock,
    });
  }

  // ── Select, claim, provision, compose, dispatch ─────────────────────────

  private async dispatch(entries: TickEntry[]): Promise<void> {
    const input = await readSelectInput(this.board, this.preset);
    const { live, reports } = input;
    const selected = selectCandidates(input);
    const { skipped } = selected;
    const candidates = await this.queueOrdered(selected.candidates);
    this.queueDeferred.clear();
    for (const s of skipped) entries.push({ kind: "skipped", cardId: s.card.cardId, number: s.card.number, stage: s.stage, reason: s.reason });
    // The board's cap, read once per pass; no cap.json, no gate.
    this.capGate = null;
    if (candidates.length > 0) {
      try {
        this.capGate = createCapGate(this.board, { tokensUsed: this.capTokensUsed });
      } catch (err) {
        if (!(err instanceof CapFileError)) throw err;
        entries.push({ kind: "warning", stage: candidates[0].stage.name, message: `the board's cap is not applied: ${err.message}` });
      }
    }
    // Cards the cap held in this pass: a fan-out card yields a candidate per track, and gets one event.
    const capped = new Set<string>();
    // A probe's result holds for the rest of this pass: every card claimed at a failing stage stalls with it.
    const probed: PreflightCache = new Map();
    // Cards whose stage's skip_if was consulted in this pass, and those it moved on: a fan-out card yields a candidate per track.
    const consulted = new Set<string>();
    const bypassed = new Set<string>();

    for (const candidate of candidates) {
      if (!this.dispatching) break;
      const { card, stage, executor } = candidate;
      const ref = { cardId: card.cardId, number: card.number, stage: stage.name };
      if (bypassed.has(card.cardId)) continue;
      if (stage.skipIf !== null && !consulted.has(card.cardId)) {
        consulted.add(card.cardId);
        const bypass = await this.bypass(candidate, live, reports.get(card.cardId) ?? []);
        if (bypass !== null) {
          bypassed.add(card.cardId);
          entries.push(...bypass);
          continue;
        }
      }
      // A capsule mur doctor does not call ready on this host is not claimed; its card waits at its address.
      if (executor.type === "roster" && this.readiness !== null) {
        const hold = this.readiness.holdFor(candidate.address);
        if (hold !== null) {
          entries.push({ kind: "unready", ...ref, address: candidate.address, capsule: hold.capsule, verdict: hold.verdict, host: hold.host, reason: hold.reason });
          continue;
        }
      }
      const queue = executor.type === "merge_queue" ? executor : null;
      if (queue !== null) {
        // No `waiting` event: it would be written over the `held` one.
        const standing = await this.trunkHold(candidate, queue);
        if (standing !== null) {
          entries.push({ kind: "queued", ...ref, address: candidate.address, reason: standing });
          continue;
        }
        const hold = await this.queueHold(candidate, live);
        if (hold !== null) {
          entries.push(await this.queued(ref, candidate.address, queue.target, hold));
          continue;
        }
      }
      // An unreadable roster reserves 1 so the key can be claimed and the card stalled with the reason.
      let capsules = 1;
      let capsuleProblem: string | null = null;
      try {
        capsules = reservationFor(executor);
      } catch (err) {
        capsuleProblem = message(err);
      }
      // Read again for every key, so the claims made earlier in this tick are
      // counted. Rules 1–6 are the card's; capacity is this key's, with its own reservation.
      const facts = await this.facts();
      const current = facts.cards.find((c) => c.cardId === card.cardId) ?? card;
      // The memory limit the roster's lead launches with: its manifest's, or one the board learned.
      let launchMemory: LaunchMemory | null = null;
      if (executor.type === "roster") {
        const found = this.launchMemory.resolve(executor.roster, candidate.address, facts.host?.facts ?? null, this.preset.capacity);
        launchMemory = found.memory;
        if (found.problem !== null) entries.push({ kind: "warning", stage: stage.name, message: learnedProblemText(found.problem) });
      }
      // What the run is expected to need: read only when the host rules are on, and never for a script.
      let demand: RunDemand | null = null;
      if (this.host !== null && capsuleProblem === null) {
        try {
          demand = await demandFor({ board: this.board, stage, address: candidate.address, executor, capsules, launchMemory });
        } catch (err) {
          entries.push({ kind: "warning", stage: stage.name, message: `the expected need of ${candidate.address} was not read: ${message(err)}` });
        }
      }
      const request: AdmissionRequest = { card: current, destination: stage, point: "dispatch", capsules, provider: candidate.provider, demand };
      const admission = admit(request, facts);
      if (!admission.admitted) {
        await this.noteLockWait(request, admission.wait, facts, stage.name);
        entries.push(waitingEntry(ref, candidate.address, admission.wait, null));
        continue;
      }
      // A card that never started waits for a person once the board's cap is reached.
      if (capped.has(card.cardId)) continue;
      if (this.capGate !== null) {
        const hold = await this.capGate.check(card.cardId);
        if (hold !== null) {
          capped.add(card.cardId);
          await this.board.write((tx) =>
            tx.appendEvent({
              cardId: card.cardId,
              kind: CAPPED_EVENT,
              payload: { limit: hold.limit, max: hold.max, used: hold.used, stage: stage.name, address: candidate.address, actor: this.daemonId },
              needsHuman: true,
              reason: hold.reason,
            }),
          );
          entries.push({ kind: "capped", ...ref, address: candidate.address, limit: hold.limit, max: hold.max, used: hold.used });
          continue;
        }
      }
      const entry = await this.claimAndLaunch(candidate, request, capsuleProblem, probed, entries, launchMemory);
      if (entry !== null) entries.push(entry);
    }
  }

  /**
   * The stage's `skip_if` for `candidate`'s card, consulted before anything is
   * claimed: null when the stage runs as usual (the rule does not hold, the
   * card's holding was not read, or a fan-out card has a track live or resulted
   * in this visit). When it holds, the card moves on to the next stage (a branch
   * stage's default track) through that stage's entry admission, in one write:
   * an `advanced` transition and a `card-advanced` event; or, refused, the card
   * `complete` with a `card-waiting` event for promote to move it later; or the
   * visit-cap stall. Returns the entries to report; an empty list when the card
   * changed before the write, which then writes nothing.
   */
  private async bypass(candidate: Candidate, live: readonly { cardId: string; track: string }[], reports: readonly Report[]): Promise<TickEntry[] | null> {
    const { card, stage, visit } = candidate;
    const rule = stage.skipIf;
    if (rule === null) return null;
    if (candidate.mode === "fan_out") {
      if (live.some((l) => l.cardId === card.cardId && trackBelongsTo(l.track, stage.name))) return null;
      if (latestTrackResults(reports, stage.name, visit).length > 0) return null;
    }
    const facts = await this.facts();
    const holding = facts.holdings.get(card.cardId);
    if (holding === undefined || !skipRuleHolds(rule, holding)) return null;
    const current = facts.cards.find((c) => c.cardId === card.cardId) ?? card;
    // Validation refuses skip_if on the last stage.
    const next = this.preset.stages[stage.index + 1];
    // Validation holds a rule's track to a track of a branch next stage.
    const toTrack = next.work.kind === "tracks" && next.work.mode === "branch" ? (rule.track ?? next.work.defaultTrack) : null;
    const to = addressOf(next.name, toTrack);
    const fromTrack = candidate.mode === "branch" ? candidate.track!.name : null;
    const from = addressOf(stage.name, fromTrack);
    const text = formatSkipRule(rule);
    const skipIf = skipRulePayload(rule);
    const ref = { cardId: card.cardId, number: card.number, stage: stage.name };
    const admission = admit({ card: current, destination: next, point: "enter", capsules: 0, provider: providerAt(next, toTrack) }, facts);
    return this.board.write((tx): TickEntry[] => {
      if (!this.stillCandidate(tx, candidate) || tx.listNeedsHuman({ cardId: card.cardId }).length > 0) return [];
      if (this.staleWork(tx, tx.getCard(card.cardId)!)) return [];
      if (!admission.admitted) {
        const reason = formatWait(admission.wait);
        tx.setCardStatus(card.cardId, "complete");
        tx.appendEvent({
          cardId: card.cardId,
          kind: "card-waiting",
          payload: { from, to, rule: admission.wait.rule, reason, skipRule: text, skipIf },
          needsHuman: false,
        });
        return [{ kind: "bypassed", ...ref, to, rule: text, moved: false }, waitingEntry(ref, stage.name, admission.wait, to)];
      }
      const visits = countVisits(tx.getCard(card.cardId)!, tx.listTransitions(card.cardId)).byStage[next.name] ?? 0;
      const refusal = visitCapRefusal(next, visits, `skip_if skipped ${stage.name} (${text})`);
      if (refusal !== null) {
        tx.setCardStatus(card.cardId, "stalled");
        tx.recordTransition({
          cardId: card.cardId,
          fromStage: stage.name,
          fromTrack,
          toStage: stage.name,
          toTrack: fromTrack,
          outcome: "stalled",
          resultSummary: truncate(refusal),
          actor: this.daemonId,
        });
        tx.appendEvent({
          cardId: card.cardId,
          kind: "card-stalled",
          payload: { reason: refusal, cap: { stage: next.name, visits, maxVisits: next.maxVisits!, to } },
          needsHuman: true,
          reason: refusal,
        });
        return [{ kind: "stalled", ...ref, reason: refusal }];
      }
      tx.moveCard(card.cardId, { stage: next.name, position: positionFor(tx, next.name, next.newCardPosition) });
      tx.recordTransition({
        cardId: card.cardId,
        fromStage: stage.name,
        fromTrack,
        toStage: next.name,
        toTrack,
        outcome: "advanced",
        resultSummary: truncate(`skipped by skip_if: ${text}`),
        actor: this.daemonId,
      });
      tx.appendEvent({ cardId: card.cardId, kind: "card-advanced", payload: { from, to, skipRule: text, skipIf }, needsHuman: false });
      return [{ kind: "bypassed", ...ref, to, rule: text, moved: true }];
    });
  }

  /** Whether the card is still where `candidate` found it: same stage and visit, idle, and its key not yet resulted. */
  private stillCandidate(tx: ContentTx, candidate: Candidate): boolean {
    const { card, stage } = candidate;
    const now = tx.getCard(card.cardId);
    if (now === null || now.status !== "idle" || now.stage !== stage.name || now.archivedAt !== null) return false;
    const counts = countVisits(now, tx.listTransitions(card.cardId));
    if (counts.current.visit !== candidate.visit) return false;
    if (candidate.mode === "branch") return trackName(currentTrack(stage, counts)) === candidate.track!.name;
    if (candidate.mode === "fan_out") {
      const results = latestTrackResults(tx.listReports(card.cardId, { stage: stage.name }), stage.name, candidate.visit);
      return !results.some((r) => r.track === candidate.track!.name);
    }
    return true;
  }

  /**
   * `touch_lock.stack`: a card starting a run in the lock, at or before the last
   * merging stage, while an overlapping card is in the merge queue is made to
   * depend on it. The card as it then is.
   */
  private async stackOnQueued(run: RunToken, preset: Preset, stage: Stage, card: Card): Promise<Card> {
    const merging = preset.stages.filter((s) => s.mergeDependencies).at(-1);
    if (preset.touchLock?.stack !== true || merging === undefined || stage.index > merging.index || !inTouchSpan(preset, stage.name)) return card;
    const needsHuman = new Set((await this.board.needsHuman()).map((i) => i.cardId));
    const queue = mergeQueueOf(preset.stages.find((s) => s.name === preset.touchLock!.until)!)!;
    const ahead: Card[] = [];
    for (const other of queuedOverlaps(card, await this.board.listCards(), preset)) {
      if (needsHuman.has(other.cardId)) continue;
      // The card may be what makes a failing trunk pass, so it does not wait for one held on it.
      if (standingHold(await this.board.listEvents({ cardId: other.cardId, kinds: HOLD_KINDS }), queueCheckKey(queue)) === null) ahead.push(other);
    }
    if (ahead.length === 0) return card;
    await this.board.writeFenced(run, (tx) => {
      for (const other of ahead) {
        tx.addDependency(card.cardId, other.cardId);
        tx.appendEvent({
          cardId: card.cardId,
          kind: TOUCH_STACKED_EVENT,
          payload: { cardId: other.cardId, number: other.number, stage: stage.name, actor: this.daemonId },
          needsHuman: false,
        });
      }
    });
    return { ...card, dependsOn: [...card.dependsOn, ...ahead.map((c) => c.cardId)] };
  }

  /** Where `roster`'s task report is; a store once found is kept for the engine's life. */
  private async locate(roster: RunnableRoster, projectDir: string | null): Promise<ReportLocation> {
    const key = rosterLocationKey(roster.dir, roster.file);
    const known = key === null ? undefined : this.locations.get(key);
    if (known !== undefined) return known;
    const location = await this.reports.locate(roster, projectDir);
    if (key !== null && "stateDir" in location) this.locations.set(key, location);
    return location;
  }

  /**
   * Claims `candidate`'s key and launches its run. Preflight warnings go to
   * `notes`; the returned entry says what became of the key, or null when the
   * claim found nothing to do.
   */
  private async claimAndLaunch(
    candidate: Candidate,
    request: AdmissionRequest,
    capsuleProblem: string | null,
    probed: PreflightCache,
    notes: TickEntry[],
    launchMemory: LaunchMemory | null = null,
  ): Promise<TickEntry | null> {
    const { stage, executor, address } = candidate;
    let { card } = candidate;
    // The stage the run is dispatched at is this preset's; a later usePreset does not change it.
    const preset = this.preset;
    const ref = { cardId: card.cardId, number: card.number, stage: stage.name };
    const stallTrack = candidate.mode === "branch" ? candidate.track!.name : null;
    const deadlineSecs = executor.timeoutSecs ?? DEFAULT_TIMEOUT_SECS;
    const ttlMs = deadlineSecs * 1000 + this.leaseGraceMs;

    // A card whose branch could not be pushed starts no stage until a push succeeds.
    const pushFailure = this.presetPushes() ? standingPushFailure(await this.board.listEvents({ cardId: card.cardId })) : null;
    if (pushFailure !== null && this.pushesAt(pushFailedAddress(pushFailure))) {
      this.pushPending.add(card.cardId);
      if (this.pushTried.has(card.cardId)) return null;
      return { kind: "push-waiting", ...ref, address, reason: pushFailedReason(pushFailure) ?? "the card's branch could not be pushed" };
    }

    const claim = await this.board.claim({
      cardId: card.cardId,
      track: address,
      daemonId: this.daemonId,
      ttlMs,
      capsules: request.capsules,
      stageConcurrency: stage.concurrency,
      projectMaxCapsules: preset.maxConcurrentCapsules,
      ...(this.machine === null ? {} : { machine: this.machine }),
      demand:
        request.demand == null
          ? null
          : { memoryBytes: request.demand.memoryBytes, cores: request.demand.cores, measured: request.demand.source === "measured" },
      hostLimits: preset.capacity,
    });
    if (!claim.claimed) {
      if (
        claim.reason === "stage-concurrency" ||
        claim.reason === "project-capacity" ||
        claim.reason === "machine-capacity" ||
        claim.reason === "memory" ||
        claim.reason === "cpu"
      ) {
        // Another daemon filled a ceiling since the facts were read: explain it from what is there now.
        const wait = checkRule("capacity", request, await this.facts()) ?? claimRefusalWait(claim.reason);
        return waitingEntry(ref, address, wait, null);
      }
      return null;
    }
    const run = claim.run;

    // The card may have moved, changed status or track, been archived, or had this track resulted since it was selected.
    let still: boolean;
    try {
      still = await this.board.writeFenced(run, (tx) => this.stillCandidate(tx, candidate) && !this.staleWork(tx, tx.getCard(card.cardId)!));
    } catch (err) {
      if (err instanceof BoardStaleFenceError) return { kind: "fenced-out", ...ref, address, runId: null, reason: err.reason };
      throw err;
    }
    if (!still) {
      await this.board.release(run);
      return null;
    }
    this.capGate?.claimed(card.cardId);
    if (capsuleProblem !== null) return this.stallClaimed(run, ref, stallTrack, capsuleProblem);

    if (stage.preflight.length > 0) {
      const roster = executor.type === "roster" ? executor.roster : null;
      const checked = await runPreflight({ probes: stage.preflight, roster, probe: this.preflight, sleep: this.sleep, cache: probed });
      if (!checked.ok) return this.stallClaimed(run, ref, stallTrack, preflightStallReason(checked));
      if (checked.unchecked.length > 0 && !this.preflightWarned.has(stage.name)) {
        this.preflightWarned.add(stage.name);
        for (const u of checked.unchecked) notes.push({ kind: "warning", stage: stage.name, message: `preflight ${u.probe} not checked: ${u.why}` });
      }
    }

    try {
      card = await this.stackOnQueued(run, preset, stage, card);
    } catch (err) {
      if (err instanceof BoardStaleFenceError) return { kind: "fenced-out", ...ref, address, runId: null, reason: err.reason };
      throw err;
    }
    candidate = { ...candidate, card };

    let handle: WorkspaceHandle | null = null;
    let workspaceProvider: WorkspaceProvider | null = null;
    let restored: { url: string; ref: string; commit: string } | null = null;
    let startedOver: ProvisionResult["startedOver"] | null = null;
    let unshelved: ProvisionResult["unshelved"] | null = null;
    // Whether this provision made a new clone from start_point, which a rebase_on_start stage need not move.
    let freshFromStartPoint = false;
    try {
      const provider = await this.providerFor(candidate.provider);
      workspaceProvider = provider;
      if (provider !== null) {
        const now = await this.board.listEvents({ cardId: card.cardId });
        // A release that kept the card's branch in the source checkout: the new clone goes on from it.
        const startFrom = keptBranchOf(now);
        // With push: stage, a clone made where none is starts from the card's branch on origin, unless restart threw that away.
        const fromRemote = resumesFromRemote(now);
        const req = { cardId: card.cardId, stage: address };
        // A missing clone is made again at its recorded base, not at start_point, so only an absent one starts at the tip.
        const wasAbsent = stage.rebaseOnStart && (await provider.describe(provider.locate(req))).state === "absent";
        const provisioned = await provider.provision(req, startFrom === null ? { fromRemote } : { startFrom, fromRemote });
        freshFromStartPoint =
          wasAbsent &&
          provisioned.created &&
          provisioned.restored === undefined &&
          provisioned.startedOver === undefined &&
          provisioned.unshelved === undefined &&
          startFrom === null;
        handle = provisioned.handle;
        restored = provisioned.restored ?? null;
        startedOver = provisioned.startedOver ?? null;
        unshelved = provisioned.unshelved ?? null;
        this.holders.noteProvisioned(candidate.provider, card.cardId);
      }
    } catch (err) {
      if (err instanceof WorkspaceError && err.reason === "fetch-failed") return this.fetchWait(run, ref, address, stallTrack, err.message);
      return this.stallClaimed(run, ref, stallTrack, `the workspace could not be provisioned: ${message(err)}`);
    }

    if (handle !== null && restored !== null) {
      const at = handle.path;
      const from = restored;
      try {
        await this.board.writeFenced(run, (tx) => {
          tx.appendEvent({
            cardId: card.cardId,
            kind: RESTORED_EVENT,
            payload: { stage: address, path: at, url: from.url, ref: from.ref, commit: from.commit, actor: this.daemonId },
            needsHuman: false,
          });
        });
      } catch (err) {
        if (err instanceof BoardStaleFenceError) return { kind: "fenced-out", ...ref, address, runId: null, reason: err.reason };
        throw err;
      }
    }

    if (handle !== null && workspaceProvider !== null && unshelved !== null) {
      const at = handle.path;
      const shelf = unshelved;
      const kind = workspaceProvider.kind;
      try {
        await this.board.writeFenced(run, (tx) => {
          tx.appendEvent({
            cardId: card.cardId,
            kind: "workspace-unshelved",
            payload: workspaceUnshelvedPayload({ stage: address, path: at, kind, shelf, actor: this.daemonId, source: "dispatch" }),
            needsHuman: false,
          });
        });
      } catch (err) {
        if (err instanceof BoardStaleFenceError) return { kind: "fenced-out", ...ref, address, runId: null, reason: err.reason };
        throw err;
      }
    }

    // After a parent reset, the first run in each of the card's clones takes the updated start point, on any stage.
    const owes = preset.parentReset !== null && handle !== null && owesStartPoint(await this.board.listEvents({ cardId: card.cardId }), handle.path);
    let tookStartPoint = freshFromStartPoint;
    // Set when this run has a conflicted merge to finish: the start point then stays due until a run finds it taken.
    let leftMerge: Flight["leftMerge"] = null;
    const gate = shippingGate(preset);
    const clone = gate !== null && workspaceProvider instanceof GitCloneProvider ? workspaceProvider : null;
    const events = clone === null ? [] : await this.board.listEvents({ cardId: card.cardId });
    // A queue merges the card's branch as it is, and a run sent back to resolve a conflict with its target merges that itself.
    const resolving = owes || stage.rebaseOnStart || stage.mergeDependencies ? lastQueueEvent(await this.board.listEvents({ cardId: card.cardId }))?.conflict === true : false;
    // From the gate on no more dependency work is taken in.
    const takeDeps = clone !== null && stage.index < gate!.index && card.dependsOn.length > 0 && (stage.mergeDependencies === true || owes);
    // A capsule cannot run `git merge`, so on a merging stage the board starts that merge for a model.
    const takeTarget = clone !== null && resolving && stage.mergeDependencies === true && executor.type === "roster";
    // A rebase would replay a dependency's commits as the card's own, so a card that ever took some merges instead.
    const mergeStart = (stage.rebaseOnStart || owes) && events.some((e) => e.kind === DEPENDENCY_MERGED_EVENT);
    // A rebuild resets the clone here, under the claim, before anything is merged or run in it.
    if (
      handle !== null &&
      clone !== null &&
      owesDiscard(events, handle.path) &&
      providerKey(candidate.provider) === providerKey(preset.stages.find((s) => s.mergeDependencies)!.effectiveWorkspaceProvider)
    ) {
      const failed = await this.discardForRebuild(run, ref, stallTrack, candidate, clone, handle);
      if (failed !== null) return failed;
    }

    if (handle !== null && clone !== null && executor.type !== "merge_queue" && (takeDeps || mergeStart || takeTarget)) {
      const onConflict = executor.type === "script" ? "stall" : "note";
      const merged = await this.mergeOnStart(run, ref, stallTrack, candidate, clone, handle, onConflict, takeDeps);
      if (typeof merged !== "string" && "kind" in merged) return merged;
      tookStartPoint = merged === "took";
      if (merged !== "took") leftMerge = { ...merged, provider: clone, handle };
    } else if (handle !== null && workspaceProvider !== null && (stage.rebaseOnStart || owes) && !freshFromStartPoint && executor.type !== "merge_queue" && !resolving) {
      // A script reads no note, so it stalls as `rebase_on_start` does.
      const onConflict = stage.rebaseOnStart || executor.type === "script" ? "stall" : "note";
      const rebased = await this.rebaseOnStart(run, ref, stallTrack, candidate, workspaceProvider, handle, notes, onConflict);
      if (typeof rebased !== "string") return rebased;
      tookStartPoint = rebased === "took";
    }

    if (handle !== null && clone !== null && stage.index >= gate!.index) {
      const ahead = stacksDependencies(stage) ? this.queueAt(stage.name).at(-1)?.queue!.prepared : undefined;
      const refused = await this.shipCheck(run, ref, stallTrack, candidate, clone, handle, ahead);
      if (refused !== null) return refused;
    }

    if (handle !== null && workspaceProvider !== null && preset.boardFiles.length > 0) {
      const refreshed = await this.refreshBoardFiles(run, ref, stallTrack, candidate, preset, workspaceProvider, handle, notes);
      if (refreshed !== null) return refreshed;
    }

    if (handle !== null && workspaceProvider !== null) {
      const entered = await this.recordStageEntry(run, ref, stallTrack, candidate, workspaceProvider, handle, startedOver);
      if (entered !== null) return entered;
    }

    if (preset.parentReset !== null && (card.dependsOn.length > 0 || owes)) {
      const refused = await this.pinParents(run, ref, candidate, handle !== null && owes && tookStartPoint ? handle.path : null);
      if (refused !== false) return refused;
    }

    if (executor.type === "script") {
      return this.launchScript({ candidate, preset, run, executor, handle, deadlineSecs, ttlMs });
    }
    if (executor.type === "merge_queue") {
      if (handle === null || workspaceProvider === null) {
        return this.stallClaimed(run, ref, stallTrack, "a merge_queue stage needs a git-clone workspace");
      }
      return this.launchQueued({ candidate, preset, run, executor, provider: workspaceProvider, handle, deadlineSecs, ttlMs });
    }

    if (leftMerge !== null) {
      const failed = await this.leaveMerge(run, ref, stallTrack, candidate, leftMerge.provider, leftMerge.handle, notes, leftMerge);
      if (failed !== null) return failed;
    }

    let briefing: string;
    try {
      briefing = composeBriefing(await this.briefingInput(candidate, executor, handle));
    } catch (err) {
      if (err instanceof BriefingError) return this.stallClaimed(run, ref, stallTrack, err.message);
      throw err;
    }

    const roster = executor.roster;
    const workdir = handle?.path ?? null;
    const contextId = transitContextId(this.boardId, card.cardId, address);
    // The team's members and what each runs with, in roster order; read once, for both start events.
    let members: MemberSettings[];
    try {
      members = readRoster(roster.file).members.map((m) => memberSettings(m));
    } catch (err) {
      if (err instanceof RosterReadError) return this.stallClaimed(run, ref, stallTrack, err.message);
      throw err;
    }

    // A memory limit the board learned for the lead reaches mur through a launch copy of the
    // roster (launchRoster.ts); admission, readiness, the profile key and the learned limits
    // keep the original. The report is located through the roster that is launched.
    const memory = launchMemory;
    let launchRoster: RunnableRoster = roster;
    let launchCopy: string | null = null;
    if (memory !== null && memory.declaredBytes !== null && memory.bytes !== memory.declaredBytes) {
      const prepared = prepareLaunchRoster(roster.file, { leadMemoryBytes: memory.bytes });
      if (!prepared.ok) {
        return this.stallClaimed(run, ref, stallTrack, `the launch copy of the roster with the learned memory limit could not be prepared: ${prepared.reason}`);
      }
      launchRoster = { kind: "roster", dir: prepared.rosterDir, file: prepared.rosterFile };
      launchCopy = prepared.dir;
    }
    const memoryLimit = memory === null ? {} : { memoryLimit: { bytes: memory.bytes, source: memory.source } };
    const location = await this.locate(launchRoster, workdir);

    const briefingFile = briefingFilePath(card.cardId, address, run.fence);
    try {
      writeBriefingFile(briefingFile, briefing);
    } catch (err) {
      removeFile(briefingFile);
      return this.stallClaimed(run, ref, stallTrack, `the briefing file ${briefingFile} could not be written: ${message(err)}`);
    }

    // The starting mark, under the run's fence: nothing is spawned unless it is written.
    const what = { roster: roster.dir, members: request.capsules, memberSettings: members, ...(launchCopy === null ? {} : { launchCopy }) };
    try {
      await this.board.writeFenced(run, (tx) => {
        tx.appendEvent({
          cardId: card.cardId,
          kind: "capsule-starting",
          payload: { track: address, fence: run.fence, visit: candidate.visit, ...what, ...memoryLimit },
        });
      });
    } catch (err) {
      if (err instanceof BoardStaleFenceError) {
        removeFile(briefingFile);
        return { kind: "fenced-out", ...ref, address, runId: null, reason: err.reason };
      }
      throw err;
    }

    let launched: LaunchedRun;
    try {
      launched = await this.launcher.launchFormation({ rosterDir: launchRoster.dir, workdir, contextId, deadlineSecs, briefingFile });
    } catch (err) {
      removeFile(briefingFile);
      return this.stallClaimed(run, ref, stallTrack, `the run did not start: ${launchFailure(err)}`);
    }

    // Re-anchor the lease's expiry to the launch, then put the run's id on it.
    const runId = launched.runId;
    const id = runIdText(runId)!;
    const held = await this.board.heartbeat(run, ttlMs);
    const recorded = held.held ? await this.board.recordRun(run, runId) : { recorded: false };
    if (!recorded.recorded) {
      await launched.stop();
      removeFile(briefingFile);
      return { kind: "fenced-out", ...ref, address, runId: id, reason: "lease-lost" };
    }

    const flight: Flight = {
      key: flightKey(card.cardId, address, run.fence),
      run,
      cardId: card.cardId,
      number: card.number,
      stage,
      track: candidate.track,
      preset,
      visit: candidate.visit,
      mode: candidate.mode,
      launched,
      briefingFile,
      leftMerge,
      contextId,
      deadlineSecs,
      location,
      workspace: handle?.path ?? null,
      scriptOutput: null,
      scriptDeliverables: null,
      end: null,
      capsuleKey: capsuleKeyOf(roster),
      launchMemory: memory,
      memberCount: members.length,
      startedAt: this.clock(),
      profiled: false,
      published: null,
      queue: null,
    };
    this.keep(flight);
    // Measured from the runtime's own process tree; mur reports no cgroup path.
    const pid = launched.pid ?? null;
    if (this.sampler !== null && pid !== null && pid > 0) this.sampler.start(flight.key, [pid], flight.startedAt);

    const readiness = launched.readiness;
    const marks =
      readiness === null
        ? {}
        : { startedAt: readiness.startedAt, readyAt: readiness.readyAt, launchMs: readiness.readyAt - readiness.startedAt };
    try {
      await this.board.writeFenced(run, (tx) => {
        tx.appendEvent({
          cardId: card.cardId,
          kind: "formation-start",
          payload: {
            track: address,
            fence: run.fence,
            formationId: runId.formationId,
            roster: roster.dir,
            members: request.capsules,
            memberSettings: members,
            workspace: handle?.path ?? null,
            contextId,
            ...(launchCopy === null ? {} : { launchCopy }),
            ...memoryLimit,
            ...marks,
            sessions: launched.sessions.map((s) => ({ ...s })),
          },
        });
        tx.appendEvent({
          cardId: card.cardId,
          kind: "card-claimed",
          payload: {
            track: address,
            fence: run.fence,
            visit: candidate.visit,
            daemonId: this.daemonId,
            ...runColumns(runId),
            taskId: launched.taskId,
            contextId,
            deadlineSecs,
            deadlineEnforcedBy: launched.deadlineEnforcedBy,
            workspace: handle?.path ?? null,
            report: {
              sessionId: launched.reportSessionId,
              stateDir: "stateDir" in location ? location.stateDir : null,
              problem: "problem" in location ? location.problem : null,
            },
          },
          needsHuman: false,
        });
      });
    } catch (err) {
      if (err instanceof BoardStaleFenceError) {
        this.flights.delete(flight.key);
        this.sampler?.finish(flight.key);
        await launched.stop();
        removeFile(briefingFile);
        return { kind: "fenced-out", ...ref, address, runId: id, reason: err.reason };
      }
      throw err;
    }

    return {
      kind: "dispatched",
      ...ref,
      address,
      visit: candidate.visit,
      runId: id,
      startedAt: readiness?.startedAt ?? null,
      launchMs: readiness === null ? null : readiness.readyAt - readiness.startedAt,
      fence: run.fence,
      contextId,
      deadlineSecs,
      deadlineEnforcedBy: launched.deadlineEnforcedBy,
      workspace: handle?.path ?? null,
      output: null,
    };
  }

  private keep(flight: Flight): void {
    this.flights.set(flight.key, flight);
    void flight.launched.ended.then((end) => {
      flight.end = end;
    });
  }

  /**
   * A script's run, on a stage or a track, from a claimed and provisioned key:
   * `apply` as `/bin/sh -c` in the workspace (or the project), its output
   * appended to `scriptOutputPath`, with an empty `scriptDeliverablesPath` file
   * named in $TRANSIT_DELIVERABLES. No briefing and no report store: the exit
   * status decides.
   */
  private async launchScript(input: {
    candidate: Candidate;
    preset: Preset;
    run: RunToken;
    executor: ScriptExecutor;
    handle: WorkspaceHandle | null;
    deadlineSecs: number;
    ttlMs: number;
    /** Variables a merge queue's run is given on top of a script's. */
    env?: NodeJS.ProcessEnv;
    queue?: QueueSlot;
  }): Promise<TickEntry> {
    const { candidate, preset, run, executor, handle, deadlineSecs, ttlMs } = input;
    const { card, stage, address } = candidate;
    const ref = { cardId: card.cardId, number: card.number, stage: stage.name };
    const workspace = handle?.path ?? null;
    const cwd = workspace ?? this.projectDir;
    const output = scriptOutputPath(this.projectDir, card.cardId, address, run.fence);
    const deliverables = scriptDeliverablesPath(this.projectDir, card.cardId, address, run.fence);

    let launched: LaunchedScript;
    try {
      createScriptDeliverablesFile(deliverables);
      const env = scriptEnv(
        card,
        await this.board.getFields(card.cardId),
        workspace,
        process.env,
        deliverables,
        candidate.track?.name ?? null,
        this.commitIdentity,
      );
      launched = await this.scripts.launch({ script: executor.apply, cwd, env: { ...env, ...input.env }, deadlineSecs, outputFile: output });
    } catch (err) {
      const stallTrack = candidate.mode === "branch" ? candidate.track!.name : null;
      return this.stallClaimed(run, ref, stallTrack, `the apply script did not start: ${message(err)}`);
    }

    const scriptId = launched.runId.scriptId;
    const held = await this.board.heartbeat(run, ttlMs);
    const recorded = held.held ? await this.board.recordRun(run, { scriptId }) : { recorded: false };
    if (!recorded.recorded) {
      await launched.stop();
      return { kind: "fenced-out", ...ref, address, runId: scriptId, reason: "lease-lost" };
    }

    const flight: Flight = {
      key: flightKey(card.cardId, address, run.fence),
      run,
      cardId: card.cardId,
      number: card.number,
      stage,
      track: candidate.track,
      preset,
      visit: candidate.visit,
      mode: candidate.mode,
      launched,
      briefingFile: null,
      leftMerge: null,
      contextId: null,
      deadlineSecs,
      location: null,
      workspace,
      scriptOutput: output,
      scriptDeliverables: deliverables,
      end: null,
      capsuleKey: null,
      launchMemory: null,
      memberCount: null,
      startedAt: this.clock(),
      profiled: false,
      published: null,
      queue: input.queue ?? null,
    };
    this.keep(flight);

    try {
      await this.board.writeFenced(run, (tx) => {
        tx.appendEvent({
          cardId: card.cardId,
          kind: "script-started",
          payload: { track: address, fence: run.fence, scriptId, pid: launched.pid, output, deliverables, cwd },
        });
        tx.appendEvent({
          cardId: card.cardId,
          kind: "card-claimed",
          payload: {
            track: address,
            fence: run.fence,
            visit: candidate.visit,
            daemonId: this.daemonId,
            scriptId,
            taskId: null,
            deadlineSecs,
            deadlineEnforcedBy: "transit",
            workspace,
            output,
          },
          needsHuman: false,
        });
      });
    } catch (err) {
      if (err instanceof BoardStaleFenceError) {
        this.flights.delete(flight.key);
        await launched.stop();
        return { kind: "fenced-out", ...ref, address, runId: scriptId, reason: err.reason };
      }
      throw err;
    }

    return {
      kind: "dispatched",
      ...ref,
      address,
      visit: candidate.visit,
      runId: scriptId,
      startedAt: null,
      launchMs: null,
      fence: run.fence,
      contextId: null,
      deadlineSecs,
      deadlineEnforcedBy: "transit",
      workspace,
      output,
    };
  }

  private providerFor(spec: PresetWorkspaceProvider): Promise<WorkspaceProvider | null> {
    // A changed commit identity gets a provider of its own, so the clone config and the rewrite follow it.
    const key = JSON.stringify([spec.type, spec.config, commitIdentityKey(this.commitIdentity)]);
    let provider = this.providers.get(key);
    if (provider === undefined) {
      provider = this.workspace({ type: spec.type, config: spec.config }, { projectDir: this.projectDir, commitIdentity: this.commitIdentity });
      // A provider that could not be made is asked again next time, not cached as a failure.
      provider.catch(() => this.providers.delete(key));
      this.providers.set(key, provider);
    }
    return provider;
  }

  private async builtOnCommits(cardId: string): Promise<HeldCommit[]> {
    const events = await this.board.listEvents({ cardId });
    const dropped = rebuiltCommits(events);
    return heldCommits(events).filter((h) => !dropped.has(h.commit));
  }

  private async briefingInput(candidate: Candidate, executor: RosterExecutor, handle: WorkspaceHandle | null) {
    const { card, stage } = candidate;
    const dependencies: BriefingDependency[] = [];
    for (const depId of await this.board.listDependencies(card.cardId)) {
      const dep = await this.board.findCard({ cardId: depId });
      if (dep !== null) dependencies.push({ number: dep.number, title: dep.title, stage: dep.stage, status: dep.status });
    }
    return {
      template: executor.template.text,
      stage: stage.name,
      card: { number: card.number, title: card.title, epic: card.epic },
      fields: await this.board.getFields(card.cardId),
      dependencies,
      deliverables: await this.board.listDeliverables(card.cardId),
      notes: await this.board.listStageNotes(card.cardId, { stage: stage.name }),
      logNotes: briefingLogNotes(await this.board.listEvents({ cardId: card.cardId, kinds: ["log-entry"] })),
      stageIntent: executor.stageIntent,
      workspace: handle?.path ?? null,
      baseText: baseText(await this.builtOnCommits(card.cardId)),
      deliverableKinds: this.preset.deliverableKinds.map((k) => k.name),
      commitIdentityText: renderCommitIdentity(this.commitIdentity, candidate.provider.type === "git-clone" && this.commitIdentity !== null),
    };
  }
}

/** Builds the engine for one board and preset. Reads the board's id once. */
export async function createTickEngine(opts: TickEngineOptions): Promise<TickEngine> {
  const daemonId = opts.daemonId ?? daemonIdFor(opts.projectDir);
  const { boardId } = await opts.board.info();
  return new Engine(opts, boardId, daemonId);
}
