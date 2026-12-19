import fs from "node:fs";
import path from "node:path";

import type { BoardEvent, BoardService, Card, Report, ReportOutcome } from "../board/index.js";
import { runInferenceOf, type ModelFrom, type SettingFrom } from "../run/runModel.js";

// A card's runs over its whole life, read from its events: each `capsule-spawned`,
// `formation-start` and `script-started` is one run, numbered from 1, oldest first.
// Lease rows name only the last run on each track, so they cannot number runs; events
// keep every one. The sessions a capsule run started are the `sessions` its start event
// recorded (src/transit/run/launcher.ts `RunSession`), with every path as mur printed it.

/** A capsule session a run started, as its start event recorded it. The same shape as `RunSession`. */
export interface RecordedSession {
  /** The roster name; null for a single capsule. */
  member: string | null;
  /** True for the session whose report decides the run: a single capsule's own, a team's entry member. */
  entry: boolean;
  sessionId: string;
  /** The records directory as mur named it (its trace.jsonl is inside); null when it was not recorded. */
  recordsDir: string | null;
  /** The directory `mur trace show --workdir` takes to find this session; null when there is none. */
  workdirRoot: string | null;
  capsule: string | null;
  version: string | null;
}

export type CardRunKind = "session" | "formation" | "script";

export interface CardRunRecord {
  /** From 1, oldest first, over the card's whole life, scripts included. Never renumbered. */
  run: number;
  /** `Stage` or `Stage.track`: the start event's `payload.track`. */
  address: string;
  kind: CardRunKind;
  /** The run's `ses_`, `frm_` or `scr_` id. */
  runId: string;
  fence: number | null;
  /** Epoch ms: `payload.startedAt` when recorded, else the start event's `at`. */
  startedAt: number;
  /** Epoch ms: the newest end event naming the run (`payload.endedAt`, else its `at`); null when none. */
  endedAt: number | null;
  visit: number | null;
  /** The newest report naming the run; null when none. */
  outcome: ReportOutcome | null;
  /** A team's roster directory; null for any other run. */
  roster: string | null;
  /** `[]` for a script; null for a team whose members were not recorded (its start event predates session recording). */
  sessions: RecordedSession[] | null;
  /**
   * The model a single capsule launched with, from its start event's `model`: the preset's
   * `executor.model` or the manifest's `inference.model`. Null for a team, a script, an
   * installed capsule, and a run recorded before the model was.
   */
  model: string | null;
  /** Where `model` came from; null exactly when `model` is. */
  modelFrom: ModelFrom | null;
  /**
   * The reasoning effort a single capsule launched with, from its start event's `effort`:
   * the preset's `executor.effort` or the manifest's `inference.effort`. Null when the run
   * set none, and wherever `model` is null for want of a record.
   */
  effort: string | null;
  /** Where `effort` came from; null exactly when `effort` is. */
  effortFrom: SettingFrom | null;
  /** The thinking setting a single capsule launched with, from its start event's `thinking`; null as `effort` is. */
  thinking: string | null;
  /** Where `thinking` came from; null exactly when `thinking` is. */
  thinkingFrom: SettingFrom | null;
}

const START_KINDS: Record<string, CardRunKind> = {
  "capsule-spawned": "session",
  "formation-start": "formation",
  "script-started": "script",
};
const END_KIND: Record<CardRunKind, string> = { session: "capsule-done", formation: "formation-stop", script: "script-done" };
const ID_KEY: Record<CardRunKind, "sessionId" | "formationId" | "scriptId"> = {
  session: "sessionId",
  formation: "formationId",
  script: "scriptId",
};

/** Every event kind `cardRunRecords` reads: the run starts and ends, and the claims that name a run's visit. */
export const RUN_EVENT_KINDS: readonly string[] = [...Object.keys(START_KINDS), ...Object.values(END_KIND), "card-claimed"];

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** One stored session, or null when it is not an object with a string `sessionId`. */
function recordedSession(value: unknown): RecordedSession | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.sessionId !== "string") return null;
  return {
    member: str(v.member),
    entry: v.entry === true,
    sessionId: v.sessionId,
    recordsDir: str(v.recordsDir),
    workdirRoot: str(v.workdirRoot),
    capsule: str(v.capsule),
    version: str(v.version),
  };
}

/** The newest event of `kind` whose payload names `runId` under `key`. */
function newestNaming(events: readonly BoardEvent[], kind: string, key: string, runId: string): BoardEvent | null {
  let found: BoardEvent | null = null;
  for (const event of events) {
    if (event.kind === kind && record(event.payload)[key] === runId) found = event;
  }
  return found;
}

function newestReport(reports: readonly Report[], runId: string): Report | null {
  let found: Report | null = null;
  for (const report of reports) {
    if (report.sessionId !== runId && report.formationId !== runId && report.scriptId !== runId) continue;
    if (found === null || report.at >= found.at) found = report;
  }
  return found;
}

/** The card's runs from its events (oldest first) and reports. Pure. */
export function cardRunRecords(events: readonly BoardEvent[], reports: readonly Report[]): CardRunRecord[] {
  const records: CardRunRecord[] = [];
  for (const event of events) {
    const kind = START_KINDS[event.kind];
    if (kind === undefined) continue;
    const payload = record(event.payload);
    const runId = str(payload[ID_KEY[kind]]);
    if (runId === null) continue;
    const end = newestNaming(events, END_KIND[kind], ID_KEY[kind], runId);
    const claimed = newestNaming(events, "card-claimed", ID_KEY[kind], runId);
    const claimedPayload = claimed === null ? {} : record(claimed.payload);
    let sessions: RecordedSession[] | null;
    if (kind === "script") sessions = [];
    else if (Array.isArray(payload.sessions)) {
      sessions = payload.sessions.map(recordedSession).filter((s): s is RecordedSession => s !== null);
    } else if (kind === "session") {
      sessions = [
        {
          member: null,
          entry: true,
          sessionId: runId,
          recordsDir: null,
          workdirRoot: str(claimedPayload.workspace),
          capsule: str(payload.capsule),
          version: str(payload.version),
        },
      ];
    } else sessions = null;
    records.push({
      run: records.length + 1,
      address: str(payload.track) ?? "",
      kind,
      runId,
      fence: num(payload.fence),
      startedAt: num(payload.startedAt) ?? event.at,
      endedAt: end === null ? null : (num(record(end.payload).endedAt) ?? end.at),
      visit: num(claimedPayload.visit),
      outcome: newestReport(reports, runId)?.outcome ?? null,
      roster: kind === "formation" ? str(payload.roster) : null,
      sessions,
      ...runInferenceOf(kind, payload),
    });
  }
  return records;
}

/** `cardRunRecords` over the card's events and reports, read from the board. */
export async function loadCardRunRecords(board: BoardService, card: Pick<Card, "cardId">): Promise<CardRunRecord[]> {
  const [events, reports] = await Promise.all([board.listEvents({ cardId: card.cardId }), board.listReports(card.cardId)]);
  return cardRunRecords(events, reports);
}

type TraceState = "present" | "gone" | "not-recorded";

/** The session's `trace.jsonl`: where mur named it, or not recorded. */
function tracePathOf(session: Pick<RecordedSession, "recordsDir">): string | null {
  return session.recordsDir === null ? null : path.join(session.recordsDir, "trace.jsonl");
}

/** Whether the session's `trace.jsonl` is on disk, gone, or never located. */
export function traceState(session: Pick<RecordedSession, "recordsDir">): TraceState {
  const file = tracePathOf(session);
  if (file === null) return "not-recorded";
  return fs.existsSync(file) ? "present" : "gone";
}

export interface RecordedSessionJson extends RecordedSession {
  trace: TraceState;
}

/** A recorded session as `show --json` prints it. Copies stored strings whole. */
function recordedSessionJson(s: RecordedSession, trace: TraceState): RecordedSessionJson {
  return {
    member: s.member,
    entry: s.entry,
    sessionId: s.sessionId,
    recordsDir: s.recordsDir,
    workdirRoot: s.workdirRoot,
    capsule: s.capsule,
    version: s.version,
    trace,
  };
}

/** A run's sessions as JSON: null for a team whose members were not recorded, `[]` for a script. */
export function recordedSessionsJson(sessions: readonly RecordedSession[] | null): RecordedSessionJson[] | null {
  return sessions === null ? null : sessions.map((s) => recordedSessionJson(s, traceState(s)));
}
