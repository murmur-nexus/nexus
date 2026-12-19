import { BoardStaleFenceError, countVisits, isLeaseLive, type ContentTx, type RunToken } from "../board/index.js";
import { addressOf } from "../preset/index.js";
import { releaseWorkspace, workspaceUnshelvedPayload, type ReleaseOutcome } from "../run/index.js";
import { cleanText } from "../cleanText.js";
import { resolvedHint } from "../resolved.js";
import { WorkspaceError, type WorkspaceShelf } from "../workspace/index.js";
import { interventionDaemonId, INTERVENTION_TTL_MS, type InterventionContext } from "./context.js";
import type { InterventionPlan, PlannedRelease, PlannedStop } from "./plan.js";
import { runReverseScript } from "./reverse.js";
import { DEFAULT_COMMIT_IDENTITY, resolveCommitIdentity } from "../commitIdentity.js";
import { resetOptions } from "./workspaces.js";
import { conversationText, executedDrops, formatDrops } from "./retryDrops.js";
import { machineOnce, stopRun, type RunStopResult } from "./stop.js";
import { archiveTx, deleteTx, moveTx, parkTx, rerunTx, restartTx, retryTx, stopTx, type WriteInput } from "./writes.js";
import { errorMessage } from "../../util.js";

// The one executor every intervention runs its plan through: seize the card's
// keys, check nothing changed since the plan was read, stop its runs, run
// reverse scripts, reset and remove workspaces, tear down archive's workspaces,
// write the board in one fenced transaction, release. A step with nothing to do
// is skipped.

interface ExecuteResult {
  done: boolean;
  /** stdout lines on success; the failure line (for stderr) otherwise. */
  lines: string[];
  stops: RunStopResult[];
  /**
   * On a retry's success, the lines after its done line (`dropped: …`, and
   * `conversation: …` when it did not continue), which end `lines`; empty
   * otherwise.
   */
  after?: string[];
}

/** A retry's lines after its done line: what it dropped, and why it did not continue the conversation when it did not. */
function retryAfterLines(plan: InterventionPlan, workspaces: readonly { discarded: readonly string[]; droppedCommits: number }[]): string[] {
  const lines = [`dropped: ${formatDrops(executedDrops(plan, workspaces))}`];
  if (plan.continues === null) lines.push(`conversation: ${conversationText(plan)}`);
  return lines;
}

class StaleCard extends Error {}

function message(err: unknown): string {
  return errorMessage(err);
}

function firstLine(lines: readonly string[]): string {
  return lines.find((l) => l.trim() !== "") ?? "no reason given";
}

/** Throws StaleCard when the card no longer matches what the planner read. */
function checkSeen(tx: Pick<ContentTx, "getCard" | "listTransitions" | "listNeedsHuman">, plan: InterventionPlan): void {
  const card = tx.getCard(plan.card.cardId);
  if (card === null) throw new StaleCard();
  const visit = countVisits(card, tx.listTransitions(card.cardId)).current.visit;
  const [open] = tx.listNeedsHuman({ cardId: card.cardId });
  const { seen } = plan;
  if (card.stage !== seen.stage || card.status !== seen.status || visit !== seen.visit || (open?.eventId ?? null) !== seen.eventId) {
    throw new StaleCard();
  }
}

function staleLine(plan: InterventionPlan): string {
  return `nexus transit ${plan.command}: card ${plan.card.number} changed after this command read it; nothing was changed. Run it again.`;
}

/** What one planned archive teardown did. */
type ReleaseDone = { release: PlannedRelease; outcome: ReleaseOutcome };

/** Archive's line per teardown, in plan order: removed, or kept with the provider's words and what still holds it. Paths and messages are cleaned, as the plan's are. */
function releaseLines(plan: InterventionPlan, released: readonly ReleaseDone[]): string[] {
  const n = plan.card.number;
  const lines: string[] = [];
  for (const { release, outcome } of released) {
    if (outcome.outcome === "absent") continue;
    if (outcome.outcome === "removed") {
      lines.push(`workspace ${cleanText(outcome.path)} removed`);
      continue;
    }
    lines.push(`workspace ${cleanText(outcome.path)} kept: ${cleanText(outcome.message)}`);
    lines.push(
      release.budgeted
        ? `it still holds a place in the ${outcome.kind} workspace budget; once that is dealt with, nexus transit archive ${n} tears it down`
        : `it stays on disk; once that is dealt with, nexus transit archive ${n} tears it down`,
    );
  }
  return lines;
}

/** The lines printed on success: each stopped run's, then the command's done line. */
function doneLines(
  plan: InterventionPlan,
  stops: readonly RunStopResult[],
  resolved?: { status: string; hint: string | null },
  archive: { released: readonly ReleaseDone[]; presetRead: boolean } = { released: [], presetRead: true },
  restarted: { commits: number; paths: number } | null = null,
): string[] {
  const { card } = plan;
  const n = card.number;
  const lines = stops.flatMap((s) => s.lines);
  switch (plan.write) {
    case "retry":
      lines.push(
        plan.continues === null
          ? `card ${n} is idle in ${card.stage}; the next tick runs it again`
          : `card ${n} is idle in ${card.stage}; the next tick continues session ${plan.continues.sessionId} under conversation ${plan.continues.contextId}`,
      );
      break;
    case "rerun":
      if (plan.shelved !== undefined && plan.shelved.length > 0) {
        const kept = plan.shelved.map((w) => `its workspace ${cleanText(w.path)} stays shelved in ${cleanText(w.store)}`).join("; ");
        lines.push(`card ${n} is idle in ${card.stage}; ${kept}, and the next tick restores it as it was and runs the stage from the start`);
        break;
      }
      lines.push(
        plan.fromMain == null
          ? `card ${n} is idle in ${card.stage} with this stage's work removed; the next tick runs it from the start`
          : `card ${n} is idle in ${card.stage} with this stage's work removed; its workspace ${plan.fromMain.workspace} starts from ` +
              `${plan.fromMain.commit}, the tip of ${cleanText(plan.fromMain.startPoint)}; the next tick runs it from the start`,
      );
      break;
    case "stop":
      lines.push(`card ${n} is stalled in ${card.stage}`);
      break;
    case "park":
      lines.push(`card ${n} parked in ${card.stage}; nothing runs it until nexus transit retry ${n}`);
      break;
    case "resolve":
      lines.push(`card ${n} resolved; it stays ${resolved?.status ?? card.status} in ${card.stage}${resolved?.hint ? `; ${resolved.hint}` : ""}`);
      break;
    case "archive":
      if (!plan.archive) lines.push(`card ${n} is already archived`);
      else if (archive.presetRead) lines.push(`card ${n} archived; its deliverables and notes stay`);
      else lines.push(`card ${n} archived; its deliverables and notes stay; no preset was read, so any workspace it has stays`);
      lines.push(...releaseLines(plan, archive.released));
      for (const shelved of plan.shelved ?? []) {
        lines.push(`workspace ${cleanText(shelved.path)} stays shelved in ${cleanText(shelved.store)}; it holds no place in the workspace budget`);
      }
      break;
    case "delete":
      lines.push(`card ${n} deleted`);
      break;
    case "restart": {
      const move = plan.move!;
      const restart = plan.restart!;
      const moved = `card ${n} moved back from ${addressOf(restart.from.stage, restart.from.track)} to ${addressOf(restart.to.stage, restart.to.track)}`;
      const pr = "Nexus did not close the card's pull request; a reverse script of the preset or a person does that.";
      lines.push(
        restart.base === null
          ? `${moved}; its workspace is not on this host, so ${move.to}'s next run makes it from the tip of ${cleanText(restart.startPoint)} then, ` +
              `not from the card's old branch; the next tick runs ${move.to}. ${pr}`
          : `${moved} and starts over from ${restart.base.commit}, the tip of ${cleanText(restart.base.startPoint)}; ` +
              `${restarted?.commits ?? 0} commit(s) and ${restarted?.paths ?? 0} changed path(s) were discarded; the next tick runs ${move.to}. ${pr}`,
      );
      break;
    }
    case "move": {
      const move = plan.move!;
      const stopped = stops.filter((s) => s.ended).map((s) => `; run ${s.runId} was stopped, and nothing it returns is applied`);
      lines.push(
        `card ${n} moved from ${addressOf(move.from, move.fromTrack)} to ${addressOf(move.to, move.toTrack)}; it is idle there${stopped.join("")}`,
      );
      break;
    }
  }
  return lines;
}

export async function executePlan(ctx: InterventionContext, plan: InterventionPlan): Promise<ExecuteResult> {
  const { board } = ctx;
  const cardId = plan.card.cardId;

  if (plan.write === "resolve") {
    const result = await board.resolveNeedsHuman(cardId, {
      actor: ctx.actor,
      note: plan.note ?? "resolve",
      ...(plan.seen.eventId === null ? {} : { eventId: plan.seen.eventId }),
    });
    if (!result.resolved) return { done: false, lines: [staleLine(plan)], stops: [] };
    const after = await board.getCard(cardId);
    // A card still stalled has no tick and no item left to move it on: the line names what does.
    const hint = after.status === "stalled" && after.archivedAt === null ? resolvedHint(after, ctx.preset, ctx.preset ?? ctx.unblockFrom ?? null) : null;
    return { done: true, lines: doneLines(plan, [], { status: after.status, hint }), stops: [] };
  }

  const daemonId = interventionDaemonId(ctx.projectDir);
  const seized: RunToken[] = [];
  const stops: PlannedStop[] = [...plan.stops];
  const results: RunStopResult[] = [];
  const workspaces: WriteInput["workspaces"] = [];
  const restartDrops: WriteInput["dropped"] = [];
  const released: ReleaseDone[] = [];
  const unshelved: { path: string; kind: string; shelf: WorkspaceShelf }[] = [];

  // Writes under the first seized key, or plainly when the plan seized none.
  const write = <T>(fn: (tx: ContentTx) => T): Promise<T> => (seized.length > 0 ? board.writeFenced(seized[0], fn) : board.write(fn));
  const stall = async (reason: string, reverse: { output: string | null; stage: string; address: string } | null = null): Promise<ExecuteResult> => {
    const said = reason.startsWith(`nexus transit ${plan.command} `) ? reason : `nexus transit ${plan.command}: ${reason}`;
    try {
      await write((tx) => {
        const card = tx.getCard(cardId);
        if (card === null) return;
        tx.setCardStatus(cardId, "stalled");
        tx.appendEvent({
          cardId,
          kind: "card-stalled",
          payload: {
            reason,
            actor: ctx.actor,
            command: plan.command,
            stopped: results.filter((r) => r.ended).map((r) => r.runId),
            ...(reverse === null ? {} : reverse),
          },
          needsHuman: true,
          reason,
        });
      });
    } catch (err) {
      return { done: false, lines: [said, `nexus transit ${plan.command}: the card could not be marked stalled: ${message(err)}`], stops: results };
    }
    return { done: false, lines: [said], stops: results };
  };

  try {
    // 1. Seize. A live holder that had launched a run is stopped too.
    for (const key of plan.keys) {
      const { run, previous, expiresAt } = await board.seize({ cardId, track: key, daemonId, ttlMs: INTERVENTION_TTL_MS });
      seized.push(run);
      // The seize's own clock reading: its expiry less the TTL.
      if (previous === null || previous.daemonId === daemonId || !isLeaseLive(previous, expiresAt - INTERVENTION_TTL_MS)) continue;
      const runId = previous.sessionId ?? previous.formationId ?? previous.scriptId;
      if (runId !== null && !stops.some((s) => s.address === key)) stops.push({ address: key, runId, since: previous.acquiredAt });
    }

    // 2. Stale check.
    const now = await board.findCard({ cardId });
    const visit = now === null ? null : (await board.visitCounts(cardId)).current.visit;
    const [open] = now === null ? [] : await board.needsHuman({ cardId });
    const { seen } = plan;
    if (now === null || now.stage !== seen.stage || now.status !== seen.status || visit !== seen.visit || (open?.eventId ?? null) !== seen.eventId) {
      return { done: false, lines: [staleLine(plan)], stops: [] };
    }

    // 3. Stop.
    const machine = machineOnce(ctx.deps);
    for (const stop of stops) {
      if (stop.runId === null) continue;
      const result = await stopRun({ address: stop.address, runId: stop.runId, rerun: `nexus transit ${plan.command} ${plan.card.number}` }, ctx.deps, machine);
      results.push(result);
      if (!result.ended) {
        return await stall(
          `nexus transit ${plan.command} could not confirm that run ${stop.runId} at ${stop.address} ended: ${firstLine(result.lines)}; it is fenced out, so nothing it returns is applied, and nothing else was changed`,
        );
      }
    }

    // 4. Reverse scripts, in plan order.
    if (plan.reverses.some((r) => r.kind === "script")) {
      const fields = await board.getFields(cardId);
      const identity = ctx.preset === null ? null : await resolveCommitIdentity(ctx.preset.commitIdentity ?? DEFAULT_COMMIT_IDENTITY, ctx.projectDir);
      for (const reverse of plan.reverses) {
        const ran = await runReverseScript(reverse, plan.card, fields, ctx.deps, identity);
        if (!ran.ok) return await stall(ran.reason, { output: ran.output, stage: ran.stage, address: ran.address });
      }
    }

    // 5. Workspaces: a shelved one made again from its shelf, reset, then teardown where the plan removes.
    for (const ws of plan.workspaces) {
      let step: "restore" | "reset" | "remove" = "reset";
      try {
        let discarded: string[] = [];
        let dropped = 0;
        let resetTo: string | null = null;
        let restored: string | null = null;
        if (ws.unshelve === true) {
          step = "restore";
          const shelf = await ws.provider.unshelve(ws.handle);
          if (shelf !== null) unshelved.push({ path: ws.path, kind: ws.kind, shelf });
          step = "reset";
        }
        if (ws.reset !== null || ws.resetAfterStop || ws.unshelve === true) {
          const done = await ws.provider.reset(ws.handle, resetOptions(ws.resetTo));
          discarded = done.discarded;
          dropped = Number(done.detail.droppedCommits ?? "0");
          resetTo = done.detail.resetTo ?? null;
          restored = done.detail.restoredFrom ?? null;
          if (plan.write === "restart") restartDrops.push({ path: ws.path, commits: done.commits });
        }
        if (ws.remove) {
          step = "remove";
          const torn = await ws.provider.teardown(ws.handle);
          if (torn.outcome === "refused") {
            return await stall(`nexus transit ${plan.command} could not remove workspace ${ws.path}: ${torn.message}; nothing else was changed`);
          }
        }
        workspaces.push({ path: ws.path, discarded, droppedCommits: dropped, resetTo, restored });
      } catch (err) {
        if (!(err instanceof WorkspaceError)) throw err;
        return await stall(`nexus transit ${plan.command} could not ${step} workspace ${ws.path}: ${err.message}; nothing else was changed`);
      }
    }

    // 5b. Archive's teardowns: only the provider's teardown decides. A refusal or
    // an error keeps the workspace and never stalls the card; a removal stands
    // even if the board write below fails.
    for (const release of plan.releases) released.push({ release, outcome: await releaseWorkspace(release.provider, release.handle) });

    // 6. The board write, fenced, ending the card's open item last.
    const input: WriteInput = {
      actor: ctx.actor,
      stopped: results.filter((r) => r.ended).map((r) => r.runId),
      workspaces,
      released: released.flatMap(({ outcome: o }) =>
        o.outcome === "removed" ? [{ path: o.path, kind: o.kind, description: o.description, kept: o.kept }] : [],
      ),
      kept: released.flatMap(({ release, outcome: o }) =>
        o.outcome === "refused"
          ? [{ path: o.path, kind: o.kind, refusal: o.refusal, message: o.message, paths: o.paths, budgeted: release.budgeted }]
          : [],
      ),
      dropped: restartDrops,
    };
    try {
      await write((tx) => {
        checkSeen(tx, plan);
        // A deleted card keeps no history to record a restore in.
        if (plan.write !== "delete") {
          for (const u of unshelved) {
            tx.appendEvent({
              cardId,
              kind: "workspace-unshelved",
              payload: workspaceUnshelvedPayload({ stage: plan.card.stage, path: u.path, kind: u.kind, shelf: u.shelf, actor: ctx.actor, source: plan.command }),
              needsHuman: false,
            });
          }
        }
        switch (plan.write) {
          case "retry":
            retryTx(tx, { cardId, actor: ctx.actor, resolves: plan.seen.eventId, continues: plan.continues });
            break;
          case "rerun":
            rerunTx(tx, plan, input);
            break;
          case "stop":
            stopTx(tx, plan, input);
            break;
          case "park":
            parkTx(tx, { cardId, actor: ctx.actor, resolves: plan.seen.eventId });
            break;
          case "move":
            moveTx(tx, ctx.preset!, plan, input);
            break;
          case "restart":
            restartTx(tx, ctx.preset!, plan, input);
            break;
          case "archive":
            archiveTx(tx, plan, input);
            break;
          case "delete":
            deleteTx(tx, plan, input);
            return;
        }
        // The item this command was read against ends here, unless the write
        // raised a new one or a move or status change already closed it.
        const [open] = tx.listNeedsHuman({ cardId });
        if (open !== undefined && open.eventId === plan.seen.eventId) {
          tx.appendEvent({
            cardId,
            kind: "needs-human-resolved",
            payload: { resolves: open.eventId, actor: ctx.actor, note: plan.command },
            needsHuman: false,
          });
        }
      });
    } catch (err) {
      if (err instanceof StaleCard) return { done: false, lines: [staleLine(plan)], stops: results };
      if (err instanceof BoardStaleFenceError) {
        return {
          done: false,
          lines: [`nexus transit ${plan.command}: card ${plan.card.number}'s lease was taken by another command while this one acted (${err.reason}); the board was not written`],
          stops: results,
        };
      }
      throw err;
    }
    const restarted = plan.restart == null ? null : workspaces.find((w) => w.path === plan.restart!.workspace);
    const after = plan.command === "retry" ? retryAfterLines(plan, workspaces) : [];
    return {
      done: true,
      lines: [
        ...doneLines(
          plan,
          results,
          undefined,
          { released, presetRead: ctx.preset !== null },
          restarted == null ? null : { commits: restarted.droppedCommits, paths: restarted.discarded.length },
        ),
        ...after,
      ],
      stops: results,
      after,
    };
  } finally {
    // 7. Release. A key someone else has seized since reports released: false, which is fine.
    for (const run of seized) {
      try {
        await board.release(run);
      } catch {
        // The board closed under us; expire() frees the key after INTERVENTION_TTL_MS.
      }
    }
  }
}
