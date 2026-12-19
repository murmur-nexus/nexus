import fs from "node:fs";
import path from "node:path";

import type { BoardService, ContentTx, StoredCard } from "../board/index.js";
import { CARD_ID_PATTERN, LEGACY_ID_PATTERN, MAX_CARD_FILE_BYTES, parseCardFile, type CardFileDocument, type CardFileProblem } from "./cardFile.js";
import { sha256Hex, errorMessage } from "../../util.js";
import { DEFAULT_NEW_CARD_STAGE } from "./cardModel.js";
import { checkCardFields, type DeclaredCardField } from "./presetFields.js";
import type { AuthoringCommand } from "./authoring.js";

// Card files into the board (ADR 0014). A batch is parsed, checked for
// duplicate ids, then resolved and applied in one board write, so a card may
// depend on a card that appears later in the same batch, and a failed write
// keeps nothing. Only authored state is ever written from a file; placement only
// when the card is created.

export interface CardFileInput {
  path: string;
  bytes: Uint8Array;
}

export interface CollectedCardFiles {
  inputs: CardFileInput[];
  problems: CardFileProblem[];
}

export type FileOutcome =
  | { kind: "created" | "updated"; path: string; cardId: string; number: number; changed: string[]; notes: string[] }
  | { kind: "unchanged"; path: string; cardId: string; number: number; notes: string[] }
  | { kind: "refused"; path: string; problem: CardFileProblem };

export interface ImportReport {
  /** One per input, in input order. */
  outcomes: FileOutcome[];
}

export interface ImportOptions {
  /** How a file's path is written into event payloads. Default: unchanged. */
  eventPath?: (path: string) => string;
  /**
   * The preset's card fields to check each file's [fields] against; a file
   * that fails is refused. Absent: nothing is checked. Empty: none is declared.
   */
  cardFields?: readonly DeclaredCardField[];
}

/** True for a name a card-file folder contributes: `*.toml`, not a dot-file. */
export function isCardFileName(name: string): boolean {
  return name.endsWith(".toml") && !name.startsWith(".");
}

/**
 * Reads one card file: the size cap is checked with `stat` before reading, and
 * an I/O error becomes `unreadable`.
 */
export async function readCardFile(filePath: string): Promise<{ input: CardFileInput } | { problem: CardFileProblem }> {
  try {
    const stat = await fs.promises.stat(filePath);
    if (stat.size > MAX_CARD_FILE_BYTES) {
      return {
        problem: {
          path: filePath,
          reason: "too-large",
          message: `the file is ${stat.size} bytes; a card file is at most ${MAX_CARD_FILE_BYTES} bytes (1 MiB)`,
        },
      };
    }
    return { input: { path: filePath, bytes: await fs.promises.readFile(filePath) } };
  } catch (err) {
    return { problem: { path: filePath, reason: "unreadable", message: `cannot read the file: ${errorMessage(err)}` } };
  }
}

/** The card files directly inside `dir`, by absolute path, sorted by name. Not recursive. */
async function listCardFiles(dir: string): Promise<string[]> {
  const names = (await fs.promises.readdir(dir)).filter(isCardFileName).sort();
  const out: string[] = [];
  for (const name of names) {
    const full = path.join(dir, name);
    try {
      if ((await fs.promises.stat(full)).isFile()) out.push(full);
    } catch {
      // Gone since the listing: not a card file now.
    }
  }
  return out;
}

/**
 * Reads the card files named by `paths`. A directory contributes its `*.toml`
 * regular files that are not dot-files, sorted by name. A file named explicitly
 * must end in `.toml`. Paths are made absolute.
 */
export async function collectCardFiles(paths: readonly string[]): Promise<CollectedCardFiles> {
  const inputs: CardFileInput[] = [];
  const problems: CardFileProblem[] = [];
  const take = async (filePath: string) => {
    const read = await readCardFile(filePath);
    if ("input" in read) inputs.push(read.input);
    else problems.push(read.problem);
  };
  for (const given of paths) {
    const abs = path.resolve(given);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(abs);
    } catch (err) {
      problems.push({ path: abs, reason: "unreadable", message: `cannot read the path: ${errorMessage(err)}` });
      continue;
    }
    if (stat.isDirectory()) {
      let files: string[];
      try {
        files = await listCardFiles(abs);
      } catch (err) {
        problems.push({ path: abs, reason: "unreadable", message: `cannot list the folder: ${errorMessage(err)}` });
        continue;
      }
      for (const file of files) await take(file);
    } else if (!abs.endsWith(".toml")) {
      problems.push({ path: abs, reason: "not-toml-file", message: "a card file's name ends in .toml" });
    } else {
      await take(abs);
    }
  }
  return { inputs, problems };
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

function parseInput(input: CardFileInput): { doc: CardFileDocument } | { problem: CardFileProblem } {
  let text: string;
  try {
    text = UTF8.decode(input.bytes);
  } catch {
    return { problem: { path: input.path, reason: "toml-syntax", message: "not UTF-8 text" } };
  }
  const parsed = parseCardFile(input.path, text, { sha256: sha256Hex(input.bytes) });
  return parsed.ok ? { doc: parsed.doc } : { problem: parsed.problem };
}

function stemId(filePath: string): string | null {
  const stem = path.basename(filePath, ".toml");
  return CARD_ID_PATTERN.test(stem) || LEGACY_ID_PATTERN.test(stem) ? stem : null;
}

function findById(tx: ContentTx, id: string): StoredCard | null {
  return CARD_ID_PATTERN.test(id) ? tx.getCard(id) : tx.findCardByLegacyId(id);
}

function sameFields(a: { type: string; value: string | null }, b: { type: string; value: string | null }): boolean {
  return a.type === b.type && a.value === b.value;
}

/**
 * Imports parsed card files into the board in one write. Re-importing an
 * unchanged file writes nothing. A rejection from the board write is rethrown
 * unchanged, and nothing from the batch is kept.
 */
export async function importCardFiles(
  board: BoardService,
  inputs: readonly CardFileInput[],
  opts: ImportOptions = {},
): Promise<ImportReport> {
  const eventPath = opts.eventPath ?? ((p: string) => p);
  const refusedBefore: (FileOutcome | null)[] = [];
  const docs: (CardFileDocument | null)[] = [];
  for (const input of inputs) {
    const parsed = parseInput(input);
    if ("doc" in parsed) {
      // A file refused for its fields keeps its document, so a duplicate id is still seen.
      const problem = opts.cardFields === undefined ? null : checkCardFields(parsed.doc, opts.cardFields);
      docs.push(parsed.doc);
      refusedBefore.push(problem === null ? null : { kind: "refused", path: input.path, problem });
    } else {
      docs.push(null);
      refusedBefore.push({ kind: "refused", path: input.path, problem: parsed.problem });
    }
  }

  // Two files declaring one id: all of them are refused.
  const byId = new Map<string, number[]>();
  docs.forEach((doc, i) => {
    if (doc) byId.set(doc.declaredId, [...(byId.get(doc.declaredId) ?? []), i]);
  });
  for (const [id, indexes] of byId) {
    if (indexes.length < 2) continue;
    for (const i of indexes) {
      const others = indexes.filter((j) => j !== i).map((j) => inputs[j].path);
      refusedBefore[i] = {
        kind: "refused",
        path: inputs[i].path,
        problem: {
          path: inputs[i].path,
          reason: "duplicate-id",
          key: "id",
          message: `declares id ${id}, which ${others.join(", ")} also declare${others.length === 1 ? "s" : ""}; one card, one file`,
        },
      };
    }
  }

  // Ids whose file in this batch was refused: a dependency on one of them that
  // is not already on the board cannot resolve.
  const refusedIds = new Set<string>();
  refusedBefore.forEach((outcome, i) => {
    if (!outcome) return;
    const id = docs[i]?.declaredId ?? stemId(inputs[i].path);
    if (id) refusedIds.add(id);
  });

  const pending = refusedBefore.map((outcome, i) => (outcome ? null : docs[i]));
  if (pending.every((doc) => doc === null)) return { outcomes: refusedBefore as FileOutcome[] };

  // Runs again from the start on a busy retry: everything it returns is built here.
  return board.write((tx) => {
    const applied = applyCardDocuments(
      tx,
      pending.map((doc) => (doc === null ? null : { doc, source: { kind: "card-file", eventPath: eventPath(doc.path) } })),
      { refusedIds },
    );
    const outcomes = refusedBefore.map((before, i): FileOutcome => {
      if (before !== null) return before;
      const outcome = applied[i]!;
      return outcome.kind === "refused" ? outcome : { ...outcome, path: inputs[i].path };
    });
    return { outcomes };
  });
}

/** Who wrote a card document into the board: a card file, or a `nexus transit` command acting for `actor`. */
export type CardWriteSource =
  | { kind: "card-file"; eventPath: string }
  | { kind: "command"; command: AuthoringCommand; actor: string };

export interface CardDocumentInput {
  doc: CardFileDocument;
  source: CardWriteSource;
}

/** What {@link applyCardDocuments} did with one document. A refusal's `problem.path` is the document's path. */
export type AppliedCardDocument =
  | { kind: "created" | "updated"; cardId: string; number: number; changed: string[]; notes: string[] }
  | { kind: "unchanged"; cardId: string; number: number; notes: string[] }
  | { kind: "refused"; path: string; problem: CardFileProblem };

export interface ApplyCardDocumentsOptions {
  /** Ids whose document was refused before this write, so a dependency on one says so. */
  refusedIds?: ReadonlySet<string>;
}

/**
 * The importer's write step, shared by card files and the authoring commands:
 * brings the board to each document inside one content transaction. A null
 * entry takes no part and gets null back. Every refusal happens before any card
 * is created or changed, so a batch whose documents are all refused writes
 * nothing. Runs again whole on a busy retry; it keeps no state between calls.
 */
export function applyCardDocuments(
  tx: ContentTx,
  entries: readonly (CardDocumentInput | null)[],
  opts: ApplyCardDocumentsOptions = {},
): (AppliedCardDocument | null)[] {
  const pending = entries.map((entry) => entry?.doc ?? null);
  const refusedIds = new Set(opts.refusedIds ?? []);
  const outcomes: (AppliedCardDocument | null)[] = entries.map(() => null);
  const refuse = (i: number, problem: Omit<CardFileProblem, "path">) => {
    const path = pending[i]!.path;
    outcomes[i] = { kind: "refused", path, problem: { path, ...problem } };
  };
  const live = () => pending.flatMap((doc, i) => (doc && outcomes[i] === null ? [i] : []));

  // 1. Each document's card on the board, archived ones included. A deleted
  // card's id is spent: no file brings it back.
  const existing = new Map<number, StoredCard | null>();
  for (const i of live()) {
    const id = pending[i]!.declaredId;
    const tombstone = CARD_ID_PATTERN.test(id) ? tx.deletedCard(id) : null;
    if (tombstone !== null) {
      refuse(i, {
        reason: "deleted-card",
        key: "id",
        message: `card ${id} (card ${tombstone.number}) was deleted from this board; a card file cannot bring it back: give the file a new id, or remove it`,
      });
      refusedIds.add(id);
      continue;
    }
    existing.set(i, findById(tx, id));
  }

  // A crd_ file and a UUID file naming one card are duplicates too.
  const byCard = new Map<string, number[]>();
  for (const i of live()) {
    const card = existing.get(i);
    if (card) byCard.set(card.cardId, [...(byCard.get(card.cardId) ?? []), i]);
  }
  for (const [cardId, indexes] of byCard) {
    if (indexes.length < 2) continue;
    for (const i of indexes) {
      const others = indexes.filter((j) => j !== i).map((j) => pending[j]!.path);
      refuse(i, {
        reason: "duplicate-id",
        key: "id",
        message: `names card ${cardId}, as ${others.join(", ")} also do${others.length === 1 ? "es" : ""}; one card, one file`,
      });
      refusedIds.add(pending[i]!.declaredId);
    }
  }

  // 2. Every depends_on entry: declared in this batch, or on the board.
  const batchIds = new Map<string, number>();
  for (const i of live()) batchIds.set(pending[i]!.declaredId, i);
  const onBoard = new Map<string, StoredCard | null>();
  const boardCard = (id: string) => {
    if (!onBoard.has(id)) onBoard.set(id, findById(tx, id));
    return onBoard.get(id)!;
  };
  for (const i of live()) {
    const doc = pending[i]!;
    const own = existing.get(i);
    for (const dep of doc.dependsOn) {
      if (batchIds.has(dep)) continue;
      const card = boardCard(dep);
      if (card && own && card.cardId === own.cardId) {
        refuse(i, { reason: "bad-value", key: "depends_on", message: `"depends_on" names ${dep}, which is this card` });
        break;
      }
      if (card) continue;
      refuse(i, {
        reason: "unresolved-dependency",
        key: "depends_on",
        missingId: dep,
        message: refusedIds.has(dep)
          ? `depends on ${dep}, whose file was refused`
          : `depends on ${dep}, which is neither in this batch nor on the board`,
      });
      break;
    }
  }
  // Then everything that depends on a refused document, until nothing changes.
  const propagate = () => {
    for (let changed = true; changed; ) {
      changed = false;
      for (const i of live()) {
        for (const dep of pending[i]!.dependsOn) {
          const j = batchIds.get(dep);
          if (j === undefined || outcomes[j] === null || boardCard(dep)) continue;
          refuse(i, {
            reason: "unresolved-dependency",
            key: "depends_on",
            missingId: dep,
            message: `depends on ${dep}, whose file was refused`,
          });
          changed = true;
          break;
        }
      }
    }
  };
  propagate();

  // No document may add an edge that closes a cycle. The graph judged is the
  // one the batch proposes: each live document's card with the edges it wants,
  // every other card with its edges on the board. Edges already on the board
  // are never judged, so a cycle already there blocks nothing that leaves it be.
  for (let refused = true; refused; ) {
    refused = false;
    const docOf = new Map<string, number>();
    for (const i of live()) docOf.set(nodeOf(i), i);
    for (const i of live()) {
      const node = nodeOf(i);
      const have = new Set(existing.get(i) ? tx.listDependencies(node) : []);
      const cycle = wantedEdges(i)
        .filter((target) => !have.has(target))
        .map((target) => pathBetween(target, node, docOf))
        .find((found) => found !== null);
      if (cycle === undefined) continue;
      refuse(i, {
        reason: "dependency-cycle",
        key: "depends_on",
        message: `"depends_on" would close a cycle: ${[node, ...cycle].map(nodeLabel).join(" → ")}; a card cannot wait on itself`,
      });
      refusedIds.add(pending[i]!.declaredId);
      propagate();
      refused = true;
      break;
    }
  }

  /** A live document's node in the proposed graph: its card's id, or its declared id while it is new. */
  function nodeOf(i: number): string {
    return existing.get(i)?.cardId ?? pending[i]!.declaredId;
  }
  /** A depends_on entry's node: the live document declaring it, else the card on the board. */
  function depNode(dep: string): string {
    const j = batchIds.get(dep);
    return j !== undefined && outcomes[j] === null ? nodeOf(j) : boardCard(dep).cardId;
  }
  function wantedEdges(i: number): string[] {
    return [...new Set(pending[i]!.dependsOn.map(depNode))].sort();
  }
  /** The shortest path of edges from `from` to `to`, `from` first and `to` last, or null. */
  function pathBetween(from: string, to: string, docOf: ReadonlyMap<string, number>): string[] | null {
    const parent = new Map<string, string | null>([[from, null]]);
    const queue = [from];
    while (queue.length > 0) {
      const node = queue.shift()!;
      if (node === to) {
        const path: string[] = [];
        for (let at: string | null = node; at !== null; at = parent.get(at)!) path.unshift(at);
        return path;
      }
      const j = docOf.get(node);
      const next = j !== undefined ? wantedEdges(j) : tx.listDependencies(node);
      for (const n of next) {
        if (parent.has(n)) continue;
        parent.set(n, node);
        queue.push(n);
      }
    }
    return null;
  }
  function nodeLabel(node: string): string {
    const card = CARD_ID_PATTERN.test(node) || LEGACY_ID_PATTERN.test(node) ? boardCard(node) : null;
    return card ? `card ${card.number}` : node;
  }

  // 3. Create every new card, without its edges.
  const cardIdOf = new Map<number, string>();
  const created = new Set<number>();
  for (const i of live()) {
    const doc = pending[i]!;
    const card = existing.get(i);
    if (card) {
      cardIdOf.set(i, card.cardId);
      continue;
    }
    const made = tx.createCard({
      ...(doc.idKind === "card" ? { cardId: doc.declaredId } : { legacyId: doc.declaredId }),
      title: doc.title,
      epic: doc.epic,
      stage: doc.stage ?? DEFAULT_NEW_CARD_STAGE,
      ...(doc.position === null ? {} : { position: doc.position }),
    });
    cardIdOf.set(i, made.cardId);
    created.add(i);
  }
  const resolve = (dep: string): string => {
    const j = batchIds.get(dep);
    return j !== undefined && cardIdOf.has(j) ? cardIdOf.get(j)! : boardCard(dep).cardId;
  };

  // 4. Bring each card's authored state to its document's, and nothing else.
  for (const i of live()) {
    const doc = pending[i]!;
    const source = entries[i]!.source;
    const cardId = cardIdOf.get(i)!;
    const before = tx.getCard(cardId)!;
    const changed: string[] = [];

    const patch: { title?: string; epic?: string | null } = {};
    if (before.title !== doc.title) {
      patch.title = doc.title;
      changed.push("title");
    }
    if (before.epic !== doc.epic) {
      patch.epic = doc.epic;
      changed.push("epic");
    }
    if (changed.length > 0) tx.updateCard(cardId, patch);

    const currentFields = new Map(tx.getFields(cardId).map((f) => [f.name, f]));
    for (const field of doc.fields) {
      const current = currentFields.get(field.name);
      if (!current || !sameFields(current, field)) {
        tx.setField(cardId, field);
        changed.push(`fields.${field.name}`);
      }
      currentFields.delete(field.name);
    }
    for (const name of currentFields.keys()) {
      tx.deleteField(cardId, name);
      changed.push(`fields.${name}`);
    }

    const wanted = new Set(doc.dependsOn.map(resolve));
    const have = new Set(tx.listDependencies(cardId));
    let depsChanged = false;
    for (const dep of wanted) {
      if (!have.has(dep)) {
        tx.addDependency(cardId, dep);
        depsChanged = true;
      }
    }
    for (const dep of have) {
      if (!wanted.has(dep)) {
        tx.removeDependency(cardId, dep);
        depsChanged = true;
      }
    }
    if (depsChanged) changed.push("depends_on");

    if (tx.getUnknownKeys(cardId) !== doc.unknownKeysToml) {
      tx.setUnknownKeys(cardId, doc.unknownKeysToml);
      changed.push("unknown_keys");
    }
    changed.sort();

    // 5. The outcome, and 6. its event.
    const payload =
      source.kind === "card-file"
        ? { source: "card-file", path: source.eventPath, sha256: doc.sha256, declaredId: doc.declaredId }
        : { source: "command", command: source.command, actor: source.actor };
    if (created.has(i)) {
      tx.appendEvent({ cardId, kind: "card-created", payload });
      outcomes[i] = { kind: "created", cardId, number: before.number, changed: [], notes: [] };
      continue;
    }
    const notes: string[] = [];
    if (doc.stage !== null && doc.stage !== before.stage) {
      notes.push(`stage not applied: card ${before.number} is in "${before.stage}"; a file places only a new card`);
    }
    if (doc.position !== null && doc.position !== before.position) {
      notes.push(`position not applied: card ${before.number} is at position ${before.position}; a file places only a new card`);
    }
    if (before.archivedAt !== null) {
      notes.push(
        source.kind === "card-file"
          ? `card ${before.number} is archived; its file does not restore it`
          : `card ${before.number} is archived; this change does not restore it`,
      );
    }
    if (changed.length === 0) {
      outcomes[i] = { kind: "unchanged", cardId, number: before.number, notes };
      continue;
    }
    tx.appendEvent({ cardId, kind: "card-updated", payload: { ...payload, changed } });
    outcomes[i] = { kind: "updated", cardId, number: before.number, changed, notes };
  }

  return outcomes;
}
