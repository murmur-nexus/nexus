// The preset package's public surface: `nexus transit preset install` (command.ts),
// `nexus transit preset verify` (verifyCommand.ts), `nexus transit preset needs`
// (needsCommand.ts) and the pieces they are made of. Code outside src/transit/presetPackage/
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
export { parseAssignments, readPackageSource, type PackageSource } from "./readSource.js";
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
export { limitSource, type LimitParameter, type LimitSource } from "./limitParameters.js";
export { checkAgainstPackage, checkInstalledFiles, renderForBoard, type BoardRender, type InstalledFilesCheck, type PackageCheck } from "./verify.js";
export { formatVerifyText, machineInstallHint, runPresetVerifyCommand, VERIFY_EXIT, type PresetVerifyDocument } from "./verifyCommand.js";
export {
  NEEDS_SCHEMA,
  presetNeeds,
  type NeededCapsule,
  type NeededCredential,
  type NeededLogin,
  type PresetNeeds,
  type PresetNeedsDocument,
} from "./needs.js";
export { runPresetNeedsCommand } from "./needsCommand.js";
export {
  neededSystemPackages,
  PACKAGE_SYSTEMS,
  SYSTEM_PACKAGE_NAMES,
  systemPackageProblem,
  type NeededSystemPackages,
  type PackageSystem,
} from "./systemPackages.js";
