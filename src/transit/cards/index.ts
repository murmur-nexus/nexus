// The card layer's public surface: card files authored by people and agents,
// imported into the board and watched (ADR 0014). It reaches the board only
// through ../board/index.js.

export { cardsDir } from "./paths.js";
export type CardRef = { cardId: string } | { number: number } | { legacyId: string };
export {
  CARD_ID_PATTERN,
  LEGACY_ID_PATTERN,
  FIELD_NAME_PATTERN,
  FIELD_TYPES,
  MAX_CARD_FILE_BYTES,
  parseCardFile,
  formatCardFileProblem,
  canonicalUnknownKeys,
  type CardFileProblemReason,
  type CardFileProblem,
  type CardFileDocument,
  type CardFileParseResult,
} from "./cardFile.js";
export {
  AUTHORED_CARD_FILE_KEYS,
  PLACEMENT_CARD_FILE_KEYS,
  REFUSED_CARD_FILE_KEYS,
  LEGACY_STAGE_KEY,
  RESERVED_FIELD_NAMES,
  DEFAULT_NEW_CARD_STAGE,
  readCardModel,
  type AuthoredCard,
  type CardPlacement,
  type ProducedCard,
  type CardModel,
} from "./cardModel.js";
export { serializeCardFile } from "./serialize.js";
export { checkCardFields, type DeclaredCardField } from "./presetFields.js";
export {
  collectCardFiles,
  importCardFiles,
  applyCardDocuments,
  type AppliedCardDocument,
  type ApplyCardDocumentsOptions,
  type CardDocumentInput,
  type CardWriteSource,
  type CardFileInput,
  type CollectedCardFiles,
  type FileOutcome,
  type ImportReport,
  type ImportOptions,
} from "./importer.js";
export {
  addCard,
  editCard,
  changeDependency,
  type AuthoringCommand,
  type AuthoringOptions,
  type FieldAssignment,
  type NewCardInput,
  type CardEdit,
  type AuthoringRefusalReason,
  type AuthoringRefusal,
  type AuthoringResult,
} from "./authoring.js";
export { writeAtomically } from "./atomicWrite.js";
export {
  startCardWatcher,
  DEFAULT_WATCH_TIMINGS,
  type CardWatcherOptions,
  type WatchReport,
  type CardWatcher,
} from "./watcher.js";
