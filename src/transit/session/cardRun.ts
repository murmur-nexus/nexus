import type { BoardService, Card, Lease } from "../board/index.js";
import { trackBelongsTo } from "../run/select.js";
import { NO_RUN_INFERENCE, runInferenceOf, type ModelFrom, type RunInference, type SettingFrom } from "../run/runModel.js";

// Which run a card has at its current stage, read from the board alone. The lease file
// is the record: one permanent row per `(card, track)`, whose run id a claim nulls,
// `recordRun` sets once the run launches, and `release` keeps. So a released row still
// names the last run on its track. This is the one piece `nexus transit attach` and
// `nexus transit resume` share; it touches no capsule.

export type CardRunId =
  | { kind: "session"; sessionId: string }
  | { kind: "formation"; formationId: string }
  | { kind: "script"; scriptId: string };

/** A run's launch and end marks, epoch ms, read from the card's events; null where none is recorded. */
export interface CardRunTiming {
  /**
   * When the launch began: `payload.startedAt` of the run's `capsule-spawned` or
   * `formation-start`, or the `at` of a script's `script-started`.
   */
  startedAt: number | null;
  /** When `mur run` was ready: `payload.readyAt` of the run's `capsule-spawned` or `formation-start`; null for a script. */
  readyAt: number | null;
  /** `payload.endedAt` of the run's `capsule-done`, `formation-stop` or `script-done`, else that event's `at`. */
  endedAt: number | null;
}

export interface CardRun {
  /** `Lease.track`: `Stage`, or `Stage.track`. */
  address: string;
  /**
   * Held and unexpired, as `board.liveLeases()` says, on a card that is
   * running (`Card.running`). A live lease on a non-idle card is a leftover
   * whose run is treated as stopped.
   */
  live: boolean;
  /** Null: claimed, not launched yet. */
  id: CardRunId | null;
  acquiredAt: number | null;
  /** `payload.workspace` of the newest `card-claimed` event naming this run's id; null when none does. */
  workspace: string | null;
  /** A script run's output file, `payload.output` of that `card-claimed` event; null for any other run. */
  output: string | null;
  /**
   * The conversation context the run went under, `payload.contextId` of that
   * `card-claimed` event; null when it has none (a script, a team launched before nexus named
   * its lead's conversation) or none names the run.
   */
  contextId: string | null;
  /** All null for a run not launched yet. */
  timing: CardRunTiming;
  /**
   * The model the run launched with, `payload.model` of its `capsule-spawned`: the preset's
   * `executor.model` or the manifest's `inference.model`; for a team, its lead's, from the
   * `memberSettings` of its `formation-start`. Null for a script, a run not launched yet, and a
   * run recorded before the model was.
   */
  model: string | null;
  /** Where `model` came from; null exactly when `model` is. */
  modelFrom: ModelFrom | null;
  /**
   * The reasoning effort the run launched with, `payload.effort` of its `capsule-spawned`:
   * the preset's `executor.effort` or the manifest's `inference.effort`. Null when the run set
   * none, and wherever `model` is null for want of a record.
   */
  effort: string | null;
  /** Where `effort` came from; null exactly when `effort` is. */
  effortFrom: SettingFrom | null;
  /** The thinking setting the run launched with, `payload.thinking` of its `capsule-spawned`; null as `effort` is. */
  thinking: string | null;
  /** Where `thinking` came from; null exactly when `thinking` is. */
  thinkingFrom: SettingFrom | null;
  /**
   * The session whose conversation a retry continues: a single capsule's own session, or the
   * session marked `entry: true` in a team's `formation-start` `sessions`. Null for a script,
   * a run not launched yet, and a team whose start recorded no sessions.
   */
  entrySessionId: string | null;
}

function runIdOf(lease: Lease): CardRunId | null {
  if (lease.sessionId !== null) return { kind: "session", sessionId: lease.sessionId };
  if (lease.formationId !== null) return { kind: "formation", formationId: lease.formationId };
  if (lease.scriptId !== null) return { kind: "script", scriptId: lease.scriptId };
  return null;
}

/** The run's `ses_…`, `frm_…` or `scr_…` id. */
export function runIdText(id: CardRunId): string {
  switch (id.kind) {
    case "session":
      return id.sessionId;
    case "formation":
      return id.formationId;
    case "script":
      return id.scriptId;
  }
}

const ID_KEY = { session: "sessionId", formation: "formationId", script: "scriptId" } as const;
const START_KIND = { session: "capsule-spawned", formation: "formation-start", script: "script-started" } as const;
const END_KIND = { session: "capsule-done", formation: "formation-stop", script: "script-done" } as const;
const NO_TIMING: CardRunTiming = { startedAt: null, readyAt: null, endedAt: null };

const numberOr = (value: unknown, fallback: number | null): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

/**
 * The card's runs at its current stage: every live lease row, and every released one
 * that names a run. Rows left from earlier stages are not runs of this stage's work and
 * are left out. Live rows first, then newest claim first.
 */
export async function cardRuns(board: BoardService, card: Card): Promise<CardRun[]> {
  const leases = (await board.listLeases({ cardId: card.cardId })).filter((l) => trackBelongsTo(l.track, card.stage));
  if (leases.length === 0) return [];
  const live = card.running
    ? new Set((await board.liveLeases()).filter((l) => l.cardId === card.cardId).map((l) => l.track))
    : new Set<string>();
  const events = await board.listEvents({ cardId: card.cardId });
  const claims = events.filter((e) => e.kind === "card-claimed");

  /** The newest event of `kind` whose payload names `id`. */
  const newest = (kind: string, id: CardRunId) => {
    const key = ID_KEY[id.kind];
    const value = runIdText(id);
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e.kind === kind && (e.payload as Record<string, unknown> | null)?.[key] === value) return e;
    }
    return null;
  };
  const timingOf = (id: CardRunId): CardRunTiming => {
    const start = newest(START_KIND[id.kind], id);
    const end = newest(END_KIND[id.kind], id);
    const startPayload = (start?.payload ?? null) as Record<string, unknown> | null;
    const endPayload = (end?.payload ?? null) as Record<string, unknown> | null;
    return {
      startedAt: id.kind === "script" ? (start?.at ?? null) : numberOr(startPayload?.startedAt, null),
      readyAt: id.kind === "script" ? null : numberOr(startPayload?.readyAt, null),
      endedAt: end === null ? null : numberOr(endPayload?.endedAt, end.at),
    };
  };

  const inferenceOf = (id: CardRunId): RunInference => {
    const start = newest(START_KIND[id.kind], id);
    const payload = (start?.payload ?? null) as Record<string, unknown> | null;
    return runInferenceOf(id.kind, payload ?? {});
  };

  const entrySessionOf = (id: CardRunId): string | null => {
    if (id.kind === "session") return id.sessionId;
    if (id.kind !== "formation") return null;
    const sessions = (newest(START_KIND.formation, id)?.payload as Record<string, unknown> | null)?.sessions;
    if (!Array.isArray(sessions)) return null;
    const entry = sessions.find((s): s is Record<string, unknown> => typeof s === "object" && s !== null && (s as { entry?: unknown }).entry === true);
    return typeof entry?.sessionId === "string" ? entry.sessionId : null;
  };

  type Claim = Pick<CardRun, "workspace" | "output" | "contextId">;
  const none: Claim = { workspace: null, output: null, contextId: null };
  const claimOf = (id: CardRunId): Claim => {
    const key = ID_KEY[id.kind];
    const value = runIdText(id);
    for (let i = claims.length - 1; i >= 0; i--) {
      const payload = claims[i].payload as Record<string, unknown> | null;
      if (payload?.[key] !== value) continue;
      return {
        workspace: typeof payload.workspace === "string" ? payload.workspace : null,
        output: typeof payload.output === "string" ? payload.output : null,
        contextId: typeof payload.contextId === "string" ? payload.contextId : null,
      };
    }
    return none;
  };

  const runs: CardRun[] = [];
  for (const lease of leases) {
    const id = runIdOf(lease);
    const isLive = live.has(lease.track);
    if (!isLive && id === null) continue;
    const claim = id === null ? none : claimOf(id);
    const timing = id === null ? NO_TIMING : timingOf(id);
    const model = id === null ? NO_RUN_INFERENCE : inferenceOf(id);
    const entrySessionId = id === null ? null : entrySessionOf(id);
    runs.push({ address: lease.track, live: isLive, id, acquiredAt: lease.acquiredAt, ...claim, timing, ...model, entrySessionId });
  }
  return runs.sort((a, b) => Number(b.live) - Number(a.live) || (b.acquiredAt ?? -Infinity) - (a.acquiredAt ?? -Infinity));
}

/**
 * The one run a command acts on, from `runs` the caller has already filtered (live ones
 * to attach to, stopped ones to resume). `track` matches an address, or a track name of
 * the card's stage; without it there must be exactly one run. Pure.
 */
export function pickRun(
  runs: readonly CardRun[],
  card: Pick<Card, "number" | "stage">,
  track: string | undefined,
  verb: string,
): { run: CardRun } | { refused: string } {
  if (track !== undefined) {
    const run = runs.find((r) => r.address === track || r.address === `${card.stage}.${track}`);
    if (run !== undefined) return { run };
    const addresses = runs.length === 0 ? "none" : runs.map((r) => r.address).join(", ");
    return { refused: `card ${card.number} has no ${verb} run on track "${track}"; its runs: ${addresses}` };
  }
  if (runs.length === 1) return { run: runs[0] };
  if (runs.length === 0) return { refused: `card ${card.number} has no ${verb} run at ${card.stage}` };
  return {
    refused: [
      `card ${card.number} has ${runs.length} runs at ${card.stage}; name one with --track:`,
      ...runs.map((r) => `  ${r.address}  ${r.id === null ? "not launched yet" : runIdText(r.id)}`),
    ].join("\n"),
  };
}
