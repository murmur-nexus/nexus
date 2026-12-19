// The workspace providers' public surface. Code outside src/transit/workspace/
// imports from here and nowhere else.

export {
  WORKSPACE_KEY_PATTERN,
  type WorkspaceKind,
  type WorkspaceRequest,
  type WorkspaceHandle,
  type ProvisionResult,
  type WorkspaceState,
  type WorkspaceDescription,
  type ResetResult,
  type ResetOptions,
  type DroppedCommit,
  type StartPointTip,
  type RebaseOptions,
  type RebasedCommit,
  type TrackingRefMove,
  type WorkspaceRebaseResult,
  type WorkspaceEntryPoint,
  type EntryPointOptions,
  type WorkspaceSnapshot,
  type WorkspaceFileCommit,
  type WorkspaceBlobRead,
  type TeardownResult,
  type TeardownOptions,
  type TeardownMerged,
  type WorkspaceShelf,
  type ShelveResult,
  type WorkRefusal,
  type ProvisionOptions,
  type PushOptions,
  type WorkspacePushResult,
  type WorkspaceCommitResult,
  type CommitIdentityResult,
  type BoardFileCopy,
  type RefreshedBoardFile,
  type BoardFilesResult,
  type KeptBranch,
  type WorkspaceProvider,
  type WorkspaceProviderSpec,
  type WorkspaceContext,
} from "./types.js";
export { WorkspaceError, type WorkspaceErrorReason } from "./errors.js";
export { createWorkspaceProvider } from "./factory.js";
export {
  WORKSPACE_LOCATIONS_FILE,
  type WorkspaceLocations,
  workspaceLocationsPath,
  readWorkspaceLocations,
  writeWorkspaceLocations,
  locatedSpec,
} from "./locations.js";
export { workdirLaunchOption } from "./launch.js";
export { findWorkspaceRecord } from "./records.js";
export { DirectoryProvider, defaultDirectoryRoot } from "./directory.js";
export { GitWorktreeProvider } from "./gitWorktree.js";
export { GitCloneProvider, DEFAULT_FETCH_TIMEOUT_MS, FETCH_RELAY_REF_PREFIX, SHELF_REF_PREFIX, readPackRecord, type PackRecord, type PackResult, type ReceiveResult } from "./gitClone.js";
export {
  redactUrl,
  classifyFetchFailure,
  describeFetchFailure,
  FETCH_FAILURE_TEXT,
  type FetchFailureCause,
  DEFAULT_START_POINT,
  START_POINT_REF,
} from "./git.js";
