import type { BoardEvent, BoardLogEntry, Card, CardField, ReportOutcome } from "../board/index.js";
import type { Formation } from "../../capsuleRegistry.js";
import { isLead, memberState } from "../../formationView.js";
import type { MemberState } from "../../memberStates.js";
import {
  cardJson,
  commitJson,
  deliverableJson,
  needsPersonJson,
  rowRunIdJson,
  runIdJson,
  type CardJson,
  type CommitJson,
  type DeliverableJson,
  type NeedsPersonJson,
  type RunIdJson,
} from "../json.js";
import { runStateWords, type CardRunStatus } from "../session/status.js";
import type { CardRunTiming } from "../session/cardRun.js";
import type { SettingFrom } from "../run/runModel.js";
import { recordedSessionsJson, type CardRunRecord, type RecordedSessionJson } from "../trace/runs.js";
import { deliverableVersions } from "./deliverableVersions.js";
import { groupByProducer, reportWords, type DeliverableLine, type LsRow, type ShowRun, type ShowView } from "./read.js";
import { latestRelease, type DeliverablesWorkspace, type StandingRelease } from "./workspaceRelease.js";

// The documents `ls`, `show`, `deliverables`, `history` and `diff` print under
// `--json`. Every builder is pure and copies stored values whole; every key
// docs/content/reference/cli.md lists is present, null where the text says nothing.

// ── ls ──────────────────────────────────────────────────────────────────────

interface LsJsonRow {
  card: CardJson;
  track: string | null;
  needsPerson: NeedsPersonJson | null;
  held: string | null;
}

/** `ls --json`: one row per card, in `ls`'s order. */
export function lsJson(rows: readonly LsRow[]): LsJsonRow[] {
  return rows.map((row) => ({ card: cardJson(row.card), track: row.track, needsPerson: row.open === null ? null : needsPersonJson(row.open), held: row.held }));
}

// ── show ────────────────────────────────────────────────────────────────────

/** One `CardRunStatus` case as one word. */
type RunState =
  | "starting"
  | "running"
  | "not-running"
  | "ended"
  | "stopped"
  | "working"
  | "waiting"
  | "idle"
  | "not-answering"
  | "not-listed"
  | "team"
  | "not-on-machine"
  | "unknown";

export function runState(status: CardRunStatus): RunState {
  switch (status.kind) {
    case "starting":
      return "starting";
    case "script":
      return status.running ? "running" : status.run.live ? "not-running" : "ended";
    case "stopped":
      return "stopped";
    case "capsule":
      return status.state === "unlisted" ? "not-listed" : status.state.kind;
    case "team":
      return "team";
    case "team-gone":
      return "not-on-machine";
    case "unknown":
      return "unknown";
  }
}

interface TeamMemberJson {
  name: string | null;
  lead: boolean;
  sessionId: string;
  /** `MemberState.kind`; null while a listed member's probe has no answer. */
  state: MemberState["kind"] | null;
  ended: boolean;
  reason: string | null;
}

/** A team's listed members, the lead first, then the members mur found ended. */
function teamMembersJson(formation: Formation, states: ReadonlyMap<string, MemberState>): TeamMemberJson[] {
  const stateOf = (sessionId: string) => states.get(sessionId);
  const listed = [...formation.members].sort((a, b) => Number(isLead(formation, b)) - Number(isLead(formation, a)));
  return [
    ...listed.map((m) => {
      const state = memberState(m, stateOf);
      return {
        name: m.name ?? null,
        lead: isLead(formation, m),
        sessionId: m.record.sessionId,
        state: state?.kind ?? null,
        ended: false,
        reason: state !== undefined && (state.kind === "not-answering" || state.kind === "ended") ? state.reason : null,
      };
    }),
    ...(formation.ended?.members ?? []).map((m) => ({
      name: m.name ?? null,
      lead: isLead(formation, m),
      sessionId: m.sessionId,
      state: "ended" as const,
      ended: true,
      reason: m.reason,
    })),
  ];
}

interface ShowRunJson {
  address: string;
  live: boolean;
  runId: RunIdJson | null;
  state: RunState;
  words: string;
  resumable: boolean;
  workspace: string | null;
  output: string | null;
  contextId: string | null;
  timing: CardRunTiming;
  members: TeamMemberJson[] | null;
  problem: string[] | null;
  /**
   * The capsule sessions the run started, as its start event recorded them:
   * `[]` for a script, null for a team recorded before sessions were, and for a run not launched yet.
   */
  sessions: RecordedSessionJson[] | null;
  /** The model the run launched with, from its record; both null when it has none. */
  model: string | null;
  modelFrom: SettingFrom | null;
  /** The reasoning effort and thinking setting the run launched with, from its record; each pair null when it has none. */
  effort: string | null;
  effortFrom: SettingFrom | null;
  thinking: string | null;
  thinkingFrom: SettingFrom | null;
}

/** `records` are the card's run records (`loadCardRunRecords`): the run whose id matches gives `sessions`. */
export function showRunJson(card: Pick<Card, "number">, { status, resumable }: ShowRun, records: readonly CardRunRecord[] = []): ShowRunJson {
  const { run } = status;
  const runId = runIdJson(run.id);
  const record = runId === null ? undefined : records.find((r) => r.runId === runId.id);
  return {
    address: run.address,
    live: run.live,
    runId,
    state: runState(status),
    words: runStateWords(card, status, () => resumable),
    resumable,
    workspace: run.workspace,
    output: run.output,
    contextId: run.contextId,
    timing: { startedAt: run.timing.startedAt, readyAt: run.timing.readyAt, endedAt: run.timing.endedAt },
    members: status.kind === "team" ? teamMembersJson(status.formation, status.states) : null,
    problem: status.kind === "unknown" ? [...status.lines] : null,
    sessions: record === undefined ? null : recordedSessionsJson(record.sessions),
    model: record?.model ?? null,
    modelFrom: record?.modelFrom ?? null,
    effort: record?.effort ?? null,
    effortFrom: record?.effortFrom ?? null,
    thinking: record?.thinking ?? null,
    thinkingFrom: record?.thinkingFrom ?? null,
  };
}

interface ShowWorkspaceJson {
  state: "present" | "missing" | "foreign" | "released" | "shelved";
  path: string;
  releasedAt: number | null;
  /** Only for `shelved`: when it was shelved (epoch ms, or null when unknown) and the shelf's path. */
  shelvedAt?: number | null;
  shelfStore?: string;
  keptBranch: { ref: string; commit: string; repo: string } | null;
  base: { commit: string; startPoint: string | null; from: string; fetched: boolean } | null;
}

interface LastReportJson {
  reportId: string;
  stage: string;
  track: string | null;
  visit: number | null;
  outcome: ReportOutcome;
  at: number;
  runId: RunIdJson | null;
  source: "capsule" | "script";
  summary: string | null;
  noSummary: string | null;
  output: string | null;
}

/** One exit with a `max_rounds`: `exit` is its owner (the stage, or `Stage.track` for a track's own exit), `to` its target. */
interface ShowRoundsJson {
  exit: string;
  outcome: ReportOutcome;
  to: string;
  used: number;
  maxRounds: number;
}

/** The `to_chosen` move into the card's stage; `kind` and `name` are null, and `removed` true, when the deliverable row is gone. */
interface ShowChosenJson {
  to: string;
  from: string;
  at: number;
  deliverableId: string;
  kind: string | null;
  name: string | null;
  removed: boolean;
}

interface ShowJson {
  card: CardJson;
  track: string | null;
  visit: number;
  /** One per capped exit on the board; `[]` without a preset and under `--at`. */
  rounds: ShowRoundsJson[];
  chosen: ShowChosenJson | null;
  needsPerson: NeedsPersonJson | null;
  resolved: { since: number; moves: string[]; hint: string } | null;
  /** `ShowView.ways`: each command the needs list offers a stalled card, with what it keeps and drops; null when the card is not stalled, or is archived or running. */
  ways: { command: string; effect: string }[] | null;
  /** `ShowView.notOffered`: each command the needs list leaves out for that card, and why; null exactly when `ways` is. */
  notOffered: { what: string; why: string }[] | null;
  waiting: string | null;
  workspace: ShowWorkspaceJson | null;
  runs: ShowRunJson[];
  fields: CardField[];
  dependencies: CardJson[];
  deliverables: DeliverableJson[];
  hiddenDeliverables: number;
  notes: { stage: string; originStage: string; body: string; at: number }[];
  lastReport: LastReportJson | null;
  recentEvents: BoardEvent[];
  asOf: CommitJson | null;
  readOnly: boolean;
  deletedAt: number | null;
}

function workspaceJson(ws: ShowView["workspace"]): ShowWorkspaceJson | null {
  if (ws === null) return null;
  if (ws.state === "released") {
    const kept = ws.keptBranch;
    return {
      state: "released",
      path: ws.path,
      releasedAt: ws.at,
      keptBranch: kept === null ? null : { ref: kept.ref, commit: kept.commit, repo: kept.repo },
      base: null,
    };
  }
  const base = ws.base;
  return {
    state: ws.state,
    path: ws.path,
    releasedAt: null,
    ...(ws.state === "shelved" ? { shelvedAt: ws.at, shelfStore: ws.store } : {}),
    keptBranch: null,
    base: base === null ? null : { commit: base.commit, startPoint: base.startPoint, from: base.from, fetched: base.fetched },
  };
}

function lastReportJson(r: ShowView["lastReport"]): LastReportJson | null {
  if (r === null) return null;
  const words = reportWords(r);
  return {
    reportId: r.reportId,
    stage: r.stage,
    track: r.track,
    visit: r.visit,
    outcome: r.outcome,
    at: r.at,
    runId: rowRunIdJson(r),
    source: words.source,
    summary: words.summary,
    noSummary: words.noSummary,
    output: words.output,
  };
}

/**
 * `show --json`, from the view `show` prints. With `at`, the card as that commit
 * held it: `asOf` names the commit, `readOnly` is true and `deletedAt` is set
 * when the card was deleted. `records` are the card's run records, which give each
 * run's `sessions`.
 */
export function showJson(
  view: ShowView,
  at: { asOf: BoardLogEntry; deletedAt: number | null } | null = null,
  records: readonly CardRunRecord[] = [],
): ShowJson {
  const { card } = view;
  const versions = view.currentVersions ?? deliverableVersions(view.deliverables);
  return {
    card: cardJson(card),
    track: view.track,
    visit: view.visit,
    rounds: view.rounds.map((r) => ({ exit: r.exit, outcome: r.outcome, to: r.to, used: r.used, maxRounds: r.maxRounds })),
    chosen:
      view.chosen === null
        ? null
        : {
            to: view.chosen.to,
            from: view.chosen.from,
            at: view.chosen.at,
            deliverableId: view.chosen.deliverableId,
            kind: view.chosen.by?.kind ?? null,
            name: view.chosen.by?.name ?? null,
            removed: view.chosen.by === null,
          },
    needsPerson: view.open === null ? null : needsPersonJson(view.open),
    resolved: view.resolved === null ? null : { since: view.resolved.at, moves: [...(view.resolved.moves ?? [])], hint: view.resolved.hint },
    ways: view.ways === null ? null : view.ways.map((w) => ({ command: w.command, effect: w.effect })),
    notOffered: view.ways === null ? null : (view.notOffered ?? []).map((e) => ({ what: e.what, why: e.why })),
    waiting: view.waiting,
    workspace: workspaceJson(view.workspace),
    runs: (view.runs ?? []).map((run) => showRunJson(card, run, records)),
    fields: view.fields.map((f) => ({ name: f.name, type: f.type, value: f.value })),
    dependencies: view.dependencies.map(cardJson),
    deliverables: versions.map(deliverableJson),
    hiddenDeliverables: view.hidden,
    notes: view.notes.map((n) => ({ stage: n.stage, originStage: n.originStage, body: n.body, at: n.at })),
    lastReport: lastReportJson(view.lastReport),
    recentEvents: [...view.events],
    asOf: at === null ? null : commitJson(at.asOf),
    readOnly: at !== null,
    deletedAt: at === null ? null : at.deletedAt,
  };
}

// ── deliverables ────────────────────────────────────────────────────────────

/** A standing release of a card's workspace (`standingRelease`). */
interface ReleaseJson {
  stage: string;
  at: number;
  path: string;
  kind: string;
  archived: boolean;
}

/** One workspace of the card: held by a provider of the preset, or released. */
interface DeliverablesWorkspaceJson {
  path: string;
  kind: string;
  state: DeliverablesWorkspace["state"];
  released: ReleaseJson | null;
}

interface DeliverableLineJson extends DeliverableJson {
  path: string | null;
  missing: boolean;
  otherContent: boolean;
  workspaceReleased: ReleaseJson | null;
}

interface DeliverablesJson {
  card: { cardId: string; number: number };
  kind: string | null;
  all: boolean;
  /** The card's latest standing release (`latestRelease`), or null. */
  workspaceReleased: ReleaseJson | null;
  workspaces: DeliverablesWorkspaceJson[];
  deliverables: DeliverableLineJson[];
  hidden: number;
}

function releaseJson(r: StandingRelease | null): ReleaseJson | null {
  return r === null ? null : { stage: r.stage, at: r.at, path: r.path, kind: r.kind, archived: r.archived };
}

/** `deliverables --json`: in the text's order, grouped by producer, each group oldest first. */
export function deliverablesJson(
  card: Pick<Card, "cardId" | "number">,
  opts: { kind: string | null; all: boolean },
  lines: readonly DeliverableLine[],
  hidden: number,
  workspaces: readonly DeliverablesWorkspace[],
): DeliverablesJson {
  const ordered = [...groupByProducer(lines).values()].flat();
  return {
    card: { cardId: card.cardId, number: card.number },
    kind: opts.kind,
    all: opts.all,
    workspaceReleased: releaseJson(latestRelease(workspaces)),
    workspaces: workspaces.map((w) => ({ path: w.path, kind: w.kind, state: w.state, released: releaseJson(w.released) })),
    deliverables: ordered.map((l) => ({
      ...deliverableJson(l),
      path: l.path,
      missing: l.missing,
      otherContent: l.otherContent,
      workspaceReleased: releaseJson(l.workspaceReleased),
    })),
    hidden,
  };
}

// ── history and diff ────────────────────────────────────────────────────────

interface HistoryJson {
  card: { cardId: string; number: number } | null;
  uncommitted: boolean;
  commits: CommitJson[];
}

/** `history --json`: the commits newest first, as `board.history` gives them. */
export function historyJson(card: { cardId: string; number: number } | null, history: { commits: readonly BoardLogEntry[]; uncommitted: boolean }): HistoryJson {
  return {
    card: card === null ? null : { cardId: card.cardId, number: card.number },
    uncommitted: history.uncommitted,
    commits: history.commits.map(commitJson),
  };
}
