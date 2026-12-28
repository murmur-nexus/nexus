// Transit admission (spec §7C): eight ordered rules and one reason per held
// card. Pure; code outside src/transit/admission/ imports from here.

export {
  ADMISSION_RULES,
  type AdmissionRule,
  type AdmissionPoint,
  type AdmissionRequest,
  type AdmissionFacts,
  type AdmissionWait,
  type AdmissionDecision,
  type WaitCard,
  type WorkspaceCount,
  type CapacityCeiling,
  type CardHolding,
  type GoneDeliverable,
} from "./types.js";
export {
  admit,
  checkRule,
  dependentsOf,
  queuedOverlaps,
  isTerminalStage,
  isFinished,
  providerKey,
  moveInFacts,
  holdingOf,
  skipRuleHolds,
  withHolding,
  inTouchSpan,
  holdsTouchLock,
  touchLockHolders,
  touchLockStart,
  skipsStage,
} from "./rules.js";
export { formatWait } from "./format.js";
