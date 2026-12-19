import path from "node:path";
import { parseArgs } from "node:util";

import { commandActor } from "./actor.js";
import { BoardError, boardPaths, movedOutMessage, openBoard, readMovedOut, type BoardService } from "./board/index.js";
import {
  addCard,
  cardsDir,
  changeDependency,
  editCard,
  type AuthoringRefusalReason,
  type AuthoringResult,
  type CardRef,
  type FieldAssignment,
} from "./cards/index.js";
import { TRANSIT_USAGE } from "./usage.js";
import {
  UsageError,
  checkReason,
  commandHistory,
  fieldCheckLine,
  loadImportFieldCheck,
  noteLines,
  openExistingBoard,
  parseCardRef,
  presetFileFor,
  readFieldCheck,
  workspaceProjectRefusal,
  writeUsageError,
  type ImportFieldCheck,
  type TransitCliIo,
} from "./command.js";
import { errorMessage, line } from "../util.js";
import { cardJson, jsonRequested, refuse, writeJson, type TransitErrorCode } from "./json.js";
import { protectedMoveRefusal } from "./boardTool/protect.js";
import { PresetLoadError, loadPreset } from "./preset/index.js";

export { cardJson };

/** A refusal's code under `add --json`: the read commands' codes, `preset`, or the card layer's own reason. */
export type AddErrorCode = TransitErrorCode | "preset" | AuthoringRefusalReason;

/** `--field name=value` split at its first `=`; a UsageError naming `command` for no `=`, an empty name or a name given twice. */
function fieldAssignments(command: string, given: readonly string[]): FieldAssignment[] {
  const out: FieldAssignment[] = [];
  for (const text of given) {
    const eq = text.indexOf("=");
    if (eq <= 0) {
      throw new UsageError(
        eq === 0
          ? `nexus transit ${command}: --field "${text}" has no field name; write --field <name>=<value>`
          : `nexus transit ${command}: --field "${text}" has no "="; write --field <name>=<value>`,
      );
    }
    const name = text.slice(0, eq);
    if (out.some((f) => f.name === name)) throw new UsageError(`nexus transit ${command}: --field names "${name}" twice`);
    out.push({ name, value: text.slice(eq + 1) });
  }
  return out;
}

/** The preset's stage names, in order, read without mur; null when the file is missing or does not load. */
async function presetStageNames(file: string): Promise<string[] | null> {
  try {
    return (await loadPreset(file)).preset.stages.map((s) => s.name);
  } catch (err) {
    if (err instanceof PresetLoadError || (err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** The outcome lines `edit` and `dep` print: `updated …` or `unchanged …`, then each note. */
function changeLines(result: Exclude<AuthoringResult, { kind: "refused" | "created" }>): string[] {
  const { card } = result;
  const head =
    result.kind === "updated"
      ? `updated   card ${card.number}  ${card.cardId}  (${result.changed.join(", ")})`
      : `unchanged card ${card.number}  ${card.cardId}`;
  return [head, ...noteLines(result.notes)];
}

/**
 * `nexus transit add "<title>"`: one new card, in one board write. The board is
 * created when the project has none, as `import` does.
 */
export async function runAddCommand(args: string[], io: TransitCliIo): Promise<number> {
  const json = jsonRequested(args);
  /**
   * Text mode: `text` on stderr, a usage error followed by the usage hint. JSON
   * mode: `{"error":{"code","message"}}` on stdout, `message` being `text`, and
   * nothing on stderr (docs/content/reference/cli.md, "Errors").
   */
  const fail = (code: AddErrorCode, text: string, exit: 1 | 2): number => {
    if (json) {
      writeJson(io.stdout, { error: { code, message: text } });
      return exit;
    }
    if (exit === 2) return writeUsageError(io, text);
    if (code === "protected-stage" || code === "bad-grant") refuse(io, code, text);
    else line(io.stderr, text);
    return exit;
  };

  let values: {
    field?: string[];
    epic?: string;
    stage?: string;
    "depends-on"?: string[];
    json?: boolean;
    reason?: string;
    project?: string;
    preset?: string;
    help?: boolean;
  };
  let title: string;
  let fields: FieldAssignment[];
  let dependsOn: CardRef[];
  let reason: string | undefined;
  try {
    const parsed = parseArgs({
      args,
      strict: true,
      allowPositionals: true,
      options: {
        field: { type: "string", multiple: true },
        epic: { type: "string" },
        stage: { type: "string" },
        "depends-on": { type: "string", multiple: true },
        json: { type: "boolean" },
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
    if (parsed.positionals.length !== 1) {
      throw new UsageError(
        `nexus transit add: takes exactly one title, quoted, got ${parsed.positionals.length === 0 ? "none" : parsed.positionals.length}`,
      );
    }
    title = parsed.positionals[0];
    fields = fieldAssignments("add", values.field ?? []);
    dependsOn = (values["depends-on"] ?? []).map((text) => parseCardRef("add", text));
    reason = checkReason("add", values.reason);
  } catch (err) {
    return fail("usage", err instanceof UsageError ? err.message : `nexus transit add: ${errorMessage(err)}`, 2);
  }

  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const refusal = workspaceProjectRefusal(projectDir);
  if (refusal !== null) return fail("workspace-project", `nexus transit: ${refusal}`, 1);

  // Under a board tool grant, the stage a new card enters is checked against its protected stages.
  const protect = io.protectedStages ?? [];
  if (protect.length > 0) {
    const stages = await presetStageNames(presetFileFor(io, projectDir, values.preset));
    if (stages === null) {
      return fail(
        "bad-grant",
        `nexus transit add: the capsule's grant protects stages, and the preset ${presetFileFor(io, projectDir, values.preset)} is missing or does not load, so the stage a card enters cannot be checked`,
        1,
      );
    }
    const refusal = protectedMoveRefusal(stages, null, values.stage ?? stages[0], protect);
    if (refusal !== null) return fail(refusal.code, `nexus transit add: ${refusal.line}`, 1);
  }

  let check: ImportFieldCheck;
  if (json) {
    const read = await readFieldCheck(io, projectDir, values.preset, "add");
    if ("refusal" in read) {
      return fail("preset", [`nexus transit add: ${read.refusal.message}`, ...read.refusal.issues.slice(0, 1)].join(": "), 1);
    }
    check = read.check;
  } else {
    const loaded = await loadImportFieldCheck(io, projectDir, values.preset, "add");
    if (loaded === null) return 1;
    check = loaded;
  }

  // The named stage, else the preset's first stage; with no preset, the card
  // file default (DEFAULT_NEW_CARD_STAGE) that addCard applies.
  const stage = values.stage ?? check.firstStage ?? undefined;

  // A copy that was moved out to a backup refuses every write, naming the backup.
  const movedOut = readMovedOut(boardPaths(projectDir));
  if (movedOut !== null) return fail("moved-out", `nexus transit add: ${movedOutMessage(movedOut)}`, 1);
  let board: BoardService;
  try {
    board = await openBoard({ projectDir, ...io.boardOptions, history: commandHistory("add", { actor: io.actor, reason: reason ?? null }) });
  } catch (err) {
    if (err instanceof BoardError) return fail("board-unreadable", `nexus transit: ${err.message}`, 1);
    throw err;
  }
  try {
    const result = await addCard(
      board,
      {
        title,
        ...(values.epic === undefined ? {} : { epic: values.epic }),
        ...(stage === undefined ? {} : { stage }),
        fields,
        dependsOn,
      },
      { actor: commandActor("add", io.actor), ...(check.cardFields === null ? {} : { cardFields: check.cardFields }) },
    );
    if (result.kind === "refused") {
      return fail(result.refusal.reason, `nexus transit add: ${result.refusal.message}`, 1);
    }
    if (result.kind !== "created") throw new Error(`add wrote no new card (${result.kind})`);
    if (json) {
      writeJson(io.stdout, {
        card: cardJson(result.card),
        fields: result.fields,
        fieldsCheckedAgainst: check.cardFields === null ? null : check.file,
      });
      return 0;
    }
    line(io.stdout, `created   card ${result.card.number}  ${result.card.cardId}`);
    for (const text of noteLines(result.notes)) line(io.stdout, text);
    line(io.stdout, fieldCheckLine(check));
    return 0;
  } catch (err) {
    return fail("failed", `nexus transit: ${errorMessage(err)}`, 1);
  } finally {
    await board.close();
  }
}

/** `nexus transit edit <card>`: the card's title, epic and fields, in one board write. */
export async function runEditCommand(args: string[], io: TransitCliIo): Promise<number> {
  let values: { title?: string; epic?: string; field?: string[]; unset?: string[]; reason?: string; project?: string; preset?: string; help?: boolean };
  let ref: CardRef;
  let set: FieldAssignment[];
  let reason: string | undefined;
  try {
    const parsed = parseArgs({
      args,
      strict: true,
      allowPositionals: true,
      options: {
        title: { type: "string" },
        epic: { type: "string" },
        field: { type: "string", multiple: true },
        unset: { type: "string", multiple: true },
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
    if (parsed.positionals.length !== 1) {
      throw new UsageError(`nexus transit edit: takes exactly one <card>, got ${parsed.positionals.length === 0 ? "none" : parsed.positionals.length}`);
    }
    ref = parseCardRef("edit", parsed.positionals[0]);
    set = fieldAssignments("edit", values.field ?? []);
    reason = checkReason("edit", values.reason);
    const unset = values.unset ?? [];
    if (values.title === undefined && values.epic === undefined && set.length === 0 && unset.length === 0) {
      throw new UsageError("nexus transit edit: nothing to change; give --title, --epic, --field or --unset");
    }
    const both = set.find((f) => unset.includes(f.name));
    if (both !== undefined) throw new UsageError(`nexus transit edit: field "${both.name}" is given to both --field and --unset`);
  } catch (err) {
    return writeUsageError(io, err instanceof UsageError ? err.message : `nexus transit edit: ${errorMessage(err)}`);
  }

  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const refusal = workspaceProjectRefusal(projectDir);
  if (refusal !== null) {
    line(io.stderr, `nexus transit: ${refusal}`);
    return 1;
  }
  const check = await loadImportFieldCheck(io, projectDir, values.preset, "edit");
  if (check === null) return 1;
  const board = await openExistingBoard(io, projectDir, "edit", { reason });
  if (board === null) return 1;
  try {
    const result = await editCard(
      board,
      ref,
      {
        ...(values.title === undefined ? {} : { title: values.title }),
        ...(values.epic === undefined ? {} : { epic: values.epic }),
        set,
        unset: values.unset ?? [],
      },
      {
        actor: commandActor("edit", io.actor),
        cardsDir: cardsDir(projectDir),
        ...(check.cardFields === null ? {} : { cardFields: check.cardFields }),
      },
    );
    if (result.kind === "refused") {
      line(io.stderr, `nexus transit edit: ${result.refusal.message}`);
      return 1;
    }
    if (result.kind === "created") throw new Error("edit created a card");
    for (const text of changeLines(result)) line(io.stdout, text);
    line(io.stdout, fieldCheckLine(check));
    return 0;
  } catch (err) {
    line(io.stderr, `nexus transit: ${errorMessage(err)}`);
    return 1;
  } finally {
    await board.close();
  }
}

/** `nexus transit dep add|rm <card> --on <card>`: one dependency edge, in one board write. */
export async function runDepCommand(args: string[], io: TransitCliIo): Promise<number> {
  let values: { on?: string; reason?: string; project?: string; help?: boolean };
  let op: "add" | "rm";
  let ref: CardRef;
  let on: CardRef;
  let reason: string | undefined;
  try {
    const parsed = parseArgs({
      args,
      strict: true,
      allowPositionals: true,
      options: { on: { type: "string" }, reason: { type: "string" }, project: { type: "string" }, help: { type: "boolean", short: "h" } },
    });
    values = parsed.values;
    if (values.help) {
      io.stdout.write(TRANSIT_USAGE);
      return 0;
    }
    const [first, ...cards] = parsed.positionals;
    if (first !== "add" && first !== "rm") {
      throw new UsageError(
        first === undefined
          ? "nexus transit dep: name add or rm, then <card> --on <card>"
          : `nexus transit dep: "${first}" is not add or rm`,
      );
    }
    op = first;
    if (cards.length !== 1) {
      throw new UsageError(`nexus transit dep ${op}: takes exactly one <card>, got ${cards.length === 0 ? "none" : cards.length}`);
    }
    if (values.on === undefined) throw new UsageError(`nexus transit dep ${op}: --on <card> is required`);
    ref = parseCardRef(`dep ${op}`, cards[0]);
    on = parseCardRef(`dep ${op}`, values.on);
    reason = checkReason(`dep ${op}`, values.reason);
  } catch (err) {
    return writeUsageError(io, err instanceof UsageError ? err.message : `nexus transit dep: ${errorMessage(err)}`);
  }

  const command = op === "add" ? "dep add" : "dep rm";
  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const board = await openExistingBoard(io, projectDir, command, { reason });
  if (board === null) return 1;
  try {
    const result = await changeDependency(board, ref, { op, on }, { actor: commandActor(command, io.actor), cardsDir: cardsDir(projectDir) });
    if (result.kind === "refused") {
      line(io.stderr, `nexus transit ${command}: ${result.refusal.message}`);
      return 1;
    }
    if (result.kind === "created") throw new Error(`${command} created a card`);
    for (const text of changeLines(result)) line(io.stdout, text);
    return 0;
  } catch (err) {
    line(io.stderr, `nexus transit: ${errorMessage(err)}`);
    return 1;
  } finally {
    await board.close();
  }
}
