// Helpers for the intervention commands' tests: run `nexus transit <argv>`
// in-process with captured output, a board snapshot to prove a refusal
// changed nothing, and the check that the board agrees with `status`.
import assert from "node:assert/strict";
import fs from "node:fs";
import { PassThrough } from "node:stream";

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import type { CapsuleRecord, MachineCapsules, StopReport } from "../../src/capsuleRegistry.js";
import type { BoardService, Card } from "../../src/transit/board/index.js";
import { runTransitCli } from "../../src/transit/cli.js";
import type { TransitCliIo } from "../../src/transit/command.js";
import type { InterventionDeps } from "../../src/transit/intervene/context.js";
import { capsuleRecord } from "./capsuleRecord.js";

export interface CliRun {
  code: number;
  out: string;
  err: string;
}

export interface CliOptions {
  interactive?: boolean;
  /** Answers every prompt; default: fails the test if asked. */
  confirm?: (question: string) => Promise<boolean>;
  interventions?: Partial<InterventionDeps>;
  /** Passed as the CLI's `boardOptions`. */
  boardOptions?: TransitCliIo["boardOptions"];
  /** Passed as the CLI's `pid`: the process id driver commits name in board history. */
  pid?: number;
  /** Passed as the CLI's `actor`: who a command that is not a driver acts as. */
  actor?: string;
  /** Passed as the CLI's `now`: the time a read that measures ages up to now (status, cost) measures to. */
  now?: () => number;
}

export async function cli(cwd: string, argv: string[], opts: CliOptions = {}): Promise<CliRun> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(argv, {
    cwd,
    stdout,
    stderr,
    interactive: opts.interactive ?? false,
    confirm:
      opts.confirm ??
      (async (q) => {
        assert.fail(`confirm was called: ${q}`);
      }),
    interventions: { ...NO_EFFECTS, ...(opts.interventions ?? {}) },
    ...(opts.boardOptions === undefined ? {} : { boardOptions: opts.boardOptions }),
    ...(opts.pid === undefined ? {} : { pid: opts.pid }),
    ...(opts.actor === undefined ? {} : { actor: opts.actor }),
    ...(opts.now === undefined ? {} : { now: opts.now }),
  });
  return { code, out, err };
}

function forbidden(name: string): () => never {
  return () => assert.fail(`intervention dependency ${name} was called`);
}

/** Every effect outside the board fails the test; a case replaces the ones it expects. Workspaces stay real. */
export const NO_EFFECTS: Partial<InterventionDeps> = {
  readMachine: forbidden("readMachine"),
  stopCapsule: forbidden("stopCapsule"),
  stopFormation: forbidden("stopFormation"),
  getConversation: forbidden("getConversation"),
  runScript: forbidden("runScript"),
  stopScript: forbidden("stopScript"),
  spawnShell: forbidden("spawnShell"),
};

/** A machine listing `sessionIds` as standalone capsules. */
export function machineWith(...sessionIds: string[]): MachineCapsules {
  const records = sessionIds.map((sessionId) => capsuleRecord({ sessionId }));
  return { capsules: new Map(records.map((r) => [r.sessionId, r])), formations: [], standalone: records };
}

/** A `stopCapsule` that reports `kind` for every capsule, recording which it was asked to stop. */
export function stopCapsuleReporting(kind: "ended" | "already-gone" | "refused", asked: string[] = []): (r: CapsuleRecord) => Promise<StopReport> {
  return async (record) => {
    asked.push(record.sessionId);
    const process =
      kind === "ended" ? ({ kind: "ended", signal: "SIGTERM" } as const) : kind === "already-gone" ? ({ kind } as const) : ({ kind, reason: "its pid names another process" } as const);
    return {
      door: { kind: "canceled", taskIds: [] },
      process,
      line: kind === "refused" ? `could not stop ${record.sessionId}: its pid names another process` : `stopped ${record.sessionId}`,
    };
  };
}

/** Everything the board holds about one card, for proving a refusal wrote nothing. */
export async function snapshot(board: BoardService, cardId: string): Promise<unknown> {
  return {
    card: await board.findCard({ cardId }),
    fields: await board.getFields(cardId),
    deliverables: await board.listDeliverables(cardId),
    notes: await board.listStageNotes(cardId),
    transitions: await board.listTransitions(cardId),
    events: await board.listEvents({ cardId }),
    needsHuman: await board.needsHuman({ cardId }),
  };
}

/**
 * The board agrees with `status` (S18): a stalled card has an open item, an
 * archived or deleted card is in no item, and no card is running once a
 * command has returned. `cleared` are cards the command left needing no person;
 * `mayRun` are cards no command has acted on yet, which may still be running.
 */
export async function assertAgrees(board: BoardService, opts: { cleared?: string[]; mayRun?: string[] } = {}): Promise<void> {
  const cards = await board.listCards({ includeArchived: true });
  const items = await board.needsHuman();
  const open = new Map(items.map((i) => [i.cardId, i]));
  for (const card of cards) {
    // Archiving closes a card's item and keeps its status: an archived card is out of status whatever it was.
    if (card.status === "stalled" && card.archivedAt === null) assert.ok(open.has(card.cardId), `card ${card.number} is stalled with no open item`);
    if (card.archivedAt !== null) assert.ok(!open.has(card.cardId), `archived card ${card.number} is in status`);
    if (!(opts.mayRun ?? []).includes(card.cardId)) assert.equal(card.running, false, `card ${card.number} is still running`);
  }
  const known = new Set(cards.map((c: Card) => c.cardId));
  for (const item of items) assert.ok(known.has(item.cardId), `status lists card ${item.card.number}, which is gone`);
  for (const cardId of opts.cleared ?? []) assert.ok(!open.has(cardId), `card ${cardId} still needs a person`);
}

/** Rewrites the preset file's stages through `fn`, which edits the parsed YAML in place. */
export function patchPreset(file: string, fn: (stages: Record<string, unknown>[], preset: Record<string, unknown>) => void): void {
  const preset = parseYaml(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  fn(preset.stages as Record<string, unknown>[], preset);
  fs.writeFileSync(file, stringifyYaml(preset));
}

/** Sets `key: value` on each named stage of the preset file. */
export function setStageKeys(file: string, keys: Record<string, Record<string, unknown>>): void {
  patchPreset(file, (stages) => {
    for (const stage of stages) Object.assign(stage, keys[stage.name as string] ?? {});
  });
}

/** What a finished run leaves: a report at `address` on visit `opts.visit` (default 1) and its deliverables, produced by `address`. */
export async function produce(
  board: BoardService,
  cardId: string,
  address: string,
  deliverables: { name: string; kind?: string; uri?: string }[],
  opts: { summary?: string; sessionId?: string; state?: string; visit?: number } = {},
): Promise<void> {
  const [stage, track] = address.split(".");
  await board.write((tx) => {
    const report = tx.recordReport({
      cardId,
      stage,
      track: track ?? null,
      sessionId: opts.sessionId ?? "ses_produced",
      outcome: "success",
      summary: opts.summary ?? null,
      visit: opts.visit ?? 1,
      extra: { report: { state: opts.state ?? "concluded", summary: opts.summary ?? "", outcome: "success" } },
    });
    for (const d of deliverables) {
      tx.addDeliverable({ cardId, name: d.name, kind: d.kind ?? "doc", uri: d.uri ?? `https://example.test/${d.name}`, producedBy: address, reportId: report.reportId });
    }
  });
}

/**
 * A `workspace-entered` event, as the tick engine writes it at a visit's first
 * dispatch: the card entered `stage` (on `track`, default the stage) at `commit`.
 * The `snapshot` keys are written only when given.
 */
export async function plantEntry(
  board: BoardService,
  cardId: string,
  entry: {
    stage: string;
    track?: string;
    visit?: number;
    workspace: string;
    kind?: string;
    commit: string;
    dirtyPaths?: string[] | null;
    untrusted?: string | null;
    /** Written only when given, as an event from before snapshots has none of these keys. */
    snapshot?: string | null;
    snapshotRef?: string | null;
    snapshotError?: string | null;
  },
): Promise<void> {
  const dirty = entry.dirtyPaths === undefined ? [] : entry.dirtyPaths;
  await board.write((tx) =>
    tx.appendEvent({
      cardId,
      kind: "workspace-entered",
      payload: {
        stage: entry.stage,
        track: entry.track ?? entry.stage,
        visit: entry.visit ?? 1,
        workspace: entry.workspace,
        kind: entry.kind ?? "git-clone",
        commit: entry.commit,
        dirty: dirty === null ? null : dirty.length,
        dirtyPaths: (dirty ?? []).slice(0, 20),
        untrusted: entry.untrusted ?? null,
        ...("snapshot" in entry ? { snapshot: entry.snapshot } : {}),
        ...("snapshotRef" in entry ? { snapshotRef: entry.snapshotRef } : {}),
        ...("snapshotError" in entry ? { snapshotError: entry.snapshotError } : {}),
      },
      needsHuman: false,
    }),
  );
}

/** A `card-claimed` event of a run at `track` in `visit`, as a dispatch writes it (the fields a rerun reads). */
export async function plantClaim(board: BoardService, cardId: string, claim: { track: string; visit?: number; sessionId?: string }): Promise<void> {
  await board.write((tx) =>
    tx.appendEvent({
      cardId,
      kind: "card-claimed",
      payload: { track: claim.track, fence: 1, visit: claim.visit ?? 1, sessionId: claim.sessionId ?? "ses_planted" },
      needsHuman: false,
    }),
  );
}
