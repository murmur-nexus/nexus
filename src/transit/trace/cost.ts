import { isFinished } from "../admission/index.js";
import type { Card } from "../board/index.js";
import { cleanText } from "../cleanText.js";
import type { Preset } from "../preset/index.js";
import { formatRunDuration } from "../run/launchMarks.js";
import type { ModelFrom } from "../run/runModel.js";
import type { CardRunKind, CardRunRecord, RecordedSession } from "./runs.js";
import { TOKEN_BASES, type TokenBasis, type TokenPart, type TraceSummary } from "./traceFile.js";
import type { Waiting } from "./waited.js";

// What runs spent, per stage or track address and in total, for one card or the
// whole board. Tokens and capsule time are summed from the traces of the sessions
// capsule runs started; a session whose trace cannot be read is named and left out
// of every sum. Wall time is each run's start event to its end event, scripts
// included; a run with no end recorded is named and left out of wall time. Pure
// given the trace reader.
//
// Every token figure carries its basis (traceFile.ts `lineBasis`): a run's basis is
// the one basis of all its token lines, `mixed` when they hold more than one, `none`
// when they hold none (a script, an uncounted session). The plain token sums add
// whatever bases are below them; the text never prints a token cell of a `mixed` row,
// and `--by` splits a mixed group into one part row per run basis.

/** A run's, or a set of runs', token basis: the one basis of its token lines, `mixed` for more, `none` for none. */
type RunBasis = TokenBasis | "mixed" | "none";

/** Run bases in the order part rows are given. */
const RUN_BASES: readonly RunBasis[] = [...TOKEN_BASES, "mixed", "none"];

type SessionCostStatus = "counted" | "gone" | "unreadable" | "not-recorded";

interface SessionCost {
  member: string | null;
  entry: boolean;
  sessionId: string;
  recordsDir: string | null;
  status: SessionCostStatus;
  /** Every field from here to `timeMs` is null unless the session was counted. */
  ended: boolean | null;
  exitStatus: unknown;
  startedAt: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  timeMs: number | null;
  /** The trace's token parts by basis. */
  tokens: TokenPart[] | null;
  /** The trace's `session_start.model`; null when it names none. */
  model: string | null;
  /** Said of a counted session whose trace has no `session_end`; null otherwise. */
  note: string | null;
  /** Why the session was not counted; null when it was. */
  reason: string | null;
}

/** The figures a run, an address, an average or a card has: tokens, capsule time, wall time. */
interface Figures {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Capsule time: from the traces. 0 for a script. */
  timeMs: number;
  /** Wall time: start event to end event, over the runs with an end recorded. */
  wallMs: number;
}

interface CostTotals extends Figures {
  /** Runs: capsule, team and script. */
  runs: number;
  /** Every session named: each recorded session, plus one per team run whose members were not recorded. 0 for a script. */
  sessions: number;
  /** Sessions whose trace was read and summed. */
  counted: number;
  /** Runs with an end recorded. */
  timed: number;
  /** `none` when no run here has a token line; the one basis when the token lines hold one; else `mixed`. */
  basis: RunBasis;
  /** The runs' token parts merged by basis, in `TOKEN_BASES` order. */
  tokens: TokenPart[];
}

/** The run at an address that ended last, with its own figures. */
interface LastRun extends Figures {
  card: number;
  run: number;
  runId: string;
  endedAt: number;
}

interface AddressCost extends CostTotals {
  address: string;
  /** Each figure over the runs here with an end recorded, divided by their count and rounded; null when none has ended. */
  average: Figures | null;
  last: LastRun | null;
}

interface RunCost {
  card: number;
  run: number;
  address: string;
  kind: CardRunKind;
  runId: string;
  startedAt: number;
  endedAt: number | null;
  /** Latest counted session end minus earliest counted session start; 0 when none was counted, and for a script. */
  timeMs: number;
  /** `endedAt - startedAt`; null when no end is recorded. */
  wallMs: number | null;
  /** The address up to its first `.`. */
  stage: string;
  /** The address after its first `.`; null for a run at a stage with no track. */
  track: string | null;
  /** The model the board's log recorded for the run, else (a single capsule) its trace's; null when unknown. */
  model: string | null;
  /** Where `model` came from: the start event's `preset` or `manifest`, or `trace`. */
  modelFrom: ModelFrom | "trace" | null;
  basis: RunBasis;
  /** The counted sessions' token parts merged by basis. */
  tokens: TokenPart[];
  /** `[]` for a script. */
  sessions: SessionCost[];
  /** The run's own sums (`runs` 1). */
  totals: CostTotals;
}

interface NotCounted {
  card: number;
  run: number;
  address: string;
  runId: string;
  /** Null for a single capsule, and for a team whose members were not recorded. */
  member: string | null;
  /** Null for a team whose members were not recorded. */
  sessionId: string | null;
  reason: string;
}

/** A run with no end recorded: left out of wall time, per run and last run. */
interface NotTimed {
  card: number;
  run: number;
  address: string;
  runId: string;
  startedAt: number;
}

/** One card's runs, numbered as `cardRunRecords` numbers them. */
export interface CardRuns {
  card: number;
  records: readonly CardRunRecord[];
}

export interface RunsCost {
  /** Cards with at least one run. */
  cards: number;
  /** In the order of each address's earliest start (then card number, then run number). */
  addresses: AddressCost[];
  total: CostTotals;
  /** Card by card in the order given, each card's runs oldest first. */
  runs: RunCost[];
  notCounted: NotCounted[];
  notTimed: NotTimed[];
  scriptRuns: number;
}

const zero = (): CostTotals => ({
  runs: 0,
  sessions: 0,
  counted: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  timeMs: 0,
  wallMs: 0,
  timed: 0,
  basis: "none",
  tokens: [],
});

/** `a` and `b` merged by basis, in `TOKEN_BASES` order. */
function mergeTokens(a: readonly TokenPart[], b: readonly TokenPart[]): TokenPart[] {
  return TOKEN_BASES.flatMap((basis) => {
    const parts = [...a, ...b].filter((p) => p.basis === basis);
    if (parts.length === 0) return [];
    const into: TokenPart = { basis, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, lines: 0, fromActualLines: 0 };
    for (const p of parts) {
      into.inputTokens += p.inputTokens;
      into.outputTokens += p.outputTokens;
      into.cacheReadTokens += p.cacheReadTokens;
      into.cacheWriteTokens += p.cacheWriteTokens;
      into.lines += p.lines;
      into.fromActualLines += p.fromActualLines;
    }
    return [into];
  });
}

/**
 * The basis of merged token parts. Merging keeps one part per basis, so this is `none`
 * for no part, the one basis for one, and `mixed` when the runs below hold two or more
 * bases between them, or one run does alone. Runs with no token line add no part.
 */
function basisOf(tokens: readonly TokenPart[]): RunBasis {
  return tokens.length === 0 ? "none" : tokens.length === 1 ? tokens[0].basis : "mixed";
}

const zeroFigures = (): Figures => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, timeMs: 0, wallMs: 0 });

function addFigures(into: Figures, from: Figures): void {
  into.inputTokens += from.inputTokens;
  into.outputTokens += from.outputTokens;
  into.cacheReadTokens += from.cacheReadTokens;
  into.cacheWriteTokens += from.cacheWriteTokens;
  into.timeMs += from.timeMs;
  into.wallMs += from.wallMs;
}

function add(into: CostTotals, from: CostTotals): void {
  into.runs += from.runs;
  into.sessions += from.sessions;
  into.counted += from.counted;
  addFigures(into, from);
  into.timed += from.timed;
  into.tokens = mergeTokens(into.tokens, from.tokens);
  into.basis = basisOf(into.tokens);
}

const figuresOf = (f: Figures): Figures => ({
  inputTokens: f.inputTokens,
  outputTokens: f.outputTokens,
  cacheReadTokens: f.cacheReadTokens,
  cacheWriteTokens: f.cacheWriteTokens,
  timeMs: f.timeMs,
  wallMs: f.wallMs,
});

/** Each figure of `sum` divided by `count`, rounded; null for a count of 0. */
function averageOf(sum: Figures, count: number): Figures | null {
  if (count === 0) return null;
  return {
    inputTokens: Math.round(sum.inputTokens / count),
    outputTokens: Math.round(sum.outputTokens / count),
    cacheReadTokens: Math.round(sum.cacheReadTokens / count),
    cacheWriteTokens: Math.round(sum.cacheWriteTokens / count),
    timeMs: Math.round(sum.timeMs / count),
    wallMs: Math.round(sum.wallMs / count),
  };
}

const memberPart = (member: string | null): string => (member === null ? "" : ` ${member}`);

function uncounted(s: RecordedSession, status: Exclude<SessionCostStatus, "counted">, reason: string): SessionCost {
  return {
    member: s.member,
    entry: s.entry,
    sessionId: s.sessionId,
    recordsDir: s.recordsDir,
    status,
    ended: null,
    exitStatus: null,
    startedAt: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    timeMs: null,
    tokens: null,
    model: null,
    note: null,
    reason,
  };
}

async function sessionCost(record: CardRunRecord, s: RecordedSession, read: (recordsDir: string) => Promise<TraceSummary>): Promise<SessionCost> {
  if (s.recordsDir === null) return uncounted(s, "not-recorded", "its records location was not recorded");
  const summary = await read(s.recordsDir);
  if (summary.kind === "gone") return uncounted(s, "gone", `its trace is gone (${summary.path} does not exist)`);
  if (summary.kind === "unreadable") return uncounted(s, "unreadable", `its trace is unreadable (${summary.why})`);
  return {
    member: s.member,
    entry: s.entry,
    sessionId: s.sessionId,
    recordsDir: s.recordsDir,
    status: "counted",
    ended: summary.ended,
    exitStatus: summary.exitStatus,
    startedAt: summary.startedAt,
    inputTokens: summary.inputTokens,
    outputTokens: summary.outputTokens,
    cacheReadTokens: summary.cacheReadTokens,
    cacheWriteTokens: summary.cacheWriteTokens,
    timeMs: summary.timeMs,
    tokens: summary.tokens.map((p) => ({ ...p })),
    model: summary.model,
    note: summary.ended
      ? null
      : `${s.sessionId} (run ${record.run} ${record.address}${memberPart(s.member)}) has no session_end (still running, or killed): counted from the events it recorded`,
    reason: null,
  };
}

/** One run's cost: its sessions read through `read`, its sums, and what was not counted. */
async function runCost(card: number, record: CardRunRecord, read: (recordsDir: string) => Promise<TraceSummary>, notCounted: NotCounted[]): Promise<RunCost> {
  const sessions: SessionCost[] = [];
  for (const s of record.sessions ?? []) sessions.push(await sessionCost(record, s, read));
  const totals = zero();
  totals.runs = 1;
  if (record.sessions === null) {
    totals.sessions = 1;
    const lists = record.roster === null ? "" : `; mur trace show ${record.runId} --workdir ${record.roster} lists them`;
    notCounted.push({
      card,
      run: record.run,
      address: record.address,
      runId: record.runId,
      member: null,
      sessionId: null,
      reason: `its members were not recorded (the run predates session recording)${lists}`,
    });
  }
  let firstStart: number | null = null;
  let lastEnd: number | null = null;
  for (const s of sessions) {
    totals.sessions += 1;
    if (s.status !== "counted") {
      notCounted.push({ card, run: record.run, address: record.address, runId: record.runId, member: s.member, sessionId: s.sessionId, reason: s.reason! });
      continue;
    }
    totals.counted += 1;
    totals.inputTokens += s.inputTokens!;
    totals.outputTokens += s.outputTokens!;
    totals.cacheReadTokens += s.cacheReadTokens!;
    totals.cacheWriteTokens += s.cacheWriteTokens!;
    totals.tokens = mergeTokens(totals.tokens, s.tokens!);
    const start = s.startedAt!;
    const end = start + s.timeMs!;
    firstStart = firstStart === null ? start : Math.min(firstStart, start);
    lastEnd = lastEnd === null ? end : Math.max(lastEnd, end);
  }
  totals.timeMs = firstStart === null || lastEnd === null ? 0 : lastEnd - firstStart;
  const wallMs = record.endedAt === null ? null : record.endedAt - record.startedAt;
  if (wallMs !== null) {
    totals.wallMs = wallMs;
    totals.timed = 1;
  }
  totals.basis = basisOf(totals.tokens);
  const { stage, track } = splitAddress(record.address);
  const { model, modelFrom } = runModel(record, sessions);
  return {
    card,
    run: record.run,
    address: record.address,
    kind: record.kind,
    runId: record.runId,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    timeMs: totals.timeMs,
    wallMs,
    stage,
    track,
    model,
    modelFrom,
    basis: totals.basis,
    tokens: totals.tokens.map((p) => ({ ...p })),
    sessions,
    totals,
  };
}

/** An address's stage and track: a stage name holds no `.`, so the first `.` separates them. */
function splitAddress(address: string): { stage: string; track: string | null } {
  const dot = address.indexOf(".");
  return dot < 0 ? { stage: address, track: null } : { stage: address.slice(0, dot), track: address.slice(dot + 1) };
}

/**
 * The model a run ran on: the one its start event recorded (a model the preset set
 * included); else, for a single capsule, the `session_start.model` of its entry
 * session's trace, then of any other counted session's. Null for teams and scripts.
 */
function runModel(record: CardRunRecord, sessions: readonly SessionCost[]): { model: string | null; modelFrom: ModelFrom | "trace" | null } {
  if (record.model !== null) return { model: record.model, modelFrom: record.modelFrom };
  if (record.kind !== "session") return { model: null, modelFrom: null };
  const ordered = [...sessions.filter((s) => s.entry), ...sessions.filter((s) => !s.entry)];
  const found = ordered.find((s) => s.status === "counted" && s.model !== null);
  return found === undefined ? { model: null, modelFrom: null } : { model: found.model, modelFrom: "trace" };
}

/** Whether ended run `a` counts as later than `b` for `last run`: newer end, then later start, higher card, higher run. */
function endedLater(a: RunCost, b: RunCost): boolean {
  if (a.endedAt! !== b.endedAt!) return a.endedAt! > b.endedAt!;
  if (a.startedAt !== b.startedAt) return a.startedAt > b.startedAt;
  if (a.card !== b.card) return a.card > b.card;
  return a.run > b.run;
}

/** Whether run `a` starts before `b`: earlier start, then lower card, lower run. */
function startsBefore(a: RunCost, b: RunCost): boolean {
  if (a.startedAt !== b.startedAt) return a.startedAt < b.startedAt;
  if (a.card !== b.card) return a.card < b.card;
  return a.run < b.run;
}

/** What the runs of `cards` spent, reading each session's trace with `read`. Pure given `read`. */
export async function runsCost(cards: readonly CardRuns[], read: (recordsDir: string) => Promise<TraceSummary>): Promise<RunsCost> {
  const runs: RunCost[] = [];
  const notCounted: NotCounted[] = [];
  const notTimed: NotTimed[] = [];
  let scriptRuns = 0;
  let withRuns = 0;
  for (const { card, records } of cards) {
    if (records.length > 0) withRuns += 1;
    for (const record of records) {
      if (record.kind === "script") scriptRuns += 1;
      const r = await runCost(card, record, read, notCounted);
      if (r.wallMs === null) notTimed.push({ card, run: r.run, address: r.address, runId: r.runId, startedAt: r.startedAt });
      runs.push(r);
    }
  }

  const addresses: AddressCost[] = groupRuns(runs, (r) => r.address).map(({ runs: here }) => {
    const { totals, average } = sumRuns(here);
    let last: RunCost | null = null;
    for (const r of here) if (r.endedAt !== null && (last === null || endedLater(r, last))) last = r;
    return {
      address: here[0].address,
      ...totals,
      average,
      last: last === null ? null : { card: last.card, run: last.run, runId: last.runId, endedAt: last.endedAt!, ...figuresOf(last.totals) },
    };
  });
  const total = zero();
  for (const a of addresses) add(total, a);
  return { cards: withRuns, addresses, total, runs, notCounted, notTimed, scriptRuns };
}

/** `runs` grouped by `keyOf`, in the order of each group's earliest start (`startsBefore`); each group's runs in the order given. */
function groupRuns(runs: readonly RunCost[], keyOf: (r: RunCost) => string): { first: RunCost; runs: RunCost[] }[] {
  const groups = new Map<string, { first: RunCost; runs: RunCost[] }>();
  for (const r of runs) {
    const key = keyOf(r);
    const at = groups.get(key);
    if (at === undefined) groups.set(key, { first: r, runs: [r] });
    else {
      at.runs.push(r);
      if (startsBefore(r, at.first)) at.first = r;
    }
  }
  return [...groups.values()].sort((a, b) => (startsBefore(a.first, b.first) ? -1 : startsBefore(b.first, a.first) ? 1 : 0));
}

/** The runs' totals, and each figure averaged over those with an end recorded. */
function sumRuns(runs: readonly RunCost[]): { totals: CostTotals; average: Figures | null } {
  const totals = zero();
  const endedSum = zeroFigures();
  for (const r of runs) {
    add(totals, r.totals);
    if (r.endedAt !== null) addFigures(endedSum, r.totals);
  }
  return { totals, average: averageOf(endedSum, totals.timed) };
}

// ── groups ─────────────────────────────────────────────────────────────────

/** What `cost --by` groups runs by. */
export type GroupDim = "stage" | "track" | "model";

export const GROUP_DIMS: readonly GroupDim[] = ["stage", "track", "model"];

/** A group's runs of one run basis. */
interface GroupPart extends CostTotals {
  basis: RunBasis;
  /** Over this part's runs with an end recorded; null when none has ended. */
  average: Figures | null;
}

interface GroupCost extends CostTotals {
  /** The runs' value for each dim grouped by, and only those: `track` null for a stage with no track, `model` null when unknown. */
  key: { stage?: string; track?: string | null; model?: string | null };
  average: Figures | null;
  /** One part per run basis present (`RUN_BASES` order) when the group is `mixed` and its runs differ in basis; null otherwise. */
  parts: GroupPart[] | null;
}

/**
 * The runs grouped by the dims of `by`, in its order: one group per key some run has,
 * ordered by each group's earliest start. A `mixed` group whose runs differ in basis
 * is also split into one part per run basis, so each part's tokens are of one basis
 * (or of `mixed` runs alone). A group of one token basis and runs with none (scripts)
 * stays whole: its token figures add no bases. Pure.
 */
export function groupCosts(runs: readonly RunCost[], by: readonly GroupDim[]): GroupCost[] {
  const keyOf = (r: RunCost): GroupCost["key"] => {
    const key: GroupCost["key"] = {};
    for (const dim of by) {
      if (dim === "stage") key.stage = r.stage;
      else if (dim === "track") key.track = r.track;
      else key.model = r.model;
    }
    return key;
  };
  return groupRuns(runs, (r) => JSON.stringify(by.map((dim) => r[dim]))).map(({ runs: here }) => {
    const { totals, average } = sumRuns(here);
    const bases = RUN_BASES.filter((basis) => here.some((r) => r.basis === basis));
    const parts =
      totals.basis !== "mixed" || bases.length < 2
        ? null
        : bases.map((basis): GroupPart => {
            const part = sumRuns(here.filter((r) => r.basis === basis));
            return { ...part.totals, average: part.average };
          });
    return { key: keyOf(here[0]), ...totals, average, parts };
  });
}

// ── per card ───────────────────────────────────────────────────────────────

export interface PerCardInput {
  card: Pick<Card, "number" | "title" | "stage" | "status" | "archivedAt" | "createdAt">;
  /** `at` of the card's newest transition; null when it has none. */
  lastTransitionAt: number | null;
  /** The sum of the card's waits (waited.ts). */
  waitedMs: number;
}

interface PerCard {
  /** Finished cards (`isFinished`) with at least one run. */
  finished: number;
  average: (Figures & { waitedMs: number }) | null;
  last: ({ card: number; title: string; finishedAt: number } & Figures & { waitedMs: number }) | null;
}

/** When the card finished: the later of its newest transition and its archiving; its creation when it has neither. */
function finishedAtOf(input: Pick<PerCardInput, "card" | "lastTransitionAt">): number {
  const times = [input.lastTransitionAt, input.card.archivedAt].filter((t): t is number => t !== null);
  return times.length === 0 ? input.card.createdAt : Math.max(...times);
}

/** The average over finished cards with a run of each card's figures (all its runs) and waits, and the card that finished last. Pure. */
export function perCardOf(preset: Preset, cards: readonly PerCardInput[], runs: readonly RunCost[]): PerCard {
  const byCard = new Map<number, Figures>();
  for (const r of runs) {
    let f = byCard.get(r.card);
    if (f === undefined) {
      f = zeroFigures();
      byCard.set(r.card, f);
    }
    addFigures(f, r.totals);
  }
  const sum = zeroFigures();
  let waitedSum = 0;
  let finished = 0;
  let last: { input: PerCardInput; finishedAt: number; figures: Figures } | null = null;
  for (const input of cards) {
    const figures = byCard.get(input.card.number);
    if (figures === undefined || !isFinished(preset, input.card)) continue;
    finished += 1;
    addFigures(sum, figures);
    waitedSum += input.waitedMs;
    const finishedAt = finishedAtOf(input);
    if (last === null || finishedAt > last.finishedAt || (finishedAt === last.finishedAt && input.card.number > last.input.card.number)) {
      last = { input, finishedAt, figures };
    }
  }
  const average = averageOf(sum, finished);
  return {
    finished,
    average: average === null ? null : { ...average, waitedMs: Math.round(waitedSum / finished) },
    last:
      last === null
        ? null
        : { card: last.input.card.number, title: last.input.card.title, finishedAt: last.finishedAt, ...figuresOf(last.figures), waitedMs: last.input.waitedMs },
  };
}

// ── the report ─────────────────────────────────────────────────────────────

type NotWorkedOut = { computed: false; why: string };

/** What `cost --by` asked for: the dims, in the order given, and the groups. */
interface CostGroups {
  by: GroupDim[];
  rows: GroupCost[];
}

export interface CostReport {
  /** The card asked for; null for the whole board. */
  card: Pick<Card, "cardId" | "number" | "title" | "stage"> | null;
  cost: RunsCost;
  /** Null for one card. */
  perCard: PerCard | NotWorkedOut | null;
  waiting: Waiting | NotWorkedOut;
  /** Null without `--by`: the address table. */
  groups: CostGroups | null;
}

const notWorkedOut = (v: object | null): v is NotWorkedOut => v !== null && "computed" in v && v.computed === false;

function sessionsCell(t: CostTotals): string {
  return t.counted === t.sessions ? String(t.counted) : `${t.counted} of ${t.sessions}`;
}

/** Columns padded to their widest cell: the first `left` left-aligned, the rest right-aligned. */
function table(rows: string[][], left = 1): string[] {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((cell, i) => (i < left ? cell.padEnd(widths[i]) : cell.padStart(widths[i]))).join("  ").trimEnd());
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** `on card 4` / `on cards 2, 3`: distinct, ascending. */
function onCards(cards: readonly number[]): string {
  const distinct = [...new Set(cards)].sort((a, b) => a - b);
  return `on ${distinct.length === 1 ? "card" : "cards"} ${distinct.join(", ")}`;
}

/** A row's figures; with `blankTokens` (a `mixed` row) its four token cells are blank: they would add bases. */
function figureCells(f: Figures, blankTokens = false): string[] {
  const tokens = blankTokens ? ["", "", "", ""] : [String(f.inputTokens), String(f.outputTokens), String(f.cacheReadTokens), String(f.cacheWriteTokens)];
  return [...tokens, formatRunDuration(f.timeMs), formatRunDuration(f.wallMs)];
}

const basisCell = (basis: RunBasis): string => (basis === "none" ? "-" : basis);

const FIGURE_HEADER = ["runs", "sessions", "basis", "input", "output", "cache read", "cache write", "capsule time", "wall time", ""];

/** The basis of one card's runs. */
function cardBasis(runs: readonly RunCost[], card: number): RunBasis {
  return basisOf(runs.filter((r) => r.card === card).reduce<TokenPart[]>((into, r) => mergeTokens(into, r.tokens), []));
}

/**
 * The `per card` and `last card` rows, board-wide. The average adds every finished
 * card's runs, so its token cells are blank when the board's total is `mixed`; the last
 * card's when its own runs are.
 */
function perCardRows(report: CostReport, lead: number): string[][] {
  const perCard = report.perCard;
  if (perCard === null || notWorkedOut(perCard)) return [];
  const pad = Array<string>(lead - 1).fill("");
  const row = (label: string, f: Figures, blank: boolean, waitedMs: number) => [label, ...pad, "", "", "", ...figureCells(f, blank), `waited ${formatRunDuration(waitedMs)}`];
  const rows: string[][] = [];
  if (perCard.average !== null) {
    rows.push(row(`  per card (${perCard.finished} finished)`, perCard.average, report.cost.total.basis === "mixed", perCard.average.waitedMs));
  }
  if (perCard.last !== null) {
    rows.push(row(`  last card (card ${perCard.last.card})`, perCard.last, cardBasis(report.cost.runs, perCard.last.card) === "mixed", perCard.last.waitedMs));
  }
  return rows;
}

function costTable(report: CostReport): string[] {
  const { cost } = report;
  const board = report.card === null;
  const rows: string[][] = [["address", ...FIGURE_HEADER]];
  const totalsRow = (label: string, t: CostTotals) => [label, String(t.runs), sessionsCell(t), basisCell(t.basis), ...figureCells(t, t.basis === "mixed"), ""];
  const figuresRow = (label: string, f: Figures, blank: boolean) => [label, "", "", "", ...figureCells(f, blank), ""];
  for (const a of cost.addresses) {
    const mixed = a.basis === "mixed";
    rows.push(totalsRow(cleanText(a.address), a));
    if (a.average !== null) rows.push(figuresRow("  per run", a.average, mixed));
    if (a.last !== null) rows.push(figuresRow(board ? `  last run (card ${a.last.card} run ${a.last.run})` : `  last run (run ${a.last.run})`, a.last, mixed));
  }
  rows.push(totalsRow("total", cost.total));
  rows.push(...perCardRows(report, 1));
  return table(rows);
}

/** `--by`'s table: one row per group, its key cells first, then `per run`, or a mixed group's part rows. */
function groupTable(report: CostReport, groups: CostGroups): string[] {
  const { by } = groups;
  const pad = Array<string>(by.length - 1).fill("");
  const rows: string[][] = [[...by, ...FIGURE_HEADER]];
  const counts = (t: CostTotals) => [String(t.runs), sessionsCell(t), basisCell(t.basis), ...figureCells(t, t.basis === "mixed"), ""];
  const perRun = (label: string, f: Figures, blank: boolean) => [label, ...pad, "", "", "", ...figureCells(f, blank), ""];
  for (const g of groups.rows) {
    const keyCells = by.map((dim) => {
      const value = g.key[dim];
      return value === null || value === undefined ? "-" : cleanText(value);
    });
    rows.push([...keyCells, ...counts(g)]);
    if (g.parts === null) {
      if (g.average !== null) rows.push(perRun("  per run", g.average, g.basis === "mixed"));
      continue;
    }
    for (const part of g.parts) {
      rows.push([`  ${part.basis}`, ...pad, ...counts(part)]);
      if (part.average !== null) rows.push(perRun("    per run", part.average, part.basis === "mixed"));
    }
  }
  rows.push(["total", ...pad, ...counts(report.cost.total)]);
  rows.push(...perCardRows(report, by.length));
  return table(rows, by.length);
}

/** The footnotes under either table: the addresses that add bases (address table only), and lines counted from their `*_actual` pair. */
function basisNotes(report: CostReport): string[] {
  const out: string[] = [];
  if (report.groups === null) {
    const mixed = report.cost.addresses.filter((a) => a.basis === "mixed").map((a) => cleanText(a.address));
    if (mixed.length > 0) {
      out.push(`mixed: ${mixed.join(", ")} ${mixed.length === 1 ? "adds" : "add"} token counts of different bases; nexus transit cost --by stage,track shows each part`);
    }
  }
  const fromActual = report.cost.total.tokens.reduce((n, p) => n + p.fromActualLines, 0);
  if (fromActual > 0) {
    const one = fromActual === 1;
    out.push(
      `provider: ${plural(fromActual, "inference line")} marked estimate ${one ? "is" : "are"} counted from input_tokens_actual and output_tokens_actual`,
    );
  }
  return out;
}

function waitingLines(waiting: Waiting): string[] {
  return [
    "",
    "waited: time at a stage while nothing ran there; terminal stages left out",
    ...table([
      ["stage", "visits", "waited", "per visit"],
      ...waiting.stages.map((s) => [cleanText(s.stage), String(s.visits), formatRunDuration(s.waitedMs), formatRunDuration(s.averageMs)]),
      ["total", String(waiting.visits), formatRunDuration(waiting.waitedMs), ""],
    ]),
  ];
}

/** `cost`'s text: a heading, the table, what was not counted or timed, then the waited table. */
export function formatCost(report: CostReport): string[] {
  const { cost } = report;
  const out: string[] = [];
  if (report.card === null) {
    if (cost.runs.length === 0) return ["nothing to count: no card has a run"];
    out.push(`board  ${plural(cost.cards, "card")} with runs, ${plural(cost.runs.length, "run")}`);
  } else {
    out.push(`card ${report.card.number}  ${cleanText(report.card.title)}`);
    if (cost.runs.length === 0) {
      out.push(`nothing to count: card ${report.card.number} has no runs`);
      return out;
    }
  }
  out.push(...(report.groups === null ? costTable(report) : groupTable(report, report.groups)));
  out.push(...basisNotes(report));

  const notes = cost.runs.flatMap((r) => r.sessions.filter((s) => s.note !== null).map((s) => ({ card: r.card, note: s.note! })));
  if (report.card === null) {
    if (cost.notCounted.length > 0) {
      out.push(`not counted: ${plural(cost.notCounted.length, "session")} ${onCards(cost.notCounted.map((n) => n.card))}: nexus transit cost <card> names each`);
    }
    if (notes.length > 0) {
      const one = notes.length === 1;
      out.push(
        `note: ${plural(notes.length, "session")} ${onCards(notes.map((n) => n.card))} ${one ? "has" : "have"} no session_end (still running, or killed): counted from the events ${one ? "it" : "they"} recorded`,
      );
    }
    if (cost.notTimed.length > 0) {
      out.push(
        `no end recorded: ${plural(cost.notTimed.length, "run")} ${onCards(cost.notTimed.map((n) => n.card))}: left out of wall time, per run and last run; nexus transit cost <card> names each`,
      );
    }
  } else {
    for (const n of cost.notCounted) {
      const id = n.sessionId ?? n.runId;
      out.push(`not counted: run ${n.run} ${cleanText(n.address)}${cleanText(memberPart(n.member))} ${cleanText(id)}: ${cleanText(n.reason)}`);
    }
    for (const n of notes) out.push(`note: ${cleanText(n.note)}`);
    for (const n of cost.notTimed) {
      out.push(`no end recorded: run ${n.run} ${cleanText(n.address)} ${cleanText(n.runId)}: left out of wall time, per run and last run`);
    }
  }

  if (notWorkedOut(report.waiting)) out.push("", `per card and waited not worked out: ${cleanText(report.waiting.why)}`);
  else out.push(...waitingLines(report.waiting));
  return out;
}

// ── JSON ───────────────────────────────────────────────────────────────────

interface CostJson {
  card: { cardId: string; number: number; title: string; stage: string } | null;
  cards: number;
  addresses: AddressCost[];
  total: CostTotals;
  perCard: ({ computed: true } & PerCard) | NotWorkedOut | null;
  waiting: ({ computed: true } & Waiting) | NotWorkedOut;
  runs: {
    card: number;
    run: number;
    address: string;
    kind: CardRunKind;
    runId: string;
    startedAt: number;
    endedAt: number | null;
    timeMs: number;
    wallMs: number | null;
    stage: string;
    track: string | null;
    model: string | null;
    modelFrom: ModelFrom | "trace" | null;
    basis: RunBasis;
    tokens: TokenPart[];
    sessions: Omit<SessionCost, "reason">[];
  }[];
  notCounted: NotCounted[];
  notTimed: NotTimed[];
  scriptRuns: number;
  /** Null without `--by`. */
  groups: CostGroups | null;
}

const partsCopy = (tokens: readonly TokenPart[]): TokenPart[] => tokens.map((p) => ({ ...p }));
const averageCopy = (f: Figures | null): Figures | null => (f === null ? null : { ...f });

/** `cost --json`'s document, the same keys for one card and the board. Copies stored strings whole. */
export function costJson(report: CostReport): CostJson {
  const { cost, card } = report;
  const perCard = report.perCard;
  return {
    card: card === null ? null : { cardId: card.cardId, number: card.number, title: card.title, stage: card.stage },
    cards: cost.cards,
    addresses: cost.addresses.map((a) => ({ ...a, tokens: partsCopy(a.tokens), average: averageCopy(a.average), last: a.last === null ? null : { ...a.last } })),
    total: { ...cost.total, tokens: partsCopy(cost.total.tokens) },
    perCard: perCard === null ? null : notWorkedOut(perCard) ? { ...perCard } : { computed: true, ...perCard },
    waiting: notWorkedOut(report.waiting)
      ? { ...report.waiting }
      : { computed: true, stages: report.waiting.stages.map((s) => ({ ...s })), visits: report.waiting.visits, waitedMs: report.waiting.waitedMs },
    runs: cost.runs.map((r) => ({
      card: r.card,
      run: r.run,
      address: r.address,
      kind: r.kind,
      runId: r.runId,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      timeMs: r.timeMs,
      wallMs: r.wallMs,
      stage: r.stage,
      track: r.track,
      model: r.model,
      modelFrom: r.modelFrom,
      basis: r.basis,
      tokens: partsCopy(r.tokens),
      sessions: r.sessions.map(({ reason: _reason, ...s }) => ({ ...s, tokens: s.tokens === null ? null : partsCopy(s.tokens) })),
    })),
    notCounted: cost.notCounted.map((n) => ({ ...n })),
    notTimed: cost.notTimed.map((n) => ({ ...n })),
    scriptRuns: cost.scriptRuns,
    groups:
      report.groups === null
        ? null
        : {
            by: [...report.groups.by],
            rows: report.groups.rows.map((g) => ({
              ...g,
              key: { ...g.key },
              tokens: partsCopy(g.tokens),
              average: averageCopy(g.average),
              parts: g.parts === null ? null : g.parts.map((p) => ({ ...p, tokens: partsCopy(p.tokens), average: averageCopy(p.average) })),
            })),
          },
  };
}
