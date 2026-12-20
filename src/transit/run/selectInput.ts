import type { BoardService, Report, VisitCounts } from "../board/index.js";
import type { Preset } from "../preset/index.js";
import { chatHolds } from "./chatHold.js";
import type { SelectInput } from "./select.js";

// What `selectCandidates` reads, gathered from the board: the tick engine's dispatch and
// the needs list's held cards start from the same facts. Writes nothing.

export async function readSelectInput(board: BoardService, preset: Preset): Promise<Required<SelectInput>> {
  const cards = await board.listCards({ status: "idle" });
  // Read after the idle cards, never before. A chat writes its hold before it reads the
  // card's status, so a card listed here idle with no hold yet was idle when that chat
  // read it too, and resolveCardResume refuses an idle card: no chat opened on it.
  const chatHeld = chatHolds(board);
  const live = await board.liveLeases();
  const needsHuman = new Set((await board.needsHuman()).map((item) => item.cardId));
  const stages = new Map(preset.stages.map((stage) => [stage.name, stage]));
  const visits = new Map<string, VisitCounts>();
  const reports = new Map<string, Report[]>();
  for (const card of cards) {
    const stage = stages.get(card.stage);
    if (stage === undefined || stage.work.kind === "none" || card.archivedAt !== null) continue;
    visits.set(card.cardId, await board.visitCounts(card.cardId));
    if (stage.work.kind === "tracks" && stage.work.mode === "fan_out") {
      reports.set(card.cardId, await board.listReports(card.cardId, { stage: stage.name }));
    }
  }
  return { preset, cards, live, needsHuman, visits, reports, chatHeld };
}
