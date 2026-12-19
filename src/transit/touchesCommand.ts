import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { holdingOf, holdsTouchLock, inTouchSpan, type CardHolding } from "./admission/index.js";
import type { BoardService, Card } from "./board/index.js";
import type { CardRef } from "./cards/index.js";
import { TRANSIT_USAGE } from "./usage.js";
import { UsageError, checkReason, openExistingBoard, parseCardRef, presetFileFor, writeUsageError, type TransitCliIo } from "./command.js";
import { errorMessage, line } from "../util.js";
import { loadPreset, type Preset } from "./preset/index.js";
import { overlapOf, parseTouchList, touchDeclaration, touchListRefusal, touchesText, type TouchListResult } from "./touches.js";

/** The card `ref` names, or why there is none: worded as `edit` words it. */
async function findCard(board: BoardService, ref: CardRef): Promise<{ card: Card } | { refusal: string }> {
  const card = await board.findCard(ref);
  if (card !== null) return { card };
  const tombstone =
    "number" in ref ? await board.findDeletedCardByNumber(ref.number) : "cardId" in ref ? await board.deletedCard(ref.cardId) : null;
  if (tombstone !== null) return { refusal: `card ${tombstone.number} was deleted from this board` };
  const text = "cardId" in ref ? ref.cardId : "number" in ref ? String(ref.number) : ref.legacyId;
  return { refusal: `no card ${text} on the board` };
}

/** The preset at `file`, or null when it is missing or does not load: then the command only prints no notes. */
async function presetOrNull(file: string): Promise<Preset | null> {
  try {
    return (await loadPreset(file)).preset;
  } catch {
    return null;
  }
}

/**
 * What the declaration means under the preset: that nothing is held back
 * without `touch_lock`, or which cards inside the span already hold
 * overlapping paths beside this one. `holdings` gives what each card holds,
 * for the stages it skips (`touchLockStart`); a card missing from it skips nothing.
 */
function touchesNotes(
  preset: Preset | null,
  card: Card,
  cards: readonly Card[],
  holdings: ReadonlyMap<string, CardHolding> = new Map(),
): string[] {
  if (preset === null || card.touches.length === 0) return [];
  const lock = preset.touchLock;
  if (lock === null) return ["the preset has no touch_lock, so this declaration holds nothing back"];
  if (!holdsTouchLock(preset, card, holdings.get(card.cardId))) return [];
  const beside = cards
    .filter(
      (c) =>
        c.cardId !== card.cardId &&
        holdsTouchLock(preset, c, holdings.get(c.cardId)) &&
        overlapOf(card.touches, c.touches).length > 0,
    )
    .sort((a, b) => a.number - b.number);
  if (beside.length === 0) return [];
  return [
    `${beside.map((c) => `#${c.number}`).join(", ")} also hold the touch lock on overlapping paths; cards already past ${lock.from} do not wait for each other`,
  ];
}

/**
 * `touchesNotes` with each declaring, unarchived card's holding read from the
 * board, only when a stage inside the touch-lock span has `skip_if`: otherwise
 * no card skips a span stage and nothing is read.
 */
async function notesFor(board: BoardService, preset: Preset, card: Card): Promise<string[]> {
  const cards = await board.listCards();
  const holdings = new Map<string, CardHolding>();
  if (preset.stages.some((s) => s.skipIf !== null && inTouchSpan(preset, s.name))) {
    for (const c of cards) {
      if (c.archivedAt !== null || c.touches.length === 0) continue;
      holdings.set(c.cardId, holdingOf(await board.listDeliverables(c.cardId), await board.getFields(c.cardId)));
    }
  }
  return touchesNotes(preset, card, cards, holdings);
}

export async function runTouchesCommand(args: string[], io: TransitCliIo): Promise<number> {
  let values: { file?: string; clear?: boolean; reason?: string; project?: string; preset?: string; help?: boolean };
  let ref: CardRef;
  let reason: string | undefined;
  let declared: TouchListResult;
  try {
    const parsed = parseArgs({
      args,
      strict: true,
      allowPositionals: true,
      options: {
        file: { type: "string" },
        clear: { type: "boolean" },
        reason: { type: "string" },
        project: { type: "string" },
        preset: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
    values = parsed.values;
    if (values.help) {
      io.stdout.write(TRANSIT_USAGE);
      return 0;
    }
    const [first, ...paths] = parsed.positionals;
    if (first === undefined) throw new UsageError("nexus transit touches: name a <card>, then its paths, --file <path> or --clear");
    ref = parseCardRef("touches", first);
    reason = checkReason("touches", values.reason);
    const forms = [paths.length > 0, values.file !== undefined, values.clear === true].filter(Boolean).length;
    if (forms === 0) throw new UsageError("nexus transit touches: give the card's paths, --file <path> or --clear");
    if (values.clear === true && values.file !== undefined) throw new UsageError("nexus transit touches: --clear and --file cannot be given together");
    if (values.clear === true && paths.length > 0) {
      throw new UsageError(`nexus transit touches: --clear takes exactly one <card> and no paths; got ${paths.length} more argument${paths.length === 1 ? "" : "s"}`);
    }
    if (values.file !== undefined && paths.length > 0) {
      throw new UsageError(`nexus transit touches: --file takes exactly one <card> and no paths; got ${paths.length} more argument${paths.length === 1 ? "" : "s"}`);
    }
    if (values.clear === true) {
      declared = { ok: true, entries: [] };
    } else if (values.file !== undefined) {
      const file = path.resolve(io.cwd, values.file);
      let text: string;
      try {
        text = fs.readFileSync(file, "utf8");
      } catch (err) {
        line(io.stderr, `nexus transit touches: ${file} cannot be read: ${errorMessage(err)}`);
        return 1;
      }
      declared = parseTouchList(text);
      if (!declared.ok) {
        line(io.stderr, `nexus transit touches: ${file} ${touchListRefusal(declared)}; nothing was written`);
        return 1;
      }
    } else {
      declared = touchDeclaration(paths);
    }
  } catch (err) {
    return writeUsageError(io, err instanceof UsageError ? err.message : `nexus transit touches: ${errorMessage(err)}`);
  }
  if (!declared.ok) {
    line(io.stderr, `nexus transit touches: ${touchListRefusal(declared)}; nothing was written`);
    return 1;
  }
  const entries = declared.entries;

  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const board = await openExistingBoard(io, projectDir, "touches", { reason, writes: true });
  if (board === null) return 1;
  try {
    const found = await findCard(board, ref);
    if ("refusal" in found) {
      line(io.stderr, `nexus transit touches: ${found.refusal}`);
      return 1;
    }
    if (found.card.archivedAt !== null) {
      line(io.stderr, `nexus transit touches: card ${found.card.number} is archived`);
      return 1;
    }
    const cardId = found.card.cardId;
    const changed = await board.write((tx) => {
      const now = tx.getCard(cardId);
      if (now === null || now.archivedAt !== null) return null;
      return tx.setCardTouches(cardId, entries);
    });
    if (changed === null) {
      line(io.stderr, `nexus transit touches: card ${found.card.number} is archived or deleted`);
      return 1;
    }
    const card = (await board.findCard({ cardId }))!;
    line(io.stdout, changed ? `updated   card ${card.number}  ${card.cardId}  (touches)` : `unchanged card ${card.number}  ${card.cardId}`);
    line(io.stdout, `touches  ${touchesText(card.touches)}`);
    const preset = await presetOrNull(presetFileFor(io, projectDir, values.preset));
    const notes = preset === null ? [] : await notesFor(board, preset, card);
    for (const note of notes) line(io.stdout, `note: ${note}`);
    return 0;
  } catch (err) {
    line(io.stderr, `nexus transit: ${errorMessage(err)}`);
    return 1;
  } finally {
    await board.close();
  }
}
