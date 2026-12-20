// Readiness: whether each capsule a preset binds can start on this host, decided by
// `mur doctor --json` there. Code outside src/transit/readiness/ imports from here,
// except the run folder, which the gate here loads: its engine imports ./types.js, and its
// preflight probes ./capsules.js, ./doctorJson.js and ./logins.js, none of which load it
// back. The needs list (../needs.ts) imports ./unready.js, so reading it never loads the
// gate. The commands (doctorCommand.ts, whyCommand.ts) are loaded on demand by the CLI.

export {
  DOCTOR_JSON_KEY,
  DOCTOR_JSON_SCHEMA,
  parseDoctorJson,
  runDoctorJson,
  type DoctorCgroupHost,
  type DoctorFinding,
  type DoctorProgram,
  type DoctorReport,
  type DoctorRun,
} from "./doctorJson.js";
export {
  boundCapsules,
  inDoctorFolder,
  manifestSubject,
  probeRosterYaml,
  shownPath,
  type BoundCapsule,
  type CapsuleAddress,
  type DoctorSubject,
} from "./capsules.js";
export {
  checkReadiness,
  READINESS_CONCURRENCY,
  READINESS_DOCTOR_TIMEOUT_MS,
  type AddressReadiness,
  type CapsuleReadiness,
  type ReadinessCheckOptions,
  type ReadinessReport,
  type ReadinessVerdict,
} from "./check.js";
export {
  harnessGuidance,
  harnessState,
  LOGIN_BLOCK,
  loginFindings,
  NEXUS_LOGIN_MISSING,
  NEXUS_LOGIN_UNCHECKED,
  type HarnessProblem,
  type HarnessState,
} from "./logins.js";
export { presetContentDigest, type PresetContentDigest, type PresetContentFile } from "./contentHash.js";
export { readinessChanges, readinessInput, readinessSignature } from "./record.js";
export { addressBlock, doctorTally, formatDoctorText, holdOf, holdReason, stageLine } from "./format.js";
export { createReadinessGate, READINESS_RECHECK_MS, type ReadinessGate, type ReadinessGateOptions } from "./gate.js";
export type { ReadinessHold, StageReadinessView } from "./types.js";
