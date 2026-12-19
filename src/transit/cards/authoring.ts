import fs from "node:fs";
import path from "node:path";

import { parse, stringify } from "smol-toml";

import { newId, type BoardService, type Card, type CardField, type ContentTx, type FieldType, type StoredCard } from "../board/index.js";
import {
  TOML_PARSE_OPTIONS,
  TOML_STRINGIFY_OPTIONS,
  isTomlTable,
  parseCardFile,
  type CardFileDocument,
  type CardFileProblem,
  type CardFileProblemReason,
} from "./cardFile.js";
import type { CardModel } from "./cardModel.js";
import type { CardRef } from "./index.js";
import { applyCardDocuments, type AppliedCardDocument } from "./importer.js";
import { checkCardFields, type DeclaredCardField } from "./presetFields.js";
import { serializeCardFile } from "./serialize.js";

// Cards created and changed by a command rather than a card file. Each command
// builds the card document a file would hold and runs it through the importer's
// own checks and write step (applyCardDocuments), so what a file may not set a
// command may not set either, and the refusal reads the same. It never writes,
// renames or removes a card file (ADR 0014).

export type AuthoringCommand = "add" | "edit" | "dep add" | "dep rm";

export interface AuthoringOptions {
  /** Written into the event payload. */
  actor: string;
  /** Absent: fields are not checked (no preset). */
  cardFields?: readonly DeclaredCardField[];
  /** The project's card folder, for the has-card-file guard. */
  cardsDir?: string;
}

/** The raw text of `--field name=value`. */
export interface FieldAssignment {
  name: string;
  value: string;
}

export interface NewCardInput {
  title: string;
  epic?: string;
  stage?: string;
  fields?: readonly FieldAssignment[];
  dependsOn?: readonly CardRef[];
}

export interface CardEdit {
  title?: string;
  epic?: string;
  set?: readonly FieldAssignment[];
  unset?: readonly string[];
}

export type AuthoringRefusalReason = CardFileProblemReason | "no-card" | "has-card-file";

export interface AuthoringRefusal {
  reason: AuthoringRefusalReason;
  message: string;
  key?: string;
}

export type AuthoringResult =
  | { kind: "created"; card: Card; fields: CardField[]; notes: string[] }
  | { kind: "updated"; card: Card; changed: string[]; notes: string[] }
  | { kind: "unchanged"; card: Card; notes: string[] }
  | { kind: "refused"; refusal: AuthoringRefusal };

type Table = Record<string, unknown>;

/** What one write did, before the card is re-read. */
type Written =
  | { kind: "refused"; refusal: AuthoringRefusal }
  | { kind: "created" | "updated" | "unchanged"; cardId: string; changed: string[]; notes: string[] };

const INTEGER_TEXT = /^[+-]?\d+$/;
const DECIMAL_TEXT = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

function fromProblem(problem: CardFileProblem): AuthoringRefusal {
  return { reason: problem.reason, message: problem.message, ...(problem.key === undefined ? {} : { key: problem.key }) };
}

/**
 * A field's TOML value for a type: for `number`, an integer when the text reads
 * as one, else a float when it reads as a finite decimal, else the text, which
 * the parser refuses; for every other type, the text.
 */
function typedValue(type: FieldType, text: string): unknown {
  if (type !== "number") return text;
  if (INTEGER_TEXT.test(text)) return BigInt(text);
  if (DECIMAL_TEXT.test(text) && Number.isFinite(Number(text))) return Number(text);
  return text;
}

/**
 * `--field name=value` as a `[fields]` entry: typed as the preset declares the
 * field, else as the card's stored field, else a plain string (a text field).
 */
function fieldEntry(assignment: FieldAssignment, declared: readonly DeclaredCardField[] | undefined, stored: readonly CardField[]): unknown {
  const type = declared?.find((d) => d.name === assignment.name)?.type ?? stored.find((f) => f.name === assignment.name)?.type;
  return type === undefined ? assignment.value : { type, value: typedValue(type, assignment.value) };
}

/** The parsed card document of `table`, as the importer reads a file named `<id>.toml`. */
function documentOf(id: string, table: Table): { doc: CardFileDocument } | { refusal: AuthoringRefusal } {
  const parsed = parseCardFile(`${id}.toml`, stringify(table, TOML_STRINGIFY_OPTIONS));
  return parsed.ok ? { doc: parsed.doc } : { refusal: fromProblem(parsed.problem) };
}

/** Applies one command-made document; the outcome as {@link Written}. */
function applyOne(tx: ContentTx, doc: CardFileDocument, command: AuthoringCommand, opts: AuthoringOptions): Written {
  const [outcome] = applyCardDocuments(tx, [{ doc, source: { kind: "command", command, actor: opts.actor } }]) as [AppliedCardDocument];
  if (outcome.kind === "refused") return { kind: "refused", refusal: fromProblem(outcome.problem) };
  return { kind: outcome.kind, cardId: outcome.cardId, changed: outcome.kind === "unchanged" ? [] : outcome.changed, notes: outcome.notes };
}

/** The card's current authored document, with its placement, as a TOML table that round-trips through the parser. */
function currentTable(tx: ContentTx, card: StoredCard): { table: Table; fields: CardField[] } {
  const fields = tx.getFields(card.cardId);
  const model = {
    authored: {
      cardId: card.cardId,
      title: card.title,
      epic: card.epic,
      dependsOn: tx.listDependencies(card.cardId),
      fields,
      unknownKeysToml: tx.getUnknownKeys(card.cardId),
    },
    placement: { stage: card.stage, position: card.position },
    produced: { number: card.number },
  } as CardModel;
  return { table: parse(serializeCardFile(model), TOML_PARSE_OPTIONS), fields };
}

function refused(reason: AuthoringRefusalReason, message: string): { kind: "refused"; refusal: AuthoringRefusal } {
  return { kind: "refused", refusal: { reason, message } };
}

function refText(ref: CardRef): string {
  if ("cardId" in ref) return ref.cardId;
  if ("number" in ref) return String(ref.number);
  return ref.legacyId;
}

/** The card `ref` names, or the no-card refusal: `card <n> was deleted from this board` for a tombstone. */
async function findOrRefuse(board: BoardService, ref: CardRef): Promise<{ card: Card } | { kind: "refused"; refusal: AuthoringRefusal }> {
  const card = await board.findCard(ref);
  if (card !== null) return { card };
  const tombstone =
    "number" in ref ? await board.findDeletedCardByNumber(ref.number) : "cardId" in ref ? await board.deletedCard(ref.cardId) : null;
  return tombstone !== null
    ? refused("no-card", `card ${tombstone.number} was deleted from this board`)
    : refused("no-card", `no card ${refText(ref)} on the board`);
}

/** The project a card folder belongs to (`<project>/.nexus/transit/cards`), or null when the folder is laid out otherwise. */
function projectOf(cardsDir: string): string | null {
  const abs = path.resolve(cardsDir);
  const tail = path.join(".nexus", "transit", "cards");
  return abs.endsWith(path.sep + tail) ? abs.slice(0, -(tail.length + 1)) : null;
}

/**
 * The refusal when the card has a file in the project's card folder: the next
 * import of that file would undo a change made here.
 */
function cardFileGuard(card: Card, opts: AuthoringOptions): { kind: "refused"; refusal: AuthoringRefusal } | null {
  if (opts.cardsDir === undefined) return null;
  const names = [card.cardId, ...(card.legacyId === null ? [] : [card.legacyId])].map((id) => `${id}.toml`);
  for (const name of names) {
    const file = path.resolve(opts.cardsDir, name);
    if (!fs.existsSync(file)) continue;
    const project = projectOf(opts.cardsDir);
    const rel = project === null ? null : path.relative(project, file);
    const shown = rel !== null && rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : file;
    return refused(
      "has-card-file",
      `card ${card.number} has a card file, ${shown}, and its next import would undo this change; change the file instead`,
    );
  }
  return null;
}

/** Re-reads the card after the write, so `running` is current; adds the in-flight note to an update of a running card. */
async function finish(board: BoardService, written: Written, fields: boolean): Promise<AuthoringResult> {
  if (written.kind === "refused") return written;
  const card = (await board.findCard({ cardId: written.cardId }))!;
  const notes = [...written.notes];
  switch (written.kind) {
    case "created":
      return { kind: "created", card, fields: fields ? await board.getFields(card.cardId) : [], notes };
    case "updated":
      if (await board.isRunning(card.cardId)) {
        notes.push(
          `card ${card.number} is running; the run in flight keeps what it was briefed with, and the card's next stage reads the new values`,
        );
      }
      return { kind: "updated", card, changed: written.changed, notes };
    case "unchanged":
      return { kind: "unchanged", card, notes };
  }
}

/** Resolves a `depends_on` ref inside the write: a number or legacy id to its card's id; a crd_ id as given. */
function dependencyId(tx: ContentTx, ref: CardRef): { id: string } | { kind: "refused"; refusal: AuthoringRefusal } {
  if ("cardId" in ref) return { id: ref.cardId };
  const card = "number" in ref ? tx.findCardByNumber(ref.number) : tx.findCardByLegacyId(ref.legacyId);
  return card !== null
    ? { id: card.cardId }
    : refused("unresolved-dependency", `depends on ${"number" in ref ? `card ${ref.number}` : ref.legacyId}, which is not on the board`);
}

/**
 * Creates a card with a new crd_ id, as a card file holding `input` would.
 * At most one board write; a refusal writes nothing.
 */
export async function addCard(board: BoardService, input: NewCardInput, opts: AuthoringOptions): Promise<AuthoringResult> {
  const written = await board.write((tx): Written => {
    const id = newId("crd", tx.now());
    const table: Table = { id, title: input.title };
    if (input.epic !== undefined) table.epic = input.epic;
    if (input.stage !== undefined) table.stage = input.stage;
    if (input.dependsOn !== undefined && input.dependsOn.length > 0) {
      const deps: string[] = [];
      for (const ref of input.dependsOn) {
        const resolved = dependencyId(tx, ref);
        if ("kind" in resolved) return resolved;
        deps.push(resolved.id);
      }
      table.depends_on = deps;
    }
    if (input.fields !== undefined && input.fields.length > 0) {
      const fields: Table = {};
      for (const assignment of input.fields) fields[assignment.name] = fieldEntry(assignment, opts.cardFields, []);
      table.fields = fields;
    }
    const parsed = documentOf(id, table);
    if ("refusal" in parsed) return { kind: "refused", refusal: parsed.refusal };
    const problem = opts.cardFields === undefined ? null : checkCardFields(parsed.doc, opts.cardFields);
    if (problem !== null) return { kind: "refused", refusal: fromProblem(problem) };
    return applyOne(tx, parsed.doc, "add", opts);
  });
  return finish(board, written, true);
}

/**
 * Changes a card's title, epic and fields. Only the fields this edit sets are
 * checked against `cardFields`, so a field the preset dropped later never
 * blocks an edit of something else. At most one board write; a refusal writes
 * nothing, and so does an edit that changes nothing.
 */
export async function editCard(board: BoardService, ref: CardRef, edit: CardEdit, opts: AuthoringOptions): Promise<AuthoringResult> {
  const found = await findOrRefuse(board, ref);
  if (!("card" in found)) return found;
  const guard = cardFileGuard(found.card, opts);
  if (guard !== null) return guard;
  const cardId = found.card.cardId;

  const written = await board.write((tx): Written => {
    const card = tx.getCard(cardId);
    if (card === null) return refused("no-card", `no card ${refText(ref)} on the board`);
    const { table, fields: stored } = currentTable(tx, card);
    if (edit.title !== undefined) table.title = edit.title;
    if (edit.epic !== undefined) table.epic = edit.epic;
    const fields: Table = isTomlTable(table.fields) ? table.fields : {};
    for (const assignment of edit.set ?? []) fields[assignment.name] = fieldEntry(assignment, opts.cardFields, stored);
    const notes: string[] = [];
    for (const name of edit.unset ?? []) {
      if (Object.hasOwn(fields, name)) delete fields[name];
      else notes.push(`card ${card.number} has no field "${name}"`);
    }
    if (Object.keys(fields).length > 0) table.fields = fields;
    else delete table.fields;

    const parsed = documentOf(cardId, table);
    if ("refusal" in parsed) return { kind: "refused", refusal: parsed.refusal };
    if (opts.cardFields !== undefined) {
      const setNames = new Set((edit.set ?? []).map((a) => a.name));
      const problem = checkCardFields({ ...parsed.doc, fields: parsed.doc.fields.filter((f) => setNames.has(f.name)) }, opts.cardFields);
      if (problem !== null) return { kind: "refused", refusal: fromProblem(problem) };
    }
    const applied = applyOne(tx, parsed.doc, "edit", opts);
    return applied.kind === "refused" ? applied : { ...applied, notes: [...applied.notes, ...notes] };
  });
  return finish(board, written, false);
}

/**
 * Adds or removes the edge `ref` depends on `on`. An edge that would close a
 * cycle is refused. At most one board write; adding an edge already there, or
 * removing one that is not, writes nothing.
 */
export async function changeDependency(
  board: BoardService,
  ref: CardRef,
  change: { op: "add" | "rm"; on: CardRef },
  opts: AuthoringOptions,
): Promise<AuthoringResult> {
  const found = await findOrRefuse(board, ref);
  if (!("card" in found)) return found;
  const target = await findOrRefuse(board, change.on);
  if (!("card" in target)) return target;
  const guard = cardFileGuard(found.card, opts);
  if (guard !== null) return guard;
  const cardId = found.card.cardId;
  const onId = target.card.cardId;
  const command: AuthoringCommand = change.op === "add" ? "dep add" : "dep rm";

  const written = await board.write((tx): Written => {
    const card = tx.getCard(cardId);
    const on = tx.getCard(onId);
    if (card === null) return refused("no-card", `no card ${refText(ref)} on the board`);
    if (on === null) return refused("no-card", `no card ${refText(change.on)} on the board`);
    const { table } = currentTable(tx, card);
    const deps = Array.isArray(table.depends_on) ? (table.depends_on as string[]) : [];
    const has = deps.includes(onId);
    const notes: string[] = [];
    if (change.op === "add") {
      if (has) notes.push(`card ${card.number} already depends on card ${on.number}`);
      else deps.push(onId);
    } else if (has) {
      deps.splice(deps.indexOf(onId), 1);
    } else {
      notes.push(`card ${card.number} does not depend on card ${on.number}`);
    }
    if (deps.length > 0) table.depends_on = deps;
    else delete table.depends_on;

    const parsed = documentOf(cardId, table);
    if ("refusal" in parsed) return { kind: "refused", refusal: parsed.refusal };
    const applied = applyOne(tx, parsed.doc, command, opts);
    return applied.kind === "refused" ? applied : { ...applied, notes: [...applied.notes, ...notes] };
  });
  return finish(board, written, false);
}
