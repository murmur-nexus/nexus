// The Transit board service's public surface. Code outside src/transit/board/
// imports from here and nowhere else; nothing here hands out a binding object.

export { openBoard, BoardService, type OpenBoardOptions } from "./service.js";
export { boardPaths } from "./paths.js";
export { dumpBoard, type BoardDump, type CardDump } from "./boardDump.js";
export {
  MOVED_OUT_FILE,
  movedOutError,
  movedOutMessage,
  movedOutNote,
  parseMovedOut,
  placeText,
  readMovedOut,
  removeMovedOut,
  utcMinuteOf,
  writeMovedOut,
  type MovedMarker,
  type MovedOutMarker,
  type MovePlace,
  type UnreadableMarker,
} from "./movedOut.js";
export {
  CONTENT_LOCK_DEADLINE_MS,
  takeContentWriteLock,
  copyContentFile,
  readContentHead,
  type ContentHead,
  type ContentWriteLock,
} from "./contentLock.js";
export { CONTENT_SCHEMA } from "./migrations.js";
export { BOARD_GITIGNORE_TEXT, ensureBoardGitignore, type GitignoreOutcome } from "./gitignore.js";
export { isLeaseLive } from "./leaseStore.js";
export type { NewDelivery, QueuedDelivery, StreakNote, Subscriber, SubscriberState } from "./subscriptionStore.js";
export { leaseLeftCardRunning, expiryEffect, expiryStallReason, type ExpiryCard, type ExpiryLease } from "./expiry.js";
export {
  MachineCapsuleBudget,
  openMachineBudget,
  machineFilePath,
  readMachineRunning,
  MACHINE_FILE_ENV,
  type MachineUsage,
  type OpenMachineBudgetOptions,
} from "./capacity.js";
export { positionFor } from "./placement.js";
export { newId } from "./ids.js";
export { CARD_TABLES } from "./doltliteContentStore.js";
export {
  SHORT_HASH_LENGTH,
  MIN_COMMIT_PREFIX,
  COMMIT_REF_PATTERN,
  shortHash,
  matchCommitPrefix,
  type PrefixMatch,
} from "./commitRef.js";
export { countVisits, isEntry, visitCapReason, type VisitCounts } from "./visits.js";
export { awaitingSince, awaitingTimedOut, confirmationOf } from "./awaiting.js";
export { isBusyError, DEFAULT_BUSY_POLICY, type BusyPolicy } from "./busy.js";
export { BOARD_APPLICATION_IDS, type BoardFileKind } from "./boardFile.js";
export type { ContentReader, ContentTx, ContentStore, GcResult, WriteGuard } from "./contentStore.js";
export {
  ChangeJournal,
  commitAuthor,
  formatCommitMessage,
  DEFAULT_BOARD_HISTORY,
  type BoardCommit,
  type BoardHistory,
} from "./history.js";
export {
  EXECUTION_EVENT_KINDS,
  TRANSIT_EVENT_KINDS,
  STREAM_FRAME_KINDS,
  DOMAIN_EVENT_KIND,
  DOMAIN_EVENT_NAME,
  isStoredEventKind,
  assertNewEvent,
  type StoredEventKind,
} from "./events.js";
export {
  NEEDS_HUMAN_CLEAR_KINDS,
  applyNeedsHuman,
  foldNeedsHuman,
  type NeedsHumanEntry,
  type NeedsHumanItem,
} from "./needsHuman.js";
export {
  BoardError,
  BoardBusyError,
  BoardConstraintError,
  BoardNotFoundError,
  BoardFileError,
  BoardStaleFenceError,
  BoardMovedOutError,
  type BoardErrorKind,
  type ConstraintKind,
  type BoardFileReason,
  type StaleFenceReason,
} from "./errors.js";
export { SCRIPT_ID_PATTERN, type RunId } from "./leaseInput.js";
export type {
  BoardPaths,
  CardStatus,
  FieldType,
  ReportOutcome,
  TransitionOutcome,
  TransitionExit,
  StoredCard,
  Card,
  NewCard,
  CardField,
  Report,
  NewReport,
  Deliverable,
  DeliverableContent,
  NewDeliverable,
  StageNote,
  NewStageNote,
  Transition,
  NewTransition,
  BoardEvent,
  NewEvent,
  Lease,
  RunToken,
  ClaimRequest,
  ClaimResult,
  ClaimRefusal,
  RunProfile,
  NewRunProfile,
  ExpiredLease,
  ExpiryEffect,
  ResolveResult,
  AwaitingRule,
  SettledAwaiting,
  BoardInfo,
  SchemaFileReport,
  SchemaReport,
  BoardLogEntry,
  BoardLogItem,
  CommitLookup,
  CardSnapshot,
  ReadinessFinding,
  StageReadinessInput,
  StageReadinessRecord,
  PresetContentRecord,
} from "./types.js";
