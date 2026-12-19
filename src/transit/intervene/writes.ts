import { positionFor, type ContentTx } from "../board/index.js";
import { addressOf, type Preset } from "../preset/index.js";
import { RERUN_FROM_MAIN_SOURCE, STAGE_ENTRY_EVENT, workspaceReleasedPayload, type ReleaseRefusal } from "../run/index.js";
import type { DroppedCommit, WorkspaceDescription } from "../workspace/index.js";
import type { InterventionPlan } from "./plan.js";

// The board writes of the interventions, one function per command shape.
// Each runs inside the executor's single (fenced) transaction and is
// synchronous, as every ContentTx callback must be.

export interface WriteInput {
  actor: string;
  /** Run ids the command confirmed ended. */
  stopped: string[];
  /**
   * The removed workspaces' paths, and the rerun's or backward move's resets.
   * `resetTo`: the commit a git workspace was reset to (the provider's
   * `detail.resetTo`: the entry point for a rerun or a backward move, the base
   * for delete); null for tmpdir or when it was not reset.
   * `restored`: the saved uncommitted paths a rerun or backward move put back
   * after the reset (the provider's `detail.restoredFrom`); else null.
   */
  workspaces: { path: string; discarded: string[]; droppedCommits: number; resetTo: string | null; restored: string | null }[];
  /** `archive`'s teardowns that removed a workspace, in plan order; empty for every other command. */
  released: { path: string; kind: string; description: WorkspaceDescription | null; kept: string[] }[];
  /** `archive`'s teardowns the provider refused (or that threw), in plan order; empty for every other command. */
  kept: { path: string; kind: string; refusal: ReleaseRefusal; message: string; paths: string[]; budgeted: boolean }[];
  /** `restart`'s resets: each reset workspace's dropped commits, newest first, as the reset reported them; empty for every other command. */
  dropped: { path: string; commits: DroppedCommit[] }[];
}

/** At most this many of the commits a restart dropped are recorded on `card-restarted`; `discarded.count` counts them all. */
export const RESTART_COMMITS_RECORDED = 200;

function resolves(plan: InterventionPlan): string | null {
  return plan.seen.eventId;
}

/** `card-retried`: the card is set idle; the next tick relaunches its stage (734cb93d's `retryCard`). */
export function retryTx(
  tx: ContentTx,
  input: { cardId: string; actor: string; resolves: string | null; continues?: { sessionId: string; contextId: string } | null },
): void {
  const card = tx.getCard(input.cardId)!;
  if (card.status !== "idle") tx.setCardStatus(card.cardId, "idle");
  tx.appendEvent({
    cardId: card.cardId,
    kind: "card-retried",
    payload: {
      stage: card.stage,
      from: card.status,
      actor: input.actor,
      resolves: input.resolves,
      ...(input.continues ? { continues: input.continues } : {}),
    },
    needsHuman: false,
  });
}

/** `card-parked`: nothing runs the card until a person retries it (734cb93d's `parkCard`). */
export function parkTx(tx: ContentTx, input: { cardId: string; actor: string; resolves: string | null }): void {
  const card = tx.getCard(input.cardId)!;
  tx.setCardStatus(card.cardId, "parked");
  tx.appendEvent({
    cardId: card.cardId,
    kind: "card-parked",
    payload: { stage: card.stage, from: card.status, actor: input.actor, resolves: input.resolves },
    needsHuman: false,
  });
}

/** The stages a plan reverses, once each, in plan order. */
function reversedStageNames(plan: InterventionPlan): string[] {
  return [...new Set(plan.reverses.map((r) => r.stage))];
}

function producers(plan: InterventionPlan): string[] {
  return [...new Set(plan.deliverables.map((d) => d.producedBy))];
}

/**
 * `card-rerun`. With `--from-main` it names the start point's tip
 * (`fromMain`), and when the visit had an entry and the workspace was reset
 * to exactly that tip, a `workspace-entered` follows at it
 * (`source: "rerun-from-main"`), so a later rerun of the visit resets there.
 */
export function rerunTx(tx: ContentTx, plan: InterventionPlan, input: WriteInput): void {
  const card = tx.getCard(plan.card.cardId)!;
  const fromMain = plan.fromMain ?? null;
  const deliverables = tx.removeDeliverables(card.cardId, plan.deliverables.map((d) => d.deliverableId));
  const notes = tx.clearStageNotes(card.cardId, { stage: card.stage });
  if (card.status !== "idle") tx.setCardStatus(card.cardId, "idle");
  const ws = input.workspaces[0] ?? null;
  tx.appendEvent({
    cardId: card.cardId,
    kind: "card-rerun",
    payload: {
      stage: card.stage,
      from: card.status,
      actor: input.actor,
      resolves: resolves(plan),
      removed: { deliverables, notes, workspace: ws },
      stopped: input.stopped,
      ...(plan.degraded === null ? {} : { degradedFrom: plan.degraded.from, reason: plan.degraded.reason }),
      ...(fromMain === null
        ? {}
        : {
            fromMain: {
              commit: fromMain.commit,
              startPoint: fromMain.startPoint,
              source: fromMain.source,
              from: fromMain.from,
              previousBase: fromMain.previousBase,
            },
          }),
    },
    needsHuman: false,
  });
  if (fromMain !== null && fromMain.reentry !== null && ws?.resetTo === fromMain.commit) {
    tx.appendEvent({
      cardId: card.cardId,
      kind: STAGE_ENTRY_EVENT,
      payload: {
        stage: fromMain.reentry.stage,
        track: fromMain.reentry.track,
        visit: fromMain.reentry.visit,
        workspace: fromMain.workspace,
        kind: fromMain.kind,
        commit: fromMain.commit,
        dirty: 0,
        dirtyPaths: [],
        untrusted: null,
        snapshot: null,
        snapshotRef: null,
        snapshotError: null,
        source: RERUN_FROM_MAIN_SOURCE,
      },
      needsHuman: false,
    });
  }
}

/** The reason `stop` records: who stopped which run, and the two ways on. */
function stopReason(plan: InterventionPlan, actor: string): string {
  const runs = plan.stops.map((s) => (s.runId === null ? `the run starting at ${s.address}` : `run ${s.runId} at ${s.address}`)).join(" and ");
  const n = plan.card.number;
  return `stopped by ${actor}: ${runs} was ended. nexus transit retry ${n} continues it; nexus transit rerun ${n} starts the stage again.`;
}

export function stopTx(tx: ContentTx, plan: InterventionPlan, input: WriteInput): void {
  const card = tx.getCard(plan.card.cardId)!;
  const reason = stopReason(plan, input.actor);
  tx.setCardStatus(card.cardId, "stalled");
  tx.appendEvent({
    cardId: card.cardId,
    kind: "card-stopped",
    payload: { stage: card.stage, from: card.status, actor: input.actor, resolves: resolves(plan), stopped: input.stopped, reason },
    needsHuman: true,
    reason,
  });
}

/** Where each reverse script that ran wrote its output, in plan order. */
function reverseOutputs(plan: InterventionPlan): { stage: string; address: string; output: string | null }[] {
  return plan.reverses.filter((r) => r.kind === "script").map((r) => ({ stage: r.stage, address: r.address, output: r.output }));
}

/** Moves the card to the plan's target, idle, with its transition; returns the producers whose deliverables went. */
function applyMove(tx: ContentTx, preset: Preset, plan: InterventionPlan, actor: string, outcome: "reversed" | "manual"): void {
  const move = plan.move!;
  const card = tx.getCard(plan.card.cardId)!;
  if (move.to !== card.stage) {
    const to = preset.stages.find((s) => s.name === move.to);
    tx.moveCard(card.cardId, { stage: move.to, position: positionFor(tx, move.to, to?.newCardPosition ?? "bottom") });
  }
  if (card.status !== "idle") tx.setCardStatus(card.cardId, "idle");
  tx.recordTransition({
    cardId: card.cardId,
    fromStage: move.from,
    fromTrack: move.fromTrack,
    toStage: move.to,
    toTrack: move.toTrack,
    outcome,
    actor,
  });
}

export function moveTx(tx: ContentTx, preset: Preset, plan: InterventionPlan, input: WriteInput): void {
  const move = plan.move!;
  applyMove(tx, preset, plan, input.actor, move.outcome);
  const deliverables = tx.clearDeliverables(plan.card.cardId, producers(plan));
  const base = {
    from: addressOf(move.from, move.fromTrack),
    to: move.to,
    track: move.toTrack,
    actor: input.actor,
    resolves: resolves(plan),
    stopped: input.stopped,
  };
  if (move.outcome === "reversed") {
    tx.appendEvent({
      cardId: plan.card.cardId,
      kind: "card-reversed",
      payload: {
        ...base,
        reversed: reversedStageNames(plan),
        addresses: plan.reverses.map((r) => r.address),
        outputs: reverseOutputs(plan),
        removed: { deliverables, workspaces: input.workspaces },
      },
      needsHuman: false,
    });
  } else {
    tx.appendEvent({ cardId: plan.card.cardId, kind: "card-moved", payload: base, needsHuman: false });
  }
}

/**
 * `card-restarted`: the card goes back to the plan's earlier stage with a
 * `manual` transition, never `reversed`, so a plain rerun of the target before
 * it runs resets nothing back to the old base; the reversed stages'
 * deliverables go, notes stay (as a backward `mv` keeps them). The event names
 * the workspace's new base and every commit its reset dropped.
 */
export function restartTx(tx: ContentTx, preset: Preset, plan: InterventionPlan, input: WriteInput): void {
  const move = plan.move!;
  const restart = plan.restart!;
  applyMove(tx, preset, plan, input.actor, "manual");
  const deliverables = tx.clearDeliverables(plan.card.cardId, producers(plan));
  const dropped = input.dropped.find((d) => d.path === restart.workspace)?.commits ?? [];
  tx.appendEvent({
    cardId: plan.card.cardId,
    kind: "card-restarted",
    payload: {
      from: addressOf(move.from, move.fromTrack),
      to: move.to,
      track: move.toTrack,
      actor: input.actor,
      resolves: resolves(plan),
      stopped: input.stopped,
      reversed: reversedStageNames(plan),
      addresses: plan.reverses.map((r) => r.address),
      outputs: reverseOutputs(plan),
      removed: { deliverables, workspaces: input.workspaces },
      startPoint: restart.startPoint,
      workspace: { path: restart.workspace, kind: restart.kind, state: restart.state },
      base:
        restart.base === null
          ? null
          : {
              commit: restart.base.commit,
              startPoint: restart.base.startPoint,
              source: restart.base.source,
              from: restart.base.from,
              previousBase: restart.base.previousBase,
            },
      discarded: {
        commits: dropped.slice(0, RESTART_COMMITS_RECORDED).map((c) => ({ commit: c.commit, subject: c.subject })),
        count: dropped.length,
      },
    },
    needsHuman: false,
  });
}

/**
 * Archives a card not yet archived (`card-archived`, naming each workspace
 * released and kept), and records each removed workspace (`workspace-released`,
 * source `archive`). On an archived card only the removals are recorded. A kept
 * workspace raises no person.
 */
export function archiveTx(tx: ContentTx, plan: InterventionPlan, input: WriteInput): void {
  const card = tx.getCard(plan.card.cardId)!;
  if (card.archivedAt === null) {
    tx.archiveCard(card.cardId);
    tx.appendEvent({
      cardId: card.cardId,
      kind: "card-archived",
      payload: {
        source: "command",
        actor: input.actor,
        stopped: input.stopped,
        workspaces: {
          released: input.released.map((r) => ({ path: r.path, kind: r.kind })),
          kept: input.kept.map((k) => ({ path: k.path, kind: k.kind, refusal: k.refusal, message: k.message })),
        },
      },
      needsHuman: false,
    });
  }
  for (const r of input.released) {
    tx.appendEvent({
      cardId: card.cardId,
      kind: "workspace-released",
      payload: workspaceReleasedPayload({
        stage: card.stage,
        path: r.path,
        kind: r.kind,
        description: r.description,
        kept: r.kept,
        actor: input.actor,
        source: "archive",
      }),
      needsHuman: false,
    });
  }
}

export function deleteTx(tx: ContentTx, plan: InterventionPlan, input: WriteInput): void {
  tx.deleteCard(plan.card.cardId, { actor: input.actor });
}
