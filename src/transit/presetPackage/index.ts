// The preset package's public surface: `nexus transit preset install` (command.ts),
// `nexus transit preset verify` (verifyCommand.ts), `nexus transit preset needs`
// (needsCommand.ts), `nexus transit preset pack` (packCommand.ts) and the pieces they are made of. Code outside src/transit/presetPackage/
// imports from here.
// Nothing here opens a board; only the install runs mur (the version a package needs, the artifact pins and readiness),
// and `preset needs --repo` runs git.

export {
  installedCredentials,
  installPresetPackage,
  pinCapsuleArtifacts,
  runPresetCommand,
  spawnInstallCommand,
  type PresetInstallArtifact,
  type PresetInstallCredential,
  type PresetInstallInput,
  type PresetInstallIo,
  type PresetInstallMachine,
  type PresetInstallMode,
  type PresetInstallOutcome,
  type PresetInstallRunResult,
} from "./command.js";
export {
  PACKAGE_FILE,
  DEFAULT_PRESET_FILE,
  PACKAGE_FORMAT,
  PARAMETER_TYPES,
  AUTO_RULES,
  type AutoRule,
  PACKAGE_VERSION,
  REQUIRED_VERSION,
  PACKAGE_NAME,
  PARAMETER_NAME,
  CREDENTIAL_VARIABLE,
  PackageError,
  readPackage,
  parsePackageText,
  type ParameterType,
  type DefaultFrom,
  type PackageParameter,
  type PackageCredential,
  type PackageRequires,
  type PresetPackage,
  type ConditionalFiles,
} from "./manifest.js";
export { parseFoundVersion, readMurVersion, requirementProblems, type FoundVersion } from "./requires.js";
export {
  conditionalFileProblems,
  covers,
  describeWhen,
  entryState,
  formatNotPlaced,
  selectedCredentials,
  leftOutReferenceProblems,
  selectPackageFiles,
  type FileSelection,
  type LeftOutFile,
  type NamedReference,
  type NotPlaced,
} from "./conditional.js";
export {
  recordOfFolder,
  recordOfRepo,
  recordRefusal,
  REPO_RECORD_TIMEOUT_MS,
  type PresetNeedsIo,
  type ProjectRecord,
} from "./projectRecord.js";
export { parseAssignments, readPackageSource, STORE_REFERENCE, storeRoots, type PackageSource } from "./readSource.js";
export { ARCHIVE_SUFFIX, ARCHIVE_TEMP_PREFIX, archiveName, openPresetArchive, type OpenedArchive } from "./archive.js";
export { crc32, DEFAULT_MAX_DECOMPRESSED_BYTES, MAX_DECOMPRESSED_ENV, maxDecompressedBytes, readZip, writeZip, type ZipEntry, type ZipRead } from "./zip.js";
export {
  ARTIFACT_MANIFEST,
  capsulePermissions,
  executorsOf,
  MEMBER_LOCK_FILE,
  normalizeArchivePath,
  presetArtifactManifest,
  presetSummary,
  SUMMARY_FILE,
  SUMMARY_SCHEMA,
  summaryJson,
  type ExecutorAt,
  type Json,
  type PresetSummary,
} from "./summary.js";
export { PURPOSE_MAX, purposeProblems } from "./purpose.js";
export { artifactNameProblem, PRESET_NAME_PREFIX, runPresetPackCommand } from "./packCommand.js";
export { defaultPresetLibrary, resolveLibrarySource, resolveSource, type ResolvedSource } from "./source.js";
export {
  ANSWER_TRIES,
  cannotMake,
  checkValue,
  defaultFromValue,
  displayText,
  expandPath,
  githubRepoOf,
  packageValues,
  parseWholeNumber,
  recordedUnderOtherHome,
  resolveValues,
  sameFolder,
  sourceLabel,
  sourceName,
  valueText,
  type CheckResult,
  type PackageValues,
  type ParameterValue,
  type ResolvedValue,
  type ResolveOptions,
  type Resolution,
  type ValueSource,
} from "./values.js";
export {
  credentialSetCommand,
  credentialSourceLabel,
  resolveCredentials,
  type CredentialSource,
  type ResolvedCredential,
} from "./credentials.js";
export {
  fillLine,
  fillNamedParameters,
  isYamlFile,
  parameterPlaceholders,
  renderFile,
  textOf,
  unknownLineErrors,
  unknownParameterErrors,
  type PackageFileBytes,
  type RenderOptions,
  type RenderResult,
  type SubstitutionValue,
} from "./substitute.js";
export {
  INSTALL_RECORD,
  blockingFolder,
  formatPlaceOutcome,
  installSource,
  isBoardOwnPath,
  listPackageFiles,
  parseInstallRecord,
  placePackageFiles,
  readInstallRecord,
  readMatchingMachineRecord,
  readRegularFile,
  reservedPathProblem,
  sha256,
  type InstallRecord,
  type MachineRecordFields,
  type PackageFile,
  type PlaceOutcome,
  type TrackedRecordFields,
} from "./files.js";
export {
  excludeMachineFiles,
  fillPresetMachineValues,
  MACHINE_GLOBS,
  MACHINE_INSTALL_RECORD,
  machineExcludeEntries,
  machineOnlyPaths,
  missingMachineValuesMessage,
  readMachineInstallRecord,
  untrackLines,
  type MachineExclude,
  type MachineFill,
  type MachineInstallRecord,
} from "./machine.js";
export {
  defaultCredentials,
  isInside,
  machineParameters,
  outsideProblem,
  packageFileProblems,
  referencesOutside,
  referenceWhere,
  renderPackageFiles,
  renderPackageLayout,
  typedValues,
  type PackageLayout,
} from "./render.js";
export { compareVersions } from "./version.js";
export {
  AUTO,
  AUTO_MEMORY_STEP_BYTES,
  autoCpuSharePercent,
  autoHostOf,
  autoMemoryBytes,
  autoParameters,
  autoValuesFor,
  boardShareOf,
  isAuto,
  isAutoValue,
  presetShare,
  workOutAutoValues,
  type AutoHost,
  type BoardShare,
  type WorkedOut,
} from "./auto.js";
export { limitSource, type LimitParameter, type LimitSource } from "./limitParameters.js";
export { checkAgainstPackage, checkInstalledFiles, renderForBoard, type BoardRender, type InstalledFilesCheck, type PackageCheck } from "./verify.js";
export { formatVerifyText, machineInstallHint, runPresetVerifyCommand, VERIFY_EXIT, type PresetVerifyDocument } from "./verifyCommand.js";
export {
  NEEDS_SCHEMA,
  presetNeeds,
  type FirstInstallValue,
  type NeededCapsule,
  type NeededCredential,
  type NeededLogin,
  type PresetNeeds,
  type PresetNeedsDocument,
} from "./needs.js";
export {
  allowedItems,
  type CapsuleReach,
  type MemberReach,
  type PresetReach,
  type RosterReach,
  type ScriptCapsuleReach,
  type TemplatedPermission,
} from "./reach.js";
export { runPresetNeedsCommand } from "./needsCommand.js";
export {
  neededSystemPackages,
  PACKAGE_SYSTEMS,
  SYSTEM_PACKAGE_NAMES,
  systemPackageProblem,
  type NeededSystemPackages,
  type PackageSystem,
} from "./systemPackages.js";
