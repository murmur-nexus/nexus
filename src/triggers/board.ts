// A Transit board as a trigger sees it: resolving the board part of an add, reading a
// board source, and recording a transit-event action's domain event.
//
// The real forms load src/transit/ with a dynamic import() on first use, so a process
// with no board part in any of its triggers loads no Transit code. Every read and write
// goes through Transit's own paths: the board is opened with openExistingBoard (a board
// moved to another host is refused, as `nexus transit event` refuses it) and read only
// through its BoardService; the event is recorded by running `nexus transit event`
// in-process through the board tool's execVerb, so a fire records exactly what the
// command records by hand. Names are compared as text: nothing reads what an event
// means (ADR 0012).

import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";

import type { TriggerBoardSource, TriggerCardRef, TriggerCondition, TriggerEventAction } from "./record.js";
import * as words from "./words.js";
import { errorMessage } from "../util.js";

/** What an add asks of a board: the cards it names, the stage it waits for, the event it records. */
interface BoardRequest {
  /** The board's project folder, absolute. */
  project: string;
  /** The card a board source watches (`--card`), as typed; null: none. */
  card: string | null;
  /** A `reaches-stage` source's stage. */
  stage: string | null;
  /** A transit-event action: the event and its card, as typed. */
  event: { name: string; card: string } | null;
}

/** A board request, checked: the cards as the board holds them, and what the preset says the event can do. */
export interface ResolvedBoard {
  project: string;
  presetFile: string;
  card: TriggerCardRef | null;
  event: {
    name: string;
    card: TriggerCardRef;
    confirms: { stage: string; to: string | null } | null;
    raises: boolean;
    /** Whether some stage's `confirmed_by` or a `domain_events.needs_human` entry names it. */
    named: boolean;
  } | null;
}

/** Opens the board, finds its cards, loads its preset; refused lines when any of that fails. */
type ResolveBoard = (request: BoardRequest) => Promise<ResolvedBoard | { refused: string[] }>;

/**
 * One reading of a board source. `busy`: the board was busy, which is not a reading.
 * Otherwise `detail` is what the reading says (`card 4 is in Work`), and `stage` the
 * card's stage when it is on the board and not archived. `met` carries the fire's line
 * and card.
 */
export type BoardReading =
  | { kind: "busy" }
  | { kind: "reading"; detail: string; stage: string | null; cursor: string | null }
  | { kind: "met"; detail: string; stage: string | null; cursor: string | null; card: TriggerCardRef; event: { eventId: string; actor: string | null } | null };

interface BoardReadContext {
  /** When the trigger started: a move or an event before it does not count. */
  startedAt: number;
  /** The last event id read; null before any. */
  cursor: string | null;
}

/** What recording a transit-event action's event came to. */
export type EventRecordOutcome = { ok: true; eventId: string; lines: string[] } | { ok: false; message: string };

interface EventRecordContext {
  /** Who it is recorded as: `<user> via nexus <word> t3`. */
  actor: string;
  /** The event's `--reason` and `--note`. */
  reason: string;
  note: string;
}

/** The trigger runner's and the add's seam to Transit. */
export interface TriggerBoardDeps {
  resolve: ResolveBoard;
  read(source: TriggerBoardSource, condition: TriggerCondition, ctx: BoardReadContext): Promise<BoardReading>;
  record(action: TriggerEventAction, ctx: EventRecordContext): Promise<EventRecordOutcome>;
  /** The name of the person this process runs as; null when it cannot be read. */
  user(): string | null;
}

/** The name `interventionActor` would use: os.userInfo's, or null. */
export function currentUser(): string | null {
  try {
    const { username } = os.userInfo();
    return username === "" ? null : username;
  } catch {
    return null;
  }
}

/** A Transit line without its `nexus transit[ <command>]: ` head. */
function withoutTransitHead(line: string): string {
  return line.replace(/^nexus transit(?: [a-z-]+)?: /, "");
}

function collector(): { stream: Writable; lines: () => string[] } {
  let buf = "";
  const stream = new Writable({
    write(chunk: Buffer | string, _encoding, done) {
      buf += chunk.toString();
      done();
    },
  });
  return { stream, lines: () => buf.split("\n").filter((l) => l.trim() !== "") };
}

function message(err: unknown): string {
  return (errorMessage(err)).replace(/\s*[\r\n]+\s*/g, " ").trim();
}

type Board = import("../transit/board/index.js").BoardService;

/** Opens the board at `project` as `nexus transit event` would; refused lines when it cannot. */
async function openBoard(project: string): Promise<{ board: Board } | { refused: string[] }> {
  const { openExistingBoard } = await import("../transit/command.js");
  const err = collector();
  const out = collector();
  const refusal = { code: null, message: null };
  const board = await openExistingBoard({ cwd: project, stdout: out.stream, stderr: err.stream, refusal, interactive: false }, project, "event");
  if (board === null) {
    const lines = err.lines().map(withoutTransitHead);
    return { refused: lines.length > 0 ? lines : [words.boardUnreadable(project)] };
  }
  return { board };
}

async function cardRef(text: string): Promise<import("../transit/cards/index.js").CardRef | { refused: string }> {
  const { parseCardRef } = await import("../transit/command.js");
  try {
    return parseCardRef("event", text);
  } catch (err) {
    return { refused: withoutTransitHead(message(err)) };
  }
}

/** The real board seam: Transit's own board service, preset loader and event command. */
export function realBoardDeps(): TriggerBoardDeps {
  return {
    user: currentUser,

    async resolve(request) {
      const project = path.resolve(request.project);
      const sourceRef = request.card === null ? null : await cardRef(request.card);
      if (sourceRef && "refused" in sourceRef) return { refused: [sourceRef.refused] };
      const eventRef = request.event === null ? null : await cardRef(request.event.card);
      if (eventRef && "refused" in eventRef) return { refused: [eventRef.refused] };

      const opened = await openBoard(project);
      if ("refused" in opened) return opened;
      const { board } = opened;
      try {
        const find = async (ref: NonNullable<typeof sourceRef>, text: string): Promise<TriggerCardRef | string> => {
          const card = await board.findCard(ref);
          return card === null ? words.noCardOnBoard(text, project) : { cardId: card.cardId, number: card.number, title: card.title };
        };
        const card = sourceRef === null ? null : await find(sourceRef, request.card!);
        if (typeof card === "string") return { refused: [card] };
        const eventCard = eventRef === null ? null : await find(eventRef, request.event!.card);
        if (typeof eventCard === "string") return { refused: [eventCard] };

        const { loadProjectPreset, namedInPreset } = await import("../transit/domainEvent.js");
        const loaded = await loadProjectPreset(project, undefined);
        if ("refused" in loaded) return { refused: loaded.refused };
        const preset = loaded.preset;
        const stages = preset.stages.map((s) => s.name);
        if (request.stage !== null && !stages.includes(request.stage)) {
          return { refused: [words.notAStage(request.stage, preset.file, stages)] };
        }
        let event: ResolvedBoard["event"] = null;
        if (request.event !== null && eventCard !== null) {
          const name = request.event.name;
          const at = preset.stages.findIndex((s) => s.confirmedBy === name);
          event = {
            name,
            card: eventCard,
            confirms: at < 0 ? null : { stage: preset.stages[at].name, to: preset.stages[at + 1]?.name ?? null },
            raises: preset.domainEvents.needsHuman.includes(name),
            named: namedInPreset(preset, name),
          };
        }
        return { project, presetFile: preset.file, card, event };
      } finally {
        await board.close();
      }
    },

    async read(source, condition, ctx) {
      let opened: Awaited<ReturnType<typeof openBoard>>;
      const { isBusyError } = await import("../transit/board/busy.js");
      try {
        opened = await openBoard(source.project);
      } catch (err) {
        if (isBusyError(err)) return { kind: "busy" };
        return { kind: "reading", detail: words.boardUnreadable(message(err)), stage: null, cursor: ctx.cursor };
      }
      if ("refused" in opened) return { kind: "reading", detail: words.boardUnreadable(opened.refused.join("; ")), stage: null, cursor: ctx.cursor };
      const { board } = opened;
      try {
        if (condition.kind === "reaches-stage") return await readStage(board, source, condition.stage, ctx);
        if (condition.kind === "event-recorded") return await readEvents(board, source, condition.name, ctx);
        return { kind: "reading", detail: words.boardUnreadable(condition.kind), stage: null, cursor: ctx.cursor };
      } catch (err) {
        if (isBusyError(err)) return { kind: "busy" };
        return { kind: "reading", detail: words.boardUnreadable(message(err)), stage: null, cursor: ctx.cursor };
      } finally {
        await board.close().catch(() => {});
      }
    },

    async record(action, ctx) {
      const [{ execVerb }, { findVerb }, { parseRecordedLine }] = await Promise.all([
        import("../transit/boardTool/exec.js"),
        import("../transit/boardTool/verbs.js"),
        import("../transit/domainEvent.js"),
      ]);
      try {
        const outcome = await execVerb(
          findVerb("event")!,
          { name: action.name, card: action.card.number, note: ctx.note },
          { projectDir: action.project, reason: ctx.reason, actor: ctx.actor, protect: [] },
        );
        if (!outcome.ok) return { ok: false, message: withoutTransitHead(outcome.message) };
        const lines = outcome.stdout.split("\n").filter((l) => l !== "");
        const recorded = lines.length > 0 ? parseRecordedLine(lines[0]) : null;
        if (recorded === null) return { ok: false, message: lines[0] ?? "" };
        return { ok: true, eventId: recorded.eventId, lines };
      } catch (err) {
        return { ok: false, message: message(err) };
      }
    },
  };
}

async function readStage(board: Board, source: TriggerBoardSource, stage: string, ctx: BoardReadContext): Promise<BoardReading> {
  const watched = source.card!;
  const card = await board.findCard({ cardId: watched.cardId });
  const ref: TriggerCardRef = card ? { cardId: card.cardId, number: card.number, title: card.title } : watched;
  const here = card !== null && card.archivedAt === null ? card.stage : null;
  const detail = card === null ? words.cardGone(watched.number) : card.archivedAt !== null ? words.cardArchived(card.number) : words.cardInStage(card.number, card.stage);
  if (card !== null && card.stage === stage) return { kind: "met", detail, stage: here, cursor: ctx.cursor, card: ref, event: null };
  const moves = await board.listTransitions(watched.cardId);
  if (moves.some((m) => m.toStage === stage && m.at >= ctx.startedAt)) {
    return { kind: "met", detail, stage: here, cursor: ctx.cursor, card: ref, event: null };
  }
  return { kind: "reading", detail, stage: here, cursor: ctx.cursor };
}

async function readEvents(board: Board, source: TriggerBoardSource, name: string, ctx: BoardReadContext): Promise<BoardReading> {
  const watched = source.card;
  const events = await board.listEvents({
    kinds: ["domain"],
    ...(watched ? { cardId: watched.cardId } : {}),
    ...(ctx.cursor !== null ? { after: ctx.cursor } : {}),
  });
  const cursor = events.length > 0 ? events[events.length - 1].eventId : ctx.cursor;
  const detail = words.noEventYet(name, watched?.number ?? null);
  for (const event of events) {
    if (event.name !== name || event.at < ctx.startedAt || event.cardId === null) continue;
    const card = await board.findCard({ cardId: event.cardId });
    const number = card?.number ?? (await board.deletedCard(event.cardId))?.number ?? 0;
    const ref: TriggerCardRef = { cardId: event.cardId, number, title: card?.title ?? "" };
    // Read up to the match: the cursor stops at the event that fired it.
    return { kind: "met", detail, stage: null, cursor: event.eventId, card: ref, event: { eventId: event.eventId, actor: event.actor } };
  }
  return { kind: "reading", detail, stage: null, cursor };
}
