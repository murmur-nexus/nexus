import { SessionNotFoundError } from "../../client.js";
import { murCannotListLines } from "../../murCannotList.js";
import type { Card, VisitCounts } from "../board/index.js";
import type { Executor, Preset, Stage } from "../preset/index.js";
import { currentTrack, transitContextId } from "../run/index.js";
import type { CardRun } from "../session/cardRun.js";
import type { InterventionDeps } from "./context.js";
import { errorMessage } from "../../util.js";

// Whether `retry` can continue a card's stopped session at its stage, or the
// session is gone and it reruns the stage instead.

type RetryContinuity =
  | { kind: "continue"; sessionId: string; contextId: string }
  | { kind: "gone"; why: string }
  | { kind: "unknown"; lines: string[] };

/** The executors a run at the card's stage uses, each with its lease address. */
function addressedExecutors(stage: Stage, counts: VisitCounts): { address: string; executor: Executor }[] {
  const work = stage.work;
  if (work.kind === "none") return [];
  if (work.kind === "single") return [{ address: stage.name, executor: work.executor }];
  if (work.mode === "fan_out") return work.tracks.map((t) => ({ address: t.address, executor: t.executor }));
  const chosen = currentTrack(stage, counts);
  const track = "track" in chosen ? chosen.track : null;
  return track === null ? [] : [{ address: track.address, executor: track.executor }];
}

export async function retryContinuity(
  input: { preset: Preset; card: Card; counts: VisitCounts; runs: readonly CardRun[]; boardId: string; ref?: string },
  deps: Pick<InterventionDeps, "getConversation">,
): Promise<RetryContinuity> {
  const { preset, card, counts, runs, boardId } = input;
  const stage = preset.stages.find((s) => s.name === card.stage);
  if (stage === undefined) return { kind: "gone", why: `stage "${card.stage}" is not in the preset ${preset.file}` };
  const executors = addressedExecutors(stage, counts);
  if (executors.some((e) => e.executor.type === "roster" && e.executor.roster.kind === "roster")) {
    return {
      kind: "gone",
      why: `its last run at ${stage.name} was a team, and mur cannot continue a team (mur run --roster takes neither --context nor --resume)`,
    };
  }
  if (executors.some((e) => e.executor.type === "script")) {
    return { kind: "gone", why: `"${stage.name}" runs a script, which keeps no session` };
  }
  const sessions: { address: string; sessionId: string; ranUnder: string | null }[] = [];
  for (const { address } of executors) {
    const run = runs.find((r) => !r.live && r.address === address && r.id?.kind === "session");
    if (run === undefined || run.id?.kind !== "session") return { kind: "gone", why: `none of its runs at ${stage.name} started a session` };
    sessions.push({ address, sessionId: run.id.sessionId, ranUnder: run.contextId });
  }
  if (sessions.length === 0) return { kind: "gone", why: `none of its runs at ${stage.name} started a session` };
  for (const { address, sessionId, ranUnder } of sessions) {
    const contextId = transitContextId(boardId, card.cardId, address);
    if (ranUnder !== null && ranUnder !== contextId) {
      return {
        kind: "gone",
        why: `session ${sessionId} ran under conversation ${ranUnder}, which every card at ${address} shared, not under card ${card.number}'s own conversation ${contextId}`,
      };
    }
    try {
      await deps.getConversation(contextId);
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        return { kind: "gone", why: `mur no longer has conversation ${contextId}, which session ${sessionId} ran under` };
      }
      const ref = input.ref ?? String(card.number);
      const lines = murCannotListLines(err, `nexus transit retry ${ref}`) ?? [errorMessage(err)];
      return { kind: "unknown", lines: [`nexus transit retry cannot tell whether card ${card.number}'s session can be continued:`, ...lines] };
    }
  }
  const first = sessions[0];
  return { kind: "continue", sessionId: first.sessionId, contextId: transitContextId(boardId, card.cardId, first.address) };
}
