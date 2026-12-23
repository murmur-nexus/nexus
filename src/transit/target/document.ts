// The one JSON document every `nexus transit target` verb prints on stdout (schema 1),
// and its parts. Its keys come in a fixed order, and nothing in it holds a `--set`
// value or a value of the caller's environment. A value the cloned repository recorded is
// shown (`TargetParameter.value`).

import type { ErrorDocument } from "../json.js";
import type { StatusJson } from "../statusView.js";

export const TARGET_DOCUMENT_SCHEMA = 1 as const;

export const TARGET_VERBS = ["provision", "set", "mv", "retry", "status", "teardown"] as const;
export type TargetVerb = (typeof TARGET_VERBS)[number];

type HandOverKind = "scope" | "credential" | "readiness" | "install" | "daemon" | "clone" | "host-check";

/** Which environment a host check ran with: the start command's, a live daemon's, or the target's own. */
export type HostCheckEnvSource = "start-command" | "daemon" | "target";

/** A step left to a person, with the command to run on `runOn`. */
export interface HandOverItem {
  kind: HandOverKind;
  /** mur's code (`E-RUN-008`, `cgroup_host`, `program`, `E-REG-018`, …); null when there is none. */
  code: string | null;
  /** What it is about: the scope, the credential's name, the artifact or program; null when nothing narrower. */
  subject: string | null;
  why: string;
  /** The command that does it, verbatim; null when none is known. */
  command: string | null;
  /** The host to run it on. */
  runOn: string;
}

/** One readiness check, as mur worded it. */
export interface TargetCheck {
  /** The capsule's label (`manifest <path>`, …); null for a check of the host. */
  capsule: string | null;
  code: string;
  block: string | null;
  subject: string | null;
  message: string;
  fix: string | null;
}

export interface TargetReadiness {
  /** Whether mur doctor was asked at all: false when the mur cannot check capsule stages. */
  checked: boolean;
  verdict: "ready" | "refused";
  failed: TargetCheck[];
  warnings: TargetCheck[];
  /** The host's `cgroup_host`, read once; null when no doctor printed one. */
  cgroup: { ready: boolean; cause: string | null; fix: string | null; openFiles: { soft: number; hard: number } | null } | null;
}

export type OperatorState = "not-requested" | "waiting-for-person" | "running" | "failed" | "stopped";

export interface TargetOperatorJson {
  requested: boolean;
  state: OperatorState;
  /** Whether its capsule process is alive now. */
  running: boolean;
  name: string | null;
  door: string | null;
}

export interface TargetCapJson {
  maxCards: number | null;
  maxTokens: number | null;
  /** Distinct cards with a `card-claimed` event, archived ones included; null when the board was not read. */
  cardsStarted: number | null;
  /** Board input + output tokens; null when not read. */
  tokensUsed: number | null;
  /** Cards with an open `card-capped` item; null when the board was not read. */
  held: number | null;
}

export interface TargetStageJson {
  stage: string;
  cards: number;
  idle: number;
  running: number;
  awaiting: number;
  stalled: number;
}

export interface TargetSpendJson {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  runs: number;
  sessions: number;
  counted: number;
  notCounted: number;
}

/**
 * The control group a live daemon runs in, read from `/proc/<pid>/cgroup` (Linux only).
 * `unit`: its innermost `.service` or `.scope`, or null. `shared`: whether it is still the
 * group of the provision process that started the daemon, which one started in its own unit
 * (./ownUnit.ts) never is. `command`: when shared, the line a person runs to stop the daemon
 * and start it again under the systemd user unit `nexus-transit-<board>`; null otherwise.
 */
export interface TargetDaemonGroup {
  path: string;
  unit: string | null;
  shared: boolean;
  command: string | null;
}

/**
 * The last run of the preset's `host_check`, as `target provision` or `target set` ran it. `output`: the
 * check's last non-blank stdout and stderr lines (at most 40, each at most 500 characters),
 * `--set` values, credential values and URL passwords replaced; `truncated` when lines were
 * dropped. `log`: the whole raw output, on the target host only. `verdict` `not-run` when
 * the board's environment could not be built.
 */
export interface TargetHostCheck {
  command: string;
  timeoutSecs: number;
  at: number;
  durationMs: number;
  verdict: "passed" | "failed" | "timed-out" | "not-run";
  exitCode: number | null;
  signal: string | null;
  env: HostCheckEnvSource | null;
  output: string[];
  truncated: boolean;
  why: string | null;
  log: string;
}

/**
 * One install a repeat provision or a `set` ran again, because it did not finish the last time:
 * `subject` is the capsule's label, `what` the install command words, `detail` mur's last
 * line when it failed again (else null).
 */
export interface RetriedStep {
  step: "install";
  subject: string;
  what: string;
  result: "done" | "failed";
  detail: string | null;
}

/** The card `mv` and `retry` acted on, as the board holds it when the verb ends, and what the board's own command said. */
export interface TargetCardJson {
  /** `crd_…`. */
  id: string;
  number: number;
  stage: string;
  status: string;
  outcome: "done" | "nothing" | "dry-run";
  /** Who the board recorded. */
  by: string;
  /** What the board command printed on stdout, by line. */
  lines: string[];
  /** And on stderr. */
  warnings: string[];
}

/**
 * One parameter's name and where its value came from (`set`, `recorded`, `default-from`,
 * `default`). `value` is there only when provision took the value from the install record of
 * the repository it cloned, and never for a `path`: the value is committed there for anyone
 * who can read the repository. A URL's user name and password in it are hidden.
 */
export interface TargetParameter {
  name: string;
  source: string;
  value?: string | boolean | number;
}

export interface TargetLastProvision {
  at: number;
  readiness: TargetReadiness | null;
  handOver: HandOverItem[];
}

export interface TargetDocument {
  schema: typeof TARGET_DOCUMENT_SCHEMA;
  verb: TargetVerb;
  target: string;
  route: "local" | "command";
  board: string;
  boardId: string | null;
  project: string;
  /** The project the board folder is a clone of (`--repo`), as given; null for a board made without one. */
  repo: string | null;
  host: string;
  state: "ready" | "needs-person" | "archived";
  preset: { name: string; version: string | null } | null;
  parameters: TargetParameter[];
  changes: string[];
  /** What a repeat provision, or a `set`, ran again because it did not finish the last time, in preset order; `[]` for every other verb. */
  retried: RetriedStep[];
  /** The card `mv` or `retry` acted on; null for every other verb. */
  card: TargetCardJson | null;
  /**
   * `env`: the names of the variables the preset's `start_command` set for the running
   * daemon (`[]` without one), when provision started it; null otherwise. Never a value.
   * `group`: the running daemon's control group (TargetDaemonGroup); null when no daemon
   * runs or its group cannot be read (not Linux, `/proc` unreadable, the process gone).
   */
  daemon: { running: boolean; pid: number | null; env: string[] | null; group: TargetDaemonGroup | null };
  operator: TargetOperatorJson;
  cap: TargetCapJson;
  readiness: TargetReadiness | null;
  /** The last run of the preset's `host_check` (TargetHostCheck); null when the preset has none, or the verb ran none and keeps none. */
  hostCheck: TargetHostCheck | null;
  handOver: HandOverItem[];
  stages: TargetStageJson[] | null;
  needsYou: StatusJson["needsYou"] | null;
  spend: TargetSpendJson | null;
  lastProvision: TargetLastProvision | null;
}

/** What a local verb resolves with: its exit code and the document to print. */
export interface TargetResult {
  code: number;
  document: TargetDocument | ErrorDocument;
}

/** Whether `value` looks like a target document (as a command target's child prints it). */
export function isTargetDocument(value: unknown): value is TargetDocument {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return v.schema === TARGET_DOCUMENT_SCHEMA && typeof v.verb === "string" && (TARGET_VERBS as readonly string[]).includes(v.verb) && typeof v.board === "string";
}

/** Whether `value` is an error document `{ error: { code, message } }`. */
export function isErrorDocument(value: unknown): value is ErrorDocument {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const e = (value as Record<string, unknown>).error;
  return typeof e === "object" && e !== null && typeof (e as Record<string, unknown>).code === "string" && typeof (e as Record<string, unknown>).message === "string";
}
