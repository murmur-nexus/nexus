import type { BoardService, CardField, CardStatus, Deliverable, Report, StageNote } from "../board/index.js";

// What a card is, split by who may set each part (ADR 0014, spec §7A.3). A card
// file sets the authored part, places a card once when the import creates it,
// and never touches the produced part. This module and REFUSED_CARD_FILE_KEYS
// are the one statement of that split; the importer, the exporter, the format
// doc and the tests all go by them.

/** Top-level card-file keys a file sets, and an import brings the card to. */
export const AUTHORED_CARD_FILE_KEYS: readonly string[] = ["title", "epic", "depends_on", "fields"];

/** Top-level card-file keys that place a card when the import creates it, and are never applied after. */
export const PLACEMENT_CARD_FILE_KEYS: readonly string[] = ["stage", "position"];

/** The stage a card file's card is created in when the file names none, and the stage `add` uses when there is no preset. */
export const DEFAULT_NEW_CARD_STAGE = "Backlog";

const BOARD_STATE = "board state, written by the board and never by a file";
const PRODUCED = "produced by stages through their task report, never by a file";
const OLD_RUN_STATE = "the old Transit app's run state, which a Transit card file does not carry";

/**
 * Top-level keys a card file may not set, each with the reason shown when a
 * file does. A file with any of them is refused whole.
 */
export const REFUSED_CARD_FILE_KEYS: ReadonlyMap<string, string> = new Map([
  ["card_id", BOARD_STATE],
  ["board_id", BOARD_STATE],
  ["number", BOARD_STATE],
  ["status", BOARD_STATE],
  ["running", BOARD_STATE],
  ["created_at", BOARD_STATE],
  ["updated_at", BOARD_STATE],
  ["archived_at", BOARD_STATE],
  ["legacy_id", BOARD_STATE],
  ["deliverables", PRODUCED],
  ["reports", PRODUCED],
  ["stage_notes", PRODUCED],
  ["transitions", PRODUCED],
  ["events", PRODUCED],
  ["leases", PRODUCED],
  ["produced_by", PRODUCED],
  ["phase_statuses", OLD_RUN_STATE],
  ["stall_reason", OLD_RUN_STATE],
  ["branch_name", OLD_RUN_STATE],
  ["worktree_path", OLD_RUN_STATE],
  ["pr_url", OLD_RUN_STATE],
  ["merge_seq", OLD_RUN_STATE],
  ["agent_sessions", OLD_RUN_STATE],
]);

/** The old Transit app's stage key, refused with a pointer to `stage`. */
export const LEGACY_STAGE_KEY = "phase";

/** Names a `[fields]` entry may not take: the universal card fields (preset spec, "Card Fields and Deliverables"). */
export const RESERVED_FIELD_NAMES: ReadonlySet<string> = new Set([
  "card_id",
  "number",
  "title",
  "status",
  "stage",
  "position",
  "epic",
  "created_at",
  "depends_on",
]);

export interface AuthoredCard {
  cardId: string;
  title: string;
  epic: string | null;
  /** `crd_` ids, sorted. */
  dependsOn: string[];
  /** Sorted by name. */
  fields: CardField[];
  unknownKeysToml: string | null;
}

export interface CardPlacement {
  stage: string;
  position: number;
}

/** The board's; a file never sets any of it. */
export interface ProducedCard {
  number: number;
  status: CardStatus;
  running: boolean;
  legacyId: string | null;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  /** By reference (uri), each with the stage that produced it. */
  deliverables: Deliverable[];
  reports: Report[];
  stageNotes: StageNote[];
}

export interface CardModel {
  authored: AuthoredCard;
  placement: CardPlacement;
  produced: ProducedCard;
}

/** Reads one card through the board service. BoardNotFoundError if it is absent. */
export async function readCardModel(board: BoardService, cardId: string): Promise<CardModel> {
  const card = await board.getCard(cardId);
  const [fields, unknownKeysToml, deliverables, reports, stageNotes] = await Promise.all([
    board.getFields(cardId),
    board.getUnknownKeys(cardId),
    board.listDeliverables(cardId, { includeSuperseded: true }),
    board.listReports(cardId),
    board.listStageNotes(cardId),
  ]);
  return {
    authored: {
      cardId: card.cardId,
      title: card.title,
      epic: card.epic,
      dependsOn: [...card.dependsOn].sort(),
      fields,
      unknownKeysToml,
    },
    placement: { stage: card.stage, position: card.position },
    produced: {
      number: card.number,
      status: card.status,
      running: card.running,
      legacyId: card.legacyId,
      archivedAt: card.archivedAt,
      createdAt: card.createdAt,
      updatedAt: card.updatedAt,
      deliverables,
      reports,
      stageNotes,
    },
  };
}
