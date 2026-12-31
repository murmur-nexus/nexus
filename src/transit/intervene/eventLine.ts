import {
  type BoardEvent,
  type DOMAIN_EVENT_KIND,
  type StoredEventKind,
} from "../board/index.js";
import { cleanText } from "../cleanText.js";
import { EVERY_RUN_SOURCE, formatLaunch, RERUN_FROM_MAIN_SOURCE } from "../run/index.js";
import { redactUrl } from "../workspace/index.js";
import { formatGB, formatSize } from "../resources/index.js";
import { isRecord } from "../../util.js";

// One line of words per board event, for `logs` and `show`. Every kind the
// board stores has a formatter here; a kind with none (one a newer nexus
// wrote) prints its payload as `key value` pairs. Nothing is cut: a long line
// wraps in the terminal. `--json` prints the stored record instead.

export type FormattedKind = StoredEventKind | typeof DOMAIN_EVENT_KIND;

/** A formatter's words: fields joined with ` · `, and who acted, printed last as `by <actor>`. */
interface EventDetail {
  fields: string[];
  actor?: string | null;
}

/** Receives `{}` when the payload is not an object. Pure; never throws. */
type EventFormatter = (payload: Record<string, unknown>, event: BoardEvent) => EventDetail;

type Payload = Record<string, unknown>;
type Part = string | null | undefined | false;

/** `YYYY-MM-DD HH:MM:SS UTC`. */
export function utcSecond(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

/** Board-held text on one line: each newline becomes ` ↵ `, then `cleanText`. */
export function eventText(text: string): string {
  return cleanText(text.replace(/\r?\n/g, " ↵ "));
}

/** Non-empty text, rendered; else null. */
function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? eventText(v) : null;
}

/**
 * `workspace-released`'s `keptBranch` as `kept on <ref> at <commit12>`, when
 * its `ref`, `commit` and `repo` are all non-empty strings (as `keptBranchFromPayload`).
 */
/** `workspace-released`'s `merged`: one `merged <ref> (<n>) in <target12>` per ref the trunk already held. */
function mergedParts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const parts: string[] = [];
  for (const m of value) {
    if (!isRecord(m)) continue;
    const ref = str(m.ref);
    const n = num(m.commits);
    const target = str(m.target);
    if (ref === null) continue;
    parts.push(`merged ${ref}${n === null ? "" : ` (${n})`}${target === null ? "" : ` in ${target.slice(0, 12)}`}`);
  }
  return parts;
}

/** `workspace-released`'s `ignoredUntracked`: `<n> ignored untracked path(s)`. */
function ignoredUntrackedPart(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const n = num(value.count);
  return n === null ? null : `${n} ignored untracked path(s)`;
}

function keptOn(v: unknown): string | null {
  if (!isRecord(v) || typeof v.repo !== "string" || v.repo === "") return null;
  const ref = str(v.ref);
  const commit = str(v.commit);
  return ref === null || commit === null ? null : `kept on ${ref} at ${commit.slice(0, 12)}`;
}

/** The first 12 characters of an object name, or `?`. */
function short(v: unknown): string {
  const text = str(v);
  return text === null ? "?" : text.slice(0, 12);
}

function num(v: unknown): string | null {
  return typeof v === "number" ? String(v) : null;
}

/** A non-empty list of strings or numbers, joined with `, `; else null. */
function list(v: unknown): string | null {
  if (!Array.isArray(v)) return null;
  const items = v.flatMap((x) => (typeof x === "string" ? [eventText(x)] : typeof x === "number" ? [String(x)] : []));
  return items.length === 0 ? null : items.join(", ");
}

/** The `path` of each record in `v`, for `list`. */
function paths(v: unknown): unknown[] {
  return Array.isArray(v) ? v.flatMap((x) => (isRecord(x) && typeof x.path === "string" ? [x.path] : [])) : [];
}

function count(v: unknown, word: string): string | null {
  return typeof v === "number" ? `${v} ${word}${v === 1 ? "" : "s"}` : null;
}

function secs(v: unknown): string | null {
  return typeof v === "number" ? `${v}s` : null;
}

function at(v: unknown): string | null {
  return typeof v === "number" && Number.isFinite(v) ? utcSecond(v) : null;
}

/** `launch 0.42s` from a ready event's `launchMs`; null when it has none. */
function launch(v: unknown): string | null {
  return typeof v === "number" && Number.isFinite(v) ? `launch ${formatLaunch(v)}` : null;
}

/** `capsule <name> <version>` of an installed capsule; null without a name. */
function installed(p: Payload): string | null {
  const capsule = str(p.capsule);
  const version = str(p.version);
  return capsule === null ? null : `capsule ${capsule}${version === null ? "" : ` ${version}`}`;
}

/** `model <id> (<modelFrom>)`: the model a capsule run launched with and where it came from; null when none is recorded. */
function runModel(p: Payload): string | null {
  const model = str(p.model);
  const from = str(p.modelFrom);
  return model === null ? null : `model ${model}${from === null ? "" : ` (${from})`}`;
}

/** `<key> <value> (<keyFrom>)`: an inference setting a capsule run launched with and where it came from; null when none is recorded. */
function runSetting(p: Payload, key: "effort" | "thinking"): string | null {
  const value = str(p[key]);
  const from = str(p[`${key}From`]);
  return value === null ? null : `${key} ${value}${from === null ? "" : ` (${from})`}`;
}

/**
 * One field per roster member a team start recorded in `memberSettings`, the entry member first:
 * `<name>: model <id> (<from>), effort <word> (<from>), thinking <v> (<from>)`, leaving out what
 * is null, or `<name>: model set by its capsule` when nothing is. None for an event without it.
 */
function memberFields(p: Payload): string[] {
  if (!Array.isArray(p.memberSettings)) return [];
  const members = p.memberSettings.filter((m): m is Payload => typeof m === "object" && m !== null && typeof (m as Payload).name === "string");
  const ordered = [...members.filter((m) => m.entry === true), ...members.filter((m) => m.entry !== true)];
  return ordered.map((m) => {
    const parts = [runModel(m), runSetting(m, "effort"), runSetting(m, "thinking")].filter((x): x is string => x !== null);
    return `${m.name as string}: ${parts.length === 0 ? "model set by its capsule" : parts.join(", ")}`;
  });
}

/** `<label> <value>`, or null when the value is. */
function label(text: string, value: string | null): string | null {
  return value === null ? null : `${text} ${value}`;
}

function quoted(v: unknown): string | null {
  const s = str(v);
  return s === null ? null : `"${s}"`;
}

function fields(...parts: Part[]): string[] {
  return parts.filter((p): p is string => typeof p === "string" && p !== "");
}

/** The lease address: `track` when it is text, else `stage`. */
function address(p: Payload): string | null {
  return str(p.track) ?? str(p.stage);
}

/** What a lease's expiry did to its card (`lease-expired`'s `effect`); null on an event written before it was recorded. */
function expiryWords(v: unknown): string | null {
  switch (v) {
    case "stalled":
      return "the card stalled";
    case "freed":
      return "the card is free again";
    case "kept":
      return "the card kept its status";
    case "gone":
      return "the card is not on the board";
    default:
      return null;
  }
}

function fence(p: Payload): string | null {
  return label("fence", num(p.fence));
}

/** The first of `sessionId`, `formationId` and `scriptId` that is text. */
function runId(p: Payload): string | null {
  return str(p.sessionId) ?? str(p.formationId) ?? str(p.scriptId);
}

/** `<from> → <to>`; a null `to` prints `nullTo`. Null when `from` is not text or `to` is neither text nor null. */
function arrow(from: unknown, to: unknown, nullTo: string): string | null {
  const f = str(from);
  if (f === null) return null;
  if (to === null) return `${f} → ${nullTo}`;
  const t = str(to);
  return t === null ? null : `${f} → ${t}`;
}

/** `<to>[.<track>]`. */
function withTrack(to: unknown, track: unknown): unknown {
  const t = str(to);
  const k = str(track);
  return t !== null && k !== null ? `${t}.${k}` : to;
}

/** `chosen by <kind> "<name>"`, when `chosenBy` is a record with string `kind` and `name`. */
function chosenBy(v: unknown): string | null {
  if (!isRecord(v)) return null;
  const kind = str(v.kind);
  const name = quoted(v.name);
  return kind === null || name === null ? null : `chosen by ${kind} ${name}`;
}

function exitWith(exit: unknown, direction: unknown): string | null {
  const e = str(exit);
  if (e === null) return null;
  const d = str(direction);
  return d === null ? `exit ${e}` : `exit ${e} (${d})`;
}

/** `confirmed by "<name>" (<event id>)`. */
function confirmedBy(p: Payload): string | null {
  const name = quoted(p.confirmedBy);
  const id = str(p.confirmationEventId);
  return name === null ? null : `confirmed by ${name}${id === null ? "" : ` (${id})`}`;
}

function actorOf(p: Payload): string | null {
  return str(p.actor);
}

const resolves = (p: Payload): string | null => label("resolves", str(p.resolves));
const stopped = (p: Payload): string | null => label("stopped", list(p.stopped));
const firstError = (p: Payload): string | null => label("first error", str(p.firstError));

/** `reverse output <path>` for each reverse script output a move recorded. */
function reverseOutputs(p: Payload): string[] {
  if (!Array.isArray(p.outputs)) return [];
  return p.outputs.flatMap((o) => {
    const out = isRecord(o) ? str(o.output) : null;
    return out === null ? [] : [`reverse output ${out}`];
  });
}

function reversedWords(v: unknown): string | null {
  if (!Array.isArray(v)) return null;
  const names = list(v);
  return names === null ? "no reverse script ran" : `reversed ${names}`;
}

// ── the fallback ────────────────────────────────────────────────────────────

function pairs(key: string, value: unknown): string[] {
  if (value === null || value === undefined) return [`${key} none`];
  if (typeof value === "string") return [value === "" ? `${key} ""` : `${key} ${eventText(value)}`];
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return [`${key} ${String(value)}`];
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${key} none`];
    if (value.some((x) => typeof x === "object" && x !== null)) return value.flatMap((x, i) => pairs(`${key}.${i}`, x));
    return [`${key} ${value.map((x) => (x === null || x === undefined ? "none" : typeof x === "string" ? eventText(x) : String(x))).join(", ")}`];
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Payload);
    if (entries.length === 0) return [`${key} none`];
    return entries.flatMap(([k, v]) => pairs(`${key}.${eventText(k)}`, v));
  }
  return [];
}

/**
 * A payload as `key value` fields, one per key in key order; nested objects
 * and arrays of objects are named by their path (`d.e`, `g.0.h`). Never JSON.
 */
export function formatPairs(value: unknown, prefix = ""): string[] {
  if (value === null || value === undefined) return [];
  if (typeof value !== "object") return typeof value === "string" ? [value === "" ? '""' : eventText(value)] : [String(value)];
  return Object.entries(value as Payload).flatMap(([k, v]) => pairs(`${prefix}${eventText(k)}`, v));
}

// ── the formatters ──────────────────────────────────────────────────────────

/** `formation-stop`, `capsule-done` and `script-done`: how the run ended. */
const runEnded: EventFormatter = (p) => {
  const exit = num(p.exitCode);
  const signal = str(p.signal);
  const end = exit !== null ? `exit ${exit}` : signal !== null ? `signal ${signal}` : "no exit status";
  const by = str(p.stoppedByTransit);
  return { fields: fields(address(p), fence(p), runId(p), end, by !== null && `stopped by transit (${by})`) };
};

/** `card-claimed`, capsule, formation or script. */
const claimed: EventFormatter = (p) => {
  const deadline = secs(p.deadlineSecs);
  const by = str(p.deadlineEnforcedBy);
  const workspace = p.workspace === null ? "no workspace" : label("workspace", str(p.workspace));
  const report = isRecord(p.report) ? label("report store", str(p.report.problem)) : null;
  return {
    fields: fields(
      address(p),
      label("visit", num(p.visit)),
      fence(p),
      runId(p),
      label("context", str(p.contextId)),
      deadline !== null && `deadline ${deadline}${by === null ? "" : ` (${by})`}`,
      workspace,
      report,
      label("output", str(p.output)),
    ),
  };
};

const SOURCE_WORDS: Readonly<Record<string, string>> = {
  report: "from the report",
  "exit-code": "from the exit code",
  "no-report": "no report filed",
  "refused-report": "report refused",
  "mur-refused": "mur unreadable",
  script: "from the script",
};

const CLEAR_CAUSE_WORDS: Readonly<Record<string, string>> = {
  stage: "card moved",
  status: "status changed",
  archived: "card archived",
  deleted: "card deleted",
};

function words(table: Readonly<Record<string, string>>, v: unknown): string | null {
  const s = str(v);
  if (s === null) return null;
  return Object.hasOwn(table, s) ? table[s] : s;
}

/** `card-stopped`, `card-retried` and `card-parked` open with where the card is and what it was. */
const wasAt = (p: Payload): Part[] => [str(p.stage), label("was", str(p.from))];

/**
 * `removed <n> deliverable(s), <n> note(s)`, and each workspace a rerun
 * (`workspace`) or a backward move (`workspaces`) reset.
 */
/** `card-rerun`'s `fromMain` as `from main <startPoint> <commit12>`; null when absent or malformed. */
function fromMainWords(v: unknown): string | null {
  if (!isRecord(v)) return null;
  const startPoint = str(v.startPoint);
  const commit = str(v.commit);
  return startPoint === null || commit === null ? null : `from main ${startPoint} ${commit.slice(0, 12)}`;
}

function removedWords(removed: unknown): string | null {
  if (!isRecord(removed)) return null;
  const parts = fields(count(removed.deliverables, "deliverable"), count(removed.notes, "note"));
  const resets = Array.isArray(removed.workspaces) ? removed.workspaces : [removed.workspace];
  for (const ws of resets) {
    if (!isRecord(ws) || str(ws.path) === null) continue;
    const discarded = list(ws.discarded);
    let text = `workspace ${str(ws.path)} reset`;
    if (discarded !== null) text += `: discarded ${discarded}`;
    const dropped = typeof ws.droppedCommits === "number" && ws.droppedCommits > 0 ? count(ws.droppedCommits, "commit") : null;
    parts.push(text);
    if (dropped !== null) parts.push(`${dropped} dropped`);
    if (str(ws.restored) !== null) parts.push("uncommitted paths put back");
  }
  return parts.length === 0 ? null : `removed ${parts.join(", ")}`;
}

/** At most this many of the commits a `card-restarted` dropped are named on its line. */
const RESTART_COMMITS_SHOWN = 3;

/**
 * `card-restarted`: where the card went, the workspace's new base (or that the
 * workspace was not on this host), the commits dropped, and what was removed.
 * A payload without its shape prints as `key value` pairs.
 */
const restarted: EventFormatter = (p, event) => {
  const generic = { fields: formatPairs(event.payload) };
  const ws = p.workspace;
  const discarded = p.discarded;
  const removed = p.removed;
  const move = arrow(p.from, withTrack(p.to, p.track), "none");
  if (move === null || !isRecord(ws) || !isRecord(discarded) || typeof discarded.count !== "number" || !isRecord(removed)) return generic;
  const startPoint = str(p.startPoint);
  let where: string;
  if (isRecord(p.base)) {
    const commit = str(p.base.commit);
    const previous = str(p.base.previousBase);
    const sp = str(p.base.startPoint) ?? startPoint;
    if (commit === null || previous === null || sp === null) return generic;
    where = `from main ${sp} ${commit.slice(0, 12)} (was ${previous.slice(0, 12)})`;
  } else {
    const state = str(ws.state);
    if (p.base !== null || state === null || startPoint === null) return generic;
    where = `workspace ${state} on this host; made from ${startPoint} at the next run`;
  }
  const commits = Array.isArray(discarded.commits)
    ? discarded.commits.flatMap((c) => {
        const commit = isRecord(c) ? str(c.commit) : null;
        return commit === null ? [] : [`${commit.slice(0, 12)} ${str((c as Payload).subject) ?? ""}`.trimEnd()];
      })
    : [];
  const shown = commits.slice(0, RESTART_COMMITS_SHOWN);
  const more = discarded.count > shown.length ? "; …" : "";
  const dropped = `discarded ${discarded.count} commit(s)${shown.length === 0 ? "" : `: ${shown.join("; ")}${more}`}`;
  const deliverables = typeof removed.deliverables === "number" ? removed.deliverables : 0;
  const paths = Array.isArray(removed.workspaces)
    ? removed.workspaces.reduce((n: number, w) => n + (isRecord(w) && Array.isArray(w.discarded) ? w.discarded.length : 0), 0)
    : 0;
  const names = list(p.reversed);
  return {
    fields: fields(
      move,
      where,
      dropped,
      `removed ${deliverables} deliverable(s), ${paths} path(s)`,
      label("reversed", names),
      stopped(p),
    ),
    actor: actorOf(p),
  };
};

/**
 * An `effect-*` event: `<track> · <measure> · expected <e> · measured <m>`,
 * then ` · why <why>` when not measurable and ` · exit <code>` when the exit
 * was not 0, by the daemon.
 */
const effectLine: EventFormatter = (p) => {
  const code = typeof p.exitCode === "number" && p.exitCode !== 0 ? `exit ${p.exitCode}` : null;
  return {
    fields: fields(
      address(p),
      str(p.measure) ?? "no measure",
      `expected ${str(p.expected) ?? "nothing"}`,
      `measured ${str(p.measured) ?? "nothing"}`,
      p.result === "not-measurable" && label("why", str(p.why)),
      code,
    ),
    actor: actorOf(p),
  };
};

/** `card-moved`. */
const moved: EventFormatter = (p) => ({
  fields: fields(arrow(p.from, withTrack(p.to, p.track), "none"), resolves(p), stopped(p)),
  actor: actorOf(p),
});

export const EVENT_FORMATTERS: Readonly<Record<FormattedKind, EventFormatter>> = {
  // ── execution ──
  "formation-start": (p) => ({
    fields: fields(
      address(p),
      fence(p),
      str(p.formationId),
      count(p.members, "member"),
      label("roster", str(p.roster)),
      label("launch copy", str(p.launchCopy)),
      launch(p.launchMs),
      ...memberFields(p),
    ),
  }),
  "formation-stop": runEnded,
  "capsule-starting": (p) => ({
    fields: fields(
      address(p),
      label("visit", num(p.visit)),
      fence(p),
      label("manifest", str(p.manifest)),
      installed(p),
      runModel(p),
      runSetting(p, "effort"),
      runSetting(p, "thinking"),
      label("roster", str(p.roster)),
      label("launch copy", str(p.launchCopy)),
      count(p.members, "member"),
      ...memberFields(p),
    ),
  }),
  "capsule-spawned": (p) => ({
    fields: fields(
      address(p),
      fence(p),
      str(p.sessionId),
      label("manifest", str(p.manifest)),
      installed(p),
      runModel(p),
      runSetting(p, "effort"),
      runSetting(p, "thinking"),
      launch(p.launchMs),
    ),
  }),
  "capsule-done": runEnded,
  "script-started": (p) => ({
    fields: fields(
      address(p),
      fence(p),
      str(p.scriptId),
      label("pid", num(p.pid)),
      label("output", str(p.output)),
      label("deliverables", str(p.deliverables)),
      label("cwd", str(p.cwd)),
    ),
  }),
  "script-done": runEnded,
  "merge-queue": (p) => ({
    fields: fields(
      str(p.stage),
      str(p.state),
      label("target", str(p.target)),
      label("candidate", str(p.candidate) === null ? null : short(p.candidate)),
      label("commit", str(p.commit) === null ? null : short(p.commit)),
      label("trunk", str(p.trunk) === null ? null : short(p.trunk)),
      typeof p.passed === "boolean" && (p.passed ? "passed" : "failed"),
      label("ahead", num(p.ahead)),
      str(p.reason),
      label("output", str(p.output)),
    ),
  }),
  error: (p) => {
    if (str(p.confirmedBy) !== null || isRecord(p.check)) {
      const check = isRecord(p.check) ? p.check : {};
      const failures = Array.isArray(check.failures) ? check.failures.length : null;
      return {
        fields: fields(
          str(p.stage),
          label("confirm_check for", quoted(p.confirmedBy)),
          label("command", str(check.command)),
          failures !== null && `failed ${count(failures, "time")}`,
        ),
      };
    }
    return { fields: fields(address(p), fence(p), str(p.message)) };
  },
  "card-created": (p) =>
    p.source === "command"
      ? { fields: fields(label("by nexus transit", str(p.command))), actor: actorOf(p) }
      : { fields: fields(label("from the card file", str(p.path))) },
  "card-claimed": claimed,
  "card-reported": (p) => {
    const source = str(p.source);
    const exit = source !== "report" ? label("exit", num(p.exitCode)) : null;
    return {
      fields: fields(
        address(p),
        str(p.outcome),
        count(p.deliverables, "deliverable"),
        words(SOURCE_WORDS, p.source),
        exit,
        firstError(p),
        label("notes for", list(p.notesFor)),
        label("note", str(p.note)),
      ),
    };
  },
  "card-advanced": (p) => ({
    fields: fields(arrow(p.from, p.to, "no next stage"), p.afterWaiting === true && "after waiting", label("skip_if", str(p.skipRule)), confirmedBy(p)),
  }),
  "card-awaiting": (p) => ({
    fields: fields(
      address(p),
      label("waits for", quoted(p.confirmedBy)),
      p.confirmationTimeoutSecs === null ? "no timeout" : label("timeout", secs(p.confirmationTimeoutSecs)),
      runId(p),
    ),
  }),
  "card-stalled": (p) => {
    const cap = isRecord(p.cap) ? p.cap : null;
    let capText: string | null = null;
    if (
      cap !== null &&
      num(cap.rounds) !== null &&
      num(cap.maxRounds) !== null &&
      str(cap.exit) !== null &&
      str(cap.outcome) !== null &&
      str(cap.to) !== null
    ) {
      capText = `rounds ${num(cap.rounds)} of ${num(cap.maxRounds)} for ${str(cap.exit)} ${str(cap.outcome)}, to ${str(cap.to)}`;
    } else if (cap !== null && num(cap.visits) !== null && num(cap.maxVisits) !== null && str(cap.stage) !== null) {
      capText = `visits ${num(cap.visits)} of ${num(cap.maxVisits)} at ${str(cap.stage)}`;
      if (str(cap.to) !== null) capText += `, to ${str(cap.to)}`;
    }
    return {
      fields: fields(address(p), fence(p), runId(p), capText, stopped(p), label("reverse output", str(p.output)), str(p.reason)),
      actor: actorOf(p),
    };
  },
  "card-reversed": (p) => ({
    fields: fields(
      arrow(p.from, withTrack(p.to, p.track), "none"),
      reversedWords(p.reversed),
      isRecord(p.removed) ? removedWords({ deliverables: p.removed.deliverables, workspaces: p.removed.workspaces }) : null,
      ...reverseOutputs(p),
      resolves(p),
      stopped(p),
    ),
    actor: actorOf(p),
  }),
  "lease-expired": (p) => ({
    fields: fields(
      address(p),
      fence(p),
      runId(p),
      label("daemon", str(p.daemonId)),
      p.seized === true ? "a person's lease" : null,
      label("expired at", at(p.expiresAt)),
      expiryWords(p.effect),
    ),
  }),

  // ── transit ──
  "card-updated": (p) => {
    const changed = Array.isArray(p.changed) && (list(p.changed) === null ? "nothing changed" : `changed ${list(p.changed)}`);
    return p.source === "command"
      ? { fields: fields(label("by nexus transit", str(p.command)), changed), actor: actorOf(p) }
      : { fields: fields(label("from the card file", str(p.path)), changed) };
  },
  "card-archived": (p) => {
    if (p.source === "card-file") return { fields: fields(str(p.path) !== null && `the card file ${str(p.path)} was removed`) };
    const ws = isRecord(p.workspaces) ? p.workspaces : {};
    return {
      fields: fields(stopped(p), label("released", list(paths(ws.released))), label("kept", list(paths(ws.kept)))),
      actor: actorOf(p),
    };
  },
  "card-completed": (p) => ({ fields: fields(str(p.stage), fence(p), runId(p)) }),
  "card-held": (p) => ({ fields: fields(str(p.stage), fence(p), runId(p)) }),
  "card-routed": (p) => ({
    fields: fields(
      arrow(p.from, p.to, "none"),
      exitWith(p.exit, p.direction),
      chosenBy(p.chosenBy),
      str(p.outcome),
      label("visit", num(p.visit)),
      label("superseded", count(p.superseded, "deliverable")),
      p.afterWaiting === true && "after waiting",
    ),
  }),
  "card-joined": (p) => {
    const tracks = Array.isArray(p.tracks)
      ? p.tracks.flatMap((t) => {
          if (!isRecord(t) || str(t.track) === null) return [];
          const outcome = str(t.outcome);
          return [outcome === null ? str(t.track)! : `${str(t.track)} ${outcome}`];
        })
      : [];
    return {
      fields: fields(
        str(p.stage),
        label("join", str(p.join)),
        typeof p.passed === "boolean" && (p.passed ? "passed" : "not passed"),
        str(p.outcome),
        label("visit", num(p.visit)),
        tracks.length > 0 && `tracks ${tracks.join(", ")}`,
      ),
    };
  },
  "card-waiting": (p) => {
    return {
      fields: fields(
        arrow(p.from, p.to, "none"),
        label("rule", str(p.rule)),
        label("skip_if", str(p.skipRule)),
        exitWith(p.exit, p.direction),
        chosenBy(p.chosenBy),
        confirmedBy(p),
        str(p.reason),
      ),
    };
  },
  "parent-pinned": (p) => {
    const parents = Array.isArray(p.parents) ? p.parents.filter(isRecord) : [];
    const commits = parents.flatMap((x) => str(x.commit)?.slice(0, 12) ?? []);
    return {
      fields: fields(str(p.track), label("visit", num(p.visit)), parents.length > 0 && (parents.length === 1 ? "1 parent" : `${parents.length} parents`), commits.length > 0 && `at ${commits.join(", ")}`),
    };
  },
  "dependency-merged": (p) => ({
    fields: fields(str(p.stage), `card ${num(p.number) ?? "?"}`, label("at", str(p.commit)?.slice(0, 12) ?? null)),
    actor: actorOf(p),
  }),
  "dependency-conflict": (p) => ({
    fields: fields(
      str(p.stage),
      num(p.number) === null ? "start point" : `card ${num(p.number)}`,
      label("at", str(p.commit)?.slice(0, 12) ?? null),
      label("in", Array.isArray(p.paths) ? p.paths.map(String).join(", ") : null),
    ),
    actor: actorOf(p),
  }),
  "dependency-released": (p) => ({ fields: fields(str(p.how), label("commit", str(p.commit)?.slice(0, 12) ?? null)), actor: actorOf(p) }),
  "dependency-rebuild": (p) => ({
    fields: fields(
      arrow(p.from, p.to, "none"),
      label("without", Array.isArray(p.commits) ? p.commits.map((c) => String(c).slice(0, 12)).join(", ") : null),
      num(p.rebuilds) !== null && `rebuild ${num(p.rebuilds)} of ${num(p.maxRebuilds) ?? "?"}`,
    ),
    actor: actorOf(p),
  }),
  "dependency-rebuilt": (p) => ({
    fields: fields(str(p.stage), label("was", str(p.previous)?.slice(0, 12) ?? null), label("now", str(p.base)?.slice(0, 12) ?? null)),
    actor: actorOf(p),
  }),
  "touch-stacked": (p) => ({ fields: fields(str(p.stage), `behind card ${num(p.number) ?? "?"}`), actor: actorOf(p) }),
  "touch-waiting": (p) => ({ fields: fields(str(p.from) === str(p.to) ? `to start in ${str(p.to) ?? "?"}` : arrow(p.from, p.to, "none"), str(p.reason)), actor: actorOf(p) }),
  "card-parent-reset": (p) => {
    const parents = Array.isArray(p.parents) ? p.parents.filter(isRecord) : [];
    return {
      fields: fields(
        p.to === null ? `finished in ${str(p.from) ?? "?"}, not moved` : arrow(p.from, p.to, "none"),
        parents.length > 0 && `${parents.map((x) => `card ${num(x.number) ?? "?"}`).join(", ")} moved back`,
        p.to !== null && num(p.resets) !== null && `reset ${num(p.resets)} of ${num(p.maxResets) ?? "?"}`,
        label("superseded", count(p.superseded, "deliverable")),
      ),
      actor: actorOf(p),
    };
  },
  "needs-human-resolved": (p) => ({ fields: fields(resolves(p), label("note", str(p.note))), actor: actorOf(p) }),
  "needs-human-cleared": (p) => ({
    fields: fields(words(CLEAR_CAUSE_WORDS, p.cause), arrow(p.from, p.to, "none"), label("clears", str(p.raisedEventId))),
  }),
  "card-moved": moved,
  "card-stopped": (p) => ({ fields: fields(...wasAt(p), resolves(p), stopped(p), str(p.reason)), actor: actorOf(p) }),
  "card-rerun": (p) => ({
    fields: fields(
      ...wasAt(p),
      removedWords(p.removed),
      fromMainWords(p.fromMain),
      stopped(p),
      label("degraded from", str(p.degradedFrom)),
      str(p.reason),
    ),
    actor: actorOf(p),
  }),
  "card-restarted": restarted,
  "card-deleted": (p) => {
    const n = num(p.number);
    const title = quoted(p.title);
    return {
      fields: fields(
        n !== null && `card ${n}${title === null ? "" : ` ${title}`}`,
        label("legacy", str(p.legacyId)),
        label("dependents", list(p.dependents)),
      ),
      actor: actorOf(p),
    };
  },
  "card-retried": (p) => {
    const c = isRecord(p.continues) ? p.continues : null;
    const session = c === null ? null : str(c.sessionId);
    const context = c === null ? null : str(c.contextId);
    return {
      fields: fields(
        ...wasAt(p),
        session !== null && `continues ${session}${context === null ? "" : ` (context ${context})`}`,
        resolves(p),
      ),
      actor: actorOf(p),
    };
  },
  "card-parked": (p) => ({ fields: fields(...wasAt(p), resolves(p)), actor: actorOf(p) }),
  "log-entry": (p) => ({ fields: fields(str(p.what)) }),
  "board-restored": (p) => {
    const from = isRecord(p.from) ? p.from : null;
    const host = from === null ? null : str(from.host);
    const dir = from === null ? null : str(from.dir);
    const taken = at(p.takenAt);
    const head = str(p.head);
    const commits = count(p.commits, "commit");
    const earlier = Array.isArray(p.earlierRestores) ? p.earlierRestores.length : 0;
    return {
      fields: fields(
        host !== null && dir !== null && `from ${host}:${dir}`,
        p.moved === true ? "moved out" : p.moved === false ? "copied" : null,
        label("backup", str(p.backup)),
        taken !== null && `taken ${taken}`,
        head !== null && `head ${head.slice(0, 8)}${commits === null ? "" : `, ${commits}`}`,
        earlier > 0 && `restored ${earlier} time${earlier === 1 ? "" : "s"} before`,
      ),
      actor: actorOf(p),
    };
  },
  "card-notified": (p) => {
    let outcome: Part[] = [];
    if (p.ok === true) outcome = ["notify ok"];
    else if (p.ok === false) {
      outcome = [
        "notify failed",
        p.timedOut === true ? "timed out" : num(p.exitCode) !== null ? `exit ${num(p.exitCode)}` : label("signal", str(p.signal)),
      ];
    }
    return { fields: fields(str(p.state), ...outcome, label("key", str(p.key)), str(p.reason), firstError(p)) };
  },
  "workspace-released": (p) => {
    const by = str(p.provisionedBy);
    const when = at(p.provisionedAt);
    const provisioned = by === null && when === null ? null : `provisioned${by === null ? "" : ` by ${by}`}${when === null ? "" : ` at ${when}`}`;
    const kind = str(p.kind);
    const path = str(p.path);
    return {
      fields: fields(
        str(p.stage),
        path !== null && (kind === null ? path : `${kind} ${path}`),
        provisioned,
        label("kept", list(p.kept)),
        keptOn(p.keptBranch),
        ...mergedParts(p.merged),
        ignoredUntrackedPart(p.ignoredUntracked),
        p.source === "archive" && "from archive",
        ...(isRecord(p.detail) ? formatPairs(p.detail, "detail.") : []),
      ),
      actor: actorOf(p),
    };
  },
  "workspace-kept": (p) => {
    const kind = str(p.kind);
    const path = str(p.path);
    const refusal = str(p.refusal);
    const message = str(p.message);
    return {
      fields: fields(
        str(p.stage),
        path !== null && (kind === null ? path : `${kind} ${path}`),
        refusal !== null && `refused ${refusal}${message === null ? "" : `: ${message}`}`,
        refusal === null && message,
        label("paths", list(p.paths)),
        p.during === "shelve" && "while shelving",
      ),
      actor: actorOf(p),
    };
  },
  "workspace-shelved": (p) => {
    const kind = str(p.kind);
    const path = str(p.path);
    const changed = num(p.changed);
    const head = str(p.head);
    return {
      fields: fields(
        str(p.stage),
        path !== null && (kind === null ? path : `${kind} ${path}`),
        str(p.store) !== null && `shelved in ${str(p.store)}`,
        head !== null && `HEAD ${head.slice(0, 12)}`,
        changed !== null && `${changed} uncommitted path(s) kept`,
        label("paths", list(p.changedPaths)),
        num(p.saved) !== null && `${num(p.saved)} ref(s)`,
      ),
      actor: actorOf(p),
    };
  },
  "workspace-unshelved": (p) => {
    const kind = str(p.kind);
    const path = str(p.path);
    const head = str(p.head);
    return {
      fields: fields(
        str(p.stage),
        path !== null && (kind === null ? path : `${kind} ${path}`),
        str(p.store) !== null && `restored from ${str(p.store)}`,
        head !== null && `HEAD ${head.slice(0, 12)}`,
        str(p.source) !== null && `by ${str(p.source)}`,
      ),
      actor: actorOf(p),
    };
  },
  "subscriber-registered": (p) => ({
    fields: fields(
      str(p.name),
      p.replaced === true ? "replaced" : null,
      p.operator === true ? "operator" : null,
      label("door", str(p.door)),
      label("events", list(p.events)),
    ),
    actor: actorOf(p),
  }),
  "subscriber-removed": (p) => ({
    fields: fields(str(p.name), label("door", str(p.door)), typeof p.dropped === "number" ? `dropped ${p.dropped} pending deliver${p.dropped === 1 ? "y" : "ies"}` : null),
    actor: actorOf(p),
  }),
  "subscriber-delivery-failed": (p) => ({
    fields: fields(str(p.name), label("door", str(p.door)), label("delivery", str(p.deliveryId)), count(p.attempts, "attempt"), label("since", at(p.since)), str(p.error)),
  }),
  "subscriber-delivery-recovered": (p) => ({
    fields: fields(str(p.name), label("door", str(p.door)), typeof p.failedForMs === "number" ? `failed for ${Math.round(p.failedForMs / 1000)}s` : null, count(p.attempts, "attempt")),
  }),
  "preset-reloaded": (p) => ({
    fields: fields(str(p.file), label("stages", list(p.stages)), count(p.warnings, "warning")),
    actor: actorOf(p),
  }),
  "stage-readiness": (p) => {
    const verdict = str(p.verdict);
    const host = str(p.host);
    const errors = Array.isArray(p.errors) ? p.errors.filter(isRecord) : [];
    let why: Part[] = [];
    if (p.verdict === "refused" && errors.length > 0) {
      const first = errors[0];
      why = [fields(str(first.code), str(first.message)).join(" ") || null, errors.length > 1 ? `+${errors.length - 1} more` : null];
    } else if (p.verdict === "unchecked") {
      why = [str(p.reason)];
    }
    return {
      fields: fields(str(p.address), verdict === null ? null : `${verdict}${host === null ? "" : ` on ${host}`}`, label("capsule", str(p.capsule)), ...why),
      actor: actorOf(p),
    };
  },
  "preset-content-recorded": (p) => {
    const digest = typeof p.digest === "string" ? p.digest.replace(/^sha256:/, "") : "";
    return {
      fields: fields(digest === "" ? null : `preset content ${eventText(digest.slice(0, 12))}`, label("on", str(p.host)), Array.isArray(p.files) ? count(p.files.length, "file") : null),
      actor: actorOf(p),
    };
  },
  "card-capacity-held": (p) => ({
    fields: fields(str(p.address), label("ceiling", str(p.ceiling)), str(p.reason)),
    actor: actorOf(p),
  }),
  "card-capped": (p) => {
    const limit = p.limit === "cards" || p.limit === "tokens" ? p.limit : null;
    const max = num(p.max);
    const used = num(p.used);
    return {
      fields: fields(str(p.address) ?? str(p.stage), limit !== null && max !== null && `cap ${max} ${limit}`, used !== null && `${used} used`),
      actor: actorOf(p),
    };
  },
  "effect-met": effectLine,
  "effect-missed": effectLine,
  "effect-not-measurable": effectLine,
  "memory-raised": (p) => {
    const size = (v: unknown) => (typeof v === "number" && v > 0 ? formatSize(v) : "?");
    const peak = typeof p.peakBytes === "number" ? formatGB(p.peakBytes) : "not measured";
    const by = str(p.by) ?? "?";
    const then = p.rerun === true ? "runs again" : "keeps its route";
    return { fields: fields(address(p), `memory ${size(p.fromBytes)} to ${size(p.toBytes)}, peak ${peak}, seen by ${by}; ${then}; learned for next time`) };
  },
  "limits-not-read": (p) => ({ fields: fields(address(p), str(p.runId), str(p.member), str(p.why)) }),
  "workspace-fetch-failed": (p) => ({
    fields: fields(str(p.stage), str(p.reason)),
    actor: actorOf(p),
  }),
  "workspace-pushed": (p) => {
    const commit = str(p.commit);
    const url = str(p.url);
    const how = p.forced === true ? " (forced)" : p.unchanged === true ? " (already there)" : "";
    return {
      fields: fields(
        str(p.stage),
        `pushed ${str(p.branch) ?? "?"} at ${commit === null ? "?" : commit.slice(0, 12)} to ${url === null ? "?" : redactUrl(url)}${how}`,
      ),
      actor: actorOf(p),
    };
  },
  "workspace-push-failed": (p) => {
    const reason = str(p.reason);
    return { fields: fields(str(p.stage), reason === null ? "push failed" : redactUrl(reason)), actor: actorOf(p) };
  },
  "commits-rewritten": (p) => {
    const from = str(p.from);
    const to = str(p.to);
    const n = typeof p.rewritten === "number" ? p.rewritten : null;
    const author = str(p.author);
    return {
      fields: fields(
        str(p.stage),
        `rewrote ${n === null ? "?" : n} ${n === 1 ? "commit" : "commits"} on ${str(p.branch) ?? "?"} as ${author === null ? "?" : eventText(author)}` +
          ` (${from === null ? "?" : from.slice(0, 12)} → ${to === null ? "?" : to.slice(0, 12)})`,
      ),
      actor: actorOf(p),
    };
  },
  "steer-committed": (p) => {
    const name = str(p.canary) ?? "?";
    const paths = Array.isArray(p.paths) ? p.paths.filter((x): x is string => typeof x === "string") : [];
    const n = typeof p.pathCount === "number" ? p.pathCount : paths.length;
    const files = `${n} ${n === 1 ? "file" : "files"}`;
    const left = Array.isArray(p.leftOut) ? p.leftOut.filter((x): x is string => typeof x === "string") : [];
    const leftN = typeof p.leftOutCount === "number" ? p.leftOutCount : left.length;
    const leftText =
      leftN > 0
        ? `; left out ${leftN} ${leftN === 1 ? "file" : "files"}: ${left.length === 0 ? "?" : left.map(eventText).join(", ") + (leftN > left.length ? ", …" : "")}`
        : "";
    if (p.outcome === "unchanged") {
      return { fields: fields(str(p.stage), `canary ${name}: nothing new to commit (${files} already as written)${leftText}`), actor: actorOf(p) };
    }
    const commit = str(p.commit);
    const subject = str(p.subject);
    const shown = paths.length === 0 ? "?" : paths.map(eventText).join(", ") + (n > paths.length ? ", …" : "");
    return {
      fields: fields(
        str(p.stage),
        `canary ${name}: committed ${commit === null ? "?" : commit.slice(0, 12)} "${subject ?? "?"}" (${files}: ${shown})${leftText}`,
      ),
      actor: actorOf(p),
    };
  },
  "commits-not-rewritten": (p) => {
    const reason = str(p.reason);
    const n = typeof p.pending === "number" && p.pending > 0 ? p.pending : null;
    const what = n === null ? "commits" : n === 1 ? "1 commit" : `${n} commits`;
    return {
      fields: fields(str(p.stage), `${what} on ${str(p.branch) ?? "?"} left as made${reason === null ? "" : `: ${redactUrl(eventText(reason))}`}`),
      actor: actorOf(p),
    };
  },
  "workspace-restored": (p) => {
    const commit = str(p.commit);
    const url = str(p.url);
    return {
      fields: fields(
        str(p.stage),
        `clone ${str(p.path) ?? "?"} made from ${str(p.ref) ?? "?"} at ${commit === null ? "?" : commit.slice(0, 12)} on ${url === null ? "?" : redactUrl(url)}`,
      ),
      actor: actorOf(p),
    };
  },
  "workspace-rebased": (p) => {
    const startPoint = str(p.startPoint) ?? "its start point";
    const base = short(p.base);
    const previous = short(p.previousBase);
    let text: string;
    if (p.outcome === "adopted") {
      text = `already on ${startPoint} ${base}; base recorded (was ${previous})`;
    } else {
      text = `rebased onto ${startPoint} ${base} (was ${previous}) from ${str(p.from) === null ? "?" : redactUrl(str(p.from)!)}`;
      if (typeof p.commits === "number" && p.commits > 0) text += `; ${p.commits} commit(s) replayed`;
      if (typeof p.skipped === "number" && p.skipped > 0) text += `; ${p.skipped} already on the start point dropped`;
      const carried = Array.isArray(p.carried) ? p.carried.length : 0;
      if (carried > 0) text += `; ${carried} uncommitted path(s) carried`;
    }
    return { fields: fields(str(p.track), text), actor: actorOf(p) };
  },
  "board-files-refreshed": (p) => {
    const files = Array.isArray(p.files)
      ? p.files.flatMap((f) => (isRecord(f) && typeof f.to === "string" ? [`${eventText(f.to)} (${str(f.change) ?? "?"})`] : []))
      : [];
    const count = typeof p.count === "number" ? p.count : files.length;
    const more = count > files.length ? `${files.length > 0 ? ", and " : ""}${count - files.length} more` : "";
    const named = files.join(", ") + more;
    const text = `refreshed ${count} board file(s) in ${str(p.path) ?? "?"}${named === "" ? "" : `: ${named}`}`;
    return { fields: fields(str(p.track), text), actor: actorOf(p) };
  },
  "workspace-rebase-conflict": (p) => {
    const at = isRecord(p.at) ? p.at : null;
    const work =
      at === null
        ? "its uncommitted changes"
        : `commit ${short(at.commit)} ${JSON.stringify(typeof at.subject === "string" ? eventText(at.subject) : "")}`;
    return {
      fields: fields(str(p.track), `does not rebase onto ${str(p.startPoint) ?? "its start point"} ${short(p.tip)}: ${work} conflicts in ${list(p.paths) ?? "?"}`),
      actor: actorOf(p),
    };
  },
  "workspace-entered": (p) => {
    const kind = str(p.kind);
    const path = str(p.workspace);
    const commit = str(p.commit);
    const snapshot = str(p.snapshot);
    const snapshotError = str(p.snapshotError);
    let everyRun: string | null = null;
    if (p.source === EVERY_RUN_SOURCE) {
      const replaced = str(p.replaced);
      everyRun = `new clone of ${str(p.startPoint) ?? "its start point"} for this run` + (replaced === null ? "" : `, replacing ${replaced.slice(0, 12)}`);
    }
    let dirty: string | null = null;
    if (p.dirty === null) dirty = "uncommitted paths not read";
    else if (typeof p.dirty === "number" && p.dirty > 0) {
      dirty = `${p.dirty} uncommitted path(s)`;
      if (snapshot !== null && str(p.snapshotRef) !== null) dirty += `, saved as ${snapshot.slice(0, 12)}`;
      else if (snapshotError !== null) dirty += `, not saved: ${snapshotError}`;
    }
    return {
      fields: fields(
        str(p.track),
        typeof p.visit === "number" && `visit ${p.visit}`,
        commit !== null && commit.slice(0, 12),
        path !== null && (kind === null ? path : `${kind} ${path}`),
        dirty,
        p.source === RERUN_FROM_MAIN_SOURCE && "by rerun --from-main",
        everyRun,
      ),
    };
  },

  // ── other ──
  domain: (p, event) => {
    if (!isRecord(event.payload)) return { fields: formatPairs(event.payload) };
    const fromCheck = p.source === "confirm_check";
    const rest = Object.fromEntries(
      Object.entries(p).filter(([k]) => k !== "actor" && k !== "source" && k !== "note" && !(fromCheck && k === "stage")),
    );
    return {
      fields: fields(label("note", str(p.note)), fromCheck && `from confirm_check${str(p.stage) === null ? "" : ` at ${str(p.stage)}`}`, ...formatPairs(rest)),
      actor: actorOf(p),
    };
  },
};

// ── the line ────────────────────────────────────────────────────────────────

function detailOf(event: BoardEvent): EventDetail {
  if (!Object.hasOwn(EVENT_FORMATTERS, event.kind)) return { fields: formatPairs(event.payload) };
  const payload = isRecord(event.payload) ? event.payload : {};
  try {
    return EVENT_FORMATTERS[event.kind as FormattedKind](payload, event);
  } catch {
    // A formatter is written not to throw; if one ever does, the payload still prints.
    return { fields: formatPairs(event.payload) };
  }
}

/** Options for the event line's words. */
interface EventDetailOptions {
  /** Leave out the trailing `by <actor>` when the formatter's actor is exactly this text (the board log prints its actor first). */
  omitActor?: string | null;
}

/** The part of the line after the kind column: the fields, the event's reason when not already shown, and `by <actor>`. Pure. */
function formatEventDetail(event: BoardEvent, opts: EventDetailOptions = {}): string {
  const detail = detailOf(event);
  // Formatters render their actor through `str`, so the cleaned text is what to match.
  const omit = opts.omitActor;
  if (typeof omit === "string" && (detail.actor === omit || detail.actor === eventText(omit))) detail.actor = null;
  const parts = detail.fields.filter((f) => typeof f === "string" && f !== "");
  let joined = parts.join(" · ");
  if (typeof event.reason === "string" && event.reason.trim() !== "") {
    const reason = eventText(event.reason);
    if (!joined.includes(reason)) joined = joined === "" ? reason : `${joined} · ${reason}`;
  }
  const actor = typeof detail.actor === "string" && detail.actor !== "" ? eventText(detail.actor) : null;
  if (actor !== null) joined = joined === "" ? `by ${actor}` : `${joined}  by ${actor}`;
  return joined;
}

/** `<kind>[ <name>][  <detail>][  (needs a person)]`: the event line after its time. Pure. */
export function formatEventBody(event: BoardEvent, opts: EventDetailOptions = {}): string {
  const kind = event.name === null || event.name === undefined ? eventText(event.kind) : `${eventText(event.kind)} ${eventText(event.name)}`;
  const detail = formatEventDetail(event, opts);
  return `${kind}${detail === "" ? "" : `  ${detail}`}${event.needsHuman ? "  (needs a person)" : ""}`;
}

/** `<YYYY-MM-DD HH:MM:SS> UTC  <kind>[ <name>][  <detail>][  (needs a person)]`. Pure. */
export function formatEventLine(event: BoardEvent): string {
  return `${utcSecond(event.at)}  ${formatEventBody(event)}`;
}

/** The stored record whole, as one JSON line: nothing cut, nothing cleaned. */
export function formatEventJson(event: BoardEvent): string {
  return JSON.stringify(event);
}
