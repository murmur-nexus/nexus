import {
  countVisits,
  shortHash,
  type BoardLogEntry,
  type CardSnapshot,
  type CommitLookup,
} from "../board/index.js";
import type { TransitCliIo } from "../command.js";
import { refuse, writeJson } from "../json.js";
import type { InterventionContext } from "./context.js";
import { historyJson, showJson } from "./readJson.js";
import { chosenEntryOf, cleanText, currentDeliverables, formatShow, utcMinute, utcSecond, type ShowView } from "./read.js";
import { line } from "../../util.js";

// `history` and `show --at`: how a card or the board changed, read from
// the board's doltlite commits. None of them writes or commits. The formatters
// are pure, and every card-, capsule- or person-authored string they print goes
// through `cleanText`.

/** A card the history commands name: a live one, or a deleted one's tombstone. */
export interface HistoryCard {
  cardId: string;
  number: number;
}

export const UNCOMMITTED_HISTORY_LINE = "uncommitted  changes not in any commit yet (a tick in progress commits them)";
const READ_ONLY_LINE = "read only: running, workspace and admission are not kept in history";
/** How many matches an ambiguous commit ref lists. */
const AMBIGUOUS_SHOWN = 5;
const CONTINUATION = " ".repeat(10);

function noCommitsLine(number: number): string {
  return `card ${number} has no commits yet: its changes are not committed (a tick in progress commits them)`;
}

function firstLine(text: string): string {
  return text.split("\n")[0] ?? "";
}

/**
 * `<short>  <YYYY-MM-DD HH:MM:SS> UTC  <author>  <message line 1>`, then each
 * further non-empty message line indented 10 spaces. Pure.
 */
export function formatHistoryLine(entry: BoardLogEntry): string[] {
  const [head, ...rest] = entry.message.split("\n");
  return [
    `${shortHash(entry.hash)}  ${utcSecond(entry.at)}  ${cleanText(entry.author)}  ${cleanText(head ?? "")}`,
    ...rest.filter((text) => text.trim() !== "").map((text) => `${CONTINUATION}${cleanText(text)}`),
  ];
}

/** `show`'s view of a snapshot: nothing running, no workspace, no admission. Pure. */
export function showViewOf(snapshot: CardSnapshot): ShowView {
  const card = { ...snapshot.card, running: false };
  const { current } = countVisits(card, snapshot.transitions);
  return {
    card,
    track: current.track,
    visit: current.visit,
    chosen: chosenEntryOf(snapshot.card, snapshot.transitions, snapshot.deliverables),
    open: snapshot.open,
    resolved: null,
    ways: null,
    notOffered: null,
    waiting: null,
    workspace: null,
    runBlock: [],
    runs: [],
    changedWhileRunning: null,
    fields: snapshot.fields,
    dependencies: snapshot.dependencies.map((dep) => ({ ...dep, running: false })),
    ...currentDeliverables(snapshot.deliverables),
    notes: snapshot.notes,
    lastReport: snapshot.lastReport,
    events: snapshot.recentEvents,
    rounds: [],
  };
}

/** `show --at`: which commit, that it is read only, then `show`'s layout. Pure. */
function formatShowAt(entry: BoardLogEntry, snapshot: CardSnapshot): string[] {
  const lines = [
    `as of ${shortHash(entry.hash)}  ${utcSecond(entry.at)}  ${cleanText(entry.author)}`,
    `  ${cleanText(firstLine(entry.message))}`,
    `  ${READ_ONLY_LINE}`,
  ];
  if (snapshot.deletedAt !== null) lines.push(`  card ${snapshot.card.number} was deleted ${utcMinute(snapshot.deletedAt)}`);
  lines.push(...formatShow(showViewOf(snapshot)));
  return lines;
}

/** Why a commit ref resolved to no one commit, or null when it did. Pure. */
export function commitRefProblem(command: string, ref: string, lookup: CommitLookup): string | null {
  if (lookup.kind === "found") return null;
  if (lookup.kind === "unknown") return `nexus transit ${command}: no commit ${cleanText(ref)} on the board (nexus transit history lists them)`;
  const shown = lookup.hashes.slice(0, AMBIGUOUS_SHOWN).map(shortHash).join(", ");
  const more = lookup.hashes.length > AMBIGUOUS_SHOWN ? "…" : "";
  return `nexus transit ${command}: ${cleanText(ref)} matches ${lookup.hashes.length} commits: ${shown}${more}; give more digits`;
}

async function resolveOrSay(ctx: InterventionContext, io: TransitCliIo, ref: string): Promise<BoardLogEntry | null> {
  const lookup = await ctx.board.resolveCommit(ref);
  const problem = commitRefProblem(ctx.command, ref, lookup);
  if (problem !== null) {
    refuse(io, lookup.kind === "ambiguous" ? "ambiguous-commit" : "no-commit", problem);
    return null;
  }
  return (lookup as Extract<CommitLookup, { kind: "found" }>).entry;
}

/** `history [<card>]`: the board's commits, or the card's, newest first; first a line when changes wait for a commit. */
export async function runHistory(
  ctx: InterventionContext,
  io: TransitCliIo,
  card: HistoryCard | null,
  opts: { limit?: number; json?: boolean },
): Promise<number> {
  const { commits, uncommitted } = await ctx.board.history({
    ...(card === null ? {} : { cardId: card.cardId }),
    ...(opts.limit === undefined ? {} : { limit: opts.limit }),
  });
  if (opts.json === true) {
    writeJson(io.stdout, historyJson(card, { commits, uncommitted }));
    return 0;
  }
  if (card !== null && commits.length === 0) {
    line(io.stdout, noCommitsLine(card.number));
    return 0;
  }
  if (uncommitted) line(io.stdout, UNCOMMITTED_HISTORY_LINE);
  for (const entry of commits) for (const text of formatHistoryLine(entry)) line(io.stdout, text);
  return 0;
}

/** `show <card> --at <commit>`: the card as that commit held it. */
export async function runShowAt(
  ctx: InterventionContext,
  io: TransitCliIo,
  card: HistoryCard,
  ref: string,
  opts: { json?: boolean } = {},
): Promise<number> {
  const entry = await resolveOrSay(ctx, io, ref);
  if (entry === null) return 1;
  const snapshot = await ctx.board.cardAt(card.cardId, entry.hash);
  if (snapshot === null) {
    const { commits } = await ctx.board.history({ cardId: card.cardId });
    const first = commits.at(-1);
    refuse(
      io,
      "not-at-commit",
      `nexus transit show: card ${card.number} did not exist at ${shortHash(entry.hash)}; ` +
        (first === undefined ? "it has no commits yet" : `its first commit is ${shortHash(first.hash)}`),
    );
    return 1;
  }
  if (opts.json === true) {
    writeJson(io.stdout, showJson(showViewOf(snapshot), { asOf: entry, deletedAt: snapshot.deletedAt }));
    return 0;
  }
  for (const text of formatShowAt(entry, snapshot)) line(io.stdout, text);
  return 0;
}
