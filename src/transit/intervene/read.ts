
import { formatWait, holdingOf, holdsTouchLock } from "../admission/index.js";
import { touchesText } from "../touches.js";
import type { BoardEvent, BoardService, Card, CardField, Deliverable, NeedsHumanEntry, Report, ReportOutcome, StageNote, Transition } from "../board/index.js";
import { addressOf, parseAddress, type Preset, providerAt } from "../preset/index.js";
import {
  cappedExits,
  cardTrack,
  deliverableGonePath,
  explainAdmission,
  fetchFailedReason,
  formatRounds,
  fetchWaitText,
  hashDeliverableFile,
  keptBranchFromPayload,
  presetProviders,
  resolveDeliverableUri,
  roundsLabel,
  roundsUsed,
  standingFetchFailure,
  standingPushFailure,
  pushFailedReason,
  pushWaitText,
  utcMinute,
} from "../run/index.js";
import { HOLD_KINDS, mergeQueueOf, queueCheckKey, standingHold } from "../run/mergeQueue.js";
import { isResolvedStalled, resolvedHint, resolvedMoves, resolvedSince } from "../resolved.js";
import { notOfferedLines, stalledOffer, type NotOffered } from "../needs.js";
import { readForwardFacts } from "../forwardMove.js";
import { readRestartFacts } from "../restartOffer.js";
import { cardRuns, type CardRun } from "../session/cardRun.js";
import { offersResume } from "../session/resume.js";
import { cleanText, formatCardRun, readCardRunStatus, type CardRunStatus } from "../session/status.js";
import type { InterventionContext } from "./context.js";
import { deliverableVersions, type DeliverableVersion } from "./deliverableVersions.js";
import { formatEventLine, utcSecond } from "./eventLine.js";
import { redactUrl, type KeptBranch, type WorkspaceDescription, type WorkspaceState } from "../workspace/index.js";
import { providerFor, workspaceUnder } from "./workspaces.js";
import { releaseOf, type StandingRelease } from "./workspaceRelease.js";

// `ls`, `show`, `deliverables` and `logs`: the formatters are pure, and every
// card-, capsule- or script-authored string they print goes through `cleanText`.

export { cleanText, formatEventLine, utcMinute, utcSecond };

// ── ls ──────────────────────────────────────────────────────────────────────

export interface LsRow {
  card: Card;
  /** The card's open needs-a-person item, else null. */
  open: NeedsHumanEntry | null;
  /** `cardTrack`: the card's track, or null; worked out only when `loadLs` is asked for tracks. */
  track: string | null;
  /** Why a merge queue holds the card out of its tests (`standingHold`), else null. */
  held: string | null;
}

/**
 * With a preset: by the stage's index in it, then position, then number;
 * stages the preset lacks come after all others, in board order. Without
 * one, the board's order. Pure.
 */
export function sortForLs<T extends { card: Card }>(rows: readonly T[], preset: Preset | null): T[] {
  if (preset === null) return [...rows];
  const index = new Map(preset.stages.map((s) => [s.name, s.index]));
  const order = new Map(rows.map((r, i) => [r.card.cardId, i]));
  return [...rows].sort((a, b) => {
    const ia = index.get(a.card.stage);
    const ib = index.get(b.card.stage);
    if (ia === undefined || ib === undefined) {
      if (ia !== undefined) return -1;
      if (ib !== undefined) return 1;
      return order.get(a.card.cardId)! - order.get(b.card.cardId)!;
    }
    return ia - ib || a.card.position - b.card.position || a.card.number - b.card.number;
  });
}

function statusColumn(row: LsRow): string {
  const parts: string[] = [row.card.status];
  if (row.card.running) parts.push("running");
  if (row.held !== null) parts.push("held");
  if (row.open !== null) parts.push("needs a person");
  if (row.card.archivedAt !== null) parts.push("archived");
  return parts.join(", ");
}

/** `card <n>  <stage>  <status…>  <title>`, the number right-aligned and the middle columns padded to `widths`. Pure. */
function formatCardLine(row: LsRow, widths: { number: number; stage: number; status: number }): string {
  const n = String(row.card.number).padStart(widths.number);
  return `card ${n}  ${cleanText(row.card.stage).padEnd(widths.stage)}  ${statusColumn(row).padEnd(widths.status)}  ${cleanText(row.card.title)}`;
}

/** Every row, columns aligned to the widest in the output. Pure. */
export function formatLs(rows: readonly LsRow[]): string[] {
  const widths = {
    number: Math.max(0, ...rows.map((r) => String(r.card.number).length)),
    stage: Math.max(0, ...rows.map((r) => cleanText(r.card.stage).length)),
    status: Math.max(0, ...rows.map((r) => statusColumn(r).length)),
  };
  return rows.map((row) => formatCardLine(row, widths));
}

/** Why the merge queue at the card's stage holds it, or null; no event is read for a card anywhere else. */
async function heldReason(board: BoardService, preset: Preset | null, card: Card): Promise<string | null> {
  const stage = preset?.stages.find((s) => s.name === card.stage);
  const queue = stage === undefined ? null : mergeQueueOf(stage);
  if (queue === null || card.status !== "idle" || card.running || card.archivedAt !== null) return null;
  return standingHold(await board.listEvents({ cardId: card.cardId, kinds: HOLD_KINDS }), queueCheckKey(queue))?.reason ?? null;
}

export async function loadLs(
  board: BoardService,
  preset: Preset | null,
  opts: { stage?: string; all?: boolean; tracks?: boolean },
): Promise<LsRow[]> {
  const cards = await board.listCards({ includeArchived: opts.all === true, ...(opts.stage === undefined ? {} : { stage: opts.stage }) });
  const open = new Map<string, NeedsHumanEntry>();
  for (const item of await board.needsHuman()) {
    const { card: _card, ...entry } = item;
    open.set(item.cardId, entry);
  }
  const rows: LsRow[] = [];
  for (const card of cards) {
    const track = opts.tracks === true ? cardTrack(card, await board.visitCounts(card.cardId), preset) : null;
    rows.push({ card, open: open.get(card.cardId) ?? null, track, held: await heldReason(board, preset, card) });
  }
  return sortForLs(rows, preset);
}

// ── script output ───────────────────────────────────────────────────────────

/** A script run whose output file the board names: an `apply` run, or a `reverse` run an intervention made. */
export type ScriptOutputRef =
  | { kind: "apply"; scriptId: string; address: string; output: string; at: number }
  /** `stage` is the address reversed: the stage, or `Stage.track` for a track's reverse. */
  | { kind: "reverse"; stage: string; output: string; at: number };

function payloadOf(event: BoardEvent): Record<string, unknown> {
  return typeof event.payload === "object" && event.payload !== null ? (event.payload as Record<string, unknown>) : {};
}

/**
 * The newest script run in `events` (oldest first): a `script-started`, the
 * last reverse of a `card-reversed` or `card-restarted`, or the reverse a
 * `card-stalled` names. Null when no script has run. Pure.
 */
export function latestScriptOutput(events: readonly BoardEvent[]): ScriptOutputRef | null {
  let latest: ScriptOutputRef | null = null;
  for (const event of events) {
    const p = payloadOf(event);
    if (event.kind === "script-started") {
      if (typeof p.scriptId === "string" && typeof p.track === "string" && typeof p.output === "string") {
        latest = { kind: "apply", scriptId: p.scriptId, address: p.track, output: p.output, at: event.at };
      }
    } else if (event.kind === "card-reversed" || event.kind === "card-restarted") {
      const last = Array.isArray(p.outputs) ? (p.outputs.at(-1) as Record<string, unknown> | undefined) : undefined;
      const address = typeof last?.address === "string" ? last.address : last?.stage;
      if (typeof last?.output === "string" && typeof address === "string") {
        latest = { kind: "reverse", stage: address, output: last.output, at: event.at };
      }
    } else if (event.kind === "card-stalled") {
      const address = typeof p.address === "string" ? p.address : p.stage;
      if (typeof p.output === "string" && typeof address === "string") latest = { kind: "reverse", stage: address, output: p.output, at: event.at };
    }
  }
  return latest;
}

/** `logs --output`'s header line. Pure. */
export function formatScriptOutputHeader(card: Pick<Card, "number">, ref: ScriptOutputRef, running: boolean): string {
  if (ref.kind === "reverse") return `card ${card.number}  reverse script of "${cleanText(ref.stage)}"  ended  output ${cleanText(ref.output)}`;
  return `card ${card.number}  ${cleanText(ref.address)}  script ${ref.scriptId}  ${running ? "running" : "ended"}  output ${cleanText(ref.output)}`;
}

// ── show ────────────────────────────────────────────────────────────────────

/** The card's workspace: one a provider holds a record of (or finds foreign), else where the last release removed one. */
/** `keptBranch`: where the release kept the card's branch (`keep_branch`), else null. */
/** `base`: the commit a git workspace started from (`ShowBase`); null when its record names none. */
type ShowWorkspace =
  | { state: "released"; at: number; path: string; keptBranch: KeptBranch | null }
  | { state: "present" | "missing" | "foreign"; path: string; base: ShowBase | null }
  /** A parked card's workspace its provider keeps in a shelf (`store`), since `at`. */
  | { state: "shelved"; path: string; base: ShowBase | null; at: number | null; store: string };

/**
 * Where a git workspace's base came from: its full commit, the configured
 * `start_point` (null when the record has none), and `from`, the URL it was
 * fetched from (credentials redacted) or else the source checkout. `fetched`
 * says which.
 */
interface ShowBase {
  commit: string;
  startPoint: string | null;
  from: string;
  fetched: boolean;
}

/** `ShowBase` from a workspace description's record detail; null without a `baseCommit`. Pure. */
export function showBaseOf(detail: WorkspaceDescription["detail"]): ShowBase | null {
  const commit = detail.baseCommit;
  if (typeof commit !== "string" || commit === "") return null;
  const startPoint = typeof detail.startPoint === "string" ? detail.startPoint : null;
  if (typeof detail.fetchedFrom === "string") return { commit, startPoint, from: redactUrl(detail.fetchedFrom), fetched: true };
  if (typeof detail.repo === "string") return { commit, startPoint, from: detail.repo, fetched: false };
  return null;
}

/** ` · base <12 hex> from <start point> fetched from <url>`, or `… in <checkout>`; empty without a base. Pure. */
function baseSuffix(base: ShowBase | null): string {
  if (base === null) return "";
  const from = base.startPoint === null ? "" : ` from ${cleanText(base.startPoint)}`;
  return ` · base ${base.commit.slice(0, 12)}${from} ${base.fetched ? "fetched from" : "in"} ${cleanText(base.from)}`;
}

export interface ShowView {
  card: Card;
  /** The card's track in its stage, when it is on one. */
  track: string | null;
  visit: number;
  /** Set when the card's latest entry into its stage was a `to_chosen` move (`chosenEntryOf`). */
  chosen: ShowChosen | null;
  open: NeedsHumanEntry | null;
  /**
   * Set for a card stalled after its item was resolved: since when, and the
   * commands that move it on (`moves`, set by `loadShow`; `hint` joins them).
   */
  resolved: { at: number; hint: string; moves?: string[] } | null;
  /**
   * For a stalled card that is not archived and not running: the commands the
   * needs list offers it, each with what it keeps and drops (`stalledOffer`).
   * Null otherwise.
   */
  ways: { command: string; effect: string }[] | null;
  /** What the needs list does not offer that card and why (`stalledOffer`); null exactly when `ways` is. */
  notOffered: NotOffered[] | null;
  /** `formatWait` of admission's refusal, when a preset is loaded and admission holds the card. */
  waiting: string | null;
  /** The preset has `touch_lock` and the card holds the lock on its declaration (`holdsTouchLock`); absent reads false. */
  holdsTouchLock?: boolean;
  workspace: ShowWorkspace | null;
  /** 32b58d52's run block (`formatCardRun` past its two header lines). */
  runBlock: string[];
  /** What `runBlock` was printed from, each run with whether `show` offers its resume; set by `loadShow` and `showViewOf`. */
  runs?: ShowRun[];
  /** The authored changes made since the card's run in flight was claimed (`changedWhileRunning`). */
  changedWhileRunning: ChangedWhileRunning | null;
  fields: CardField[];
  dependencies: Card[];
  /** The current ones (`deliverableVersions`). */
  deliverables: Deliverable[];
  /** `deliverables` with their versions; set by `loadShow` and `showViewOf`. */
  currentVersions?: DeliverableVersion[];
  /** How many are superseded or replaced; `deliverables --all` lists them. */
  hidden: number;
  notes: StageNote[];
  lastReport: Report | null;
  /** The last ten, oldest first. */
  events: BoardEvent[];
  /**
   * Every exit on the board with a `max_rounds` (`cappedExits`) and its rounds on this card's trip; empty without a preset.
   * `exit` is the exit's owner (the stage, or `Stage.track` for a track's own exit) and `to` its target address.
   */
  rounds: { label: string; exit: string; outcome: ReportOutcome; to: string; used: number; maxRounds: number }[];
}

/** A `to_chosen` move into the card's stage: where it went, from where, when, and the deliverable that chose. */
interface ShowChosen {
  /** The address entered: `Stage` or `Stage.track`. */
  to: string;
  from: string;
  at: number;
  deliverableId: string;
  /** Null when the deliverable row is gone (a rerun, restart or mv removed it). */
  by: { kind: string; name: string } | null;
}

/**
 * The `to_chosen` move that brought `card` into its stage: its latest
 * transition into the stage that is not a stall in place, when that one
 * records a choosing deliverable; else null. `deliverables` include
 * superseded rows. Pure.
 */
export function chosenEntryOf(
  card: Pick<Card, "stage">,
  transitions: readonly Transition[],
  deliverables: readonly Pick<Deliverable, "deliverableId" | "kind" | "name">[],
): ShowChosen | null {
  let entry: Transition | undefined;
  for (const t of transitions) if (t.outcome !== "stalled" && t.toStage === card.stage) entry = t;
  if (entry === undefined || entry.chosenBy === null || entry.toStage === null) return null;
  const id = entry.chosenBy;
  const row = deliverables.find((d) => d.deliverableId === id);
  return {
    to: addressOf(entry.toStage, entry.toTrack),
    from: entry.fromStage === null ? "" : addressOf(entry.fromStage, entry.fromTrack),
    at: entry.at,
    deliverableId: id,
    by: row === undefined ? null : { kind: row.kind, name: row.name },
  };
}

/** `show`'s `chosen` line. */
function chosenLine(c: ShowChosen): string {
  const by = c.by === null ? `deliverable ${cleanText(c.deliverableId)} (removed)` : `${cleanText(c.by.kind)} "${cleanText(c.by.name)}"`;
  return `chosen   ${cleanText(c.to)} by ${by} · from ${cleanText(c.from)} · ${utcMinute(c.at)}`;
}

/** One run of `show`'s run block: its status, and whether `show` offers `nexus transit resume` for it. */
export interface ShowRun {
  status: CardRunStatus;
  resumable: boolean;
}

interface ReportExtra {
  source?: unknown;
  output?: unknown;
  report?: { state?: unknown; summary?: unknown; outcome?: unknown };
}

/**
 * What the last report says of its run: `summary`, the capsule's own concluded
 * summary verbatim, or else `noSummary`, why there is none, its stored strings
 * passed through `clean`. `source` and `output` say whether a script ran it, and
 * where its output went. Pure.
 */
export function reportWords(
  report: Report,
  clean: (text: string) => string = (text) => text,
): { source: "capsule" | "script"; output: string | null; summary: string | null; noSummary: string | null } {
  const extra = report.extra as ReportExtra | null;
  if (extra?.source === "script") {
    const output = typeof extra.output === "string" ? extra.output : null;
    return {
      source: "script",
      output,
      summary: null,
      noSummary: `a script files no task report; its output is in ${output === null ? "an unrecorded file" : clean(output)}`,
    };
  }
  const none = (noSummary: string) => ({ source: "capsule" as const, output: null, summary: null, noSummary });
  const record = extra?.report;
  const state = typeof record === "object" && record !== null ? record.state : undefined;
  if (state === "concluded") {
    const summary = typeof record!.summary === "string" ? record!.summary : "";
    if (summary.trim() !== "") return { source: "capsule", output: null, summary, noSummary: null };
    const outcome = typeof record!.outcome === "string" ? record!.outcome : report.outcome;
    return none(`no summary: the capsule concluded "${clean(outcome)}" and wrote no summary`);
  }
  if (state === "refused") return none("no summary: transit refused this run's task report");
  return none("no summary: this run filed no task report");
}

/** The last report's words: the capsule's own concluded summary, verbatim, or why there is none. Pure. */
export function reportSummaryLine(report: Report): string {
  const words = reportWords(report, cleanText);
  return words.summary !== null ? `"${cleanText(words.summary)}" — the capsule's own summary` : words.noSummary!;
}

interface ChangedWhileRunning {
  /** The sorted union of the updates' `changed`. */
  changed: string[];
  /** Who made them, distinct, in order: a command's actor, or `the card file <path>`. */
  by: string[];
  /** The newest update's time. */
  at: number;
}

/**
 * The `card-updated` events after the card's latest `card-claimed`, from any
 * source, while the card is running; null when it is not running or nothing
 * changed since the claim. Give it every event of the card, oldest first. Pure.
 */
export function changedWhileRunning(card: Pick<Card, "running">, events: readonly BoardEvent[]): ChangedWhileRunning | null {
  if (!card.running) return null;
  let claimed = -1;
  events.forEach((e, i) => {
    if (e.kind === "card-claimed") claimed = i;
  });
  const updates = events.slice(claimed + 1).filter((e) => e.kind === "card-updated");
  if (updates.length === 0) return null;
  const changed = new Set<string>();
  const by: string[] = [];
  for (const e of updates) {
    const p = (typeof e.payload === "object" && e.payload !== null && !Array.isArray(e.payload) ? e.payload : {}) as Record<string, unknown>;
    if (Array.isArray(p.changed)) for (const c of p.changed) if (typeof c === "string") changed.add(c);
    const who =
      p.source === "command"
        ? typeof p.actor === "string" ? p.actor : null
        : typeof p.path === "string" ? `the card file ${p.path}` : null;
    if (who !== null && !by.includes(who)) by.push(who);
  }
  return { changed: [...changed].sort(), by, at: Math.max(...updates.map((e) => e.at)) };
}

/** `show`'s line for {@link changedWhileRunning}. Pure. */
function changedWhileRunningLine(c: ChangedWhileRunning): string {
  return (
    `changed while running: ${c.changed.map(cleanText).join(", ")} by ${c.by.map(cleanText).join(", ")} at ${utcMinute(c.at)}; ` +
    "the run in flight keeps what it was briefed with, and the card's next stage reads the new values"
  );
}

/** How many declared paths `show` lists before `and N more`. */
const SHOWN_TOUCHES = 10;

/** Every section of `show`, in order, omitting those with nothing to say. Pure. */
export function formatShow(view: ShowView): string[] {
  const { card } = view;
  const lines = [`card ${card.number}  ${cleanText(card.title)}`];
  lines.push(
    `stage    ${addressOf(card.stage, view.track)} · ${card.status}${card.running ? " · running" : ""} · visit ${view.visit}`,
  );
  if (view.rounds.length > 0) lines.push(`rounds   ${cleanText(formatRounds(view.rounds))}`);
  if (view.chosen !== null) lines.push(chosenLine(view.chosen));
  let id = `id       ${card.cardId}`;
  if (card.legacyId !== null) id += ` · legacy ${card.legacyId}`;
  if (card.epic !== null) id += ` · epic ${cleanText(card.epic)}`;
  if (card.archivedAt !== null) id += ` · archived ${utcMinute(card.archivedAt)}`;
  lines.push(id);
  if (card.touches.length > 0) {
    lines.push(`touches  ${cleanText(touchesText(card.touches, SHOWN_TOUCHES))}${view.holdsTouchLock === true ? " · holds the touch lock" : ""}`);
  }
  if (view.resolved !== null) lines.push(`resolved ${utcMinute(view.resolved.at)}; ${view.resolved.hint}`);
  if (view.open !== null) {
    lines.push(`needs a person since ${utcMinute(view.open.since)}`);
    for (const text of view.open.reason.split("\n")) lines.push(`    ${cleanText(text)}`);
  }
  for (const way of view.ways ?? []) lines.push(`    $ ${way.command}`, `      ${way.effect}`);
  lines.push(...notOfferedLines(view.notOffered ?? []));
  if (view.waiting !== null) lines.push(`waiting  ${cleanText(view.waiting)}`);
  if (view.workspace !== null) {
    const ws = view.workspace;
    lines.push(
      ws.state === "shelved"
        ? `workspace ${cleanText(ws.path)} · shelved ${ws.at === null ? "at an unknown time" : utcMinute(ws.at)} in ${cleanText(ws.store)}`
        : ws.state === "released"
        ? `workspace released ${utcMinute(ws.at)} · was ${cleanText(ws.path)}` +
            (ws.keptBranch === null
              ? ""
              : ` · work kept on ${cleanText(ws.keptBranch.ref)} at ${ws.keptBranch.commit.slice(0, 12)} in ${cleanText(ws.keptBranch.repo)}`)
        : `workspace ${cleanText(ws.path)} · ${ws.state}${ws.state === "foreign" ? "" : baseSuffix(ws.base)}` +
            (card.archivedAt !== null && ws.state !== "foreign" ? " · kept when the card was archived" : ""),
    );
  }
  lines.push(...view.runBlock);
  if (view.changedWhileRunning !== null) lines.push(changedWhileRunningLine(view.changedWhileRunning));

  lines.push("fields");
  if (view.fields.length === 0) lines.push("  none");
  for (const field of view.fields) lines.push(`  ${cleanText(field.name)}  ${cleanText(field.value ?? "")}`);

  lines.push("depends on");
  if (view.dependencies.length === 0) lines.push("  none");
  for (const dep of view.dependencies) lines.push(`  card ${dep.number}  ${dep.stage} · ${dep.status}  ${cleanText(dep.title)}`);

  lines.push("deliverables");
  if (view.deliverables.length === 0) lines.push("  none");
  for (const d of view.deliverables) lines.push(`  ${d.producedBy}  ${cleanText(d.kind)}  ${cleanText(d.name)}  ${cleanText(d.uri)}`);
  if (view.hidden > 0) lines.push(`  ${view.hidden} superseded or replaced not shown: nexus transit deliverables ${card.number} --all`);

  if (view.notes.length > 0) {
    lines.push("notes");
    for (const note of view.notes) {
      const body = note.body.split("\n").map(cleanText);
      const more = body.length - 1;
      lines.push(`  for ${note.stage} from ${note.originStage}  ${body[0]}${more > 0 ? ` (+${more} more lines)` : ""}`);
    }
  }

  if (view.lastReport !== null) {
    const r = view.lastReport;
    lines.push("last report");
    lines.push(
      `  ${addressOf(r.stage, r.track)} · visit ${r.visit ?? "?"} · ${r.outcome} · ${utcMinute(r.at)} · ${r.sessionId ?? r.formationId ?? r.scriptId ?? "no run id"}`,
    );
    lines.push(`  ${reportSummaryLine(r)}`);
  }

  if (view.events.length > 0) {
    lines.push("recent events");
    for (const event of view.events) lines.push(`  ${formatEventLine(event)}`);
  }
  return lines;
}

export async function loadShow(ctx: InterventionContext, card: Card): Promise<ShowView> {
  const { board, preset } = ctx;
  const counts = await board.visitCounts(card.cardId);
  const track = cardTrack(card, counts, preset);
  const [open] = await board.needsHuman({ cardId: card.cardId });
  let waiting: string | null = null;
  if (preset !== null) {
    try {
      const explained = await explainAdmission({ board, preset, cardId: card.cardId, providerFor: (spec) => providerFor(ctx, spec) });
      if (explained !== null && !explained.decision.admitted) waiting = formatWait(explained.decision.wait);
    } catch {
      // Admission could not be worked out (a provider that cannot be made): no waiting line.
    }
  }
  const events = await board.listEvents({ cardId: card.cardId });
  if (waiting === null && card.status === "idle" && !card.running && card.archivedAt === null) {
    const failed = standingFetchFailure(events, addressOf(card.stage, track));
    const reason = failed === null ? null : fetchFailedReason(failed);
    if (reason !== null) waiting = fetchWaitText(reason);
  }
  // A card whose branch could not be pushed waits on that first, whatever its status: it starts no stage until a push succeeds.
  if (card.archivedAt === null) {
    const unpushed = standingPushFailure(events);
    const reason = unpushed === null ? null : pushFailedReason(unpushed);
    if (reason !== null) waiting = pushWaitText(reason);
  }
  const resolved = isResolvedStalled(card, new Set(open === undefined ? [] : [card.cardId]))
    ? { at: resolvedSince(card, events), hint: resolvedHint(card, preset), moves: resolvedMoves(card, preset) }
    : null;
  const workspace = await showWorkspace(ctx, card, events);
  const dependencies: Card[] = [];
  for (const id of await board.listDependencies(card.cardId)) {
    const dep = await board.findCard({ cardId: id });
    if (dep !== null) dependencies.push(dep);
  }
  dependencies.sort((a, b) => a.number - b.number);
  const reports = await board.listReports(card.cardId);
  const runs = await cardRuns(board, card);
  const resumeHint = (_run: CardRun) => offersResume();
  const deliverables = await board.listDeliverables(card.cardId, { includeSuperseded: true });
  const transitions = await board.listTransitions(card.cardId);
  const statuses = await readCardRunStatus(runs, { readMachine: ctx.deps.readMachine, rerun: `nexus transit show ${card.number}` });
  const fields = await board.getFields(card.cardId);
  const offer =
    card.status === "stalled" && card.archivedAt === null && !card.running
      ? stalledOffer(preset, card, {
          reason: open?.reason ?? null,
          forward: preset === null ? null : await readForwardFacts(board, preset),
          presetWhy: preset === null ? "no preset was read; name one with --preset" : null,
          restart: preset === null ? null : await readRestartFacts(board, card),
        })
      : null;
  let rounds: ShowView["rounds"] = [];
  if (preset !== null) {
    rounds = cappedExits(preset).map((e) => ({
      label: roundsLabel(e),
      exit: e.owner,
      outcome: e.outcome,
      to: e.to.address,
      used: roundsUsed(preset, e, transitions),
      maxRounds: e.maxRounds,
    }));
  }
  return {
    card,
    track,
    visit: counts.current.visit,
    chosen: chosenEntryOf(card, transitions, deliverables),
    open: open ?? null,
    resolved,
    ways: offer === null ? null : offer.ways,
    notOffered: offer === null ? null : offer.notOffered,
    waiting,
    // Whether a stage is skipped is read without the file-existence check the engine applies (`gonePath`).
    holdsTouchLock: preset !== null && holdsTouchLock(preset, card, holdingOf(deliverables, fields)),
    workspace,
    runBlock: formatCardRun(card, statuses, resumeHint, Date.now()).slice(2),
    runs: statuses.map((status) => ({ status, resumable: status.kind === "stopped" && resumeHint(status.run) })),
    changedWhileRunning: changedWhileRunning(card, events),
    fields,
    dependencies,
    ...currentDeliverables(deliverables),
    notes: await board.listStageNotes(card.cardId),
    lastReport: reports.at(-1) ?? null,
    events: events.slice(-10),
    rounds,
  };
}

/**
 * The first workspace a preset provider holds a record of (or finds foreign),
 * else the latest `workspace-released` event's path. A describe that throws
 * gives null.
 */
async function showWorkspace(ctx: InterventionContext, card: Card, events: readonly BoardEvent[]): Promise<ShowWorkspace | null> {
  if (ctx.preset !== null) {
    try {
      for (const spec of presetProviders(ctx.preset)) {
        const ws = await workspaceUnder(ctx, card, spec, card.stage);
        const state = ws?.description.state;
        if (state === "present" || state === "missing" || state === "foreign") {
          return { state, path: ws!.handle.path, base: showBaseOf(ws!.description.detail) };
        }
        if (state === "shelved") {
          const detail = ws!.description.detail;
          const at = Number(detail.shelvedAt);
          return {
            state,
            path: ws!.handle.path,
            base: showBaseOf(detail),
            at: Number.isFinite(at) && detail.shelvedAt !== undefined ? at : null,
            store: detail.shelfStore ?? "its provider's shelf",
          };
        }
      }
    } catch {
      return null;
    }
  }
  const released = [...events].reverse().find((e) => e.kind === "workspace-released");
  const path = (released?.payload as { path?: unknown } | undefined)?.path;
  return released !== undefined && typeof path === "string"
    ? { state: "released", at: released.at, path, keptBranch: keptBranchFromPayload(released.payload) }
    : null;
}

// ── deliverables ────────────────────────────────────────────────────────────

/**
 * `show`'s deliverables: the current records (`deliverableVersions`) and how
 * many others there are. Give it every record of the card. Pure.
 */
export function currentDeliverables(every: readonly Deliverable[]): { deliverables: Deliverable[]; currentVersions: DeliverableVersion[]; hidden: number } {
  const current = deliverableVersions(every).filter((v) => v.state === "current");
  return { deliverables: current.map((v) => v.deliverable), currentVersions: current, hidden: every.length - current.length };
}

export interface DeliverableLine extends DeliverableVersion {
  /** The local file the uri names, when it names one. */
  path: string | null;
  missing: boolean;
  /** The recorded hash is set, the file is there, and it now holds other bytes. */
  otherContent: boolean;
  /** The standing release of the workspace `path` resolves against (`releaseOf`), or null. */
  workspaceReleased: StandingRelease | null;
}

/** The second line of a listing entry: what was recorded of the content and its commit, and whether the file changed since. Pure. */
export function contentLine(d: Deliverable, otherContent: boolean): string {
  const c = d.content;
  const parts: string[] = [];
  if (c.sha256 !== null) {
    parts.push(`sha256 ${c.sha256.slice(0, 12)}`, `${c.size ?? "?"} bytes`);
    if (c.gitCommit !== null) parts.push(`commit ${c.gitCommit.slice(0, 12)}`);
    else if (c.commitNote !== null) parts.push(cleanText(c.commitNote));
  } else {
    parts.push(`content not recorded: ${c.contentNote === null ? "attached before nexus kept content hashes" : cleanText(c.contentNote)}`);
    if (c.size !== null) parts.push(`${c.size} bytes`);
  }
  if (otherContent) parts.push("the file now holds other content");
  return `      ${parts.join(" · ")}`;
}

/**
 * Grouped by producer, groups in the order of their first deliverable, each
 * oldest first. Each entry is its kind's version, a superseded or replaced
 * one marked so, and under it `contentLine`. Pure.
 */
export function formatDeliverables(lines: readonly DeliverableLine[]): string[] {
  const groups = groupByProducer(lines);
  const out: string[] = [];
  for (const [producer, group] of groups) {
    out.push(producer);
    for (const { deliverable: d, version, state, replacedBy, path, missing, otherContent, workspaceReleased } of group) {
      let text = `  ${cleanText(d.kind)} v${version}  ${cleanText(d.name)}  ${cleanText(d.uri)}`;
      if (path !== null) text += ` → ${cleanText(path)}`;
      if (workspaceReleased !== null) text += ` (workspace released at ${cleanText(workspaceReleased.stage)})`;
      else if (missing) text += " (missing)";
      if (state === "superseded") text += ` (superseded ${utcMinute(d.supersededAt!)})`;
      if (state === "replaced") text += ` (replaced by v${replacedBy})`;
      out.push(text, contentLine(d, otherContent));
    }
  }
  return out;
}

/** `lines` by producer, groups in the order of their first line, each in input order. Pure. */
export function groupByProducer<T extends { deliverable: Deliverable }>(lines: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const line of lines) {
    const group = groups.get(line.deliverable.producedBy);
    if (group) group.push(line);
    else groups.set(line.deliverable.producedBy, [line]);
  }
  return groups;
}

/**
 * The workspace a deliverable's relative uri resolves against: the card's,
 * under its producing stage's provider, with what the provider says of it.
 */
async function producerWorkspace(ctx: InterventionContext, card: Card, producedBy: string): Promise<{ path: string; state: WorkspaceState } | null> {
  const preset = ctx.preset;
  if (preset === null) return null;
  const { stage: name, track } = parseAddress(producedBy);
  const stage = preset.stages.find((s) => s.name === name);
  if (stage === undefined) return null;
  try {
    const ws = await workspaceUnder(ctx, card, providerAt(stage, track), producedBy);
    return ws === null ? null : { path: ws.handle.path, state: ws.description.state };
  } catch {
    return null;
  }
}

/**
 * The card's current deliverables, of `kind` when given, or with `all` every
 * version; `hidden` counts those of `kind` left out (superseded or replaced).
 * Versions are worked out over every record of the card (`deliverableVersions`).
 * Each line's `workspaceReleased` applies `releaseOf` to its producer's
 * workspace over `opts.events` (the card's, oldest first; none when not given).
 */
export async function loadDeliverables(
  ctx: InterventionContext,
  card: Card,
  kind?: string,
  opts: { all?: boolean; events?: readonly BoardEvent[] } = {},
): Promise<{ lines: DeliverableLine[]; hidden: number }> {
  const every = deliverableVersions(await ctx.board.listDeliverables(card.cardId, { includeSuperseded: true }));
  const ofKind = kind === undefined ? every : every.filter((v) => v.deliverable.kind === kind);
  const shown = opts.all ? ofKind : ofKind.filter((v) => v.state === "current");
  const events = opts.events ?? [];
  const workspaces = new Map<string, { path: string; state: WorkspaceState } | null>();
  const lines: DeliverableLine[] = [];
  for (const v of shown) {
    const d = v.deliverable;
    if (!workspaces.has(d.producedBy)) workspaces.set(d.producedBy, await producerWorkspace(ctx, card, d.producedBy));
    const ws = workspaces.get(d.producedBy)!;
    const workspace = ws?.path ?? null;
    const resolved = resolveDeliverableUri(d.uri, workspace);
    const path = "path" in resolved ? resolved.path : null;
    const missing = deliverableGonePath(d, workspace) !== null;
    const workspaceReleased = ws === null ? null : releaseOf(ws.state, ws.path, events);
    lines.push({ ...v, path, missing, otherContent: await holdsOtherContent(d, path, missing), workspaceReleased });
  }
  return { lines, hidden: ofKind.length - shown.length };
}

/** Whether the file at `path` now holds other bytes than `d` recorded: only when a hash was recorded and the file is there. */
async function holdsOtherContent(d: Deliverable, path: string | null, missing: boolean): Promise<boolean> {
  if (d.content.sha256 === null || path === null || missing) return false;
  const now = await hashDeliverableFile(path);
  if ("sha256" in now) return now.sha256 !== d.content.sha256;
  // Too large to hash now: it cannot hold what was recorded, which was hashed.
  return "size" in now;
}

