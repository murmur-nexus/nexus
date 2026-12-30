// Every structural rule of a version 2 preset. Pure: no file system and no mur. It walks the whole file even
// after a problem, so the person sees every problem at once, and builds a draft Preset whose
// file references (roster paths, templates) references.ts checks and fills in.

import path from "node:path";

import { addressOf, parseAddress, resolveIn, type AddressableStage } from "./addresses.js";
import { IssueSink, q, type PresetIssue, type Scope, type YamlPath } from "./errors.js";
import { DEFAULT_CPU_FACTOR, DEFAULT_MEMORY_RESERVE_BYTES, type HostLimits } from "../resources/fit.js";
import { formatSize, parseByteSize } from "../resources/units.js";
import { DEFAULT_COMMIT_IDENTITY, NEXUS_CO_AUTHOR, parseGitPerson, type CommitIdentityConfig, type GitPerson } from "../commitIdentity.js";
import { parseGrantRules } from "../boardTool/grant.js";
import { OPERATOR_VERBS } from "../operator/grant.js";
import { unblockPlaceholderIssues } from "./unblock.js";
import { providerKey } from "./providerKey.js";
import { stacksDependencies } from "../dependencyMerge.js";
import { BOARD_FILE_KEYS, BOARD_FILE_TO_SHAPE, boardFileToProblem, isFolderOf } from "./boardFiles.js";
import {
  ADVANCE_ON,
  DEFAULT_CONFIRM_CHECK_EVERY_SECS,
  DEFAULT_CONFIRM_CHECK_TIMEOUT_SECS,
  DEFAULT_EFFECT_TIMEOUT_SECS,
  DEFAULT_HOST_CHECK_TIMEOUT_SECS,
  DEFAULT_MAX_RESETS,
  MAX_HOST_CHECK_TIMEOUT_SECS,
  type HostCheckConfig,
  DEFAULT_SCRIPT_CONCURRENCY,
  EFFECT_DELIVERABLE_KIND,
  EFFECT_FIELD_NAMES,
  FIELD_TYPES,
  isScriptStage,
  JOIN_MODES,
  noWorkspace,
  NOTIFY_ON,
  PREFLIGHT_PROBES,
  REPORT_OUTCOMES,
  SCRIPT_REFUSAL_EXIT,
  TRACK_MODES,
  UNBLOCK_SUGGESTIONS,
  UNIVERSAL_FIELDS,
  WORKSPACE_PROVIDER_TYPES,
  type AdvanceOn,
  type BoardFile,
  type CardFieldDecl,
  type ConfirmCheck,
  type DeliverableKindDecl,
  type UncommittedDeliverable,
  type EffectConfig,
  type EffectMeasure,
  type Executor,
  type ChosenAddress,
  type Exit,
  type FieldType,
  type JoinMode,
  type NotifyConfig,
  type TouchLockConfig,
  type QueueOrder,
  type ParentResetConfig,
  type OperatorConfig,
  type NotifyOn,
  type OnOutcome,
  type PostCondition,
  type PostConditionUnless,
  type PreflightProbe,
  type Preset,
  type ReportOutcome,
  type ResolvedAddress,
  type RosterExecutor,
  type SkipField,
  type Stage,
  type Track,
  type TrackMode,
  type Unblock,
  type UnblockSuggestion,
  type WorkspaceProvider,
  type WorkspaceProviderType,
} from "./types.js";

type Obj = Record<string, unknown>;

/** A roster reference as written, before the file system has been asked about it. */
export type DraftRosterRef = { form: "path"; abs: string };

/** A roster executor whose files and admission references.ts checks. */
export interface PendingRoster {
  /** The executor's stage and track; `base` is the stage's or track's YAML path. */
  scope: Scope;
  /** The draft's executor object, which references.ts completes in place. */
  executor: RosterExecutor;
  /** Null when the reference itself already has a problem. */
  ref: DraftRosterRef | null;
  /** Null when `template` is missing or malformed. */
  template: { abs: string; written: string } | null;
}

/** A `board_files` entry whose `from` load.ts still has to find in the board's folder. */
export interface PendingBoardFile {
  /** Its index in the `board_files` list as written. */
  index: number;
  /** The draft's entry, which load.ts completes in place. */
  entry: BoardFile;
}

interface ValidateResult {
  /** Null only for a version 1 file, which is refused before anything else is read. */
  draft: Preset | null;
  issues: PresetIssue[];
  pending: PendingRoster[];
  /** Every structurally valid `board_files` entry, for the file checks. */
  pendingBoardFiles: PendingBoardFile[];
}

interface ValidateContext {
  file: string;
  baseDir: string;
  sink: IssueSink;
  /** The scalar at a YAML path as written, so a numeric version reads as its source text. */
  sourceOf(path: YamlPath): string | undefined;
}

/** A `min_nexus_version` or `mur_version`: a release, with no pre-release part. */
const MIN_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

const TOP_KEYS = [
  "version",
  "name",
  "description",
  "mode",
  "workspace_provider",
  "max_concurrent_capsules",
  "capacity",
  "card_fields",
  "deliverable_kinds",
  "uncommitted_deliverables",
  "effect",
  "domain_events",
  "notify",
  "operator",
  "touch_lock",
  "on_dropped_dependency",
  "queue_order",
  "parent_reset",
  "min_nexus_version",
  "mur_version",
  "commit_identity",
  "board_files",
  "start_command",
  "host_check",
  "stages",
];
const STAGE_KEYS = [
  "name",
  "executor",
  "tracks",
  "mode",
  "default_track",
  "join",
  "workspace_provider",
  "advance_on",
  "confirmed_by",
  "confirmation_timeout",
  "confirm_check",
  "concurrency",
  "start_spacing_secs",
  "expected_memory",
  "stage_slots",
  "epic_slots",
  "max_visits",
  "deps_must_reach_terminal",
  "new_card_position",
  "requires",
  "requires_fields",
  "produces",
  "require_report",
  "on_outcome",
  "post_conditions",
  "preflight",
  "confirmation_before_reverse",
  "reverse_unattended",
  "release_workspace",
  "commit_deliverables",
  "rebase_on_start",
  "merge_dependencies",
  "remove_build_output",
  "touches_from",
  "unblock",
  "skip_if",
  "measure_effect",
];
const TRACK_KEYS = ["name", "executor", "workspace_provider", "on_outcome"];
const SKIP_IF_KEYS = ["fields", "has", "lacks", "track"];
const CONFIRM_CHECK_KEYS = ["command", "every", "timeout_secs", "on_failure"];
const HOST_CHECK_KEYS = ["command", "timeout_secs"];
const UNBLOCK_KEYS = ["commands", "hide"];
const EFFECT_KEYS = ["measures", "timeout_secs", "unblock"];
/** An `effect.measures` name: what a card's `effect_measure` selects. */
const MEASURE_NAME = /^[a-z][a-z0-9_-]{0,63}$/;
/** The labels of the card fields an `effect:` block adds, by name. */
const EFFECT_FIELD_LABELS: Readonly<Record<(typeof EFFECT_FIELD_NAMES)[number], string>> = {
  effect_claim: "Effect: the change this card should cause",
  effect_expected: "Effect: the value or range expected",
  effect_measure: "Effect: the measure that checks it",
};
const ROSTER_EXECUTOR_KEYS = ["type", "roster", "template", "stage_intent", "config", "timeout_secs"];
/** The executor keys the roster change removed: a roster member sets them, over its manifest's `inference:`. */
const INFERENCE_KEYS = ["model", "effort", "thinking"] as const;
const SCRIPT_EXECUTOR_KEYS = ["type", "apply", "reverse", "timeout_secs", "purpose"];
const MERGE_QUEUE_KEYS = ["type", "target", "check", "precheck", "timeout_secs", "stack_dependencies", "purpose"];
const PROVIDER_KEYS = ["type", "budget", "config"];
const CARD_FIELD_KEYS = ["name", "type", "options", "label"];
const KIND_KEYS = ["name", "label"];
const UNCOMMITTED_KEYS = ["kind", "reason"];
const UNCOMMITTED_REASON_MAX = 200;
const POST_CONDITION_KEYS = ["deliverable_kind", "non_empty", "sections", "unless"];
const UNLESS_KEYS = ["deliverable_kind", "line", "needs_files"];
/** The exit forms; an outcome takes exactly one. */
const EXIT_FORMS = ["to", "return_to", "to_chosen", "stall"];
/** The forms plus the one modifier, `keep_track` (with `return_to` only). */
const EXIT_KEYS = [...EXIT_FORMS, "keep_track"];
const CHOSEN_KEYS = ["by", "allowed"];
/** Every key an exit entry may have: one form, its modifier, and `max_rounds` beside it. */
const EXIT_ENTRY_KEYS = [...EXIT_KEYS, "max_rounds"];

/** `release_workspace` on a stage that runs a capsule or a team. */
const RELEASE_NEEDS_SCRIPTS =
  "release_workspace on a stage that runs something is only for a stage whose every executor is a script: " +
  "a capsule or team run provisions the card's workspace when it dispatches";
/** `release_workspace` on a stage with work that works in every provider of the preset. */
const RELEASE_NOTHING_TO_GIVE_BACK =
  "release_workspace on a stage that runs something gives back the card's workspaces under the preset's other providers, " +
  "and this stage works in every workspace provider the preset uses, so there is nothing to give back; " +
  "give it a workspace_provider of its own";

/** Refused on a stage with `executor: null`. */
const NOTHING_RUNS_KEYS = [
  "produces",
  "require_report",
  "on_outcome",
  "post_conditions",
  "preflight",
  "concurrency",
  "start_spacing_secs",
  "expected_memory",
  "workspace_provider",
];
const CAPACITY_KEYS = ["memory_reserve", "cpu_factor"];
const COMMIT_IDENTITY_KEYS = ["author", "co_author"];
const TOUCH_LOCK_KEYS = ["from", "until", "pass_dependencies", "stack"];

const V1_MESSAGE =
  "version 1 presets are not read. Rewrite as version 2: rename columns to stages; executor type capsule with manifest " +
  "becomes type roster with roster: { path: <roster folder> }, whose roster.yaml has one member with source: <the " +
  "manifest's folder, relative to the roster folder> and entry: true; type formation with blueprint becomes type roster " +
  "with roster: { path: … }; pass_mode: true becomes advance_on: executor_success and pass_mode: false becomes advance_on: manual";

// Version 1 keys, refused with what replaced them. pass_mode is refused wherever it appears
// (except inside an opaque config mapping, which belongs to whoever reads it).
const LEGACY_KEYS: Readonly<Record<string, string>> = {
  pass_mode: "pass_mode is not accepted in version 2; use advance_on: executor_success | external_confirmation | manual",
};
const LEGACY_TOP_KEYS: Readonly<Record<string, string>> = {
  ...LEGACY_KEYS,
  columns: "columns was renamed stages in version 2",
};
const LEGACY_STAGE_KEYS: Readonly<Record<string, string>> = {
  ...LEGACY_KEYS,
  blueprint: "use roster: { path: … }",
};
const LEGACY_EXECUTOR_KEYS: Readonly<Record<string, string>> = {
  ...LEGACY_STAGE_KEYS,
  manifest:
    "use roster: { path: <roster folder> }, whose roster.yaml has one member with source: <the manifest's folder, " +
    "relative to the roster folder> and entry: true",
};

const COLLAPSED_TYPES =
  "executor types capsule and formation were collapsed into roster; use type: roster with roster: { path: <roster folder> }";

const ROSTER_FORMS_MESSAGE =
  "roster takes { path: <directory holding roster.yaml, or that roster.yaml> }: every model stage binds a roster folder";

/**
 * `roster: { manifest: <file> }`, refused with the one member roster to write in
 * its place. `written` is the manifest path as the preset wrote it.
 */
export function manifestFormMessage(written: string): string {
  const folder = path.posix.dirname(written.replace(/\\/g, "/"));
  return (
    `roster: { manifest: … } is removed: every model stage binds a roster folder. Write a roster.yaml with ` +
    `one member, source: <that manifest's folder${folder === "." ? "" : ` ${q(folder)}`}, relative to the roster folder> and entry: true, ` +
    `and bind it by roster: { path: <roster folder> }`
  );
}

/**
 * `roster: { capsule, version }`, refused with the roster member to write in its
 * place.
 */
export const INSTALLED_FORM_MESSAGE =
  "roster: { capsule, version } is removed: every model stage binds a roster folder. Write a roster.yaml " +
  "with one member that names capsule: <scope>/<name> and version: <exact version>, with entry: true, and bind it by " +
  "roster: { path: <roster folder> }; a preset cannot use a published roster yet";

/** `executor.<key>` for a key of `INFERENCE_KEYS`, refused on every executor. */
export function inferenceKeyMessage(key: string): string {
  return (
    `executor.${key} is removed: the capsule's manifest holds the default (inference.${key}), ` +
    `and a member overrides it in roster.yaml (members[].${key})`
  );
}

const MISSING_TEMPLATE_MESSAGE = "a roster stage must name a briefing template file; there is no fallback prompt";

const NOTHING_RUNS = "nothing runs in this stage";
const NO_REPORT = "a script executor files no task report";
const SCRIPT_ROUTES_ONLY_REFUSAL = `a script stage routes only rejected, its refusal (exit ${SCRIPT_REFUSAL_EXIT}); its success follows advance_on and any other end stalls the card`;
const SCRIPT_REFUSAL_RETURNS = "a script's refusal sends the card back: write rejected: { return_to: <earlier stage> }";
const EXIT_SHAPE = "an outcome takes exactly one of to: <address>, return_to: <address>, to_chosen: { by, allowed } or stall: true";

const TRACK_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const FIELD_NAME = /^[a-z][a-z0-9_]*$/;
const KIND_NAME = /^[a-z][a-z0-9-]*$/;
const EVENT_NAME = /^[a-z][a-z0-9-]*$/;
const DURATION = /^(\d+)(s|m|h|d)$/;
const DURATION_SECS: Readonly<Record<string, number>> = { s: 1, m: 60, h: 3600, d: 86400 };
const CONTROL = /[\u0000-\u001f\u007f]/;

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function has(obj: Obj, key: string): boolean {
  return Object.hasOwn(obj, key);
}

/** Whether an exit names where success goes: to an address, or to one a deliverable chooses. */
function routesTo(exit: Exit | undefined): boolean {
  return exit?.kind === "route" || exit?.kind === "chosen";
}

function directionOf(to: ResolvedAddress, from: number): "back" | "self" | "forward" {
  return to.stageIndex < from ? "back" : to.stageIndex === from ? "self" : "forward";
}

/** How a value reads in a message. */
function describe(value: unknown): string {
  if (typeof value === "string") return q(value);
  if (value === null || value === undefined) return "nothing";
  if (Array.isArray(value)) return "a list";
  if (typeof value === "object") return "a mapping";
  return String(value);
}

/** Why `files` is no `needs_files`: it leaves the workspace, or has `*` before its last part. */
function needsFilesProblem(files: string): string | null {
  const parts = files.split("/");
  if (files.startsWith("~") || parts.some((part) => part === "" || part === "." || part === "..")) {
    return `needs_files is a path inside the card's workspace, relative to it; got ${q(files)}`;
  }
  if (parts.slice(0, -1).some((part) => part.includes("*"))) return `needs_files takes * in its last part only; got ${q(files)}`;
  return null;
}

function stageNameProblem(name: unknown): string | null {
  if (typeof name !== "string" || name === "") return "a stage needs a name: a non-empty string";
  if (name.length > 64) return `stage name ${q(name)} is longer than 64 characters`;
  if (CONTROL.test(name)) return `stage name ${q(name)} holds a control character`;
  if (name.includes(".")) return `stage name ${q(name)} holds ".", which separates a stage from its track in an address`;
  if (name.includes("@")) return `stage name ${q(name)} holds "@", which separates a card from its place in an address`;
  if (name.trim() !== name) return `stage name ${q(name)} starts or ends with whitespace`;
  if (/^\d+$/.test(name)) return `stage name ${q(name)} is all digits, which would read as a stage number in an address`;
  return null;
}

/** The card fields an `effect:` block adds, in `EFFECT_FIELD_NAMES` order; `effect_measure` selects among the measure names. */
function effectFields(effect: EffectConfig): CardFieldDecl[] {
  return EFFECT_FIELD_NAMES.map((name) => ({
    name,
    type: name === "effect_measure" ? "select" : "text",
    options: name === "effect_measure" ? effect.measures.map((m) => m.name) : null,
    label: EFFECT_FIELD_LABELS[name],
  }));
}

/** One stage while it is being read: the draft Stage plus what pass 2 needs. */
interface StageDraft {
  stage: Stage;
  scope: Scope;
  raw: Obj;
  /** False when the name is unusable, so no address can name the stage. */
  nameOk: boolean;
  /** False when `tracks` has no valid mode, so branch and fan_out rules are not applied to it. */
  modeOk: boolean;
  /** The executor's type for a single-executor stage. */
  singleType: "roster" | "script" | "merge_queue" | null;
  tracks: TrackDraft[];
}

interface TrackDraft {
  track: Track;
  scope: Scope;
  raw: Obj;
  type: "roster" | "script" | null;
}

class Validator {
  private readonly sink: IssueSink;
  private readonly pending: PendingRoster[] = [];
  private kinds: string[] = [];
  /** The authored `card_fields` names, for `requires_fields`. */
  private fields: string[] = [];
  /** The authored `card_fields` by name, for `skip_if`'s select options. */
  private fieldDecls = new Map<string, CardFieldDecl>();
  private boardProvider: WorkspaceProvider | null = null;

  constructor(private readonly ctx: ValidateContext) {
    this.sink = ctx.sink;
  }

  private add(scope: Scope, rel: YamlPath, message: string, at?: YamlPath): void {
    this.sink.add(scope, rel, message, at);
  }

  // ── Small readers ────────────────────────────────────────────────────────

  private checkKeys(scope: Scope, rel: YamlPath, obj: Obj, allowed: readonly string[], legacy = LEGACY_KEYS): void {
    for (const key of Object.keys(obj)) {
      if (allowed.includes(key)) continue;
      const message = Object.hasOwn(legacy, key) ? legacy[key] : `unknown key ${q(key)} (allowed: ${allowed.join(", ")})`;
      this.add(scope, [...rel, key], message);
    }
  }

  private optString(scope: Scope, rel: YamlPath, value: unknown): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value === "string") return value;
    this.add(scope, rel, `must be a string; got ${describe(value)}`);
    return null;
  }

  private positiveInt(scope: Scope, rel: YamlPath, value: unknown): number | null {
    if (value === undefined || value === null) return null;
    if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
    this.add(scope, rel, `must be a positive integer or null; got ${describe(value)}`);
    return null;
  }

  private nonNegativeInt(scope: Scope, rel: YamlPath, value: unknown): number | null {
    if (value === undefined || value === null) return null;
    if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
    this.add(scope, rel, `must be a non-negative integer or null; got ${describe(value)}`);
    return null;
  }

  private maxVisits(scope: Scope, value: unknown): number | null {
    if (value === undefined || value === null) return null;
    if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
    this.add(scope, ["max_visits"], `max_visits takes a positive integer, the most times a card may enter this stage, or null; got ${describe(value)}`);
    return null;
  }

  private maxRounds(scope: Scope, rel: YamlPath, value: unknown): number | null {
    if (value === undefined || value === null) return null;
    if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
    this.add(scope, rel, `max_rounds takes a positive integer, the most times this exit may send the card back on one trip, or null; got ${describe(value)}`);
    return null;
  }

  private bool(scope: Scope, rel: YamlPath, value: unknown): boolean {
    if (value === undefined || value === null) return false;
    if (typeof value === "boolean") return value;
    this.add(scope, rel, `must be true or false; got ${describe(value)}`);
    return false;
  }

  /**
   * `concurrency`: a positive integer, `unlimited` (no cap), or unset / `null`, which resolves to
   * `DEFAULT_SCRIPT_CONCURRENCY` on a script stage and to no cap on any other. Read after the
   * stage's work, which decides whether it is a script stage.
   */
  private concurrency(scope: Scope, stage: Stage, value: unknown): void {
    if (value === "unlimited") {
      stage.concurrency = null;
      stage.concurrencySource = "unlimited";
      return;
    }
    if (typeof value === "number" && Number.isInteger(value) && value > 0) {
      stage.concurrency = value;
      stage.concurrencySource = "set";
      return;
    }
    if (value !== undefined && value !== null) {
      this.add(scope, ["concurrency"], `must be a positive integer, unlimited, or null; got ${describe(value)}`);
    }
    if (isScriptStage(stage) || (stage.work.kind === "single" && stage.work.executor.type === "merge_queue")) {
      stage.concurrency = DEFAULT_SCRIPT_CONCURRENCY;
      stage.concurrencySource = "default";
    } else {
      stage.concurrency = null;
      stage.concurrencySource = "unset";
    }
  }

  /** `release_workspace`: true, false (or unset), or `{ keep_branch: source }`, which also sets it. */
  private releaseWorkspace(scope: Scope, stage: Stage, value: unknown): void {
    if (value === undefined || value === null || typeof value === "boolean") {
      stage.releaseWorkspace = value === true;
      return;
    }
    if (!isObj(value)) {
      this.add(scope, ["release_workspace"], `must be true, false, or { keep_branch: source }; got ${JSON.stringify(value) ?? String(value)}`);
      return;
    }
    stage.releaseWorkspace = true;
    for (const key of Object.keys(value)) {
      if (key !== "keep_branch") this.add(scope, ["release_workspace", key], `unknown key ${q(key)}; the only key is keep_branch`);
    }
    const keep = value.keep_branch;
    if (keep === "source") {
      stage.keepBranch = "source";
    } else {
      this.add(
        scope,
        ["release_workspace", "keep_branch"],
        `keep_branch must be source (the board's source checkout); got ${JSON.stringify(keep) ?? String(keep)}`,
      );
    }
  }

  private oneOf<T extends string>(scope: Scope, rel: YamlPath, value: unknown, allowed: readonly T[]): T | null {
    if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
    this.add(scope, rel, `must be one of ${allowed.join(", ")}; got ${describe(value)}`);
    return null;
  }

  private stringList(scope: Scope, rel: YamlPath, value: unknown): string[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
      this.add(scope, rel, `must be a list; got ${describe(value)}`);
      return [];
    }
    const out: string[] = [];
    value.forEach((item, i) => {
      if (typeof item === "string") out.push(item);
      else this.add(scope, [...rel, i], `must be a string; got ${describe(item)}`);
    });
    return out;
  }

  private kindList(scope: Scope, rel: YamlPath, value: unknown): string[] {
    const kinds = this.stringList(scope, rel, value);
    kinds.forEach((kind, i) => {
      if (!this.kinds.includes(kind)) {
        const declared = this.kinds.length === 0 ? "none are declared" : `deliverable_kinds: ${this.kinds.join(", ")}`;
        this.add(scope, [...rel, i], `${q(kind)} is not a declared deliverable kind (${declared})`);
      }
    });
    return kinds;
  }

  /** `requires_fields`: declared `card_fields` names, each once. Only valid names are kept. */
  private fieldList(scope: Scope, rel: YamlPath, value: unknown): string[] {
    const out: string[] = [];
    this.stringList(scope, rel, value).forEach((name, i) => {
      if (UNIVERSAL_FIELDS.includes(name)) {
        this.add(scope, [...rel, i], `${q(name)} is a universal field every card has; requires_fields names a card_fields entry`);
      } else if (!this.fields.includes(name)) {
        const declared = this.fields.length === 0 ? "none are declared" : `card_fields: ${this.fields.join(", ")}`;
        this.add(scope, [...rel, i], `${q(name)} is not a declared card field (${declared})`);
      } else if (out.includes(name)) {
        this.add(scope, [...rel, i], `field ${q(name)} is listed twice`);
      } else {
        out.push(name);
      }
    });
    return out;
  }

  /** A file path relative to the preset's directory, or absolute; `~` is refused. */
  private filePath(scope: Scope, rel: YamlPath, value: unknown, what: string): string | null {
    if (typeof value !== "string" || value.trim() === "") {
      this.add(scope, rel, `${what} must be a file path; got ${describe(value)}`);
      return null;
    }
    if (value.startsWith("~")) {
      this.add(scope, rel, "`~` is not expanded; write an absolute path");
      return null;
    }
    return path.resolve(this.ctx.baseDir, value);
  }

  // ── Workspace providers ──────────────────────────────────────────────────

  private provider(scope: Scope, rel: YamlPath, value: unknown): WorkspaceProvider | null {
    if (value === undefined || value === null) return null;
    if (!isObj(value)) {
      this.add(scope, rel, `workspace_provider must be a mapping { type, budget?, config? } or null; got ${describe(value)}`);
      return null;
    }
    this.checkKeys(scope, rel, value, PROVIDER_KEYS);
    let type: WorkspaceProviderType | null = null;
    if (value.type === "dolt-branch") this.add(scope, [...rel, "type"], "dolt-branch has no supplier in Transit 4a");
    else if (value.type === undefined) this.add(scope, [...rel, "type"], `workspace_provider needs type: ${WORKSPACE_PROVIDER_TYPES.join(", ")}`);
    else type = this.oneOf(scope, [...rel, "type"], value.type, WORKSPACE_PROVIDER_TYPES);
    const budget = this.positiveInt(scope, [...rel, "budget"], value.budget);
    let config: Obj = {};
    if (isObj(value.config)) config = value.config;
    else if (value.config !== undefined && value.config !== null) this.add(scope, [...rel, "config"], `must be a mapping; got ${describe(value.config)}`);
    return type === null ? null : { type, budget, config };
  }

  // ── Top level ────────────────────────────────────────────────────────────

  run(raw: Obj): ValidateResult {
    const top: Scope = { base: [] };
    if (!has(raw, "version")) {
      this.add(top, ["version"], "version is missing; write version: 2");
    } else if (raw.version === 1) {
      this.add(top, ["version"], V1_MESSAGE);
      return { draft: null, issues: this.sink.issues, pending: [], pendingBoardFiles: [] };
    } else if (raw.version !== 2) {
      this.add(top, ["version"], `version must be 2; got ${describe(raw.version)}`);
    }

    this.checkKeys(top, [], raw, TOP_KEYS, LEGACY_TOP_KEYS);

    let name = "";
    if (typeof raw.name === "string" && raw.name.trim() !== "") name = raw.name;
    else this.add(top, ["name"], `the preset needs a name: a non-empty string; got ${describe(raw.name)}`);
    const description = this.optString(top, ["description"], raw.description);
    if (has(raw, "mode") && raw.mode !== "transit") this.add(top, ["mode"], `mode must be transit; got ${describe(raw.mode)}`);
    this.boardProvider = this.provider(top, ["workspace_provider"], raw.workspace_provider);
    const maxConcurrentCapsules = this.maxCapsules(top, raw.max_concurrent_capsules);
    const capacity = this.capacity(top, raw.capacity);
    const declaredFields = this.cardFields(top, raw.card_fields);
    const effect = this.effect(top, raw.effect);
    const hasEffect = raw.effect !== undefined && raw.effect !== null;
    if (hasEffect) this.effectOwnFields(top, raw.card_fields);
    const cardFields = effect === null ? declaredFields : [...declaredFields, ...effectFields(effect)];
    this.fields = cardFields.map((f) => f.name);
    this.fieldDecls = new Map(cardFields.map((f) => [f.name, f]));
    const deliverableKinds = this.deliverableKinds(top, raw.deliverable_kinds);
    if (hasEffect) this.effectOwnKind(top, raw.deliverable_kinds);
    this.kinds = deliverableKinds.map((k) => k.name);
    const uncommittedDeliverables = this.uncommittedDeliverables(top, raw.uncommitted_deliverables);
    const domainEvents = this.domainEvents(top, raw.domain_events);
    const notify = this.notify(top, raw.notify);
    const operator = this.operator(top, raw.operator);
    const minNexusVersion = this.minNexusVersion(top, raw.min_nexus_version);
    const murVersion = this.murVersion(top, raw.mur_version);
    const commitIdentity = this.commitIdentity(top, raw);
    const boardFiles = this.boardFiles(top, raw.board_files);
    const startCommand = this.startCommand(top, raw.start_command);
    const hostCheck = this.hostCheck(top, raw.host_check);

    let drafts: StageDraft[] = [];
    if (!Array.isArray(raw.stages) || raw.stages.length === 0) {
      this.add(top, ["stages"], `the preset needs stages: a non-empty list; got ${describe(raw.stages)}`);
    } else {
      drafts = this.stages(raw.stages);
      if (operator !== null) this.operatorProtect(top, operator, drafts);
      this.measureEffect(top, drafts, hasEffect);
    }
    const touchLock = this.touchLock(top, raw.touch_lock, drafts);
    const queueOrder = this.queueOrder(top, raw);
    const parentReset = this.parentReset(top, raw.parent_reset);

    this.mergeDependencies(drafts);
    this.stacking(top, drafts, parentReset, touchLock);
    const onDropped = this.onDroppedDependency(top, raw.on_dropped_dependency, drafts);

    const draft: Preset = {
      file: this.ctx.file,
      baseDir: this.ctx.baseDir,
      version: 2,
      name,
      description,
      workspaceProvider: this.boardProvider,
      maxConcurrentCapsules,
      capacity,
      cardFields,
      deliverableKinds,
      uncommittedDeliverables,
      effect,
      domainEvents,
      notify,
      operator,
      touchLock,
      queueOrder,
      parentReset,
      ...(onDropped === "rebuild" ? { onDroppedDependency: onDropped } : {}),
      minNexusVersion,
      murVersion,
      commitIdentity,
      boardFiles: boardFiles.map((p) => p.entry),
      startCommand,
      hostCheck,
      stages: drafts.map((d) => d.stage),
    };
    return { draft, issues: this.sink.issues, pending: this.pending, pendingBoardFiles: boardFiles };
  }

  /**
   * `board_files:` [{ from, to }]: `from` a relative path in the board's folder
   * (load.ts checks it is a file there), `to` a relative path in the card's clone
   * outside `.git`, none listed twice or a folder of another. Absent, null or `[]`
   * is no board files.
   */
  private boardFiles(top: Scope, value: unknown): PendingBoardFile[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
      this.add(top, ["board_files"], `board_files must be a list of { from, to } entries; got ${describe(value)}`);
      return [];
    }
    const baseDir = this.ctx.baseDir;
    const out: PendingBoardFile[] = [];
    value.forEach((item: unknown, index) => {
      if (!isObj(item)) {
        this.add(
          top,
          ["board_files", index],
          `each board_files entry must be a mapping { from: <file in the board's folder>, to: <path in the card's clone> }; got ${describe(item)}`,
        );
        return;
      }
      this.checkKeys(top, ["board_files", index], item, BOARD_FILE_KEYS);
      let from: string | null = null;
      if (typeof item.from !== "string" || item.from.trim() === "") {
        this.add(top, ["board_files", index, "from"], `from must name a file in the board's folder ${baseDir}; got ${describe(item.from)}`);
      } else if (path.isAbsolute(item.from) || item.from.startsWith("~")) {
        this.add(top, ["board_files", index, "from"], `from is relative to the board's folder ${baseDir}; got ${q(item.from)}`);
      } else {
        from = item.from;
      }
      let to: string | null = null;
      const problem = typeof item.to === "string" ? boardFileToProblem(item.to) : "shape";
      if (problem === "shape") {
        this.add(top, ["board_files", index, "to"], `${BOARD_FILE_TO_SHAPE}; got ${describe(item.to)}`);
      } else if (problem === "git") {
        this.add(top, ["board_files", index, "to"], `to may not point into .git; got ${q(item.to as string)}`);
      } else {
        to = item.to as string;
        for (const earlier of out) {
          const other = earlier.entry.to;
          if (other === to) {
            this.add(top, ["board_files", index, "to"], `to ${q(to)} is listed twice`);
            to = null;
          } else if (isFolderOf(other, to)) {
            this.add(top, ["board_files", index, "to"], `to ${q(other)} is a folder of ${q(to)}; a board file cannot be both`);
            to = null;
          } else if (isFolderOf(to, other)) {
            this.add(top, ["board_files", index, "to"], `to ${q(to)} is a folder of ${q(other)}; a board file cannot be both`);
            to = null;
          }
          if (to === null) break;
        }
      }
      if (from === null || to === null) return;
      out.push({ index, entry: { from, source: path.resolve(baseDir, from), to } });
    });
    return out;
  }

  /** `queue_order`: absent gives `furthest`; any other value than the two, an empty one included, is refused. */
  private queueOrder(top: Scope, raw: Obj): QueueOrder {
    if (!has(raw, "queue_order")) return "furthest";
    const value = raw.queue_order;
    if (value === "furthest" || value === "longest_chain") return value;
    this.add(top, ["queue_order"], `queue_order must be furthest or longest_chain; got ${describe(value)}`);
    return "furthest";
  }

  /**
   * `commit_identity`: absent or `{}` gives the defaults (the checkout's author,
   * Nexus as co-author); `false` switches it off; `{ author?, co_author? }`
   * changes either, `co_author: false` dropping the trailer. Every problem is
   * reported; a block with any falls back to the defaults in the draft.
   */
  private commitIdentity(top: Scope, raw: Obj): CommitIdentityConfig {
    if (!has(raw, "commit_identity")) return DEFAULT_COMMIT_IDENTITY;
    const value = raw.commit_identity;
    if (value === false) return { enabled: false };
    if (value === null || value === undefined) {
      this.add(top, ["commit_identity"], "commit_identity is empty: leave the key out for the defaults, or write false to switch it off");
      return DEFAULT_COMMIT_IDENTITY;
    }
    if (!isObj(value)) {
      this.add(top, ["commit_identity"], `commit_identity must be false or a mapping { author?, co_author? }; got ${describe(value)}`);
      return DEFAULT_COMMIT_IDENTITY;
    }
    this.checkKeys(top, ["commit_identity"], value, COMMIT_IDENTITY_KEYS);
    let author: GitPerson | null = null;
    if (has(value, "author")) {
      author = typeof value.author === "string" ? parseGitPerson(value.author) : null;
      if (author === null) {
        this.add(
          top,
          ["commit_identity", "author"],
          `commit_identity.author must be "Name <email>", such as "Ada Lovelace <ada@example.com>"; got ${describe(value.author)}`,
        );
      }
    }
    let coAuthor: GitPerson | null = NEXUS_CO_AUTHOR;
    if (has(value, "co_author")) {
      if (value.co_author === false) {
        coAuthor = null;
      } else {
        coAuthor = typeof value.co_author === "string" ? parseGitPerson(value.co_author) : null;
        if (coAuthor === null) {
          this.add(top, ["commit_identity", "co_author"], `commit_identity.co_author must be "Name <email>" or false; got ${describe(value.co_author)}`);
          coAuthor = NEXUS_CO_AUTHOR;
        }
      }
    }
    return { enabled: true, author, coAuthor };
  }

  /**
   * `min_nexus_version`: the oldest nexus whose drivers may run this board, a quoted
   * MAJOR.MINOR.PATCH. Only its form is checked here; the drivers compare it with the
   * running nexus, so the read commands load the preset on any nexus.
   */
  private minNexusVersion(top: Scope, value: unknown): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") {
      this.add(top, ["min_nexus_version"], `must be a version written as a quoted string, such as "0.2.0"; got ${describe(value)}`);
      return null;
    }
    if (!MIN_VERSION.test(value)) {
      this.add(top, ["min_nexus_version"], `must be MAJOR.MINOR.PATCH, such as "0.2.0"; got ${q(value)}`);
      return null;
    }
    return value;
  }

  /**
   * `start_command`: the board's own start, a shell command run in the board's folder
   * (`bash .nexus/transit/scripts/board.sh start`). Only `nexus transit target provision`
   * runs it, to start the daemon with the environment it builds.
   */
  private startCommand(top: Scope, value: unknown): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== "string" || value.trim() === "") {
      this.add(top, ["start_command"], `must be a non-empty string, a shell command run in the board's folder, such as "bash .nexus/transit/scripts/board.sh start"; got ${describe(value)}`);
      return null;
    }
    return value;
  }

  /**
   * `host_check`: { command, timeout_secs? }, a read-only check of the host that only
   * `nexus transit target provision` runs, in the board's folder. Null when absent or null;
   * a bare string is refused, so the key has one shape.
   */
  private hostCheck(top: Scope, value: unknown): HostCheckConfig | null {
    if (value === undefined || value === null) return null;
    const rel = ["host_check"];
    if (!isObj(value)) {
      this.add(
        top,
        rel,
        `host_check must be a mapping { command: <shell line>, timeout_secs?: 1..${MAX_HOST_CHECK_TIMEOUT_SECS} }, a read-only check of the host run by target provision; got ${describe(value)}`,
      );
      return null;
    }
    this.checkKeys(top, rel, value, HOST_CHECK_KEYS);
    const command = typeof value.command === "string" && value.command.trim() !== "" ? value.command : null;
    if (command === null) this.add(top, [...rel, "command"], `host_check needs command: <shell line>, a non-blank string run by /bin/sh -c in the board's folder; got ${describe(value.command)}`);
    let timeoutSecs: number | null = null;
    const t = value.timeout_secs;
    if (t !== undefined && t !== null) {
      if (typeof t === "number" && Number.isInteger(t) && t >= 1 && t <= MAX_HOST_CHECK_TIMEOUT_SECS) timeoutSecs = t;
      else {
        this.add(top, [...rel, "timeout_secs"], `host_check.timeout_secs must be an integer from 1 to ${MAX_HOST_CHECK_TIMEOUT_SECS}, the seconds the check may run; got ${describe(t)}`);
        return null;
      }
    }
    if (command === null) return null;
    return { command, timeoutSecs: timeoutSecs ?? DEFAULT_HOST_CHECK_TIMEOUT_SECS };
  }

  /**
   * `mur_version`: the mur release the board runs on, a quoted MAJOR.MINOR.PATCH. Only
   * its form is checked here; host setup tooling reads it to install
   * that release. No driver compares it: readiness decides whether a mur can run a capsule.
   */
  private murVersion(top: Scope, value: unknown): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") {
      this.add(top, ["mur_version"], `must be a version written as a quoted string, such as "0.11.0"; got ${describe(value)}`);
      return null;
    }
    if (!MIN_VERSION.test(value)) {
      this.add(top, ["mur_version"], `must be MAJOR.MINOR.PATCH, such as "0.11.0"; got ${q(value)}`);
      return null;
    }
    return value;
  }

  /** `parent_reset:` { max_resets? }: a mapping, `max_resets` a positive integer, default 3. */
  private parentReset(top: Scope, value: unknown): ParentResetConfig | null {
    if (value === undefined || value === null) return null;
    if (!isObj(value)) {
      this.add(top, ["parent_reset"], `parent_reset must be a mapping { max_resets: <positive integer> }; got ${describe(value)}`);
      return null;
    }
    this.checkKeys(top, ["parent_reset"], value, ["max_resets"]);
    const max = value.max_resets ?? DEFAULT_MAX_RESETS;
    if (typeof max !== "number" || !Number.isInteger(max) || max < 1) {
      this.add(top, ["parent_reset", "max_resets"], `max_resets must be a positive integer; got ${describe(max)}`);
      return null;
    }
    return { maxResets: max };
  }

  /** `on_dropped_dependency`: `stall` (default) or `rebuild`, the latter only with a `merge_dependencies` stage. */
  private onDroppedDependency(top: Scope, value: unknown, drafts: readonly StageDraft[]): "stall" | "rebuild" {
    if (value === undefined || value === null || value === "stall") return "stall";
    if (value !== "rebuild") {
      this.add(top, ["on_dropped_dependency"], `on_dropped_dependency must be stall or rebuild; got ${describe(value)}`);
    } else if (!drafts.some((d) => d.stage.mergeDependencies)) {
      this.add(top, ["on_dropped_dependency"], "on_dropped_dependency: rebuild needs a stage with merge_dependencies: true");
    }
    return value === "rebuild" ? "rebuild" : "stall";
  }

  /**
   * `touch_lock:` { from, until? }: `from` names a stage, and `until`, when
   * given, a later one. Checked once every stage name is read.
   */
  private touchLock(top: Scope, value: unknown, drafts: readonly StageDraft[]): TouchLockConfig | null {
    if (value === undefined || value === null) return null;
    if (!isObj(value)) {
      this.add(top, ["touch_lock"], `touch_lock must be a mapping { from: <stage>, until?: <later stage> }; got ${describe(value)}`);
      return null;
    }
    this.checkKeys(top, ["touch_lock"], value, TOUCH_LOCK_KEYS);
    const names = drafts.map((d) => d.stage.name);
    const stageAt = (key: "from" | "until"): number | null => {
      const name = value[key];
      if (typeof name !== "string" || name.trim() === "") {
        this.add(top, ["touch_lock", key], `${key} must name a stage; got ${describe(name)}`);
        return null;
      }
      const index = names.indexOf(name);
      if (index < 0) {
        this.add(top, ["touch_lock", key], `${q(name)} is not a stage of this preset${names.length > 0 ? `; the stages are ${names.join(", ")}` : ""}`);
        return null;
      }
      return index;
    };
    if (!has(value, "from")) {
      this.add(top, ["touch_lock", "from"], "touch_lock needs from: the first stage where a card's touch declaration holds a lock");
      return null;
    }
    const from = stageAt("from");
    const hasUntil = value.until !== undefined && value.until !== null;
    const until = hasUntil ? stageAt("until") : null;
    if (from === null || (hasUntil && until === null)) return null;
    if (until !== null && until <= from) {
      this.add(
        top,
        ["touch_lock", "until"],
        `until must be a stage after from (${q(names[from])}); ${q(names[until])} is ${until === from ? "the same stage" : "before it"}`,
      );
      return null;
    }
    const pass = this.bool(top, ["touch_lock", "pass_dependencies"], value.pass_dependencies);
    const stack = this.bool(top, ["touch_lock", "stack"], value.stack);
    return {
      from: names[from],
      until: until === null ? null : names[until],
      ...(pass ? { passDependencies: true } : {}),
      ...(stack ? { stack: true } : {}),
    };
  }

  /** `max_concurrent_capsules`: a positive integer, or `auto` (as absent: no count ceiling). */
  private maxCapsules(top: Scope, value: unknown): number | null {
    if (value === undefined || value === null || value === "auto") return null;
    if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
    this.add(top, ["max_concurrent_capsules"], `must be a positive integer or auto; got ${describe(value)}`);
    return null;
  }

  /** `capacity:` { memory_reserve, cpu_factor }, defaults filled in. */
  private capacity(top: Scope, value: unknown): HostLimits {
    let reserve = DEFAULT_MEMORY_RESERVE_BYTES;
    let cpuFactor = DEFAULT_CPU_FACTOR;
    if (value !== undefined && value !== null) {
      if (!isObj(value)) {
        this.add(top, ["capacity"], `capacity must be a mapping { memory_reserve?, cpu_factor? }; got ${describe(value)}`);
      } else {
        this.checkKeys(top, ["capacity"], value, CAPACITY_KEYS);
        if (value.memory_reserve !== undefined && value.memory_reserve !== null) {
          try {
            if (typeof value.memory_reserve !== "string" && typeof value.memory_reserve !== "number") throw new TypeError("not a size");
            reserve = parseByteSize(value.memory_reserve);
          } catch {
            this.add(
              top,
              ["capacity", "memory_reserve"],
              `must be a size such as 1GiB, 512 MiB or 2GB (B, KB, MB, GB, TB, KiB, MiB, GiB, TiB); got ${describe(value.memory_reserve)}`,
            );
          }
        }
        if (value.cpu_factor !== undefined && value.cpu_factor !== null) {
          if (typeof value.cpu_factor === "number" && Number.isFinite(value.cpu_factor) && value.cpu_factor > 0) cpuFactor = value.cpu_factor;
          else this.add(top, ["capacity", "cpu_factor"], `must be a number above 0; got ${describe(value.cpu_factor)}`);
        }
      }
    }
    return { memoryReserveBytes: reserve, memoryReserveText: formatSize(reserve), cpuFactor };
  }

  /** A stage's `expected_memory`: a size above 0, or null when absent. */
  private expectedMemory(scope: Scope, value: unknown): number | null {
    if (value === undefined || value === null) return null;
    let bytes: number | null = null;
    try {
      if (typeof value === "string" || typeof value === "number") bytes = parseByteSize(value);
    } catch {
      bytes = null;
    }
    if (bytes === null || bytes <= 0) {
      this.add(
        scope,
        ["expected_memory"],
        `must be a size above 0 such as 6GiB, 512 MiB or 2GB (B, KB, MB, GB, TB, KiB, MiB, GiB, TiB); got ${describe(value)}`,
      );
      return null;
    }
    return bytes;
  }

  private cardFields(top: Scope, value: unknown): CardFieldDecl[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
      this.add(top, ["card_fields"], `must be a list; got ${describe(value)}`);
      return [];
    }
    const out: CardFieldDecl[] = [];
    const seen = new Set<string>();
    value.forEach((item, i) => {
      const rel = ["card_fields", i];
      if (!isObj(item)) {
        this.add(top, rel, `a card field is a mapping { name, type, options?, label? }; got ${describe(item)}`);
        return;
      }
      this.checkKeys(top, rel, item, CARD_FIELD_KEYS);
      let name: string | null = null;
      if (typeof item.name !== "string" || !FIELD_NAME.test(item.name)) {
        this.add(top, [...rel, "name"], `a card field name is lowercase letters, digits and _, starting with a letter; got ${describe(item.name)}`);
      } else if (UNIVERSAL_FIELDS.includes(item.name)) {
        this.add(top, [...rel, "name"], `${q(item.name)} is a universal field every card has; pick another name`);
      } else if (seen.has(item.name)) {
        this.add(top, [...rel, "name"], `card field ${q(item.name)} is declared twice`);
      } else {
        name = item.name;
        seen.add(name);
      }
      const type = this.oneOf<FieldType>(top, [...rel, "type"], item.type, FIELD_TYPES);
      let options: string[] | null = null;
      if (type === "select") {
        if (!Array.isArray(item.options) || item.options.length === 0) {
          this.add(top, [...rel, "options"], "a select field needs options: a non-empty list of strings");
        } else {
          options = this.stringList(top, [...rel, "options"], item.options);
          const dup = options.find((o, j) => options!.indexOf(o) !== j);
          if (dup !== undefined) this.add(top, [...rel, "options"], `option ${q(dup)} is listed twice`);
        }
      } else if (has(item, "options")) {
        this.add(top, [...rel, "options"], "options is only for type: select");
      }
      const label = this.optString(top, [...rel, "label"], item.label);
      if (name !== null && type !== null) out.push({ name, type, options, label });
    });
    return out;
  }

  private deliverableKinds(top: Scope, value: unknown): DeliverableKindDecl[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
      this.add(top, ["deliverable_kinds"], `must be a list; got ${describe(value)}`);
      return [];
    }
    const out: DeliverableKindDecl[] = [];
    value.forEach((item, i) => {
      const rel = ["deliverable_kinds", i];
      if (!isObj(item)) {
        this.add(top, rel, `a deliverable kind is a mapping { name, label? }; got ${describe(item)}`);
        return;
      }
      this.checkKeys(top, rel, item, KIND_KEYS);
      const label = this.optString(top, [...rel, "label"], item.label);
      if (typeof item.name !== "string" || !KIND_NAME.test(item.name)) {
        this.add(top, [...rel, "name"], `a deliverable kind is lowercase letters, digits and -, starting with a letter; got ${describe(item.name)}`);
      } else if (out.some((k) => k.name === item.name)) {
        this.add(top, [...rel, "name"], `deliverable kind ${q(item.name)} is declared twice`);
      } else {
        out.push({ name: item.name, label });
      }
    });
    return out;
  }

  /**
   * `uncommitted_deliverables:` [{ kind, reason }]: each a declared deliverable
   * kind, marked once, with a one-line reason of at most 200 characters (kept
   * trimmed). Absent or null is none. An entry with any problem is not kept.
   */
  private uncommittedDeliverables(top: Scope, value: unknown): UncommittedDeliverable[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
      this.add(top, ["uncommitted_deliverables"], `must be a list; got ${describe(value)}`);
      return [];
    }
    const out: UncommittedDeliverable[] = [];
    const marked = new Set<string>();
    value.forEach((item, i) => {
      const rel = ["uncommitted_deliverables", i];
      if (!isObj(item)) {
        this.add(top, rel, `an uncommitted deliverable is a mapping { kind, reason }; got ${describe(item)}`);
        return;
      }
      let ok = true;
      const before = this.sink.issues.length;
      this.checkKeys(top, rel, item, UNCOMMITTED_KEYS);
      if (this.sink.issues.length !== before) ok = false;
      const kind = item.kind;
      if (typeof kind !== "string" || !this.kinds.includes(kind)) {
        const declared = this.kinds.length === 0 ? "none are declared" : `deliverable_kinds: ${this.kinds.join(", ")}`;
        const shown = typeof kind === "string" ? q(kind) : describe(kind);
        this.add(top, [...rel, "kind"], `${shown} is not a declared deliverable kind (${declared})`);
        ok = false;
      } else if (marked.has(kind)) {
        this.add(top, [...rel, "kind"], `deliverable kind ${q(kind)} is marked uncommitted twice`);
        ok = false;
      } else {
        marked.add(kind);
      }
      const reason = typeof item.reason === "string" ? item.reason.trim() : "";
      if (reason === "") {
        this.add(top, [...rel, "reason"], "an uncommitted deliverable needs a reason: one line saying why nothing commits it");
        ok = false;
      } else if (/[\n\r]/.test(reason)) {
        this.add(top, [...rel, "reason"], `reason is one line of at most ${UNCOMMITTED_REASON_MAX} characters; got more than one line`);
        ok = false;
      } else if (reason.length > UNCOMMITTED_REASON_MAX) {
        this.add(top, [...rel, "reason"], `reason is one line of at most ${UNCOMMITTED_REASON_MAX} characters; got ${reason.length} characters`);
        ok = false;
      }
      if (ok && typeof kind === "string") out.push({ kind, reason });
    });
    return out;
  }

  private domainEvents(top: Scope, value: unknown): { needsHuman: string[] } {
    if (value === undefined || value === null) return { needsHuman: [] };
    if (!isObj(value)) {
      this.add(top, ["domain_events"], `must be a mapping { needs_human: [...] }; got ${describe(value)}`);
      return { needsHuman: [] };
    }
    this.checkKeys(top, ["domain_events"], value, ["needs_human"]);
    const names = this.stringList(top, ["domain_events", "needs_human"], value.needs_human);
    names.forEach((n, i) => {
      if (!EVENT_NAME.test(n)) this.add(top, ["domain_events", "needs_human", i], `an event name is lowercase letters, digits and -; got ${q(n)}`);
    });
    return { needsHuman: names.filter((n) => EVENT_NAME.test(n)) };
  }

  private notify(top: Scope, value: unknown): NotifyConfig | null {
    if (value === undefined || value === null) return null;
    if (!isObj(value)) {
      this.add(top, ["notify"], `must be a mapping { command, on? }; got ${describe(value)}`);
      return null;
    }
    this.checkKeys(top, ["notify"], value, ["command", "on"]);
    let ok = true;
    if (typeof value.command !== "string" || value.command.trim() === "") {
      this.add(top, ["notify", "command"], "notify needs a command: a shell line run on the host");
      ok = false;
    }
    const on: NotifyOn[] = [];
    if (value.on === undefined || value.on === null) {
      on.push("needs_human");
    } else if (Array.isArray(value.on) && value.on.length === 0) {
      this.add(top, ["notify", "on"], `on lists at least one of ${NOTIFY_ON.join(", ")}; leave it out for needs_human`);
      ok = false;
    } else {
      const before = this.sink.issues.length;
      this.stringList(top, ["notify", "on"], value.on).forEach((state, i) => {
        if (!(NOTIFY_ON as readonly string[]).includes(state)) {
          this.add(top, ["notify", "on", i], `${q(state)} is not a state notify watches (allowed: ${NOTIFY_ON.join(", ")})`);
        } else if (on.includes(state as NotifyOn)) {
          this.add(top, ["notify", "on", i], `${q(state)} is listed twice`);
        } else {
          on.push(state as NotifyOn);
        }
      });
      if (this.sink.issues.length > before) ok = false;
    }
    return ok ? { command: value.command as string, on } : null;
  }

  /**
   * `operator:` { verbs?, protect?, guidance? }: the grant `operator init`
   * writes, checked by the board tool's own grant rules (parseGrantRules), so a block
   * that loads is a grant the board tool accepts. One issue at most, at `operator.<key>`.
   */
  private operator(top: Scope, value: unknown): OperatorConfig | null {
    if (value === undefined || value === null) return null;
    if (!isObj(value)) {
      this.add(top, ["operator"], `must be a mapping { verbs?, protect?, guidance? }; got ${describe(value)}`);
      return null;
    }
    const keys = ["verbs", "protect", "guidance"];
    const before = this.sink.issues.length;
    this.checkKeys(top, ["operator"], value, keys);
    if (this.sink.issues.length > before) return null;
    let guidance: string | null = null;
    if (has(value, "guidance") && value.guidance !== null) {
      if (typeof value.guidance !== "string" || value.guidance.trim() === "") {
        this.add(top, ["operator", "guidance"], `guidance must be a non-blank string; got ${describe(value.guidance)}`);
        return null;
      }
      if (value.guidance.length > 8000) {
        this.add(top, ["operator", "guidance"], `guidance is ${value.guidance.length} characters; keep it to 8000`);
        return null;
      }
      guidance = value.guidance.trim();
    }
    const { guidance: _guidance, ...grantKeys } = value;
    const rules = parseGrantRules(has(grantKeys, "verbs") ? grantKeys : { ...grantKeys, verbs: [...OPERATOR_VERBS] });
    if (!rules.ok) {
      this.add(top, ["operator", rules.key], rules.message);
      return null;
    }
    // The rules accepted them, so each present key is a list of strings.
    const list = (key: string): string[] => (Array.isArray(value[key]) ? (value[key] as unknown[]).map(String) : []);
    return {
      verbs: has(value, "verbs") ? list("verbs") : null,
      protect: list("protect"),
      guidance,
    };
  }

  /**
   * `effect:` { measures, timeout_secs?, unblock? }: `measures` a non-empty
   * mapping of measure name to a non-blank shell line, names in written order;
   * `unblock` whose `hide` names only `resolve` and has a command beside it.
   * Null when absent, null, or not valid.
   */
  private effect(top: Scope, value: unknown): EffectConfig | null {
    if (value === undefined || value === null) return null;
    const rel: YamlPath = ["effect"];
    if (!isObj(value)) {
      this.add(top, rel, `effect must be a mapping { measures: { <name>: <shell line>, … }, timeout_secs?, unblock? }; got ${describe(value)}`);
      return null;
    }
    const before = this.sink.issues.length;
    this.checkKeys(top, rel, value, EFFECT_KEYS);
    const measures: EffectMeasure[] = [];
    if (!isObj(value.measures) || Object.keys(value.measures).length === 0) {
      this.add(top, [...rel, "measures"], `effect needs measures: a non-empty mapping of measure name to shell line; got ${describe(value.measures)}`);
    } else {
      for (const [name, command] of Object.entries(value.measures)) {
        const at = [...rel, "measures", name];
        if (!MEASURE_NAME.test(name)) {
          this.add(top, at, `a measure name is lowercase letters, digits, _ and -, starting with a letter, at most 64 characters; got ${q(name)}`);
        } else if (typeof command !== "string" || command.trim() === "") {
          this.add(top, at, `measure ${q(name)} needs a shell line (a non-blank string), run by /bin/sh -c; got ${describe(command)}`);
        } else {
          measures.push({ name, command });
        }
      }
    }
    const timeoutSecs = this.positiveInt(top, [...rel, "timeout_secs"], value.timeout_secs);
    const unblock = this.unblock(top, [...rel, "unblock"], value.unblock);
    const block = isObj(value.unblock) ? value.unblock : null;
    const hide = block !== null && Array.isArray(block.hide) ? block.hide : [];
    hide.forEach((name: unknown, i: number) => {
      if (typeof name === "string" && name !== "resolve" && (UNBLOCK_SUGGESTIONS as readonly string[]).includes(name)) {
        this.add(top, [...rel, "unblock", "hide", i], `the needs item of an effect offers only resolve among the built-in suggestions, so hide may name only resolve; got ${q(name)}`);
      }
    });
    const commandsWritten = block !== null && Array.isArray(block.commands) ? block.commands.length : 0;
    if (unblock !== null && unblock.hide.length > 0 && commandsWritten === 0) {
      this.add(top, [...rel, "unblock", "hide"], "effect.unblock hides resolve, so it needs commands: [<shell line>, …] to offer instead; a needs list is never empty");
    }
    if (this.sink.issues.length > before) return null;
    return { measures, timeoutSecs: timeoutSecs ?? DEFAULT_EFFECT_TIMEOUT_SECS, unblock };
  }

  /** With `effect:`, `card_fields` may not declare the fields the block adds. */
  private effectOwnFields(top: Scope, value: unknown): void {
    if (!Array.isArray(value)) return;
    value.forEach((item, i) => {
      if (!isObj(item) || typeof item.name !== "string") return;
      if ((EFFECT_FIELD_NAMES as readonly string[]).includes(item.name)) {
        this.add(top, ["card_fields", i, "name"], `${q(item.name)} is the effect's own field; drop it from card_fields`);
      }
    });
  }

  /** With `effect:`, `deliverable_kinds` may not declare the effect record's kind. */
  private effectOwnKind(top: Scope, value: unknown): void {
    if (!Array.isArray(value)) return;
    value.forEach((item, i) => {
      if (isObj(item) && item.name === EFFECT_DELIVERABLE_KIND) {
        this.add(top, ["deliverable_kinds", i, "name"], `${q(EFFECT_DELIVERABLE_KIND)} is the kind of the effect record nexus writes; drop it from deliverable_kinds`);
      }
    });
  }

  /**
   * `measure_effect` across stages: only with an `effect:` block, on one stage
   * at most (each later one is refused); and an `effect:` block needs a stage
   * that sets it.
   */
  private measureEffect(top: Scope, drafts: StageDraft[], hasEffect: boolean): void {
    // A stage whose own key was refused (nothing runs, fan_out) is not counted again here.
    const setting = drafts.filter((d) => d.stage.measureEffect);
    if (!hasEffect) {
      for (const d of setting) {
        this.add(d.scope, ["measure_effect"], "measure_effect runs a card's measure from the preset's effect: block, and this preset has none");
        d.stage.measureEffect = false;
      }
      return;
    }
    if (setting.length === 0) {
      if (drafts.some((d) => d.raw.measure_effect === true)) return;
      this.add(top, ["effect"], "no stage has measure_effect: true, so no card's effect is ever measured");
      return;
    }
    for (const d of setting.slice(1)) {
      this.add(d.scope, ["measure_effect"], `measure_effect is already set on stage ${q(setting[0].stage.name)}; a card's effect is measured at one stage only`);
      d.stage.measureEffect = false;
    }
  }

  /** `operator.protect` names only stages of this preset; checked once the stage names are known. */
  private operatorProtect(top: Scope, operator: OperatorConfig, drafts: StageDraft[]): void {
    const names = drafts.map((d) => d.stage.name);
    const bad = operator.protect.find((p) => !names.includes(p));
    if (bad === undefined) return;
    this.add(top, ["operator", "protect"], `operator.protect names ${q(bad)}, which is not a stage of this preset; its stages are ${names.join(", ")}`);
  }

  // ── Stages, pass 1: each stage on its own ────────────────────────────────

  private stages(items: unknown[]): StageDraft[] {
    const top: Scope = { base: [] };
    const drafts: StageDraft[] = [];
    const seen = new Map<string, { name: string; line: number | undefined }>();

    items.forEach((item, index) => {
      const base: YamlPath = ["stages", index];
      if (!isObj(item)) {
        this.add(top, base, `a stage is a mapping with name, advance_on, and executor or tracks; got ${describe(item)}`);
        drafts.push(this.emptyDraft(index, `stages[${index}]`, {}, false));
        return;
      }
      const label = typeof item.name === "string" && item.name !== "" ? item.name : `stages[${index}]`;
      const scope: Scope = { stage: label, base };
      const problem = stageNameProblem(item.name);
      let nameOk = problem === null;
      if (problem !== null) this.add(scope, ["name"], problem);
      if (nameOk) {
        const name = item.name as string;
        const key = name.toLowerCase();
        const line = this.sink.locate([...base, "name"])?.line;
        const earlier = seen.get(key);
        if (earlier !== undefined) {
          const same = earlier.name === name ? "is already used" : `collides with ${q(earlier.name)} (stage names are compared ignoring case)`;
          const where = earlier.line === undefined ? "" : ` on line ${earlier.line}`;
          this.add(scope, ["name"], `stage name ${q(name)} ${same}${where}`);
          nameOk = false;
        } else {
          seen.set(key, { name, line });
        }
      }
      drafts.push(this.stage(index, label, scope, item, nameOk));
    });

    this.pass2(drafts);
    this.keepBranchNeedsGitClone(drafts);
    this.releaseLeavesSomethingToGiveBack(drafts);
    this.everyRunOwnsItsClone(drafts);
    this.skipIfNotOnLastStage(drafts);
    this.skipIfTrack(drafts);
    return drafts;
  }

  private emptyDraft(index: number, name: string, raw: Obj, nameOk: boolean): StageDraft {
    const provider = this.boardProvider ?? noWorkspace();
    return {
      stage: {
        name,
        index,
        work: { kind: "none" },
        workspaceProvider: null,
        effectiveWorkspaceProvider: provider,
        join: null,
        advanceOn: "manual",
        confirmedBy: null,
        confirmationTimeoutSecs: null,
        confirmCheck: null,
        unblock: null,
        concurrency: null,
        concurrencySource: "unset",
        startSpacingSecs: null,
        expectedMemoryBytes: null,
        stageSlots: null,
        epicSlots: null,
        maxVisits: null,
        depsMustReachTerminal: false,
        newCardPosition: "bottom",
        requires: [],
        requiresFields: [],
        produces: [],
        requireReport: false,
        onOutcome: {},
        postConditions: [],
        preflight: [],
        confirmationBeforeReverse: false,
        reverseUnattended: false,
        releaseWorkspace: false,
        keepBranch: null,
        commitDeliverables: false,
        rebaseOnStart: false,
        removeBuildOutput: false,
        touchesFrom: null,
        skipIf: null,
        measureEffect: false,
      },
      scope: { stage: name, base: ["stages", index] },
      raw,
      nameOk,
      modeOk: false,
      singleType: null,
      tracks: [],
    };
  }

  private stage(index: number, label: string, scope: Scope, raw: Obj, nameOk: boolean): StageDraft {
    const draft = this.emptyDraft(index, label, raw, nameOk);
    draft.scope = scope;
    const stage = draft.stage;
    this.checkKeys(scope, [], raw, STAGE_KEYS, LEGACY_STAGE_KEYS);

    let advanceOn: AdvanceOn | null = null;
    if (raw.advance_on === undefined) this.add(scope, ["advance_on"], `advance_on is required: ${ADVANCE_ON.join(", ")}`);
    else advanceOn = this.oneOf(scope, ["advance_on"], raw.advance_on, ADVANCE_ON);
    if (advanceOn !== null) stage.advanceOn = advanceOn;

    stage.workspaceProvider = this.provider(scope, ["workspace_provider"], raw.workspace_provider);
    stage.effectiveWorkspaceProvider = stage.workspaceProvider ?? this.boardProvider ?? noWorkspace();

    // What runs here: nothing, one executor, or tracks.
    const hasExecutor = has(raw, "executor");
    const hasTracks = has(raw, "tracks");
    if (hasExecutor && hasTracks) {
      this.add(scope, ["tracks"], "a stage holds either executor or tracks, not both");
    } else if (!hasExecutor && !hasTracks) {
      this.add(scope, ["executor"], "a stage needs executor or tracks; write executor: null for a stage where nothing runs");
    }
    if (has(raw, "mode") && !hasTracks) this.add(scope, ["mode"], "mode belongs with tracks:, and this stage has none");
    if (has(raw, "default_track") && !hasTracks) this.add(scope, ["default_track"], "default_track belongs with tracks:, and this stage has none");

    if (hasTracks) {
      this.tracks(draft, raw);
    } else if (hasExecutor && raw.executor !== null) {
      const executor = this.executor(scope, ["executor"], raw.executor, "stage");
      if (executor !== null) {
        stage.work = { kind: "single", executor };
        draft.singleType = executor.type;
      }
    }
    const nothingRuns = hasExecutor && !hasTracks && raw.executor === null;

    // join is checked against its neighbours in pass 2.
    if (has(raw, "join")) {
      stage.join = this.oneOf<JoinMode>(scope, ["join"], raw.join, JOIN_MODES);
    }

    // advance_on and its confirmation.
    if (advanceOn === "external_confirmation") {
      if (typeof raw.confirmed_by !== "string" || !EVENT_NAME.test(raw.confirmed_by)) {
        this.add(scope, ["confirmed_by"], `advance_on: external_confirmation needs confirmed_by: <domain event name>; got ${describe(raw.confirmed_by)}`);
      } else {
        stage.confirmedBy = raw.confirmed_by;
      }
      stage.confirmationTimeoutSecs = this.duration(scope, ["confirmation_timeout"], raw.confirmation_timeout);
      stage.confirmCheck = this.confirmCheck(scope, raw.confirm_check);
    } else {
      if (has(raw, "confirmed_by")) this.add(scope, ["confirmed_by"], "confirmed_by is only for advance_on: external_confirmation");
      if (has(raw, "confirmation_timeout")) {
        this.add(scope, ["confirmation_timeout"], "confirmation_timeout is only for advance_on: external_confirmation");
      }
      if (has(raw, "confirm_check")) this.add(scope, ["confirm_check"], "confirm_check is only for advance_on: external_confirmation");
    }
    this.stageUnblock(scope, stage, raw);

    this.concurrency(scope, stage, raw.concurrency);
    stage.startSpacingSecs = this.nonNegativeInt(scope, ["start_spacing_secs"], raw.start_spacing_secs);
    stage.expectedMemoryBytes = this.expectedMemory(scope, raw.expected_memory);
    stage.stageSlots = this.positiveInt(scope, ["stage_slots"], raw.stage_slots);
    stage.epicSlots = this.positiveInt(scope, ["epic_slots"], raw.epic_slots);
    stage.maxVisits = this.maxVisits(scope, raw.max_visits);
    stage.depsMustReachTerminal = this.bool(scope, ["deps_must_reach_terminal"], raw.deps_must_reach_terminal);
    stage.requireReport = this.bool(scope, ["require_report"], raw.require_report);
    stage.confirmationBeforeReverse = this.bool(scope, ["confirmation_before_reverse"], raw.confirmation_before_reverse);
    stage.reverseUnattended = this.bool(scope, ["reverse_unattended"], raw.reverse_unattended);
    this.releaseWorkspace(scope, stage, raw.release_workspace);
    if (raw.new_card_position !== undefined && raw.new_card_position !== null) {
      stage.newCardPosition = this.oneOf(scope, ["new_card_position"], raw.new_card_position, ["top", "bottom"] as const) ?? "bottom";
    }
    stage.requires = this.kindList(scope, ["requires"], raw.requires);
    stage.requiresFields = this.fieldList(scope, ["requires_fields"], raw.requires_fields);
    stage.produces = this.kindList(scope, ["produces"], raw.produces);
    stage.postConditions = this.postConditions(scope, raw.post_conditions, stage.produces);
    stage.preflight = this.preflight(scope, raw.preflight);

    if (nothingRuns) {
      if (advanceOn !== null && advanceOn !== "manual") {
        this.add(scope, ["advance_on"], `${NOTHING_RUNS}, so it advances only by hand: advance_on: manual`);
      }
      for (const key of NOTHING_RUNS_KEYS) if (has(raw, key)) this.add(scope, [key], NOTHING_RUNS);
    }
    const runsRoster = draft.singleType === "roster" || draft.tracks.some((t) => t.type === "roster");
    if (stage.releaseWorkspace && (hasTracks || (hasExecutor && raw.executor !== null)) && runsRoster) {
      this.add(scope, ["release_workspace"], RELEASE_NEEDS_SCRIPTS);
    }
    if (draft.singleType === "script") {
      if (stage.requireReport) this.add(scope, ["require_report"], NO_REPORT);
    }
    const scriptTrack = draft.tracks.find((t) => t.type === "script");
    if (scriptTrack !== undefined) {
      const t = q(scriptTrack.track.name);
      if (stage.requireReport) this.add(scope, ["require_report"], `require_report applies to every track, and track ${t} runs a script: ${NO_REPORT}`);
      if (has(raw, "on_outcome")) this.add(scope, ["on_outcome"], `on_outcome applies to every track, and track ${t} runs a script: ${NO_REPORT}`);
    }
    this.commitDeliverables(draft, raw, nothingRuns);
    this.rebaseOnStart(draft, raw, nothingRuns);
    this.mergeQueueStage(draft, raw);
    if (has(raw, "merge_dependencies")) stage.mergeDependencies = this.bool(scope, ["merge_dependencies"], raw.merge_dependencies);
    this.removeBuildOutput(draft, raw, nothingRuns);
    this.touchesFrom(draft, raw, nothingRuns, hasTracks || hasExecutor);
    this.skipIf(draft, raw, nothingRuns, advanceOn);
    this.stageMeasureEffect(draft, raw, nothingRuns);
    return draft;
  }

  /** `measure_effect`: a boolean, default false; true only on a stage that runs something and is not `fan_out`. The preset-wide rules are `measureEffect`'s. */
  private stageMeasureEffect(draft: StageDraft, raw: Obj, nothingRuns: boolean): void {
    const { stage, scope } = draft;
    const rel = ["measure_effect"];
    stage.measureEffect = this.bool(scope, rel, raw.measure_effect);
    if (!stage.measureEffect) return;
    if (nothingRuns || stage.work.kind === "none") {
      this.add(scope, rel, "measure_effect measures a card's effect after a successful run of this stage, and nothing runs in this stage");
      stage.measureEffect = false;
    } else if (stage.work.kind === "tracks" && stage.work.mode === "fan_out") {
      this.add(scope, rel, "measure_effect is not for a fan_out stage: its tracks' results are joined, and no one run's success measures the card's effect");
      stage.measureEffect = false;
    }
  }

  /**
   * `skip_if: { fields?, has?, lacks?, track? }`: declared card fields, each
   * mapped to a value or a non-empty list of values (a select field's among its
   * options), and declared deliverable kinds, each once and never under both. At
   * least one condition (`track` is not one), on a stage that runs something and
   * advances on `executor_success`. `track` is a non-blank string here; that it
   * names a track of the next stage is `skipIfTrack`'s check. `stage.skipIf` is
   * set only from a rule with no issue.
   */
  private skipIf(draft: StageDraft, raw: Obj, nothingRuns: boolean, advanceOn: AdvanceOn | null): void {
    const { stage, scope } = draft;
    const value = raw.skip_if;
    if (value === undefined || value === null) return;
    const at: YamlPath = ["skip_if"];
    if (!isObj(value)) {
      this.add(scope, at, `skip_if must be a mapping of fields, has and lacks; got ${describe(value)}`);
      return;
    }
    const before = this.sink.issues.length;
    this.checkKeys(scope, at, value, SKIP_IF_KEYS);

    const fields: SkipField[] = [];
    let written = 0;
    if (value.fields !== undefined && value.fields !== null) {
      if (!isObj(value.fields)) {
        this.add(scope, [...at, "fields"], `skip_if.fields must be a mapping of card field names to values; got ${describe(value.fields)}`);
      } else {
        for (const [name, raw] of Object.entries(value.fields)) {
          written++;
          const field = this.skipField(scope, [...at, "fields", name], name, raw);
          if (field !== null) fields.push(field);
        }
      }
    }
    const kinds = (key: "has" | "lacks"): string[] => {
      const out: string[] = [];
      const list = this.kindList(scope, [...at, key], value[key]);
      written += list.length;
      list.forEach((kind, i) => {
        if (out.includes(kind)) this.add(scope, [...at, key, i], `kind ${q(kind)} is listed twice`);
        else out.push(kind);
      });
      return out;
    };
    const has = kinds("has");
    const lacks = kinds("lacks");
    lacks.forEach((kind) => {
      if (has.includes(kind)) {
        const i = (value.lacks as unknown[]).indexOf(kind);
        this.add(scope, [...at, "lacks", i], `${q(kind)} is under both has and lacks, so the rule never holds`);
      }
    });
    let track: string | null = null;
    if (value.track !== undefined && value.track !== null) {
      if (typeof value.track === "string" && value.track.trim() !== "") track = value.track.trim();
      else this.add(scope, [...at, "track"], `skip_if.track names a track of the next stage; got ${describe(value.track)}`);
    }
    if (written === 0) {
      this.add(scope, at, "skip_if needs at least one condition (fields, has or lacks); an empty rule would skip every card");
    }
    if (nothingRuns) {
      this.add(scope, at, "skip_if is only for a stage that runs something; nothing runs at this stage, so there is nothing to skip");
    } else if (advanceOn !== null && advanceOn !== "executor_success") {
      this.add(
        scope,
        at,
        "skip_if moves the card on as a successful run would, so it is only for advance_on: executor_success; " +
          "at a manual or external_confirmation stage a person or an outside event decides the move",
      );
    }
    if (this.sink.issues.length === before) stage.skipIf = { fields, has, lacks, track };
  }

  /** One `skip_if.fields` entry; null when it has an issue. */
  private skipField(scope: Scope, rel: YamlPath, name: string, value: unknown): SkipField | null {
    let ok = true;
    if (UNIVERSAL_FIELDS.includes(name)) {
      this.add(scope, rel, `${q(name)} is a universal field every card has; skip_if names a card_fields entry`);
      ok = false;
    } else if (!this.fields.includes(name)) {
      const declared = this.fields.length === 0 ? "none are declared" : `card_fields: ${this.fields.join(", ")}`;
      this.add(scope, rel, `${q(name)} is not a declared card field (${declared})`);
      ok = false;
    }
    const shape = `a skip_if field takes a value or a non-empty list of values (strings or numbers); got ${describe(value)}`;
    const items: { raw: unknown; rel: YamlPath }[] = Array.isArray(value) ? value.map((raw, i) => ({ raw, rel: [...rel, i] })) : [{ raw: value, rel }];
    if (Array.isArray(value) && value.length === 0) {
      this.add(scope, rel, shape);
      return null;
    }
    const options = ok ? (this.fieldDecls.get(name)?.options ?? null) : null;
    const values: string[] = [];
    for (const item of items) {
      let text: string | null = null;
      if (typeof item.raw === "string") text = item.raw.trim();
      else if (typeof item.raw === "number" && Number.isFinite(item.raw)) text = String(item.raw);
      if (text === null) {
        this.add(scope, item.rel, Array.isArray(value) ? `a skip_if field value is a string or a number; got ${describe(item.raw)}` : shape);
        ok = false;
        continue;
      }
      if (text === "") {
        this.add(scope, item.rel, `a skip_if field value must not be blank; field ${q(name)}`);
        ok = false;
        continue;
      }
      if (options !== null && !options.includes(text)) {
        this.add(scope, item.rel, `${q(text)} is not an option of select field ${q(name)} (options: ${options.join(", ")})`);
        ok = false;
        continue;
      }
      values.push(text);
    }
    return ok ? { name, values } : null;
  }

  /**
   * `touches_from`: a declared deliverable kind the stage lists in `produces`,
   * on a stage where something runs (one executor or tracks).
   */
  private touchesFrom(draft: StageDraft, raw: Obj, nothingRuns: boolean, hasWork: boolean): void {
    const { stage, scope } = draft;
    const value = raw.touches_from;
    if (value === undefined || value === null) return;
    if (typeof value !== "string" || value.trim() === "") {
      this.add(scope, ["touches_from"], `touches_from must name a deliverable kind; got ${describe(value)}`);
      return;
    }
    if (nothingRuns || !hasWork) {
      this.add(scope, ["touches_from"], "touches_from is only for a stage that runs something: it reads a file a run attached");
      return;
    }
    if (!this.kinds.includes(value)) {
      const declared = this.kinds.length === 0 ? "none are declared" : `deliverable_kinds: ${this.kinds.join(", ")}`;
      this.add(scope, ["touches_from"], `${q(value)} is not a declared deliverable kind (${declared})`);
      return;
    }
    if (!stage.produces.includes(value)) {
      this.add(scope, ["touches_from"], `${q(value)} is not in this stage's produces; add it there so a run attaches it`);
      return;
    }
    stage.touchesFrom = value;
  }

  /**
   * `commit_deliverables`: a boolean, default false. True only on a stage that
   * runs something, and only where every run works in a `git-clone` workspace:
   * the stage's own provider, or each track's.
   */
  private commitDeliverables(draft: StageDraft, raw: Obj, nothingRuns: boolean): void {
    const { stage, scope } = draft;
    stage.commitDeliverables = this.bool(scope, ["commit_deliverables"], raw.commit_deliverables);
    if (!stage.commitDeliverables) return;
    if (nothingRuns || stage.work.kind === "none") {
      this.add(scope, ["commit_deliverables"], "commit_deliverables is only for a stage that runs something");
      return;
    }
    const why = (type: string, track: string | null) =>
      `commit_deliverables commits a run's deliverables in its git-clone workspace, and this stage${track === null ? "" : `'s track ${q(track)}`} works in a ${type} workspace`;
    if (stage.work.kind === "single") {
      const type = stage.effectiveWorkspaceProvider.type;
      if (type !== "git-clone") this.add(scope, ["commit_deliverables"], why(type, null));
      return;
    }
    for (const t of draft.tracks) {
      const type = t.track.effectiveWorkspaceProvider.type;
      if (type !== "git-clone") this.add(scope, ["commit_deliverables"], why(type, t.track.name));
    }
  }

  /**
   * `rebase_on_start`: a boolean, default false. True only on a stage that
   * runs something, not `fan_out`, and only where every run works in a
   * `git-clone` workspace (the stage's own provider, or each track's) whose
   * `fetch` is not `every_run`.
   */
  private rebaseOnStart(draft: StageDraft, raw: Obj, nothingRuns: boolean): void {
    const { stage, scope } = draft;
    const rel = ["rebase_on_start"];
    stage.rebaseOnStart = this.bool(scope, rel, raw.rebase_on_start);
    if (!stage.rebaseOnStart) return;
    if (nothingRuns || stage.work.kind === "none") {
      this.add(scope, rel, "rebase_on_start is only for a stage that runs something");
      return;
    }
    if (stage.work.kind === "tracks" && stage.work.mode === "fan_out") {
      this.add(scope, rel, "rebase_on_start rebases the card's one clone before a run, and a fan_out stage runs all its tracks at once in it");
      return;
    }
    const check = (provider: WorkspaceProvider, track: string | null): void => {
      if (provider.type !== "git-clone") {
        this.add(
          scope,
          rel,
          `rebase_on_start rebases a run's git-clone workspace onto start_point, and this stage${track === null ? "" : `'s track ${q(track)}`} works in a ${provider.type} workspace`,
        );
      } else if (provider.config.fetch === "every_run") {
        this.add(scope, rel, "fetch: every_run already starts every run from a new clone of start_point, so rebase_on_start has nothing to do; drop one");
      }
    };
    if (stage.work.kind === "single") {
      check(stage.effectiveWorkspaceProvider, null);
      return;
    }
    for (const t of draft.tracks) check(t.track.effectiveWorkspaceProvider, t.track.name);
  }

  /**
   * The preset-wide rules of `merge_dependencies`: a later
   * `deps_must_reach_terminal` stage ships, and it and every `git-clone` run
   * from it on work in the merging stages' clone, so what a card holds can be
   * checked there.
   */
  private mergeDependencies(drafts: readonly StageDraft[]): void {
    const merging = drafts.filter((d) => d.stage.mergeDependencies);
    if (merging.length === 0) return;
    const rel = ["merge_dependencies"];
    const gateAt = drafts.findIndex((d, i) => i > drafts.indexOf(merging[0]) && (d.stage.depsMustReachTerminal || stacksDependencies(d.stage)));
    const providers = (d: StageDraft): WorkspaceProvider[] =>
      d.stage.work.kind === "tracks" ? d.tracks.map((t) => t.track.effectiveWorkspaceProvider) : [d.stage.effectiveWorkspaceProvider];
    const clone = providers(merging[0])[0];
    const same = (p: WorkspaceProvider) => p.type === "git-clone" && clone !== undefined && providerKey(p) === providerKey(clone);
    for (const d of merging) {
      const { stage, scope } = d;
      const fanOut = stage.work.kind === "tracks" && stage.work.mode === "fan_out";
      if (stage.work.kind === "none" || fanOut) this.add(scope, rel, "merge_dependencies is only for a stage that runs one executor at a time");
      else if (!providers(d).every(same)) this.add(scope, rel, "merge_dependencies needs a git-clone workspace, the same one in every stage that sets it");
      else if (clone.config.push !== "stage") this.add(scope, rel, "merge_dependencies merges each dependency's pushed branch, so the git-clone needs push: stage");
      else if (clone.config.fetch === "every_run") this.add(scope, rel, "merge_dependencies keeps one clone, and fetch: every_run makes a new one each run");
    }
    const first = merging[0].scope;
    if (gateAt < 0) {
      this.add(first, rel, "merge_dependencies needs a later stage with deps_must_reach_terminal: true, or a merge_queue with stack_dependencies: true, where a card ships after its dependencies");
      return;
    }
    for (const d of merging) {
      if (drafts.indexOf(d) >= gateAt) this.add(d.scope, rel, "merge_dependencies is only for a stage before the first deps_must_reach_terminal stage after it");
    }
    const gate = drafts[gateAt];
    // A stacking queue may have skip_if: a card holding a dependency's commits is not let past it.
    if (gate.stage.work.kind === "none" || (gate.stage.skipIf !== null && !stacksDependencies(gate.stage))) {
      this.add(gate.scope, ["deps_must_reach_terminal"], "with merge_dependencies, what a card holds is checked when this stage runs: it must run something and have no skip_if");
    }
    drafts.slice(gateAt).forEach((d) => {
      if (d.stage.work.kind === "none") return;
      const all = providers(d);
      const bad = d === gate ? !all.every(same) : all.some((p) => p.type === "git-clone" && !same(p));
      if (bad) this.add(d.scope, ["workspace_provider"], "with merge_dependencies, this stage must work in the same git-clone as the merging stages");
    });
  }

  /**
   * `stack_dependencies` and `touch_lock.stack`: a stacking queue is where a card that built on a
   * dependency's branch ships, and a stacking lock ends at one.
   */
  private stacking(top: Scope, drafts: readonly StageDraft[], parentReset: Preset["parentReset"], lock: TouchLockConfig | null): void {
    const merging = drafts.findIndex((d) => d.stage.mergeDependencies);
    for (const [i, d] of drafts.entries()) {
      if (!stacksDependencies(d.stage)) continue;
      const rel = ["executor", "stack_dependencies"];
      if (merging < 0 || merging > i) {
        this.add(d.scope, rel, "stack_dependencies needs an earlier stage with merge_dependencies: true");
        continue;
      }
      if (parentReset === null) this.add(d.scope, rel, "stack_dependencies needs parent_reset, which redoes a card whose dependency is sent back");
      const gated = drafts.slice(merging + 1, i + 1).find((s) => s.stage.depsMustReachTerminal);
      if (gated !== undefined) {
        this.add(gated.scope, ["deps_must_reach_terminal"], "a card cannot queue behind its dependency with deps_must_reach_terminal before the stack_dependencies queue");
      }
    }
    if (lock?.stack !== true) return;
    const from = drafts.findIndex((d) => d.stage.name === lock.from);
    const until = drafts.findIndex((d) => d.stage.name === lock.until);
    if (until < 0 || !stacksDependencies(drafts[until].stage)) {
      this.add(top, ["touch_lock", "stack"], "touch_lock.stack needs until: to name a merge_queue stage with stack_dependencies: true");
    } else if (drafts.slice(from, until).some((d) => d.stage.depsMustReachTerminal)) {
      this.add(top, ["touch_lock", "stack"], "touch_lock.stack cannot have a deps_must_reach_terminal stage inside the lock");
    }
  }

  /** `remove_build_output`: a boolean, default false; true only on a stage that runs something and is not `fan_out`. */
  private removeBuildOutput(draft: StageDraft, raw: Obj, nothingRuns: boolean): void {
    const { stage, scope } = draft;
    const rel = ["remove_build_output"];
    stage.removeBuildOutput = this.bool(scope, rel, raw.remove_build_output);
    if (!stage.removeBuildOutput) return;
    if (nothingRuns || stage.work.kind === "none") {
      this.add(scope, rel, "remove_build_output is only for a stage that runs something");
    } else if (stage.work.kind === "tracks" && stage.work.mode === "fan_out") {
      this.add(
        scope,
        rel,
        "remove_build_output removes build output from the card's one workspace when a run ends, and a fan_out stage's other tracks may still be using it",
      );
    }
  }

  /** An `external_confirmation` stage's `confirm_check`: null when absent or null. */
  private confirmCheck(scope: Scope, value: unknown): ConfirmCheck | null {
    if (value === undefined || value === null) return null;
    const rel = ["confirm_check"];
    if (!isObj(value)) {
      this.add(scope, rel, `confirm_check must be a mapping { command, every?, timeout_secs? } or null; got ${describe(value)}`);
      return null;
    }
    this.checkKeys(scope, rel, value, CONFIRM_CHECK_KEYS);
    const command = typeof value.command === "string" && value.command.trim() !== "" ? value.command : null;
    if (command === null) this.add(scope, [...rel, "command"], "confirm_check needs command: <shell line>");
    const every = this.duration(scope, [...rel, "every"], value.every);
    const timeout = this.positiveInt(scope, [...rel, "timeout_secs"], value.timeout_secs);
    const onFailure = this.unblock(scope, [...rel, "on_failure"], value.on_failure);
    if (command === null) return null;
    return {
      command,
      everySecs: every ?? DEFAULT_CONFIRM_CHECK_EVERY_SECS,
      timeoutSecs: timeout ?? DEFAULT_CONFIRM_CHECK_TIMEOUT_SECS,
      onFailure,
    };
  }

  /**
   * The stage's `unblock`, then the rules that tie it to the stage and its
   * check's `on_failure`: `hide: [event]` only where a confirming event exists,
   * and never a hide with no command beside it, so no needs list is empty.
   */
  private stageUnblock(scope: Scope, stage: Stage, raw: Obj): void {
    const written = this.unblock(scope, ["unblock"], raw.unblock);
    stage.unblock = written;
    const own = isObj(raw.unblock) && Array.isArray(raw.unblock.hide) ? raw.unblock.hide : [];
    if (stage.advanceOn !== "external_confirmation") {
      own.forEach((name, i) => {
        if (name === "event") {
          this.add(
            scope,
            ["unblock", "hide", i],
            `hide: [event] hides the confirming event's command, and this stage has advance_on: ${stage.advanceOn}, which records no event`,
          );
        }
      });
    }
    // Counted as written, so a refused command is not reported again as missing.
    const writtenCount = (block: unknown) => (isObj(block) && Array.isArray(block.commands) ? block.commands.length : 0);
    const ownCommands = writtenCount(raw.unblock);
    if (written !== null && written.hide.length > 0 && ownCommands === 0) {
      this.add(scope, ["unblock", "hide"], "unblock hides built-in suggestions, so it needs commands: [<shell line>, …] to offer instead; a needs list is never empty");
    }
    const onFailure = stage.confirmCheck?.onFailure ?? null;
    const check = isObj(raw.confirm_check) ? raw.confirm_check.on_failure : undefined;
    if (onFailure !== null && onFailure.hide.length > 0 && writtenCount(check) === 0 && ownCommands === 0) {
      this.add(
        scope,
        ["confirm_check", "on_failure", "hide"],
        "on_failure hides built-in suggestions, so it or the stage's unblock needs commands: [<shell line>, …] to offer instead; a needs list is never empty",
      );
    }
  }

  /**
   * A `{ commands?, hide? }` block (stage `unblock`, `confirm_check.on_failure`):
   * null when absent, null, or both lists empty. `hide` keeps its written
   * order, each name once.
   */
  private unblock(scope: Scope, rel: YamlPath, value: unknown): Unblock | null {
    if (value === undefined || value === null) return null;
    const key = String(rel[rel.length - 1]);
    if (!isObj(value)) {
      this.add(scope, rel, `${key} must be a mapping { commands?: [<shell line>, …], hide?: [<suggestion>, …] } or null; got ${describe(value)}`);
      return null;
    }
    this.checkKeys(scope, rel, value, UNBLOCK_KEYS);
    const commands: string[] = [];
    if (value.commands !== undefined && value.commands !== null) {
      if (!Array.isArray(value.commands)) {
        this.add(scope, [...rel, "commands"], `must be a list of shell lines; got ${describe(value.commands)}`);
      } else {
        value.commands.forEach((command: unknown, i: number) => {
          const at = [...rel, "commands", i];
          if (typeof command !== "string") {
            this.add(scope, at, `must be a shell line (a string); got ${describe(command)}`);
          } else if (command.trim() === "") {
            this.add(scope, at, "must be a shell line; got a blank one");
          } else if (/[\r\n]/.test(command)) {
            this.add(scope, at, "must be one line: a command may not contain a line break");
          } else {
            const issues = unblockPlaceholderIssues(command);
            for (const message of issues) this.add(scope, at, message);
            if (issues.length === 0) commands.push(command);
          }
        });
      }
    }
    const hide: UnblockSuggestion[] = [];
    if (value.hide !== undefined && value.hide !== null) {
      if (!Array.isArray(value.hide)) {
        this.add(scope, [...rel, "hide"], `must be a list of suggestion names (${UNBLOCK_SUGGESTIONS.join(", ")}); got ${describe(value.hide)}`);
      } else {
        value.hide.forEach((name: unknown, i: number) => {
          if (typeof name !== "string" || !(UNBLOCK_SUGGESTIONS as readonly string[]).includes(name)) {
            this.add(scope, [...rel, "hide", i], `must be one of ${UNBLOCK_SUGGESTIONS.join(", ")}; got ${describe(name)}`);
          } else if (!hide.includes(name as UnblockSuggestion)) {
            hide.push(name as UnblockSuggestion);
          }
        });
      }
    }
    return commands.length === 0 && hide.length === 0 ? null : { commands, hide };
  }

  private duration(scope: Scope, rel: YamlPath, value: unknown): number | null {
    if (value === undefined || value === null) return null;
    const match = typeof value === "string" ? DURATION.exec(value) : null;
    const amount = match === null ? 0 : Number(match[1]);
    if (match === null || amount <= 0) {
      this.add(scope, rel, `must be a positive duration such as 30m, 12h or 7d (units s, m, h, d), or null; got ${describe(value)}`);
      return null;
    }
    return amount * DURATION_SECS[match[2]];
  }

  private postConditions(scope: Scope, value: unknown, produces: readonly string[]): PostCondition[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
      this.add(scope, ["post_conditions"], `must be a list; got ${describe(value)}`);
      return [];
    }
    const out: PostCondition[] = [];
    value.forEach((item, i) => {
      const rel = ["post_conditions", i];
      if (!isObj(item)) {
        this.add(scope, rel, `a post-condition is a mapping { deliverable_kind, non_empty?, sections?, unless? }; got ${describe(item)}`);
        return;
      }
      this.checkKeys(scope, rel, item, POST_CONDITION_KEYS);
      const kind = item.deliverable_kind;
      const nonEmpty = this.bool(scope, [...rel, "non_empty"], item.non_empty);
      const sections = this.stringList(scope, [...rel, "sections"], item.sections);
      const unless = this.postConditionUnless(scope, [...rel, "unless"], item.unless, kind, produces);
      if (typeof kind !== "string" || kind === "") {
        this.add(scope, [...rel, "deliverable_kind"], `a post-condition needs deliverable_kind; got ${describe(kind)}`);
      } else if (!produces.includes(kind)) {
        this.add(scope, [...rel, "deliverable_kind"], `post-condition on kind ${q(kind)}, which this stage does not list in produces`);
      } else {
        out.push({ deliverableKind: kind, nonEmpty, sections, ...(unless === null ? {} : { unless }) });
      }
    });
    return out;
  }

  /** `unless` of the post-condition on `ownKind`: null when absent, null or malformed. */
  private postConditionUnless(scope: Scope, rel: YamlPath, value: unknown, ownKind: unknown, produces: readonly string[]): PostConditionUnless | null {
    if (value === undefined || value === null) return null;
    if (!isObj(value)) {
      this.add(scope, rel, `unless is a mapping { deliverable_kind, line, needs_files }; got ${describe(value)}`);
      return null;
    }
    this.checkKeys(scope, rel, value, UNLESS_KEYS);
    const { deliverable_kind: kind, line, needs_files: files } = value;
    const kindProblem =
      typeof kind !== "string" || kind === ""
        ? `unless needs deliverable_kind; got ${describe(kind)}`
        : !produces.includes(kind)
          ? `unless on kind ${q(kind)}, which this stage does not list in produces`
          : kind === ownKind
            ? `unless names another kind than the post-condition's own ${q(kind)}`
            : null;
    if (kindProblem !== null) this.add(scope, [...rel, "deliverable_kind"], kindProblem);
    const lineOk = typeof line === "string" && line !== "" && line.trim() === line && !/[\r\n]/.test(line);
    if (!lineOk) this.add(scope, [...rel, "line"], `unless needs line, the text one line starts with, with no space around it; got ${describe(line)}`);
    const filesProblem = typeof files !== "string" || files === "" ? `unless needs needs_files, a path in the card's workspace; got ${describe(files)}` : needsFilesProblem(files);
    if (filesProblem !== null) this.add(scope, [...rel, "needs_files"], filesProblem);
    if (kindProblem !== null || !lineOk || filesProblem !== null) return null;
    return { deliverableKind: kind as string, line, needsFiles: files as string };
  }

  private preflight(scope: Scope, value: unknown): PreflightProbe[] {
    const names = this.stringList(scope, ["preflight"], value);
    const out: PreflightProbe[] = [];
    names.forEach((name, i) => {
      if ((PREFLIGHT_PROBES as readonly string[]).includes(name)) out.push(name as PreflightProbe);
      else this.add(scope, ["preflight", i], `unknown probe ${q(name)} (probes: ${PREFLIGHT_PROBES.join(", ")})`);
    });
    return out;
  }

  // ── Tracks ───────────────────────────────────────────────────────────────

  private tracks(draft: StageDraft, raw: Obj): void {
    const scope = draft.scope;
    let mode: TrackMode | null = null;
    if (raw.mode === undefined) this.add(scope, ["mode"], "a stage with tracks needs mode: branch or mode: fan_out");
    else mode = this.oneOf(scope, ["mode"], raw.mode, TRACK_MODES);
    draft.modeOk = mode !== null;

    const items = raw.tracks;
    if (!Array.isArray(items)) {
      this.add(scope, ["tracks"], `tracks must be a list of tracks; got ${describe(items)}`);
      return;
    }
    if (items.length === 1) this.add(scope, ["tracks"], "a stage with one track is a stage; drop tracks: and give it an executor");
    else if (items.length === 0) this.add(scope, ["tracks"], "tracks is empty; a stage with tracks needs at least 2");

    const names = new Set<string>();
    items.forEach((item, j) => {
      const track = this.track(draft, j, item, names);
      if (track !== null) draft.tracks.push(track);
    });

    let defaultTrack: string | null = null;
    if (has(raw, "default_track") && raw.default_track !== null) {
      if (mode === "fan_out") {
        this.add(scope, ["default_track"], "default_track is only for a branch stage; a fan_out stage runs every track");
      } else if (typeof raw.default_track !== "string" || !names.has(raw.default_track)) {
        this.add(scope, ["default_track"], `default_track names no track of this stage (tracks: ${[...names].map(q).join(", ")}); got ${describe(raw.default_track)}`);
      } else {
        defaultTrack = raw.default_track;
      }
    }
    draft.stage.work = { kind: "tracks", mode: mode ?? "branch", tracks: draft.tracks.map((t) => t.track), defaultTrack };
  }

  private track(draft: StageDraft, j: number, item: unknown, names: Set<string>): TrackDraft | null {
    const stageScope = draft.scope;
    const rel: YamlPath = ["tracks", j];
    if (!isObj(item)) {
      this.add(stageScope, rel, `a track is a mapping with name and executor; got ${describe(item)}`);
      return null;
    }
    let name: string | null = null;
    if (typeof item.name !== "string" || !TRACK_NAME.test(item.name)) {
      this.add(stageScope, [...rel, "name"], `a track name is lowercase letters, digits and -, starting with a letter, at most 32 characters; got ${describe(item.name)}`);
    } else if (names.has(item.name)) {
      this.add(stageScope, [...rel, "name"], `track ${q(item.name)} is named twice in this stage`);
    } else {
      name = item.name;
      names.add(name);
    }
    const label = name ?? `tracks[${j}]`;
    const scope: Scope = { stage: stageScope.stage, track: label, base: [...stageScope.base, ...rel] };
    this.checkKeys(scope, [], item, TRACK_KEYS, LEGACY_STAGE_KEYS);

    const workspaceProvider = this.provider(scope, ["workspace_provider"], item.workspace_provider);
    const track: Track = {
      name: label,
      address: addressOf(draft.stage.name, label),
      executor: { type: "script", apply: "", reverse: "", timeoutSecs: null },
      workspaceProvider,
      effectiveWorkspaceProvider: workspaceProvider ?? draft.stage.effectiveWorkspaceProvider,
      onOutcome: {},
    };
    let type: "roster" | "script" | null = null;
    if (!has(item, "executor") || item.executor === null) {
      this.add(scope, ["executor"], "a track needs an executor (type: roster or type: script); it cannot be null");
    } else {
      const executor = this.executor(scope, ["executor"], item.executor, "track");
      if (executor !== null) {
        track.executor = executor;
        type = executor.type as "roster" | "script";
      }
    }
    if (name === null) return null;
    return { track, scope, raw: item, type };
  }

  // ── Executors ────────────────────────────────────────────────────────────

  private executor(scope: Scope, rel: YamlPath, value: unknown, where: "stage" | "track"): Executor | null {
    if (!isObj(value)) {
      const nullable = where === "stage" ? ", or null for a stage where nothing runs" : "";
      this.add(scope, rel, `executor must be a mapping with type: roster or type: script${nullable}; got ${describe(value)}`);
      return null;
    }
    const type = value.type;
    if (type === "capsule" || type === "formation") {
      this.add(scope, [...rel, "type"], COLLAPSED_TYPES);
      return null;
    }
    if (type === "script") return this.scriptExecutor(scope, rel, value);
    if (type === "merge_queue") {
      if (where === "stage") return this.mergeQueueExecutor(scope, rel, value);
      this.add(scope, [...rel, "type"], "a merge_queue executor is a stage's own, not a track's");
      return null;
    }
    if (type !== "roster") {
      const types = where === "stage" ? "roster, script or merge_queue" : "roster or script";
      this.add(scope, [...rel, "type"], `executor type must be ${types}; got ${describe(type)}`);
      return null;
    }

    // The inference keys get their own message rather than the unknown-key one, which would not say why.
    const { model: _model, effort: _effort, thinking: _thinking, ...rest } = value;
    this.checkKeys(scope, rel, rest, ROSTER_EXECUTOR_KEYS, LEGACY_EXECUTOR_KEYS);
    this.inferenceKeys(scope, rel, value);
    const ref = has(value, "roster") ? this.rosterRef(scope, [...rel, "roster"], value.roster) : null;
    if (!has(value, "roster")) this.add(scope, [...rel, "roster"], `a roster executor needs roster: ${ROSTER_FORMS_MESSAGE}`);

    let template: PendingRoster["template"] = null;
    if (!has(value, "template") || value.template === null) {
      this.add(scope, [...rel, "template"], MISSING_TEMPLATE_MESSAGE, [...scope.base, ...rel]);
    } else {
      const abs = this.filePath(scope, [...rel, "template"], value.template, "template");
      if (abs !== null) template = { abs, written: value.template as string };
    }
    const stageIntent = this.optString(scope, [...rel, "stage_intent"], value.stage_intent);
    let config: Obj = {};
    if (isObj(value.config)) config = value.config;
    else if (value.config !== undefined && value.config !== null) this.add(scope, [...rel, "config"], `must be a mapping; got ${describe(value.config)}`);
    const timeoutSecs = this.positiveInt(scope, [...rel, "timeout_secs"], value.timeout_secs);

    const executor: RosterExecutor = {
      type: "roster",
      roster: ref === null ? { kind: "roster", dir: "", file: "" } : { kind: "roster", dir: ref.abs, file: path.join(ref.abs, "roster.yaml") },
      template: { path: template?.abs ?? "", text: "", placeholders: [] },
      stageIntent,
      config,
      timeoutSecs,
    };
    this.pending.push({ scope, executor, ref, template });
    return executor;
  }

  /**
   * `executor.model`, `effort` and `thinking`, refused on every executor: the
   * capsule's manifest holds the defaults, and a roster member overrides them.
   */
  private inferenceKeys(scope: Scope, rel: YamlPath, value: Obj): void {
    for (const key of INFERENCE_KEYS) {
      if (has(value, key)) this.add(scope, [...rel, key], inferenceKeyMessage(key));
    }
  }

  private rosterRef(scope: Scope, rel: YamlPath, value: unknown): DraftRosterRef | null {
    if (!isObj(value)) {
      const written = typeof value === "string" ? `roster: ${q(value)} is not a roster. ` : "";
      this.add(scope, rel, `${written}${ROSTER_FORMS_MESSAGE}`);
      return null;
    }
    if (has(value, "manifest")) {
      const written = typeof value.manifest === "string" ? value.manifest : "";
      this.add(scope, [...rel, "manifest"], manifestFormMessage(written));
      return null;
    }
    if (has(value, "capsule") || has(value, "version")) {
      this.add(scope, has(value, "capsule") ? [...rel, "capsule"] : [...rel, "version"], INSTALLED_FORM_MESSAGE);
      return null;
    }
    if (!has(value, "path")) {
      this.add(scope, rel, ROSTER_FORMS_MESSAGE);
      return null;
    }
    const before = this.sink.issues.length;
    this.checkKeys(scope, rel, value, ["path"]);
    const abs = this.filePath(scope, [...rel, "path"], value.path, "a mur roster path");
    return abs === null || this.sink.issues.length > before ? null : { form: "path", abs };
  }

  private scriptExecutor(scope: Scope, rel: YamlPath, value: Obj): Executor | null {
    // The inference keys get their own message rather than the unknown-key one, which would not say why.
    const { model: _model, effort: _effort, thinking: _thinking, ...rest } = value;
    this.checkKeys(scope, rel, rest, SCRIPT_EXECUTOR_KEYS, LEGACY_EXECUTOR_KEYS);
    this.inferenceKeys(scope, rel, value);
    let ok = true;
    for (const key of ["apply", "reverse"] as const) {
      const body = value[key];
      if (typeof body !== "string" || body.trim() === "") {
        this.add(scope, [...rel, key], "a script executor needs both apply and reverse");
        ok = false;
      }
    }
    const timeoutSecs = this.positiveInt(scope, [...rel, "timeout_secs"], value.timeout_secs);
    // Only its type is checked: a preset without a purpose still loads, and `preset pack` and `preset verify` ask for one.
    this.optString(scope, [...rel, "purpose"], value.purpose);
    return ok ? { type: "script", apply: value.apply as string, reverse: value.reverse as string, timeoutSecs } : null;
  }

  private mergeQueueExecutor(scope: Scope, rel: YamlPath, value: Obj): Executor | null {
    this.checkKeys(scope, rel, value, MERGE_QUEUE_KEYS);
    let ok = true;
    for (const key of ["target", "check"] as const) {
      const body = value[key];
      if (typeof body !== "string" || body.trim() === "") {
        this.add(scope, [...rel, key], "a merge_queue executor needs both target and check");
        ok = false;
      }
    }
    const target = typeof value.target === "string" ? value.target : "";
    if (target.startsWith("-") || target.startsWith("refs/") || /[\s~^:?*[\\]|\.\./.test(target)) {
      this.add(scope, [...rel, "target"], `target names a branch of origin, such as main; got ${q(target)}`);
      ok = false;
    }
    const precheck = value.precheck ?? null;
    if (precheck !== null && (typeof precheck !== "string" || precheck.trim() === "")) {
      this.add(scope, [...rel, "precheck"], `precheck must be a shell command; got ${describe(precheck)}`);
      ok = false;
    }
    const timeoutSecs = this.positiveInt(scope, [...rel, "timeout_secs"], value.timeout_secs);
    const stack = this.bool(scope, [...rel, "stack_dependencies"], value.stack_dependencies);
    this.optString(scope, [...rel, "purpose"], value.purpose);
    return ok
      ? {
          type: "merge_queue",
          target,
          check: value.check as string,
          precheck: precheck as string | null,
          timeoutSecs,
          ...(stack ? { stackDependencies: true } : {}),
        }
      : null;
  }

  /** What a merge_queue stage needs, and the keys it has no use for. */
  private mergeQueueStage(draft: StageDraft, raw: Obj): void {
    if (draft.singleType !== "merge_queue") return;
    const { stage, scope } = draft;
    const provider = stage.effectiveWorkspaceProvider;
    if (provider.type !== "git-clone" || provider.config.fetch === "every_run") {
      this.add(scope, ["executor", "type"], "a merge_queue stage lands the card's branch, so it needs a git-clone workspace_provider without fetch: every_run");
    }
    for (const key of ["rebase_on_start", "commit_deliverables", "remove_build_output", "measure_effect", "require_report", "release_workspace", "touches_from", "post_conditions", "produces"]) {
      const written = raw[key];
      if (written === undefined || written === null || written === false || (Array.isArray(written) && written.length === 0)) continue;
      this.add(scope, [key], `${key} is not for a merge_queue stage`);
    }
  }

  // ── Stages, pass 2: rules between stages ─────────────────────────────────

  /** A skipped card moves to the next stage, so the last stage has no `skip_if`. */
  private skipIfNotOnLastStage(drafts: StageDraft[]): void {
    const last = drafts[drafts.length - 1];
    if (last === undefined || !has(last.raw, "skip_if") || last.raw.skip_if === null) return;
    this.add(last.scope, ["skip_if"], "skip_if is on the last stage, so a skipped card would have nowhere to go");
    last.stage.skipIf = null;
  }

  /**
   * A `skip_if.track` names one track of the next stage to enter: refused when
   * that stage has no tracks, is fan_out, or has no track by that name. A next
   * stage whose own `tracks` did not load (no valid mode, or no track list)
   * carries its own issues and gets none here.
   */
  private skipIfTrack(drafts: StageDraft[]): void {
    drafts.forEach((d, i) => {
      const t = d.stage.skipIf?.track;
      if (typeof t !== "string") return;
      const next = drafts[i + 1];
      if (next === undefined) return;
      const work = next.stage.work;
      if (has(next.raw, "tracks") && (!next.modeOk || work.kind !== "tracks")) return;
      let message: string | null = null;
      if (work.kind !== "tracks") {
        message = `skip_if.track ${q(t)} names a track of the next stage, and the next stage ${q(next.stage.name)} has no tracks`;
      } else if (work.mode === "fan_out") {
        message = `skip_if.track ${q(t)} names one track to enter, and the next stage ${q(next.stage.name)} is fan_out: a card there runs every track`;
      } else if (!work.tracks.some((track) => track.name === t)) {
        message = `skip_if.track ${q(t)} is not a track of the next stage ${q(next.stage.name)} (tracks: ${work.tracks.map((track) => q(track.name)).join(", ")})`;
      }
      if (message === null) return;
      this.add(d.scope, ["skip_if", "track"], message);
      d.stage.skipIf = null;
    });
  }

  /** `keep_branch` keeps a git-clone branch: refused on every stage that sets it when no stage or track uses `git-clone`. */
  private keepBranchNeedsGitClone(drafts: StageDraft[]): void {
    const gitClone = drafts.some(
      (d) =>
        d.stage.effectiveWorkspaceProvider.type === "git-clone" ||
        d.tracks.some((t) => t.track.effectiveWorkspaceProvider.type === "git-clone"),
    );
    if (gitClone) return;
    for (const d of drafts) {
      if (d.stage.keepBranch === null) continue;
      this.add(
        d.scope,
        ["release_workspace", "keep_branch"],
        "keep_branch keeps a git-clone workspace's branch in its source checkout, and no stage or track of this preset uses a git-clone workspace provider",
      );
    }
  }

  /**
   * `release_workspace` on a script stage gives back the card's workspaces under the
   * preset's other providers: refused when the stage (its own effective provider and its
   * tracks') works in every non-`none` provider the preset uses, compared by `providerKey`.
   */
  private releaseLeavesSomethingToGiveBack(drafts: StageDraft[]): void {
    const providersOf = (d: StageDraft): WorkspaceProvider[] =>
      [d.stage.effectiveWorkspaceProvider, ...d.tracks.map((t) => t.track.effectiveWorkspaceProvider)].filter((p) => p.type !== "none");
    const all = new Set(drafts.flatMap((d) => providersOf(d).map(providerKey)));
    for (const d of drafts) {
      if (!d.stage.releaseWorkspace || d.stage.work.kind === "none") continue;
      // A stage that runs a capsule or a team is refused in pass 1 already.
      if (d.singleType === "roster" || d.tracks.some((t) => t.type === "roster")) continue;
      const own = new Set(providersOf(d).map(providerKey));
      if ([...all].some((key) => !own.has(key))) continue;
      this.add(d.scope, ["release_workspace"], RELEASE_NOTHING_TO_GIVE_BACK);
    }
  }

  /**
   * A git-clone provider with `fetch: every_run` replaces the card's clone
   * before every run, so it must not share that clone: not between the tracks
   * of a fan_out stage, which run at once in it, and not with a git-clone
   * provider that keeps its clone, which a shared repo and base would give it.
   * Reads only `type`, and for git-clone only `fetch`, `repo` and `base`.
   */
  private everyRunOwnsItsClone(drafts: StageDraft[]): void {
    const top: Scope = { base: [] };
    const everyRun = (p: WorkspaceProvider): boolean => p.type === "git-clone" && p.config.fetch === "every_run";
    /** Where the provider a stage or track runs with is written: its own, else its stage's, else the board's. */
    interface Written {
      spec: WorkspaceProvider;
      scope: Scope;
      where: string;
    }
    const written: Written[] = [];
    const note = (spec: WorkspaceProvider, scope: Scope, where: string): void => {
      if (!written.some((w) => w.spec === spec)) written.push({ spec, scope, where });
    };
    for (const d of drafts) {
      const stageAt = d.stage.workspaceProvider !== null ? { scope: d.scope, where: `stage ${q(d.stage.name)}` } : { scope: top, where: "the board" };
      note(d.stage.effectiveWorkspaceProvider, stageAt.scope, stageAt.where);
      for (const t of d.tracks) {
        if (t.track.workspaceProvider !== null) note(t.track.workspaceProvider, t.scope, `stage ${q(d.stage.name)}, track ${q(t.track.name)}`);
        else note(t.track.effectiveWorkspaceProvider, stageAt.scope, stageAt.where);
      }
    }
    const reported = new Set<Written>();

    // (a) the tracks of a fan_out stage run at once in the card's one clone.
    for (const d of drafts) {
      if (!(d.modeOk && d.stage.work.kind === "tracks" && d.stage.work.mode === "fan_out")) continue;
      for (const t of d.tracks) {
        if (!everyRun(t.track.effectiveWorkspaceProvider)) continue;
        const w = written.find((x) => x.spec === t.track.effectiveWorkspaceProvider);
        if (w === undefined || reported.has(w)) continue;
        reported.add(w);
        this.add(
          w.scope,
          ["workspace_provider"],
          "fetch: every_run makes a new clone before every run, and a fan_out stage runs all its tracks at once in the card's one clone; " +
            "give each track a workspace_provider with its own base, or drop every_run",
        );
      }
    }

    // (b) two git-clone providers with the same repo and base share each card's clone.
    const clones = written.filter((w) => w.spec.type === "git-clone");
    const location = (p: WorkspaceProvider): string => JSON.stringify([p.config.repo ?? ".", p.config.base ?? "<parent>/<repo-name>-clones"]);
    for (const w of clones) {
      if (!everyRun(w.spec)) continue;
      const other = clones.find(
        (o) => o !== w && !everyRun(o.spec) && location(o.spec) === location(w.spec) && JSON.stringify(o.spec) !== JSON.stringify(w.spec),
      );
      if (other === undefined) continue;
      this.add(
        w.scope,
        ["workspace_provider"],
        `this git-clone provider has fetch: every_run and the same repo and base as the provider of ${other.where}, ` +
          "so the two would share each card's clone and every run here would remove the work there; give this one a base of its own",
      );
    }
  }

  private pass2(drafts: StageDraft[]): void {
    const addressable: AddressableStage[] = drafts.map((d) => ({
      name: d.nameOk ? d.stage.name : null,
      index: d.stage.index,
      tracks:
        d.stage.work.kind === "tracks" && d.modeOk
          ? { mode: d.stage.work.mode, names: d.tracks.map((t) => t.track.name), defaultTrack: d.stage.work.defaultTrack }
          : null,
    }));
    const isFanOut = (d: StageDraft | undefined) => d !== undefined && d.modeOk && d.stage.work.kind === "tracks" && d.stage.work.mode === "fan_out";
    const isBranch = (d: StageDraft) => d.modeOk && d.stage.work.kind === "tracks" && d.stage.work.mode === "branch";

    drafts.forEach((d, i) => {
      const { stage, scope, raw } = d;

      // join: on the stage right after a fan_out, and nowhere else.
      const prev = drafts[i - 1];
      if (isFanOut(prev)) {
        if (!has(raw, "join")) {
          this.add(scope, ["join"], `stage ${q(prev.stage.name)} fans out, so this stage joins its tracks and needs join: all or join: any`);
        }
      } else if (has(raw, "join")) {
        this.add(scope, ["join"], "join is only for the stage right after a fan_out stage");
      }
      if (isFanOut(d) && i === drafts.length - 1) {
        this.add(scope, ["mode"], "a fan_out stage needs a following stage to join its tracks");
      }

      // requires: some strictly earlier stage produces each kind.
      stage.requires.forEach((kind, k) => {
        if (this.kinds.includes(kind) && !drafts.slice(0, i).some((e) => e.stage.produces.includes(kind))) {
          this.add(scope, ["requires", k], `requires ${q(kind)} but no earlier stage produces it`);
        }
      });

      // Exits.
      const exitCtx = { addressable, stage: d, fanOutStage: isFanOut(d) };
      const runsReporter = stage.work.kind === "tracks" || d.singleType === "roster";
      if (has(raw, "on_outcome") && runsReporter && !d.tracks.some((t) => t.type === "script")) {
        stage.onOutcome = this.exits(scope, raw.on_outcome, { ...exitCtx, trackLevel: false, owner: stage.name });
      } else if (has(raw, "on_outcome") && d.singleType === "merge_queue") {
        stage.onOutcome = this.exits(scope, raw.on_outcome, { ...exitCtx, trackLevel: false, owner: stage.name });
        if (Object.values(stage.onOutcome).some((e) => e.kind === "chosen")) {
          this.add(scope, ["on_outcome"], "a merge_queue run attaches no deliverables, so it has no to_chosen exit");
        }
      } else if (has(raw, "on_outcome") && d.singleType === "script") {
        stage.onOutcome = this.exits(scope, raw.on_outcome, { ...exitCtx, trackLevel: false, owner: stage.name, scriptStage: true });
      }
      for (const t of d.tracks) {
        let own: OnOutcome = {};
        if (has(t.raw, "on_outcome")) {
          if (isFanOut(d)) {
            this.add(t.scope, ["on_outcome"], "on_outcome on a track is only for a branch stage; a fan_out stage's tracks all go to the join");
          } else if (t.type === "script") {
            this.add(t.scope, ["on_outcome"], NO_REPORT);
          } else if (t.type === "roster" && d.modeOk) {
            own = this.exits(t.scope, t.raw.on_outcome, { ...exitCtx, trackLevel: true, owner: t.track.address });
          }
        }
        t.track.onOutcome = { ...stage.onOutcome, ...own };
      }

      // A branch stage entered without a named track needs default_track.
      if (isBranch(d) && d.stage.work.kind === "tracks" && d.stage.work.defaultTrack === null && !has(raw, "default_track")) {
        const how = this.implicitEntry(drafts, i);
        if (how !== null) this.add(scope, ["default_track"], `${how}, and a branch stage needs default_track to know which track the card takes`);
      }
    });
  }

  /** How a card would enter branch stage `i` without naming a track, or null if it cannot. */
  private implicitEntry(drafts: StageDraft[], i: number): string | null {
    if (i === 0) return "new cards enter the first stage";
    const prev = drafts[i - 1];
    const prevWork = prev.stage.work;
    if (prevWork.kind === "tracks" && prev.modeOk && prevWork.mode === "fan_out") {
      return `the join after fan_out stage ${q(prev.stage.name)} enters this stage`;
    }
    const routed =
      prevWork.kind === "tracks"
        ? prev.tracks.length > 0 && prev.tracks.every((t) => routesTo(t.track.onOutcome.success))
        : routesTo(prev.stage.onOutcome.success);
    if (routed) return null;
    return `stage ${q(prev.stage.name)} advances into this stage without naming a track (it routes no on_outcome.success)`;
  }

  private exits(
    scope: Scope,
    value: unknown,
    ctx: { addressable: AddressableStage[]; stage: StageDraft; fanOutStage: boolean; trackLevel: boolean; owner: string; scriptStage?: boolean },
  ): OnOutcome {
    const out: OnOutcome = {};
    if (value === null || value === undefined) return out;
    if (!isObj(value)) {
      this.add(scope, ["on_outcome"], `on_outcome maps an outcome (${REPORT_OUTCOMES.join(", ")}) to an exit; got ${describe(value)}`);
      return out;
    }
    const stage = ctx.stage.stage;
    for (const key of Object.keys(value)) {
      const rel: YamlPath = ["on_outcome", key];
      if (!(REPORT_OUTCOMES as readonly string[]).includes(key)) {
        this.add(scope, rel, `unknown outcome ${q(key)} (outcomes: ${REPORT_OUTCOMES.join(", ")})`);
        continue;
      }
      const outcome = key as ReportOutcome;
      if (ctx.scriptStage === true && outcome !== "rejected") {
        this.add(scope, rel, SCRIPT_ROUTES_ONLY_REFUSAL);
        continue;
      }
      const entry = value[key];
      if (!isObj(entry)) {
        this.add(scope, rel, `${EXIT_SHAPE}; got ${describe(entry)}`);
        continue;
      }
      const before = this.sink.issues.length;
      this.checkKeys(scope, rel, entry, EXIT_ENTRY_KEYS);
      const forms = EXIT_FORMS.filter((k) => has(entry, k));
      if (forms.length !== 1) {
        if (this.sink.issues.length === before || forms.length > 1) this.add(scope, rel, EXIT_SHAPE);
        continue;
      }
      const form = forms[0];
      if (ctx.scriptStage === true && form !== "return_to") {
        this.add(scope, [...rel, form], SCRIPT_REFUSAL_RETURNS);
        continue;
      }
      const roundsAt: YamlPath = [...rel, "max_rounds"];
      const maxRounds = this.maxRounds(scope, roundsAt, entry.max_rounds);
      if (maxRounds !== null) {
        if (outcome === "success") {
          this.add(scope, roundsAt, "max_rounds caps a judge's loop, the exit an outcome other than success takes; success is not a round");
        } else if (form === "stall") {
          this.add(scope, roundsAt, "max_rounds caps an exit that sends the card back; a stall exit sends it nowhere, so it has no rounds to count");
        } else if (form === "to_chosen") {
          this.add(scope, roundsAt, "max_rounds caps an exit with one target; a to_chosen exit picks its target at run time, so it has no single trip to count");
        }
      }

      if (outcome === "success") {
        // A success that stalls would be a failure; it routes, or follows advance_on.
        if (form === "stall") {
          this.add(scope, [...rel, form], "success is routed with to: or return_to: <address>, or left to advance_on; it cannot stall");
          continue;
        }
        if (stage.advanceOn !== "executor_success") {
          this.add(scope, [...rel, form], `success is routed only on a stage that advances on executor_success; this one has advance_on: ${stage.advanceOn}`);
          continue;
        }
        if (ctx.fanOutStage && !ctx.trackLevel) {
          this.add(scope, [...rel, form], "a fan_out stage's success goes to the join on the next stage, so it cannot be routed");
          continue;
        }
      }

      let keepTrack = false;
      if (has(entry, "keep_track")) {
        const keep = entry.keep_track;
        if (keep === false) {
          this.add(scope, [...rel, "keep_track"], "omit keep_track instead; without it a return to a branch stage takes its default_track");
          continue;
        }
        if (keep !== true) {
          this.add(scope, [...rel, "keep_track"], `keep_track takes true; got ${describe(keep)}`);
          continue;
        }
        if (form !== "return_to") {
          this.add(scope, [...rel, "keep_track"], "keep_track goes with return_to: <branch stage>; it keeps the track the card last ran there");
          continue;
        }
        keepTrack = true;
      }

      if (form === "stall") {
        if (entry.stall === true) out[outcome] = { kind: "stall" };
        else if (entry.stall === false) this.add(scope, [...rel, "stall"], "omit the outcome instead; an outcome with no entry stalls");
        else this.add(scope, [...rel, "stall"], `stall takes true; got ${describe(entry.stall)}`);
        continue;
      }

      if (form === "to_chosen") {
        const chosen = this.chosenExit(scope, [...rel, "to_chosen"], entry.to_chosen, ctx);
        if (chosen !== null) out[outcome] = chosen;
        continue;
      }

      // An unquoted stage number reads as a YAML number; it gets the stage-number refusal.
      const text = typeof entry[form] === "number" ? String(entry[form]) : entry[form];
      if (typeof text !== "string") {
        this.add(scope, [...rel, form], `${form} takes an address, Stage or Stage.track; got ${describe(text)}`);
        continue;
      }
      if (keepTrack) {
        const named = parseAddress(text);
        if (named.track !== null) {
          this.add(scope, [...rel, form], `keep_track keeps the track the card last ran in ${q(named.stage)}, and ${q(text)} names one; drop one of them`);
          continue;
        }
      }
      const resolved = resolveIn(ctx.addressable, text, keepTrack ? { bareBranch: "stage" } : {});
      if (!resolved.ok) {
        this.add(scope, [...rel, form], resolved.message);
        continue;
      }
      const to = resolved.to;
      if (keepTrack && ctx.addressable.find((a) => a.name === to.stage)?.tracks?.mode !== "branch") {
        this.add(scope, [...rel, form], `keep_track is for a branch stage; ${q(to.stage)} is not one`);
        continue;
      }
      if (form === "return_to" && to.stageIndex >= stage.index) {
        this.add(scope, [...rel, form], `return_to names an earlier stage; ${q(to.stage)} is not earlier than ${q(stage.name)}, use to:`);
        continue;
      }
      const direction = directionOf(to, stage.index);
      if (maxRounds !== null && direction === "forward" && outcome !== "success") {
        this.add(
          scope,
          roundsAt,
          `max_rounds caps an exit that sends the card back or to its own stage; this one sends it forward to ${q(to.stage)}, so it never loops (use max_visits on a stage the loop enters)`,
        );
        continue;
      }
      const exit: Exit = { kind: "route", to, direction, written: form as "to" | "return_to", keepTrack, maxRounds, owner: ctx.owner };
      out[outcome] = exit;
    }
    return out;
  }

  /** A `to_chosen: { by, allowed }` value at `at`, or null when it is refused. */
  private chosenExit(
    scope: Scope,
    at: YamlPath,
    value: unknown,
    ctx: { addressable: AddressableStage[]; stage: StageDraft; fanOutStage: boolean; trackLevel: boolean },
  ): Extract<Exit, { kind: "chosen" }> | null {
    const stage = ctx.stage.stage;
    if (ctx.fanOutStage && !ctx.trackLevel) {
      this.add(scope, at, "a fan_out stage's exits are taken by its join, which has no one run's deliverable to choose from; route it with to: or return_to:");
      return null;
    }
    if (!isObj(value)) {
      this.add(scope, at, `to_chosen takes { by: <deliverable kind>, allowed: [<address>, …] }; got ${describe(value)}`);
      return null;
    }
    const before = this.sink.issues.length;
    this.checkKeys(scope, at, value, CHOSEN_KEYS);
    const by = value.by;
    if (typeof by !== "string" || by.trim() === "") {
      this.add(scope, [...at, "by"], `to_chosen.by names the deliverable kind whose file holds the choice; got ${describe(by)}`);
    } else if (!stage.produces.includes(by)) {
      this.add(
        scope,
        [...at, "by"],
        `to_chosen.by is ${q(by)}, which stage ${q(stage.name)} does not produce; the deliverable that chooses must be one this stage attaches (add it to produces)`,
      );
    }
    const list = value.allowed;
    const allowed: ChosenAddress[] = [];
    if (!Array.isArray(list) || list.length < 2) {
      this.add(
        scope,
        [...at, "allowed"],
        `to_chosen.allowed lists two or more addresses the deliverable may choose from (with one, write to: <address>); got ${describe(list)}`,
      );
    } else {
      // Each place once, by where it resolves: two spellings of one place are one place.
      const seen = new Map<string, string>();
      list.forEach((item: unknown, k: number) => {
        const where: YamlPath = [...at, "allowed", k];
        const text = typeof item === "number" ? String(item) : item;
        if (typeof text !== "string") {
          this.add(scope, where, `to_chosen.allowed entries are addresses, Stage or Stage.track; got ${describe(text)}`);
          return;
        }
        const resolved = resolveIn(ctx.addressable, text);
        if (!resolved.ok) {
          this.add(scope, where, resolved.message);
          return;
        }
        const to = resolved.to;
        const earlier = seen.get(to.address);
        if (earlier !== undefined) {
          this.add(
            scope,
            where,
            earlier === text ? `${q(text)} is listed twice` : `${q(earlier)} and ${q(text)} are both ${to.address}; list each place once`,
          );
          return;
        }
        seen.set(to.address, text);
        allowed.push({ written: text, to, direction: directionOf(to, stage.index) });
      });
    }
    if (this.sink.issues.length !== before) return null;
    return { kind: "chosen", by: by as string, allowed };
  }
}

export function validatePreset
(raw: Record<string, unknown>, ctx: ValidateContext): ValidateResult {
  return new Validator(ctx).run(raw);
}
