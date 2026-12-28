// The normalised shape of a loaded Transit preset.
// Every path in it is absolute, every default is filled in, and every exit address is
// resolved, so nothing downstream reads the YAML again.
//
// FieldType and ReportOutcome come from the board module type-only, so loading a preset
// never loads the board's SQLite binding.

import type { FieldType, ReportOutcome } from "../board/index.js";
import type { CommitIdentityConfig } from "../commitIdentity.js";
import type { HostLimits } from "../resources/fit.js";

export type { FieldType, ReportOutcome, HostLimits };

export const FIELD_TYPES: readonly FieldType[] = ["text", "url", "file", "number", "date", "select"];
export const REPORT_OUTCOMES: readonly ReportOutcome[] = ["success", "rejected", "blocked", "failed"];

/**
 * The exit code by which a script stage's `apply` refuses the card. On a script
 * stage whose `on_outcome.rejected` is a `return_to`, this exit (not stopped by
 * transit) sends the card back; anywhere else it is an ordinary failure.
 */
export const SCRIPT_REFUSAL_EXIT = 99;

/** `dolt-branch` is not here: it has no supplier in Transit 4a. */
export type WorkspaceProviderType = "git-worktree" | "git-clone" | "tmpdir" | "object-prefix" | "none";
export const WORKSPACE_PROVIDER_TYPES: readonly WorkspaceProviderType[] = ["git-worktree", "git-clone", "tmpdir", "object-prefix", "none"];

export type AdvanceOn = "executor_success" | "external_confirmation" | "manual";
export const ADVANCE_ON: readonly AdvanceOn[] = ["executor_success", "external_confirmation", "manual"];

export type TrackMode = "branch" | "fan_out";
export const TRACK_MODES: readonly TrackMode[] = ["branch", "fan_out"];

export type JoinMode = "all" | "any";
export const JOIN_MODES: readonly JoinMode[] = ["all", "any"];

export type PreflightProbe = "network" | "credentials" | "registry";
export const PREFLIGHT_PROBES: readonly PreflightProbe[] = ["network", "credentials", "registry"];

/** The card states a preset's `notify` command can be run for (preset spec "Notify"). */
export type NotifyOn = "needs_human" | "waiting" | "done";
export const NOTIFY_ON: readonly NotifyOn[] = ["needs_human", "waiting", "done"];

/** Fields every card has, which a preset may not declare again. */
export const UNIVERSAL_FIELDS: readonly string[] = [
  "card_id",
  "number",
  "title",
  "status",
  "stage",
  "position",
  "epic",
  "created_at",
  "depends_on",
];

/** Briefing placeholders, besides `deliverables.<kind>` for each declared kind. */
export const TEMPLATE_PLACEHOLDERS: readonly string[] = ["card", "deliverables", "stage_intent", "notes", "workspace", "commit_identity"];

export interface WorkspaceProvider {
  type: WorkspaceProviderType;
  budget: number | null;
  /** Opaque to the loader; the provider reads it. */
  config: Record<string, unknown>;
}

export interface CardFieldDecl {
  name: string;
  type: FieldType;
  /** Set for `select`, null otherwise. */
  options: string[] | null;
  label: string | null;
}

export interface DeliverableKindDecl {
  name: string;
  label: string | null;
}

/** One `uncommitted_deliverables` entry: a declared kind nothing commits on purpose, and why. */
export interface UncommittedDeliverable {
  kind: string;
  /** One line, trimmed, at most 200 characters. */
  reason: string;
}

/** `post_conditions[].unless`: what makes the files at `needsFiles` stand in for the condition's own kind. */
export interface PostConditionUnless {
  /** The kind whose last deliverable of the run is searched for `line`. */
  deliverableKind: string;
  /** What a line of it starts with, ignoring case; white space in it matches any number of spaces. */
  line: string;
  /** A path in the card's workspace, `*` in its last part only. One file with content must match. */
  needsFiles: string;
}

export interface PostCondition {
  deliverableKind: string;
  nonEmpty: boolean;
  sections: string[];
  /** Set only when the preset writes it. */
  unless?: PostConditionUnless;
}

/** One place on the board an exit can send a card to. */
export interface ResolvedAddress {
  stage: string;
  /** 0-based. */
  stageIndex: number;
  track: string | null;
  /** `addressOf(stage, track)`: `Stage` or `Stage.track`, the board's lease key form. */
  address: string;
}

/** One address a `to_chosen` exit allows, as the preset writes it and as it resolves. */
export interface ChosenAddress {
  /** The entry exactly as `allowed` writes it: a `Track:` line must name it in this form. */
  written: string;
  to: ResolvedAddress;
  direction: "back" | "self" | "forward";
}

export type Exit =
  /**
   * `to:` or `return_to:`. `keepTrack` is `return_to: <branch stage>, keep_track: true`:
   * `to.track` is then null, and the track is the one the card last ran in that stage.
   */
  | {
      kind: "route";
      to: ResolvedAddress;
      direction: "back" | "self" | "forward";
      written: "to" | "return_to";
      keepTrack: boolean;
      /** `max_rounds`: the most times this exit may send the card on one trip; null = no cap. Never on a forward route. */
      maxRounds: number | null;
      /** Where the entry is written: the stage's name, or `Stage.track` for a branch track's own entry. With the outcome, the exit's identity. */
      owner: string;
    }
  /** `to_chosen: { by, allowed }`: the run's one deliverable of kind `by` names one of `allowed` on a `Track:` line. */
  | { kind: "chosen"; by: string; allowed: ChosenAddress[] }
  | { kind: "stall" };

export type OnOutcome = Partial<Record<ReportOutcome, Exit>>;

export interface BriefingTemplate {
  /** Absolute. */
  path: string;
  text: string;
  /** Each placeholder name used, once, in order of first use. */
  placeholders: string[];
}

/**
 * every model stage binds a mur roster folder. `kind` is kept so a reader can tell a
 * roster reference from other things it is handed; it has one value.
 */
export type RosterRef = { kind: "roster"; dir: string; file: string };

export interface RosterExecutor {
  type: "roster";
  roster: RosterRef;
  template: BriefingTemplate;
  stageIntent: string | null;
  /** Opaque: not checked against the roster's members. */
  config: Record<string, unknown>;
  timeoutSecs: number | null;
}

/** The values a roster member's `thinking` and a manifest's `inference.thinking` take. */
export type ThinkingSetting = "enabled" | "disabled";

export const THINKING_SETTINGS: readonly ThinkingSetting[] = ["enabled", "disabled"];

/** The longest effort word a roster member or manifest may write, after trimming. */
export const EFFORT_MAX = 64;

const EFFORT_WORD = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/**
 * Whether `value` can be an effort word: letters, digits, `-` and `_`, starting with a
 * letter or digit, at most `EFFORT_MAX` characters. Whether the driver takes it for the
 * model is for `mur` to say when the run starts.
 */
export function isEffortWord(value: string): boolean {
  return value.length <= EFFORT_MAX && EFFORT_WORD.test(value);
}

/** The longest model id a roster member or manifest may write, after trimming. */
export const MODEL_ID_MAX = 200;

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+\[\]-]*$/;

/**
 * Whether `value` can be a model id: letters, digits and `. _ - : / @ + [ ]`, starting with
 * a letter or digit, at most `MODEL_ID_MAX` characters. Whether a driver serves it is for
 * the driver to say when the run starts.
 */
export function isModelId(value: string): boolean {
  return value.length <= MODEL_ID_MAX && MODEL_ID.test(value);
}

export interface ScriptExecutor {
  type: "script";
  apply: string;
  reverse: string;
  timeoutSecs: number | null;
}

/**
 * A merge queue: each card here is tested on `target` plus the cards ahead of it, and `target` on
 * origin is moved to exactly what was tested, in queue order (run/mergeQueue.ts). The stage's
 * `concurrency` is how many cards are tested at once.
 */
export interface MergeQueueExecutor {
  type: "merge_queue";
  /** The branch of origin cards land on. */
  target: string;
  /** A shell line run in a checkout of the candidate; exit 0 lets the card land. */
  check: string;
  /** A shell line run in the card's own workspace first; non-zero sends the card back. */
  precheck: string | null;
  timeoutSecs: number | null;
  /**
   * `stack_dependencies`: a card may join the queue behind a card it depends on that is still in
   * it. It is tested on that card's candidate and lands after it.
   */
  stackDependencies?: boolean;
}

export type Executor = RosterExecutor | ScriptExecutor | MergeQueueExecutor;

/** `confirm_check.every` when a stage sets none. */
export const DEFAULT_CONFIRM_CHECK_EVERY_SECS = 300;
/** `confirm_check.timeout_secs` when a stage sets none. */
export const DEFAULT_CONFIRM_CHECK_TIMEOUT_SECS = 60;

/**
 * A shell line the driver runs on the host, every `everySecs`, while a card
 * waits at an `external_confirmation` stage. Exit 0 records the stage's
 * `confirmed_by` event on the card; exit 1 is "not yet"; anything else failed.
 */
export interface ConfirmCheck {
  command: string;
  everySecs: number;
  timeoutSecs: number;
  /** `on_failure`: what the needs item and the raise reason offer when this check raises a person; null when absent or empty. */
  onFailure: Unblock | null;
}

/** A built-in suggestion the needs list offers, by the name a preset's `hide` gives it (preset spec "Unblock commands"). */
export type UnblockSuggestion = "event" | "mv" | "retry" | "park" | "resolve" | "restart";
export const UNBLOCK_SUGGESTIONS: readonly UnblockSuggestion[] = ["event", "mv", "retry", "park", "resolve", "restart"];

/**
 * A stage's `unblock` or a confirm check's `on_failure`: shell lines offered
 * first to the person a card waits on, with `{{ card.number }}` and
 * `{{ card.id }}` still in them, and the built-in suggestions left out.
 */
export interface Unblock {
  /** As written, placeholders unfilled; each one line, not blank. */
  commands: string[];
  /** In written order, each once. */
  hide: UnblockSuggestion[];
}

export interface Track {
  name: string;
  /** `Stage.track`. */
  address: string;
  executor: Executor;
  /** As written on the track. */
  workspaceProvider: WorkspaceProvider | null;
  /** track ?? stage ?? board ?? `{ type: "none" }`. */
  effectiveWorkspaceProvider: WorkspaceProvider;
  /** The stage's entries, overridden by the track's own. */
  onOutcome: OnOutcome;
}

export type StageWork =
  | { kind: "none" }
  | { kind: "single"; executor: Executor }
  | { kind: "tracks"; mode: TrackMode; tracks: Track[]; defaultTrack: string | null };

/** A script stage's `concurrency` when it writes none, or writes `null`. */
export const DEFAULT_SCRIPT_CONCURRENCY = 2;

/**
 * Where a stage's resolved `concurrency` came from: `set` (a number written), `unlimited`
 * (`concurrency: unlimited`, no cap), `default` (`DEFAULT_SCRIPT_CONCURRENCY` on a script stage
 * that wrote none) or `unset` (no cap on a stage that is not a script stage and wrote none).
 */
export type ConcurrencySource = "set" | "unlimited" | "default" | "unset";

/**
 * A stage whose every executor is a script: one script executor, or tracks that are all
 * scripts. False where nothing runs, for a roster, and for mixed tracks.
 */
export function isScriptStage(stage: Pick<Stage, "work">): boolean {
  const { work } = stage;
  if (work.kind === "single") return work.executor.type === "script";
  if (work.kind === "tracks") return work.tracks.length > 0 && work.tracks.every((t) => t.executor.type === "script");
  return false;
}

/** One field condition of a `skip_if`: the card's value of field `name` is one of `values`. */
export interface SkipField {
  name: string;
  /** Trimmed, non-blank; a number written in the preset is held as `String(n)`. */
  values: string[];
}

/**
 * A stage's `skip_if` (preset spec "Skipping a stage"): every condition must
 * hold. `fields` in written order, each "the value is one of these"; `has`,
 * kinds the card holds a deliverable of each of; `lacks`, kinds it holds none of.
 */
export interface SkipRule {
  fields: SkipField[];
  has: string[];
  lacks: string[];
  /**
   * `track`: a track of the next stage that a skipped card enters. Not a
   * condition. Null enters the next stage's `default_track`, or no track.
   */
  track: string | null;
}

export interface Stage {
  name: string;
  /** 0-based. */
  index: number;
  work: StageWork;
  /** As written on the stage. */
  workspaceProvider: WorkspaceProvider | null;
  /** stage ?? board ?? `{ type: "none" }`. */
  effectiveWorkspaceProvider: WorkspaceProvider;
  join: JoinMode | null;
  advanceOn: AdvanceOn;
  confirmedBy: string | null;
  confirmationTimeoutSecs: number | null;
  /** Only on an `external_confirmation` stage; null when it has none. */
  confirmCheck: ConfirmCheck | null;
  /** `unblock`: what the needs list offers first for a card waiting on a person at this stage; null when absent or empty. */
  unblock: Unblock | null;
  /**
   * The stage's cap on cards running at once, resolved at load: the number written; for a
   * script stage (`isScriptStage`) that wrote nothing or `null`, `DEFAULT_SCRIPT_CONCURRENCY`;
   * null = no cap (`concurrency: unlimited`, or a stage that is not a script stage and wrote
   * nothing). `concurrencySource` says which.
   */
  concurrency: number | null;
  /** Where `concurrency` came from: a number written, `unlimited`, the script-stage default, or nothing. */
  concurrencySource: ConcurrencySource;
  /** Two runs of this stage start at least this many seconds apart (`start_spacing_secs`); null learns it, 0 is none. */
  startSpacingSecs: number | null;
  /**
   * What a run of this stage is expected to use at its peak (`expected_memory`, in bytes):
   * the whole run's figure, a team's included, replacing the capsule's caps until
   * PROFILE_MIN_RUNS runs are measured. Null when unset; no effect on a script stage.
   */
  expectedMemoryBytes: number | null;
  stageSlots: number | null;
  epicSlots: number | null;
  /** Most times a card may enter this stage by an automatic move; null = no cap. Operator safety, not loop control: an exit's `max_rounds` caps a judge's loop. */
  maxVisits: number | null;
  depsMustReachTerminal: boolean;
  newCardPosition: "top" | "bottom";
  requires: string[];
  /** Authored `card_fields` that must have a value for a card to enter. */
  requiresFields: string[];
  produces: string[];
  requireReport: boolean;
  /** Only the entries written on the stage. */
  onOutcome: OnOutcome;
  postConditions: PostCondition[];
  preflight: PreflightProbe[];
  confirmationBeforeReverse: boolean;
  reverseUnattended: boolean;
  /**
   * Tear the card's workspace down when it is in this stage. Where nothing runs, under every
   * provider of the preset; on a script stage with a provider of its own, under every provider
   * but the ones the stage works in (`releasedProviders` in src/transit/run/release.ts).
   */
  releaseWorkspace: boolean;
  /** With `release_workspace`: keep a git-clone workspace's branch in its source checkout before tearing it down. */
  keepBranch: "source" | null;
  /** `commit_deliverables`: nexus commits each file a run attached in the card's git-clone workspace after the run. Default false. */
  commitDeliverables: boolean;
  /**
   * `rebase_on_start`: before every run of this stage, the card's git-clone
   * workspace is rebased onto the current tip of its provider's `start_point`
   * (its own commits and uncommitted changes replayed there). Default false.
   */
  rebaseOnStart: boolean;
  /** `merge_dependencies`: before every run, the clone takes each unmerged dependency's pushed branch, then start_point. */
  mergeDependencies?: boolean;
  /**
   * `remove_build_output`: when a run of this stage ends, the cargo target
   * folders it left in its sessions' `tmp/` and `home/` and in its tmpdir
   * workspace are removed, before its result is written
   * (src/transit/run/buildOutput.ts). Default false.
   */
  removeBuildOutput: boolean;
  /**
   * `touches_from`: a deliverable kind this stage produces whose file, after a
   * successful run, replaces the card's touch declaration (src/transit/touches.ts).
   * Null when unset.
   */
  touchesFrom: string | null;
  /**
   * `skip_if`: when the rule holds for a card about to be dispatched here, the
   * stage does not run for it and the card moves on to the next stage as a
   * success would; this stage's `requires` and `requires_fields` are waived for
   * it. Only on a stage that runs something, advances on `executor_success` and
   * is not the last. The rule's `track` names the next stage's track the card
   * enters, else it enters that stage's `default_track`. Null when unset.
   */
  skipIf: SkipRule | null;
  /**
   * `measure_effect`: after a successful run of this stage on a card that
   * states an effect, the tick runs the card's measure (the preset's `effect:`
   * block) and records the result. At most one stage sets it; never a stage
   * that runs nothing or a `fan_out` stage. Default false.
   */
  measureEffect: boolean;
}

/** A stage of a loaded preset, or one of its tracks. */
export interface PresetSpot {
  stage: Stage;
  track: Track | null;
}

/** `effect.timeout_secs` when the block sets none. */
export const DEFAULT_EFFECT_TIMEOUT_SECS = 300;

/** The card fields an `effect:` block adds to `card_fields`, in this order. */
export const EFFECT_FIELD_NAMES = ["effect_claim", "effect_expected", "effect_measure"] as const;

/** The deliverable kind of the effect record nexus writes; a preset with `effect:` may not declare it. */
export const EFFECT_DELIVERABLE_KIND = "effect";

/** One allowed measure: a name a card's `effect_measure` selects, and the shell line run by `/bin/sh -c`. */
export interface EffectMeasure {
  name: string;
  command: string;
}

/**
 * `effect:` (preset spec "Effect"): the measures a card may name, how long one
 * may run, and what the needs item of a missed or unmeasurable effect offers.
 */
export interface EffectConfig {
  /** In written order, each name once. */
  measures: EffectMeasure[];
  /** Default DEFAULT_EFFECT_TIMEOUT_SECS. */
  timeoutSecs: number;
  /** `effect.unblock`; `hide` may name only `resolve`. Null when absent or empty. */
  unblock: Unblock | null;
}

/** `queue_order`: which of the cards waiting to enter their next stage is asked first. */
export type QueueOrder = "furthest" | "longest_chain";

/**
 * `touch_lock:` the span of stages where a card's touch declaration holds a
 * lock: every stage from `from` up to, not including, `until`; to the end with
 * no `until`.
 */
export interface TouchLockConfig {
  from: string;
  until: string | null;
  /** `pass_dependencies`: a card is not held back by paths its own direct dependency holds. */
  passDependencies?: boolean;
  /**
   * `stack`: a card that starts while an overlapping card is in the merge queue at `until` is made
   * to depend on it, so it builds on that card's commits and queues behind it.
   */
  stack?: boolean;
}

/** `parent_reset.max_resets` when absent. */
export const DEFAULT_MAX_RESETS = 3;

/**
 * `parent_reset:` a card whose dependency moves back goes back to the earliest
 * stage that waited for it. More than `maxResets` resets of one card stall it.
 */
export interface ParentResetConfig {
  maxResets: number;
}

export interface NotifyConfig {
  /** A shell line, run on the host by `/bin/sh -c`. */
  command: string;
  /** Each state once; default `["needs_human"]`. */
  on: NotifyOn[];
}

/** `operator:` as written (preset spec "Operator"); read only by `nexus transit operator init`. */
export interface OperatorConfig {
  /** `verbs:` as written: verb names and the groups read/act/author, in order; null when absent (the reference verbs). */
  verbs: string[] | null;
  /** `protect:` as written: stages added to the ones a person gates. */
  protect: string[];
  /** `guidance:` as written: the board's own rules for its operator, which init writes into instructions.md; null when absent. */
  guidance: string | null;
}

export interface Preset {
  /** Absolute path of the preset file. */
  file: string;
  /** The directory relative paths in the preset are resolved against. */
  baseDir: string;
  version: 2;
  name: string;
  description: string | null;
  workspaceProvider: WorkspaceProvider | null;
  /** A count ceiling on top of the host rules; null for `auto` or absent. */
  maxConcurrentCapsules: number | null;
  /** `capacity:`, defaults filled in: what the host rules hold back. */
  capacity: HostLimits;
  /** As declared, then, with an `effect:` block, `EFFECT_FIELD_NAMES` appended. */
  cardFields: CardFieldDecl[];
  deliverableKinds: DeliverableKindDecl[];
  /**
   * `uncommitted_deliverables`, the declared deliverable kinds the preset says
   * nothing commits on purpose, in the order written; always filled, `[]`
   * without the key. Read only by the `commit_deliverables` warning
   * (travel.ts) and `nexus transit doctor`.
   */
  uncommittedDeliverables: UncommittedDeliverable[];
  /** `effect:`; null when the preset has none. */
  effect: EffectConfig | null;
  domainEvents: { needsHuman: string[] };
  /** Null when the preset has no `notify:`. */
  notify: NotifyConfig | null;
  /**
   * `operator:`, the grant `nexus transit operator init` writes into an operator
   * capsule's files; null when the preset has none. No driver reads it.
   */
  operator: OperatorConfig | null;
  /**
   * `on_dropped_dependency: rebuild`: a card holding a dependency's commits that
   * can no longer land is started over from start_point. Absent (`stall`): it
   * stalls for a person at the shipping stage.
   */
  onDroppedDependency?: "rebuild";
  /** `touch_lock:`; null when the preset has none, and then no declaration holds anything back. */
  touchLock: TouchLockConfig | null;
  /** `queue_order`; `furthest` when absent. */
  queueOrder: QueueOrder;
  /** `parent_reset:`; null when the preset has none, and then a dependency moving back changes nothing downstream. */
  parentReset: ParentResetConfig | null;
  /** `min_nexus_version`, a MAJOR.MINOR.PATCH; null when the preset has none. Only the drivers compare it. */
  minNexusVersion: string | null;
  /** `mur_version`, a MAJOR.MINOR.PATCH; null when the preset has none. Used by host setup, never by a driver. */
  murVersion: string | null;
  /**
   * `commit_identity`, always filled (src/transit/commitIdentity.ts): the
   * author and co-author every commit the board causes carries. Absent or
   * `{}` is `DEFAULT_COMMIT_IDENTITY`; `false` is `{ enabled: false }`.
   */
  commitIdentity: CommitIdentityConfig;
  /**
   * `board_files`, in list order; `[]` when absent, null or empty. Each stage
   * start in a git-clone workspace copies every listed file from the board's
   * folder into the card's clone (src/transit/workspace/boardFiles.ts).
   */
  boardFiles: BoardFile[];
  /**
   * `start_command`, the board's own start: a shell command `nexus transit target
   * provision` runs in the board's folder before it starts the daemon, whose environment
   * at its `nexus transit daemon` the daemon is given. Null when the preset has none.
   * No driver reads it.
   */
  startCommand: string | null;
  /**
   * `host_check`: a shell line that reads the host and says whether a board can do its
   * work there. Only `nexus transit target provision` runs it, in the board's folder with
   * the board's environment, after the install steps; until it exits 0, provision starts
   * no daemon. It must only look at the host: it may not install, change files, or start
   * anything meant to outlive it. Null when the preset has none. No driver reads it.
   */
  hostCheck: HostCheckConfig | null;
  stages: Stage[];
}

/** `host_check.timeout_secs` when the preset sets none. */
export const DEFAULT_HOST_CHECK_TIMEOUT_SECS = 120;
/** The most `host_check.timeout_secs` may be: well inside a command target's default 900 s, which covers the install too. */
export const MAX_HOST_CHECK_TIMEOUT_SECS = 600;

/** A preset's `host_check`: its shell line and how long it may run. */
export interface HostCheckConfig {
  command: string;
  timeoutSecs: number;
}

/** One `board_files` entry: a file in the board's folder and where it goes in a card's clone. */
export interface BoardFile {
  /** `from` as written, relative to `Preset.baseDir`, normalised. */
  from: string;
  /** The board file, absolute. */
  source: string;
  /** `to`, a relative POSIX path in the clone, normalised. */
  to: string;
}

/** The provider a stage or track gets when nothing above it sets one. */
export function noWorkspace(): WorkspaceProvider {
  return { type: "none", budget: null, config: {} };
}
