import { SessionNotFoundError } from "../../client.js";
import { murCannotListLines } from "../../murCannotList.js";
import type { Card, VisitCounts } from "../board/index.js";
import { readManifestConversation, type Executor, type Preset, type Stage } from "../preset/index.js";
import { currentTrack, rosterEntryMember, transitContextId } from "../run/index.js";
import type { CardRun } from "../session/cardRun.js";
import type { InterventionDeps } from "./context.js";
import { errorMessage } from "../../util.js";

// Whether `retry` can continue a card's stopped session at its stage, or there is
// no conversation to continue and it reruns the stage instead. A team's session is its
// lead's: `mur run --roster --context` continues the lead's conversation.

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
  if (executors.some((e) => e.executor.type === "script")) {
    return { kind: "gone", why: `"${stage.name}" runs a script, which keeps no session` };
  }
  const sessions: { address: string; executor: Executor; sessionId: string; ranUnder: string | null }[] = [];
  for (const { address, executor } of executors) {
    const team = executor.type === "roster" && executor.roster.kind === "roster";
    const run = runs.find((r) => !r.live && r.address === address && r.id?.kind === (team ? "formation" : "session"));
    if (run === undefined) return { kind: "gone", why: `none of its runs at ${stage.name} started a session` };
    // A team launched before nexus gave its lead the card's conversation ran under none of its own.
    if (team && run.contextId === null) {
      return { kind: "gone", why: `its last run at ${stage.name} was a team launched before nexus named its conversation` };
    }
    if (run.entrySessionId === null) return { kind: "gone", why: `none of its runs at ${stage.name} started a session` };
    sessions.push({ address, executor, sessionId: run.entrySessionId, ranUnder: run.contextId });
  }
  if (sessions.length === 0) return { kind: "gone", why: `none of its runs at ${stage.name} started a session` };
  for (const { address, executor, sessionId, ranUnder } of sessions) {
    const contextId = transitContextId(boardId, card.cardId, address);
    if (ranUnder !== null && ranUnder !== contextId) {
      return {
        kind: "gone",
        why: `session ${sessionId} ran under conversation ${ranUnder}, which every card at ${address} shared, not under card ${card.number}'s own conversation ${contextId}`,
      };
    }
    // Asking mur would not settle it: on `transport: http` mur keeps a record for a
    // stateless capsule too, and the next run still starts without it. A manifest that
    // does not say leaves it to mur.
    // A team's lead is the capsule whose conversation goes on: a `source:` lead's manifest says,
    // an installed one's is inside its artifact and is left to mur, as for an installed capsule.
    let manifest: string | null = null;
    if (executor.type === "roster" && executor.roster.kind === "manifest") manifest = executor.roster.manifest;
    else if (executor.type === "roster" && executor.roster.kind === "roster") {
      try {
        const lead = rosterEntryMember(executor.roster.file);
        if (lead.form === "source") manifest = lead.manifest;
      } catch (err) {
        return { kind: "gone", why: `its team's roster cannot be read: ${errorMessage(err)}` };
      }
    }
    if (manifest !== null && readManifestConversation(manifest) === "stateless") {
      return {
        kind: "gone",
        why: `its capsule keeps no conversation (${manifest} does not set lifecycle.conversation: threaded), so session ${sessionId} cannot be continued`,
      };
    }
    try {
      await deps.getConversation(contextId);
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        return {
          kind: "gone",
          why:
            `mur has no conversation ${contextId}, which session ${sessionId} ran under: the run was killed or failed before mur saved one, ` +
            "its capsule did not set lifecycle.conversation: threaded when it ran, or the conversation was removed since",
        };
      }
      const ref = input.ref ?? String(card.number);
      const lines = murCannotListLines(err, `nexus transit retry ${ref}`) ?? [errorMessage(err)];
      return { kind: "unknown", lines: [`nexus transit retry cannot tell whether card ${card.number}'s session can be continued:`, ...lines] };
    }
  }
  const first = sessions[0];
  return { kind: "continue", sessionId: first.sessionId, contextId: transitContextId(boardId, card.cardId, first.address) };
}
