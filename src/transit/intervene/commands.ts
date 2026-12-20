import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { parseArgs } from "node:util";

import { COMMIT_REF_PATTERN, type BoardEvent, type BoardService, type Card } from "../board/index.js";
import type { CardRef } from "../cards/index.js";
import { commandActor } from "../actor.js";
import { checkReason, openExistingBoard, parseCardRef, UsageError, writeUsageError, type InterventionSlot, type TransitCliIo } from "../command.js";
import { TRANSIT_USAGE, type InterventionCommand } from "../usage.js";
import { refuse, writeJson } from "../json.js";
import { PresetLoadError, formatIssue, loadPreset, type Preset } from "../preset/index.js";
import { confirmPlan } from "./confirm.js";
import { defaultInterventionDeps, type InterventionContext, type InterventionDeps } from "./context.js";
import { formatEventJson, formatEventLine } from "./eventLine.js";
import { executePlan } from "./execute.js";
import { conversationText, formatDrops, plannedDrops } from "./retryDrops.js";
import { runHistory, runShowAt, type HistoryCard } from "./history.js";
import {
  formatPlan,
  isDestructive,
  planArchive,
  planDelete,
  planMove,
  planPark,
  planRerun,
  planResolve,
  planRestart,
  planRetry,
  planStop,
  type PlanOutcome,
} from "./plan.js";
import {
  cleanText,
  formatDeliverables,
  formatLs,
  formatScriptOutputHeader,
  formatShow,
  latestScriptOutput,
  loadDeliverables,
  loadLs,
  loadShow,
  type ScriptOutputRef,
} from "./read.js";
import { DeliverableShowRefusal, loadShownDeliverable, type ShownDeliverable } from "./deliverableShow.js";
import { deliverablesJson, lsJson, showJson } from "./readJson.js";
import { shelvedLine, stageProviderSpec, workspaceUnder } from "./workspaces.js";
import { cardWorkspaceStates, workspaceLine } from "./workspaceRelease.js";
import { loadCardRunRecords } from "../trace/runs.js";
import { readStatusPreset } from "../waiting.js";
import { errorMessage, line } from "../../util.js";

// The bodies of the `nexus transit` commands that look at, move and
// intervene on one card. cli.ts loads this module only for them.

const PRESET_COMMANDS = new Set<string>(["ls", "show", "deliverables", "shell", "retry", "rerun", "archive", "delete", "mv", "restart"]);
/** Commands that cannot act without the preset; the others use it when it loads. */
const PRESET_REQUIRED = new Set<string>(["shell", "retry", "rerun", "delete", "mv", "restart"]);
const YES_COMMANDS = new Set<string>(["retry", "rerun", "stop", "archive", "delete", "mv", "restart"]);
/** Commands that take `--from-main`: start the stage over from the tip of the workspace's start point. */
const FROM_MAIN_COMMANDS = new Set<string>(["retry", "rerun"]);
/** Commands that take `--dry-run`: plan, print the plan (for `retry`, also what it would drop and keep), and change nothing. */
const DRY_RUN_COMMANDS = new Set<string>(["retry", "mv"]);
/** Commands that change the board, and so take `--reason`. */
const REASON_COMMANDS = new Set<string>([...YES_COMMANDS, "park", "resolve"]);
/** Commands that print one JSON document with `--json`; `logs --json` prints one per event. */
const JSON_DOCUMENT_COMMANDS = new Set<string>(["ls", "show", "deliverables", "history"]);

/** How often `logs -f` reads the board for new events, and `logs --output -f` the output file. */
export const LOGS_POLL_MS = 1000;
/** How much of a script's output file `logs --output` reads at a time. */
const OUTPUT_CHUNK_BYTES = 64 * 1024;

interface Values {
  project?: string;
  preset?: string;
  yes?: boolean;
  stage?: string;
  all?: boolean;
  kind?: string;
  follow?: boolean;
  limit?: string;
  output?: boolean;
  json?: boolean;
  note?: string;
  reason?: string;
  at?: string;
  show?: string;
  "from-main"?: boolean;
  "dry-run"?: boolean;
  help?: boolean;
}

type Options = NonNullable<Parameters<typeof parseArgs>[0]>["options"];

function optionsFor(command: string): Options {
  const options: Options = { project: { type: "string" }, help: { type: "boolean", short: "h" } };
  if (PRESET_COMMANDS.has(command)) options.preset = { type: "string" };
  if (YES_COMMANDS.has(command)) options.yes = { type: "boolean" };
  if (FROM_MAIN_COMMANDS.has(command)) options["from-main"] = { type: "boolean" };
  if (DRY_RUN_COMMANDS.has(command)) options["dry-run"] = { type: "boolean" };
  if (REASON_COMMANDS.has(command)) options.reason = { type: "string" };
  if (JSON_DOCUMENT_COMMANDS.has(command)) options.json = { type: "boolean" };
  if (command === "ls") Object.assign(options, { stage: { type: "string" }, all: { type: "boolean" } });
  if (command === "deliverables") {
    Object.assign(options, { kind: { type: "string" }, all: { type: "boolean" }, show: { type: "string" }, at: { type: "string" } });
  }
  if (command === "logs") Object.assign(options, { follow: { type: "boolean", short: "f" }, limit: { type: "string" }, output: { type: "boolean" }, json: { type: "boolean" } });
  if (command === "history") options.limit = { type: "string" };
  if (command === "show") options.at = { type: "string" };
  if (command === "resolve") options.note = { type: "string" };
  return options;
}

/** How many positionals each command takes. */
function positionalCount(command: string): { min: number; max: number } {
  switch (command) {
    case "ls":
      return { min: 0, max: 0 };
    case "history":
      return { min: 0, max: 1 };
    case "mv":
    case "restart":
      return { min: 2, max: 2 };
    default:
      return { min: 1, max: 1 };
  }
}

function usageFor(command: string, positionals: readonly string[]): string {
  if (command === "ls") return `nexus transit ${command}: takes no card, got "${positionals[0]}"`;
  if (command === "history") return `nexus transit history: takes at most one card, got ${positionals.length}`;
  if (command === "mv" || command === "restart") return `nexus transit ${command}: takes a card and a stage (${command} <card> <stage>[.<track>])`;
  if (positionals.length === 0) return `nexus transit ${command}: name one card: a crd_ id, a number or a legacy id`;
  return `nexus transit ${command}: takes one card, got ${positionals.length}`;
}

/** `deliverables`' `--show` and `--at`, checked against each other and `--kind`/`--all`. */
function checkDeliverableShow(values: Values): void {
  const prefix = "nexus transit deliverables:";
  if (values.at !== undefined && values.show === undefined) throw new UsageError(`${prefix} --at needs --show`);
  if (values.show === undefined) return;
  if (values.kind !== undefined) throw new UsageError(`${prefix} give the kind to --show alone`);
  if (values.all === true) throw new UsageError(`${prefix} --all lists versions; --show prints one`);
  if (values.at !== undefined && !(/^[1-9][0-9]*$/.test(values.at) && Number.isSafeInteger(Number(values.at)))) {
    throw new UsageError(`${prefix} --at must be a version number --all prints (1 or more)`);
  }
}

/** A commit ref a person typed, checked for shape only; `history` lists the hashes. */
function checkCommitRef(command: string, ref: string): void {
  if (!COMMIT_REF_PATTERN.test(ref)) {
    throw new UsageError(
      `nexus transit ${command}: "${cleanText(ref)}" is not a commit: give at least 4 hex digits of a hash nexus transit history prints`,
    );
  }
}

/** A deleted card's tombstone, so its history stays readable; a legacy id is freed on delete, so it names none. */
async function deletedCardFor(board: BoardService, ref: CardRef): Promise<HistoryCard | null> {
  if ("cardId" in ref) {
    const tomb = await board.deletedCard(ref.cardId);
    return tomb === null ? null : { cardId: ref.cardId, number: tomb.number };
  }
  if ("number" in ref) {
    const tomb = await board.findDeletedCardByNumber(ref.number);
    return tomb === null ? null : { cardId: tomb.cardId, number: tomb.number };
  }
  return null;
}

function defaultConfirm(stdout: NodeJS.WritableStream): (question: string) => Promise<boolean> {
  return (question) =>
    new Promise((resolve) => {
      stdout.write(question);
      const rl = readline.createInterface({ input: process.stdin, terminal: false });
      let answered = false;
      rl.once("line", (text) => {
        answered = true;
        rl.close();
        resolve(/^(y|yes)$/i.test(text.trim()));
      });
      rl.once("close", () => {
        if (!answered) resolve(false);
      });
    });
}

function refText(ref: CardRef): string {
  return "cardId" in ref ? ref.cardId : "number" in ref ? String(ref.number) : ref.legacyId;
}

type PresetLoad = { ok: true; preset: Preset | null } | { ok: false };

/** Where a command looks for the preset: `--preset`, else the project's `.nexus/transit/preset.yaml`. */
function presetFileOf(io: TransitCliIo, projectDir: string, flag: string | undefined): string {
  return flag === undefined ? path.join(projectDir, ".nexus", "transit", "preset.yaml") : path.resolve(io.cwd, flag);
}

async function loadCommandPreset(command: string, io: TransitCliIo, projectDir: string, flag: string | undefined): Promise<PresetLoad> {
  const file = presetFileOf(io, projectDir, flag);
  const required = PRESET_REQUIRED.has(command);
  if (!fs.existsSync(file)) {
    if (!required) return { ok: true, preset: null };
    line(io.stderr, `nexus transit ${command}: no preset at ${file}; write one there, or name another file with --preset`);
    return { ok: false };
  }
  try {
    const loaded = await loadPreset(file);
    if (required) for (const warning of loaded.warnings) line(io.stderr, `warning: ${formatIssue(warning)}`);
    return { ok: true, preset: loaded.preset };
  } catch (err) {
    if (!(err instanceof PresetLoadError)) throw err;
    if (command === "archive") {
      // Archive goes on without a preset, but tears nothing down without one: say why.
      for (const issue of err.issues) line(io.stderr, `warning: ${formatIssue(issue)}`);
      line(io.stderr, `warning: the preset ${file} did not load, so no workspace is torn down`);
    }
    if (!required) return { ok: true, preset: null };
    for (const issue of err.issues) line(io.stderr, formatIssue(issue));
    line(io.stderr, `nexus transit ${command}: the preset ${file} did not load`);
    return { ok: false };
  }
}

function depsOf(io: TransitCliIo): InterventionDeps {
  return { ...defaultInterventionDeps(), ...(io.interventions ?? {}) };
}

/** Runs one of INTERVENTION_COMMANDS. Resolves with the exit code: 0 done, 1 refused or failed, 2 usage. */
export async function runInterventionCommand(command: InterventionCommand, args: readonly string[], io: TransitCliIo): Promise<number> {
  let values: Values;
  let positionals: string[];
  let ref: CardRef | null = null;
  let limit: number | undefined;
  let reason: string | undefined;
  try {
    const parsed = parseArgs({ args: [...args], strict: true, allowPositionals: true, options: optionsFor(command) });
    values = parsed.values;
    positionals = parsed.positionals;
    if (values.help) {
      io.stdout.write(TRANSIT_USAGE);
      return 0;
    }
    if (values["dry-run"] === true && values["from-main"] === true) {
      throw new UsageError(
        `nexus transit ${command}: --dry-run cannot preview --from-main, which fetches into the workspace to plan; ` +
          `nexus transit ${command} <card> --from-main prints its plan and asks before it acts`,
      );
    }
    reason = checkReason(command, values.reason);
    const count = positionalCount(command);
    if (positionals.length < count.min || positionals.length > count.max) throw new UsageError(usageFor(command, positionals));
    if (positionals.length > 0) ref = parseCardRef(command, positionals[0]);
    if (command === "deliverables") {
      checkDeliverableShow(values);
      if (values.json === true && values.show !== undefined) {
        throw new UsageError("nexus transit deliverables: --show prints a deliverable's bytes, which are not JSON: drop --json or --show");
      }
    } else if (values.at !== undefined) checkCommitRef(command, values.at);
    if (values.limit !== undefined) {
      if (!/^\d+$/.test(values.limit) || Number(values.limit) < 1) {
        throw new UsageError(`nexus transit ${command}: --limit must be a positive integer, got "${values.limit}"`);
      }
      limit = Number(values.limit);
    }
    if (values.json === true && values.output === true) {
      throw new UsageError(
        `nexus transit ${command}: --json prints the event log as JSON; --output prints a script's output, which is not JSON: drop one of them`,
      );
    }
  } catch (err) {
    return writeUsageError(io, err instanceof UsageError ? err.message : `nexus transit ${command}: ${errorMessage(err)}`);
  }

  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const actor = commandActor(command, io.actor);
  const board = await openExistingBoard(io, projectDir, command, { reason, actor });
  if (board === null) return 1;
  // `history` and `show --at` read the board's commits, which a deleted card's history stays in.
  const readsHistory =
    command === "history" || (command === "show" && values.at !== undefined);
  try {
    let card: Card | null = null;
    let historyCard: HistoryCard | null = null;
    if (ref !== null) {
      card = await board.findCard(ref);
      historyCard = card ?? (readsHistory ? await deletedCardFor(board, ref) : null);
      if (historyCard === null) {
        refuse(io, "no-card", `nexus transit ${command}: no card ${refText(ref)} on the board`);
        return 1;
      }
    }
    let preset: Preset | null = null;
    const presetFile = presetFileOf(io, projectDir, values.preset);
    if (PRESET_COMMANDS.has(command) && !readsHistory) {
      const loaded = await loadCommandPreset(command, io, projectDir, values.preset);
      if (!loaded.ok) return 1;
      preset = loaded.preset;
    }
    // resolve plans without a preset and takes no --preset; the default one, when it loads, only supplies the
    // stage's unblock commands to the line naming what moves a stalled card on.
    let unblockFrom: Preset | null = null;
    if (command === "resolve") {
      const loaded = await readStatusPreset(presetFile).catch(() => null);
      unblockFrom = loaded?.ok === true ? loaded.preset : null;
    }
    const json = values.json === true;
    const ctx: InterventionContext = {
      board,
      preset,
      projectDir,
      command,
      actor,
      deps: depsOf(io),
      ...(io.protectedStages === undefined || io.protectedStages.length === 0 ? {} : { protect: io.protectedStages }),
      ...(unblockFrom === null ? {} : { unblockFrom }),
    };
    switch (command) {
      case "ls":
        return await runLs(ctx, io, { stage: values.stage, all: values.all === true, json });
      case "history":
        return await runHistory(ctx, io, historyCard, { limit, json });
      case "show":
        return values.at === undefined ? await runShow(ctx, io, card!, { json }) : await runShowAt(ctx, io, historyCard!, values.at, { json });
      case "deliverables":
        return values.show === undefined
          ? await runDeliverables(ctx, io, card!, values.kind, values.all === true, { json })
          : await runDeliverableShow(ctx, io, card!, values.show, values.at === undefined ? null : Number(values.at), presetFile);
      case "logs":
        return await runLogs(ctx, io, card!, {
          follow: values.follow === true,
          limit,
          output: values.output === true,
          json,
        });
      case "shell":
        return await runShell(ctx, io, card!);
      default:
        return await runIntervention(ctx, io, card!, {
          yes: values.yes === true,
          note: values.note,
          target: positionals[1],
          ref: positionals[0],
          fromMain: values["from-main"] === true,
          dryRun: values["dry-run"] === true,
        });
    }
  } catch (err) {
    refuse(io, "failed", `nexus transit ${command}: ${errorMessage(err)}`);
    return 1;
  } finally {
    await board.close();
  }
}

// ── Looking ─────────────────────────────────────────────────────────────────

async function runLs(ctx: InterventionContext, io: TransitCliIo, opts: { stage?: string; all: boolean; json?: boolean }): Promise<number> {
  const rows = await loadLs(ctx.board, ctx.preset, { ...opts, tracks: opts.json === true });
  if (opts.json === true) {
    writeJson(io.stdout, lsJson(rows));
    return 0;
  }
  if (rows.length === 0) {
    line(io.stdout, opts.stage === undefined ? "no cards" : `no cards in ${opts.stage}`);
    return 0;
  }
  for (const text of formatLs(rows)) line(io.stdout, text);
  return 0;
}

async function runShow(ctx: InterventionContext, io: TransitCliIo, card: Card, opts: { json?: boolean } = {}): Promise<number> {
  const view = await loadShow(ctx, card);
  if (opts.json === true) {
    writeJson(io.stdout, showJson(view, null, await loadCardRunRecords(ctx.board, card)));
    return 0;
  }
  for (const text of formatShow(view)) line(io.stdout, text);
  return 0;
}

export async function runDeliverables(
  ctx: InterventionContext,
  io: TransitCliIo,
  card: Card,
  kind?: string,
  all?: boolean,
  opts: { json?: boolean } = {},
): Promise<number> {
  // Read once: both the card's workspaces and each line's producer workspace apply the released rule to them.
  const events = await ctx.board.listEvents({ cardId: card.cardId });
  const workspaces = await cardWorkspaceStates(ctx, card, events);
  const { lines, hidden } = await loadDeliverables(ctx, card, kind, { all, events });
  if (opts.json === true) {
    writeJson(io.stdout, deliverablesJson(card, { kind: kind ?? null, all: all === true }, lines, hidden, workspaces));
    return 0;
  }
  const wsLine = workspaceLine(workspaces);
  if (wsLine !== null) line(io.stdout, wsLine);
  const ofKind = kind === undefined ? "" : ` of kind "${kind}"`;
  if (lines.length === 0 && hidden === 0) {
    line(io.stdout, `card ${card.number} has no deliverables${ofKind}`);
    return 0;
  }
  if (lines.length === 0) line(io.stdout, `card ${card.number} has no current deliverables${ofKind}`);
  for (const text of formatDeliverables(lines)) line(io.stdout, text);
  if (hidden > 0) line(io.stdout, `${hidden} superseded or replaced not shown: --all lists them`);
  return 0;
}

/**
 * `deliverables --show <kind> [--at <n>]`: one version's exact bytes to
 * stdout, or on a terminal each line through `cleanText`; the header to
 * stderr. A refusal prints only to stderr and exits 1.
 */
async function runDeliverableShow(
  ctx: InterventionContext,
  io: TransitCliIo,
  card: Card,
  kind: string,
  at: number | null,
  presetFile: string,
): Promise<number> {
  let shown: ShownDeliverable;
  try {
    shown = await loadShownDeliverable(ctx, card, kind, at, presetFile);
  } catch (err) {
    if (!(err instanceof DeliverableShowRefusal)) throw err;
    line(io.stderr, `nexus transit deliverables: ${err.message}`);
    return 1;
  }
  for (const text of shown.header) line(io.stderr, text);
  const tty = (io.stdout as { isTTY?: boolean }).isTTY === true;
  const bytes = tty ? Buffer.from(shown.bytes.toString("utf8").split("\n").map(cleanText).join("\n"), "utf8") : shown.bytes;
  await new Promise<void>((resolve, reject) => io.stdout.write(bytes, (err) => (err ? reject(err) : resolve())));
  return 0;
}

/**
 * The card's event log, one line of words per event, or with `json` each
 * stored event whole as one JSON line: a capsule's own output is not on the
 * board. With `follow`, polls for new events until SIGINT or SIGTERM, or until it prints
 * the card's `card-deleted`. With `output`, the card's latest script output
 * instead (`runScriptOutput`).
 */
async function runLogs(
  ctx: InterventionContext,
  io: TransitCliIo,
  card: Card,
  opts: { follow: boolean; limit?: number; output?: boolean; json?: boolean },
): Promise<number> {
  if (opts.output === true) return runScriptOutput(ctx, io, card, opts);
  const format = opts.json === true ? formatEventJson : formatEventLine;
  const events = await ctx.board.listEvents({ cardId: card.cardId });
  const shown = opts.limit === undefined ? events : events.slice(-opts.limit);
  for (const event of shown) line(io.stdout, format(event));
  if (!opts.follow) return 0;

  let stopped = false;
  const onSignal = () => {
    stopped = true;
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    let after = events.at(-1)?.eventId;
    if (events.some((e) => e.kind === "card-deleted")) return 0;
    while (!stopped) {
      await ctx.deps.sleep(LOGS_POLL_MS);
      if (stopped) break;
      const fresh = await ctx.board.listEvents({ cardId: card.cardId, ...(after === undefined ? {} : { after }) });
      for (const event of fresh) {
        line(io.stdout, format(event));
        after = event.eventId;
        if (event.kind === "card-deleted") return 0;
      }
    }
    return 0;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

/**
 * A script's output file read from where the last read stopped, in chunks,
 * each complete line handed out cleaned; a partial last line is held until
 * its newline comes or `flush`.
 */
class OutputLines {
  private offset = 0;
  private partial = "";
  private readonly decoder = new StringDecoder("utf8");

  constructor(private readonly file: string) {}

  read(emit: (line: string) => void): void {
    const fd = fs.openSync(this.file, "r");
    try {
      const buf = Buffer.alloc(OUTPUT_CHUNK_BYTES);
      for (;;) {
        const n = fs.readSync(fd, buf, 0, buf.length, this.offset);
        if (n === 0) return;
        this.offset += n;
        const parts = (this.partial + this.decoder.write(buf.subarray(0, n))).split("\n");
        this.partial = parts.pop()!;
        for (const part of parts) emit(cleanText(part));
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  flush(emit: (line: string) => void): void {
    const rest = this.partial + this.decoder.end();
    this.partial = "";
    if (rest !== "") emit(cleanText(rest));
  }
}

/** Whether apply run `ref` is still running: no `script-done` for it yet, and a live lease of the card holds it. */
async function applyRunning(ctx: InterventionContext, card: Card, ref: Extract<ScriptOutputRef, { kind: "apply" }>, events: readonly BoardEvent[]): Promise<boolean> {
  if (events.some((e) => e.kind === "script-done" && (e.payload as { scriptId?: unknown } | null)?.scriptId === ref.scriptId)) return false;
  return (await ctx.board.liveLeases()).some((l) => l.cardId === card.cardId && l.scriptId === ref.scriptId);
}

/**
 * `logs --output`: the card's latest script output, every line cleaned, the
 * last `limit` lines when given. With `follow` on a running `apply` run, polls
 * the file and the board until the run ends, the card is deleted, or SIGINT or
 * SIGTERM; anything else prints once.
 */
async function runScriptOutput(ctx: InterventionContext, io: TransitCliIo, card: Card, opts: { follow: boolean; limit?: number }): Promise<number> {
  const events = await ctx.board.listEvents({ cardId: card.cardId });
  const ref = latestScriptOutput(events);
  if (ref === null) {
    line(io.stderr, `nexus transit logs: card ${card.number} has no script output: no script has run for it`);
    return 1;
  }
  if (!fs.existsSync(ref.output)) {
    line(io.stderr, `nexus transit logs: card ${card.number}'s script output ${cleanText(ref.output)} is gone`);
    return 1;
  }
  const running = ref.kind === "apply" && (await applyRunning(ctx, card, ref, events));
  line(io.stderr, formatScriptOutputHeader(card, ref, running));

  const reader = new OutputLines(ref.output);
  const print = (text: string) => line(io.stdout, text);
  const first = (emit: (text: string) => void) => {
    reader.read(emit);
    if (!(opts.follow && running)) reader.flush(emit);
  };
  if (opts.limit === undefined) {
    first(print);
  } else {
    const tail: string[] = [];
    first((text) => {
      tail.push(text);
      if (tail.length > opts.limit!) tail.shift();
    });
    tail.forEach(print);
  }
  if (!(opts.follow && running) || ref.kind !== "apply") return 0;

  let stopped = false;
  const onSignal = () => {
    stopped = true;
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    let after = events.at(-1)?.eventId;
    let ended = false;
    while (!stopped && !ended) {
      await ctx.deps.sleep(LOGS_POLL_MS);
      if (stopped) break;
      reader.read(print);
      const fresh = await ctx.board.listEvents({ cardId: card.cardId, ...(after === undefined ? {} : { after }) });
      let deleted = false;
      for (const event of fresh) {
        after = event.eventId;
        if (event.kind === "card-deleted") deleted = true;
      }
      if (deleted) break;
      ended = !(await applyRunning(ctx, card, ref, fresh));
    }
    reader.read(print);
    reader.flush(print);
    if (ended) line(io.stderr, `script ${ref.scriptId} has ended`);
    return 0;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

/** A shell in the card's workspace: the one its current stage or track works in. */
async function runShell(ctx: InterventionContext, io: TransitCliIo, card: Card): Promise<number> {
  const preset = ctx.preset!;
  const counts = await ctx.board.visitCounts(card.cardId);
  const spec = stageProviderSpec(preset, card, counts);
  if (spec === null) {
    line(io.stderr, `nexus transit shell: stage "${card.stage}" is not in the preset ${preset.file}`);
    return 1;
  }
  if (spec.type === "none") {
    line(io.stderr, `nexus transit shell: card ${card.number} has no workspace: stage "${card.stage}" provisions none (workspace_provider: none)`);
    return 1;
  }
  const ws = await workspaceUnder(ctx, card, spec, card.stage);
  if (ws === null) {
    line(io.stderr, `nexus transit shell: card ${card.number} has no workspace: stage "${card.stage}" provisions none (workspace_provider: none)`);
    return 1;
  }
  const { state } = ws.description;
  const wsPath = ws.handle.path;
  if (state === "foreign") {
    line(io.stderr, `nexus transit shell: card ${card.number}'s workspace ${wsPath} holds something its provider did not make`);
    return 1;
  }
  if (state === "shelved") {
    line(io.stderr, `nexus transit shell: ${shelvedLine(card, wsPath)}`);
    return 1;
  }
  if (state !== "present") {
    line(io.stderr, `nexus transit shell: card ${card.number}'s workspace ${wsPath} is ${state}; the card's stage provisions it when it first runs`);
    return 1;
  }
  line(io.stderr, `card ${card.number}'s workspace: ${wsPath} (exit the shell to come back)`);
  if (ws.provider.kind === "git-clone") {
    line(
      io.stderr,
      "note: this clone's .git can be written from inside the card's capsule; git you run here uses its config and hooks " +
        "(git config --file .git/config --no-includes --list shows the config without running it)",
    );
  }
  if (card.running) line(io.stderr, `warning: card ${card.number} is running; its run works in this workspace too`);
  const ended = await ctx.deps.spawnShell({
    shell: process.env.SHELL || "/bin/sh",
    cwd: wsPath,
    env: {
      ...process.env,
      NEXUS_TRANSIT_CARD: card.cardId,
      NEXUS_TRANSIT_CARD_NUMBER: String(card.number),
      NEXUS_TRANSIT_WORKSPACE: wsPath,
    },
  });
  return ended.code ?? 1;
}

// ── Intervening ─────────────────────────────────────────────────────────────

async function planFor(
  ctx: InterventionContext,
  card: Card,
  opts: { note?: string; target?: string; ref: string; fromMain?: boolean },
): Promise<PlanOutcome> {
  const fromMain = opts.fromMain === true ? { fromMain: true } : {};
  switch (ctx.command) {
    case "retry":
      return planRetry(ctx, { card, ref: opts.ref, ...fromMain });
    case "rerun":
      return planRerun(ctx, { card, ...fromMain });
    case "stop":
      return planStop(ctx, { card });
    case "park":
      return planPark(ctx, { card });
    case "resolve":
      return planResolve(ctx, { card, ...(opts.note === undefined ? {} : { note: opts.note }) });
    case "archive":
      return planArchive(ctx, { card });
    case "delete":
      return planDelete(ctx, { card });
    case "mv":
      return planMove(ctx, { card, target: opts.target! });
    case "restart":
      return planRestart(ctx, { card, target: opts.target! });
    default:
      throw new TypeError(`${ctx.command} is not an intervention`);
  }
}

/** Plans, prints what goes, asks, then executes. */
async function runIntervention(
  ctx: InterventionContext,
  io: TransitCliIo,
  card: Card,
  opts: { yes: boolean; note?: string; target?: string; ref: string; fromMain?: boolean; dryRun?: boolean },
): Promise<number> {
  const outcome = await planFor(ctx, card, opts);
  if (outcome.kind === "refused") {
    const text = outcome.raw ? outcome.line : `nexus transit ${ctx.command}: ${outcome.line}`;
    if (outcome.code === undefined) line(io.stderr, text);
    else refuse(io, outcome.code, text);
    return 1;
  }
  const ended = (how: InterventionSlot["outcome"]): number => {
    if (io.intervention !== undefined) io.intervention.outcome = how;
    return 0;
  };
  if (outcome.kind === "nothing") {
    line(io.stdout, outcome.line);
    return ended("nothing");
  }
  const { plan } = outcome;
  for (const warning of plan.warnings) line(io.stderr, warning);
  if (opts.dryRun === true) {
    // The block the real run prints before it asks, printed even when it would not ask; then what a retry drops, and nothing acts.
    for (const text of formatPlan(plan)) line(io.stdout, text);
    if (ctx.command === "retry") {
      line(io.stdout, `drops: ${formatDrops(plannedDrops(plan))}`);
      line(io.stdout, `conversation: ${conversationText(plan)}`);
    }
    line(io.stdout, "dry run: nothing was changed");
    return ended("dry-run");
  }
  if (isDestructive(plan) || plan.reverses.length > 0) for (const text of formatPlan(plan)) line(io.stdout, text);
  const interactive = io.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
  const confirmed = await confirmPlan(
    { stdout: io.stdout, stderr: io.stderr, interactive, confirm: io.confirm ?? defaultConfirm(io.stdout) },
    plan,
    { yes: opts.yes },
  );
  if (!confirmed.go) return confirmed.code;
  const result = await executePlan(ctx, plan);
  if (result.done) {
    for (const text of result.lines) line(io.stdout, text);
    return ended("done");
  }
  for (const stop of result.stops) for (const text of stop.lines) line(io.stdout, text);
  for (const text of result.lines) line(io.stderr, text);
  return 1;
}
