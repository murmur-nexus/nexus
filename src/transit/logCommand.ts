import path from "node:path";
import { parseArgs } from "node:util";

import { commandActor } from "./actor.js";
import { COMMIT_REF_PATTERN, type BoardEvent, type BoardLogItem, type BoardService } from "./board/index.js";
import type { CardRef } from "./cards/index.js";
import { checkReason, openExistingBoard, parseCardRef, UsageError, writeUsageError, type TransitCliIo } from "./command.js";
import { TRANSIT_USAGE } from "./usage.js";
import { cleanText } from "./cleanText.js";
import { LOGS_POLL_MS } from "./intervene/commands.js";
import { defaultInterventionDeps } from "./intervene/context.js";
import { eventText, formatEventBody, utcSecond } from "./intervene/eventLine.js";
import { commitRefProblem } from "./intervene/history.js";
import { errorMessage, line } from "../util.js";

// `nexus transit log`: the board's one log of how it was operated, read from
// its stored events, and `nexus transit log add`, which records something done
// outside a board command as a `log-entry` event. cli.ts loads this module
// only for `log`. Refusals are text on stderr, `--json` or not.

const PREFIX = "nexus transit log";
const ADD_PREFIX = "nexus transit log add";

function payloadOf(event: BoardEvent): Record<string, unknown> {
  const p = event.payload;
  return typeof p === "object" && p !== null && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
}

// ── rendering (pure) ────────────────────────────────────────────────────────

/** Who acted: the event's `actor` column, else its payload's `actor` when that is a string (a row from before the column), else null. */
export function logEntryActor(event: BoardEvent): string | null {
  if (event.actor !== null && event.actor !== undefined) return event.actor;
  const actor = payloadOf(event).actor;
  return typeof actor === "string" ? actor : null;
}

/** Where on the card it happened: the payload's `track`, else its `stage`, when a string; else null. */
function logEntryAddress(event: BoardEvent): string | null {
  const p = payloadOf(event);
  if (typeof p.track === "string") return p.track;
  if (typeof p.stage === "string") return p.stage;
  return null;
}

/**
 * What happened: a `log-entry`'s own `what`, raw; for any other kind the event
 * line after its time, without the trailing `by <actor>` when that actor is the
 * entry's actor (the log prints it first).
 */
function logEntryWhat(event: BoardEvent): string {
  if (event.kind === "log-entry") {
    const what = payloadOf(event).what;
    return typeof what === "string" ? what : "";
  }
  return formatEventBody(event, { omitActor: logEntryActor(event) });
}

/** `<time>  <actor>  card <n>[ at <address>]|board  <what>[  reason: <reason>]`, every stored string cleaned. Pure. */
function formatBoardLogLine(item: BoardLogItem): string {
  const { event, number } = item;
  const actor = logEntryActor(event);
  const address = logEntryAddress(event);
  let where: string;
  if (event.cardId === null) where = "board";
  else {
    where = `card ${number ?? cleanText(event.cardId)}`;
    if (address !== null) where += ` at ${eventText(address)}`;
  }
  const what = event.kind === "log-entry" ? `logged: ${eventText(logEntryWhat(event))}` : logEntryWhat(event);
  const reason = event.actorReason ? `  reason: ${eventText(event.actorReason)}` : "";
  return `${utcSecond(event.at)}  ${actor === null ? "(actor not recorded)" : eventText(actor)}  ${where}  ${what}${reason}`;
}

/** The entry as one JSON line: the stored event whole, its resolved `actor`, and `number`, `address` and `what`. Nothing cleaned. Pure. */
export function boardLogJson(item: BoardLogItem): string {
  const { event, number } = item;
  return JSON.stringify({
    ...event,
    actor: logEntryActor(event),
    number,
    address: logEntryAddress(event),
    what: logEntryWhat(event),
  });
}

// ── the command ─────────────────────────────────────────────────────────────

function refText(ref: CardRef): string {
  return "cardId" in ref ? ref.cardId : "number" in ref ? String(ref.number) : ref.legacyId;
}

/** A live card's id, or a deleted card's through its tombstone (a legacy id is freed on delete); null when neither. */
async function cardIdFor(board: BoardService, ref: CardRef): Promise<string | null> {
  const card = await board.findCard(ref);
  if (card !== null) return card.cardId;
  if ("cardId" in ref) return (await board.deletedCard(ref.cardId)) === null ? null : ref.cardId;
  if ("number" in ref) return (await board.findDeletedCardByNumber(ref.number))?.cardId ?? null;
  return null;
}

/** `nexus transit log …` and `nexus transit log add …`. Resolves with the exit code: 0 done, 1 refused or failed, 2 usage. */
export async function runLogCommand(args: readonly string[], io: TransitCliIo): Promise<number> {
  if (args[0] === "add") return runLogAdd(args.slice(1), io);
  return runLogRead(args, io);
}

async function runLogAdd(args: readonly string[], io: TransitCliIo): Promise<number> {
  let values: { card?: string; reason?: string; project?: string; help?: boolean };
  let what: string;
  let ref: CardRef | null = null;
  let reason: string | undefined;
  try {
    const parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        card: { type: "string" },
        reason: { type: "string" },
        project: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
    values = parsed.values;
    if (values.help) {
      io.stdout.write(TRANSIT_USAGE);
      return 0;
    }
    const { positionals } = parsed;
    if (positionals.length === 0) throw new UsageError(`${ADD_PREFIX}: say what was done: nexus transit log add "<what was done>"`);
    if (positionals.length > 1) {
      throw new UsageError(`${ADD_PREFIX}: takes one quoted text saying what was done, got ${positionals.length} words; quote it`);
    }
    what = positionals[0];
    if (what.trim() === "") throw new UsageError(`${ADD_PREFIX}: the text saying what was done is blank`);
    if (values.card !== undefined) ref = parseCardRef("log add", values.card);
    reason = checkReason("log add", values.reason);
  } catch (err) {
    return writeUsageError(io, err instanceof UsageError ? err.message : `${ADD_PREFIX}: ${errorMessage(err)}`);
  }

  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const board = await openExistingBoard(io, projectDir, "log", { reason, actor: commandActor("log add", io.actor), writes: true, label: "log add" });
  if (board === null) return 1;
  try {
    let cardId: string | null = null;
    if (ref !== null) {
      const card = await board.findCard(ref);
      if (card === null) {
        line(io.stderr, `${ADD_PREFIX}: no card ${cleanText(refText(ref))} on the board`);
        return 1;
      }
      cardId = card.cardId;
    }
    const { event, card } = await board.appendLogEntry({ what, cardId });
    line(io.stdout, card === null ? `logged ${event.eventId}` : `logged ${event.eventId} on card ${card.number}`);
    return 0;
  } catch (err) {
    line(io.stderr, `${ADD_PREFIX}: ${errorMessage(err)}`);
    return 1;
  } finally {
    await board.close();
  }
}

async function runLogRead(args: readonly string[], io: TransitCliIo): Promise<number> {
  let values: { follow?: boolean; card?: string; actor?: string; limit?: string; at?: string; json?: boolean; project?: string; help?: boolean };
  let ref: CardRef | null = null;
  let limit: number | undefined;
  try {
    const parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        follow: { type: "boolean", short: "f" },
        card: { type: "string" },
        actor: { type: "string" },
        limit: { type: "string" },
        at: { type: "string" },
        json: { type: "boolean" },
        project: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
    values = parsed.values;
    if (values.help) {
      io.stdout.write(TRANSIT_USAGE);
      return 0;
    }
    if (parsed.positionals.length > 0) {
      throw new UsageError(`${PREFIX}: takes no arguments, got "${cleanText(parsed.positionals[0])}" (to record something: nexus transit log add "<what was done>")`);
    }
    if (values.card !== undefined) ref = parseCardRef("log", values.card);
    if (values.actor !== undefined && values.actor === "") throw new UsageError(`${PREFIX}: --actor needs text`);
    if (values.limit !== undefined) {
      if (!/^\d+$/.test(values.limit) || !Number.isSafeInteger(Number(values.limit)) || Number(values.limit) < 1) {
        throw new UsageError(`${PREFIX}: --limit must be a positive integer, got "${cleanText(values.limit)}"`);
      }
      limit = Number(values.limit);
    }
    if (values.at !== undefined) {
      if (!COMMIT_REF_PATTERN.test(values.at)) {
        throw new UsageError(`${PREFIX}: "${cleanText(values.at)}" is not a commit: give at least 4 hex digits of a hash nexus transit history prints`);
      }
      if (values.follow === true) throw new UsageError(`${PREFIX}: --at reads the log as a commit held it, which never changes; drop -f or --at`);
    }
  } catch (err) {
    return writeUsageError(io, err instanceof UsageError ? err.message : `${PREFIX}: ${errorMessage(err)}`);
  }

  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const board = await openExistingBoard(io, projectDir, "log", { json: values.json === true });
  if (board === null) return 1;
  try {
    let cardId: string | undefined;
    if (ref !== null) {
      const found = await cardIdFor(board, ref);
      if (found === null) {
        line(io.stderr, `${PREFIX}: no card ${cleanText(refText(ref))} on the board`);
        return 1;
      }
      cardId = found;
    }
    let at: string | undefined;
    if (values.at !== undefined) {
      const lookup = await board.resolveCommit(values.at);
      const problem = commitRefProblem("log", values.at, lookup);
      if (problem !== null || lookup.kind !== "found") {
        line(io.stderr, problem!);
        return 1;
      }
      at = lookup.entry.hash;
    }
    const actorFilter = values.actor;
    const keep = (item: BoardLogItem) => actorFilter === undefined || (logEntryActor(item.event) ?? "").includes(actorFilter);
    const format = values.json === true ? boardLogJson : formatBoardLogLine;
    const filter = { ...(cardId === undefined ? {} : { cardId }) };

    const all = await board.boardLog({ ...filter, ...(at === undefined ? {} : { at }) });
    const kept = all.filter(keep);
    for (const item of limit === undefined ? kept : kept.slice(-limit)) line(io.stdout, format(item));
    if (values.follow !== true) return 0;
    if (cardId !== undefined && all.some((item) => item.event.kind === "card-deleted")) return 0;
    return await follow(board, io, { filter, after: all.at(-1)?.event.eventId, keep, format, stopOnDelete: cardId !== undefined });
  } catch (err) {
    line(io.stderr, `${PREFIX}: ${errorMessage(err)}`);
    return 1;
  } finally {
    await board.close();
  }
}

/** `log -f`: polls for entries after `after` every LOGS_POLL_MS until SIGINT or SIGTERM, or, for one card, its `card-deleted`. */
async function follow(
  board: BoardService,
  io: TransitCliIo,
  opts: {
    filter: { cardId?: string };
    after: string | undefined;
    keep: (item: BoardLogItem) => boolean;
    format: (item: BoardLogItem) => string;
    stopOnDelete: boolean;
  },
): Promise<number> {
  const sleep = io.interventions?.sleep ?? defaultInterventionDeps().sleep;
  let stopped = false;
  const onSignal = () => {
    stopped = true;
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    let after = opts.after;
    while (!stopped) {
      await sleep(LOGS_POLL_MS);
      if (stopped) break;
      const fresh = await board.boardLog({ ...opts.filter, ...(after === undefined ? {} : { after }) });
      for (const item of fresh) {
        after = item.event.eventId;
        if (opts.keep(item)) line(io.stdout, opts.format(item));
        if (opts.stopOnDelete && item.event.kind === "card-deleted") return 0;
      }
    }
    return 0;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}
