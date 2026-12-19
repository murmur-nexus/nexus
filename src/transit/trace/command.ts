import path from "node:path";
import { parseArgs } from "node:util";

import type { BoardService } from "../board/index.js";
import type { CardRef } from "../cards/index.js";
import { cleanText } from "../cleanText.js";
import { openExistingBoard, parseCardRef, presetFileFor, UsageError, writeUsageError, type TransitCliIo } from "../command.js";
import { TRANSIT_USAGE } from "../usage.js";
import { refuse, writeJson } from "../json.js";
import { readStatusPreset } from "../waiting.js";
import { costJson, formatCost, GROUP_DIMS, groupCosts, perCardOf, runsCost, type CardRuns, type CostReport, type GroupDim, type PerCardInput } from "./cost.js";
import { readTraceSummary } from "./traceFile.js";
import { readCostCards, type CostCard } from "./boardCost.js";
import { cardWaits, waitedMsOf, waitingOf, type StayWait } from "./waited.js";
import { errorMessage, line } from "../../util.js";

export { boardRunsCost } from "./boardCost.js";

// `nexus transit cost`: what a card's runs spent, summed from their `trace.jsonl`
// files, for one card or the whole board. It only reads the board and runs no mur
// command. cli.ts loads this module only for it.

type TraceCommand = "cost";

interface Values {
  json?: boolean;
  project?: string;
  preset?: string;
  by?: string;
  help?: boolean;
}

interface Parsed {
  values: Values;
  /** Null only for `cost` with no card: the whole board. */
  ref: CardRef | null;
  refText: string;
  /** `cost --by`: the dims in the order given; null without it. */
  by: GroupDim[] | null;
}

/** `cost --by <list>`: stage, track and model, comma-separated, each at most once. */
function parseBy(value: string): GroupDim[] {
  const items = value.split(",").map((item) => item.trim());
  const dims: GroupDim[] = [];
  for (const item of items) {
    if (!(GROUP_DIMS as readonly string[]).includes(item)) {
      throw new UsageError(`nexus transit cost: --by takes stage, track and model, comma-separated: got "${cleanText(value)}"`);
    }
    const dim = item as GroupDim;
    if (dims.includes(dim)) throw new UsageError(`nexus transit cost: --by names ${dim} twice`);
    dims.push(dim);
  }
  return dims;
}

function parse(command: TraceCommand, args: readonly string[]): Parsed | { help: true } {
  const prefix = `nexus transit ${command}:`;
  const { values, positionals } = parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      project: { type: "string" },
      preset: { type: "string" },
      by: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const v = values;
  if (v.help === true) return { help: true };
  const by = v.by === undefined ? null : parseBy(v.by);
  if (positionals.length === 0) return { values: v, ref: null, refText: "", by };
  if (positionals.length !== 1) throw new UsageError(`${prefix} takes one card or none, got ${positionals.length}`);
  const text = positionals[0];
  if (text.includes("@")) throw new UsageError(`${prefix} cost takes a card, not an address: "${cleanText(text)}"`);
  const ref = parseCardRef(command, text);
  return { values: v, ref, refText: text, by };
}

/** Runs `cost`. Resolves with the exit code: 0 done, 1 refused or failed, 2 usage. */
export async function runTraceCommand(command: TraceCommand, args: readonly string[], io: TransitCliIo): Promise<number> {
  let parsed: Parsed;
  try {
    const result = parse(command, args);
    if ("help" in result) {
      io.stdout.write(TRANSIT_USAGE);
      return 0;
    }
    parsed = result;
  } catch (err) {
    const message = errorMessage(err);
    return writeUsageError(io, err instanceof UsageError ? message : `nexus transit ${command}: ${message}`);
  }

  const projectDir = path.resolve(io.cwd, parsed.values.project ?? ".");
  const board = await openExistingBoard(io, projectDir, command);
  if (board === null) return 1;
  return runCost(io, board, projectDir, parsed);
}

async function closeQuietly(board: BoardService): Promise<void> {
  try {
    await board.close();
  } catch {
    // Read only: nothing to lose.
  }
}

// ── cost ───────────────────────────────────────────────────────────────────

async function runCost(io: TransitCliIo, board: BoardService, projectDir: string, parsed: Parsed): Promise<number> {
  let cards: CostCard[] | null;
  try {
    cards = await readCostCards(board, parsed.ref);
  } catch (err) {
    refuse(io, "failed", `nexus transit cost: ${errorMessage(err)}`);
    return 1;
  } finally {
    await closeQuietly(board);
  }
  if (cards === null) {
    refuse(io, "no-card", `nexus transit cost: no card ${parsed.refText} on the board`);
    return 1;
  }

  const runs: CardRuns[] = cards.map((c) => ({ card: c.card.number, records: c.records }));
  const cost = await runsCost(runs, readTraceSummary);
  const loaded = await readStatusPreset(presetFileFor(io, projectDir, parsed.values.preset));
  const now = (io.now ?? io.clock ?? Date.now)();
  const one = parsed.ref === null ? null : cards[0].card;
  const groups = parsed.by === null ? null : { by: parsed.by, rows: groupCosts(cost.runs, parsed.by) };
  let report: CostReport;
  if (!loaded.ok) {
    const notWorkedOut = { computed: false as const, why: loaded.why };
    report = { card: one, cost, perCard: one === null ? notWorkedOut : null, waiting: notWorkedOut, groups };
  } else {
    const waits: StayWait[][] = cards.map((c) => cardWaits(loaded.preset, c.card, c.transitions, c.records, now));
    const perCardInputs: PerCardInput[] = cards.map((c, i) => ({
      card: c.card,
      lastTransitionAt: c.transitions.length === 0 ? null : c.transitions[c.transitions.length - 1].at,
      waitedMs: waitedMsOf(waits[i]),
    }));
    report = {
      card: one,
      cost,
      perCard: one === null ? perCardOf(loaded.preset, perCardInputs, cost.runs) : null,
      waiting: waitingOf(loaded.preset, waits),
      groups,
    };
  }
  if (parsed.values.json === true) writeJson(io.stdout, costJson(report));
  else for (const text of formatCost(report)) line(io.stdout, text);
  return 0;
}
