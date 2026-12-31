import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  launch,
  connect,
  A2AError,
  A2ARefusedError,
  A2ATaskNotCancelableError,
  A2AUnauthorizedError,
  type CapsuleHandle,
  type A2AEvent,
  type TaskPromptEvent,
  type Conversation,
} from "./client.js";
import { type Message, type TaskState, type DisplayItem, type SlashInvocation, finalizeItems, dedupeThinking, withoutPending } from "./state.js";
import { interruptedTurnMessages, loadOpenTurns, mergeAdoptedItems, saveOpenTurns, type OpenTurn } from "./openTurns.js";
import { onProcessExit } from "./exitFlush.js";
import { reconcileAnswer } from "./finalAnswer.js";
import type { TUI, Component } from "./tui/index.js";
import { registerKeybinding } from "./tui/keybindings.js";
import { StartupScreen } from "./screens/StartupScreen.js";
import { WizardScreen, type WizardNotes } from "./screens/WizardScreen.js";
import { SessionScreen, type ScopeInfo } from "./screens/SessionScreen.js";
import type { InputHistory } from "./components/InputArea.js";
import { ErrorScreen } from "./screens/ErrorScreen.js";
import { ArtifactsMissingScreen } from "./screens/ArtifactsMissingScreen.js";
import { InstallPromptScreen } from "./screens/InstallPromptScreen.js";
import { GithubTokenScreen, type GithubTokenScreenPaths } from "./screens/GithubTokenScreen.js";
import { detectMissingArtifacts, buildInstallInstruction, resolveInstallCwd } from "./artifactSetup.js";
import { explainMurFailure } from "./murDiagnostics.js";
import { declaresRetiredFileTool, retiredFileToolRefusal } from "./retiredFileTool.js";
import { detectGithubRemote } from "./gitRemote.js";
import { checkGithubToken } from "./preflight.js";
import {
  githubToolInstallWarning,
  manifestHasGithubTool,
  reconcileGithubTool,
  resolveGithubToolVersion,
} from "./manifestGithubTool.js";
import { harnessGrantWarning, readHarnessGrants, reconcileHarnessGrant } from "./manifestHarnessGrant.js";
import { instructionFilesWarning, reconcileInstructionFiles } from "./manifestInstructionFiles.js";
import { reconcileCommitAttribution } from "./commitAttribution.js";
import { BROWSER_TOOL_ARTIFACT, COMMAND_GUARD_ARTIFACT } from "./artifactNames.js";
import { findDeclaredArtifacts } from "./manifestSkills.js";
import { resolveLockedVersion } from "./artifactPin.js";
import {
  COMMAND_GUARD_ADDED_TITLE,
  addCommandGuardDeclaration,
  commandGuardAddedNotice,
  commandGuardInstallCause,
  commandGuardRefusal,
  manifestDeclaresCommandGuard,
} from "./commandGuard.js";
import { runInstallArtifact } from "./installRunner.js";
import type { InstallArtifactFn } from "./scaffold.js";
import { conversationIdForLaunch } from "./conversationId.js";
import {
  capsuleUrl,
  classifyProcessState,
  freshProcessState,
  hasDoor,
  pidAlive,
  processStartToken,
  readMachineCapsules,
  recordDoorToken,
  stopCapsuleByMethod,
  type AttachTarget,
  type CapsuleRecord,
  type MachineCapsules,
  type RecordDoorToken,
} from "./capsuleRegistry.js";
import { HANDOFF_REACH_RETRY_MS, HANDOFF_TICK_MS, HandoffTracker, NOTHING_HANDED_ON, type HandoffRow, type HandoffSource } from "./handoffs.js";
import { resolveHandoffReach, type HandoffTarget } from "./handoffReach.js";
import { doorRefusalMessage, doorTokenTransportRefusal, type DoorContext, type UrlDoorToken } from "./doorToken.js";
import { buildLaunchProfile, type LaunchProfile } from "./launchProfile.js";
import { readReportedHostPaths, type HostPathReport, type ReportedHostPath } from "./hostPaths.js";
import { discardSessionRecords } from "./sessionCatalog.js";
import { murCannotListLines } from "./murCannotList.js";
import {
  applyLaunchProfileOverlay,
  applyLifecycleOverride,
  chatManifestPath,
  CONVERSATION_LIFECYCLE,
  overlayManifestPath,
} from "./manifestOverlay.js";
import { readLifecycleStatus, buildLifecycleWarnings, queueRefusalManifestNote, type LifecycleStatus } from "./lifecycleStatus.js";
import { readInferenceTransport, type InferenceTransport } from "./inferenceTransport.js";
import { checkUrlSafety } from "./urlSafety.js";
import type { LaunchWarning } from "./launchWarnings.js";
import { containmentBanner } from "./unconfined.js";
import { detectBrowserOffer, pathWithNexusBin, type BrowserDetection } from "./browserDetect.js";
import { addBrowserToProject, browserToolEntryName, manifestHasBrowserTool } from "./manifestBrowserTool.js";
import type { BrowserRowState, ConfigOverlay } from "./components/ConfigOverlay.js";
import { classifyToolArtifact, parseArtifactOutcome } from "./components/toolRegistry.js";
import { conversationToMessages } from "./components/conversationToMessages.js";
import { enrichPresentationHistory, presentationHistoryMessages, savePresentationHistory } from "./presentationHistory.js";
import { EventQueue } from "./eventQueue.js";
import { promptText } from "./taskPrompt.js";
import { stripUntrustedFence } from "./untrustedFence.js";
import { SlashRegistry, type CommandContext } from "./components/commandRegistry.js";
import { DEFAULT_CONFIG, saveConfig, type NexusConfig } from "./config.js";
import { CapsuleFilePlacer } from "./capsuleFiles.js";
import {
  CLOSED_REASON,
  KnownTasks,
  closedNotice,
  exitLine,
  formatArrival,
  gapNotice,
  listingFailedLine,
  memberConversationOf,
  noOneToSwitchToLine,
  requestLines,
  safetyCheckRequestLines,
  sameTarget,
  skippedEndedLine,
  steeringChangedLine,
  steeringStartLine,
  watchOwnerOf,
  type MemberConversation,
  type MemberWatch,
  type SteerContext,
  type SteeringTarget,
  type WatchOutcome,
  type WatchPhase,
} from "./watchMode.js";
import { memberLabel } from "./formationView.js";
import { AttachmentStore, attachmentLine, defaultAttachmentsDir, readAttachments, type AttachmentRef } from "./attachments.js";
import { parseSafetyCheckPrompt, type SafetyCheckPrompt } from "./safetyCheck.js";
import type { JoinPlan } from "./capsuleConversation.js";
import { openWithSystemViewer } from "./systemViewer.js";
import { detectImageSupport, type ImageSupport } from "./tui/imageSupport.js";
import { ImageViewer, undrawableReason, type ImageViewerExtras } from "./components/ImageViewer.js";
import { imageDimensions } from "./imageDimensions.js";
import { triggerDepsWith, TriggerSet, windowRunner, type TriggerDeps } from "./triggers/runner.js";
import { TriggerConsole, type TriggerAnswer } from "./triggers/console.js";
import { killRunningChecks } from "./triggers/check.js";
import { ApprovalKey, approvalKeyPath } from "./triggers/seal.js";
import { TriggerStore, type RunnerIdentity, type TriggerLeaseTiming } from "./triggers/store.js";
import * as triggerWords from "./triggers/words.js";
import { WakeQueue, type Wake, type WakeOutcome, type WakeTarget, type WakeTargetState } from "./triggers/wake.js";
import { TriggerInbox } from "./triggers/inbox.js";
import { errorMessage } from "./util.js";

/** What ArtifactsMissingScreen says, as plain text for an `onLeave` host. */
function artifactsMissingReason(artifacts: readonly string[], instruction: string): string {
  return [
    "This capsule's manifest declares artifacts that aren't installed yet:",
    ...artifacts.map((a) => `  ${a}`),
    "Install them, then run:",
    `  ${instruction}`,
  ].join("\n");
}

/**
 * Renders any thrown value as a display string, distinguishing the SDK's A2AError kinds.
 * A door that refused the token is described in `door`'s terms, without the wire method
 * the SDK's own message starts with. A `mur` nexus cannot use is described in
 * murCannotListLines's words, never the SDK's, which tell a library caller to pass murBinary.
 */
function describeError(err: unknown, door?: DoorContext): string {
  const mur = murCannotListLines(err, "nexus");
  if (mur !== undefined) return mur.join("\n");
  if (err instanceof A2AUnauthorizedError && door) {
    return doorRefusalMessage(err, door);
  }
  if (err instanceof A2ARefusedError) {
    return `The capsule refused the request (code ${err.code}): ${err.message}`;
  }
  if (err instanceof A2AError) {
    switch (err.kind) {
      case "transport":
        return `Could not reach the capsule: ${err.message}`;
      case "abort":
        return `Request to the capsule timed out or was cancelled: ${err.message}`;
      case "protocol":
        return `The capsule sent a response nexus could not understand: ${err.message}`;
      case "refused":
        return `The capsule refused the request: ${err.message}`;
    }
  }
  return errorMessage(err);
}

// How long the first of the two presses that quit stays good for.
const ARM_QUIT_MS = 3000;
// The longest an open turn's latest state waits to reach disk: a `kill -9` loses at most this much.
const OPEN_TURN_SAVE_MS = 1000;
// How long an adopted turn waits for the door's replay before its door is asked what became of it.
const ADOPT_CHECK_MS = 3000;
// Said once by a window that joined a running capsule, when the door's replay starts too late.
const JOIN_GAP_NOTICE = "The capsule keeps only its last 512 stream events, so earlier steps are missing here.";

// How many lines of the capsule's own stderr to show on the error screen when
// a local capsule process is found dead by the alive-poll.
const STDERR_TAIL_LINES = 20;

/**
 * Renders a capsule's exit as a display string, once the alive-poll has found it dead.
 *
 * `attach` is the record of a capsule an earlier window left running, present only when
 * this one reattached rather than launched. Such a capsule is nobody's child here, so
 * the handle's `exitCode` and `signalCode` are null whatever happened to it — the pid
 * the record named is the only thing that can still be asked, and it separates a
 * process that is gone from one that is there and no longer answering.
 */
function describeCapsuleExit(
  capsule: CapsuleHandle,
  attach?: { pid: number; processStart: string },
): string {
  if (attach) {
    const alive = pidAlive(attach.pid);
    const state = classifyProcessState(
      attach.pid,
      attach.processStart,
      alive,
      alive ? processStartToken(attach.pid) : undefined,
    );
    return state.kind === "gone"
      ? `The capsule this window attached to is no longer running (${state.reason})`
      : `The capsule this window attached to (pid ${attach.pid}) stopped answering`;
  }

  const { exitCode, signalCode } = capsule;
  if (signalCode) {
    return `Capsule process exited unexpectedly (signal ${signalCode})`;
  }
  if (exitCode === 0) {
    return "Capsule process exited (exit code 0)";
  }
  return `Capsule process exited unexpectedly (exit code ${exitCode})`;
}

// A resolved --continue/--resume target: the session being continued, the
// conversation id its messages carry, and the record to replay into scrollback
// before input opens. The session id is what the header shows and what the user
// picked — the context id is the one that goes on the wire.
export interface ResumeOptions {
  sessionId: string;
  contextId: string;
  /** Absent where murmur keeps no message record — see loadResumeTarget. */
  conversation?: Conversation;
}

type UserEntry = Extract<Message, { role: "user" }>;

// A message already handed to the capsule whose task has not started yet. Its
// transcript entry is withheld until the task starts, so the transcript stays in
// execution order rather than in typing order.
interface QueuedSend {
  readonly text: string;
  readonly userMsg: UserEntry;
  readonly invocation?: SlashInvocation;
  /** Lines shown under the row once it is committed. */
  readonly notes?: readonly string[];
  /**
   * Set for a wake a trigger sent: told what the hand-over came to, and the one who
   * says a refusal (the wake queue), so the window does not say it twice.
   */
  readonly wakeOutcome?: (outcome: WakeOutcome) => void;
  /** The capsule's id for this send, once it has accepted it. */
  taskId?: string;
  /** Dropped from the queue by the person; its task is cancelled and never shown. */
  discarded?: boolean;
  /**
   * Nothing this window knows of was ahead of it, but another client's message may have
   * reached the capsule first: it waits in the strip until its own task starts.
   */
  heldForOrder?: boolean;
}

/**
 * A turn this window sent (or adopted) that has not settled: what the open-turns file
 * is written from. `items` reads what the turn shows right now.
 */
interface OpenTurnEntry {
  readonly taskId: string;
  readonly userText: string;
  state: "running" | "queued";
  items: () => DisplayItem[];
  startedAt?: number;
}

/** An open turn a resumed window took over from the window that sent it. */
interface AdoptedTask {
  readonly turn: OpenTurn;
  /** Some event of the task's has reached its queue. */
  heardFrom: boolean;
  /** The door was asked about it once. */
  checked: boolean;
  /** Its turn reached a final state, or became interrupted. */
  settled: boolean;
  /** Settled from the door's answer with no replayed event, so nothing after the save was seen. */
  noReplay: boolean;
  /** The door did not know the task: it settles as interrupted. */
  interrupt: boolean;
}

/** `items` ending in `answer` as its own text, unless the last text already is it. */
function withClosingAnswer(items: DisplayItem[], answer: string | undefined): DisplayItem[] {
  const text = answer?.trim() ?? "";
  if (text === "") return items;
  const last = [...items].reverse().find((item) => item.kind === "text");
  if (last?.kind === "text" && last.content.trim() === text) return items;
  return [...items, { kind: "text", content: answer!, complete: true }];
}

/** What the queued strip shows for a send: its compact row when a `/` entry made it. */
function queuedLabel(entry: QueuedSend): string {
  return entry.invocation ? `${entry.invocation.line} · ${entry.invocation.source}` : entry.text;
}

export interface AppOptions {
  manifestPath?: string;
  url?: string;
  /**
   * A capsule this project left running, to reattach to instead of launching one.
   *
   * Not `url`: that one is a capsule someone else manages, which nexus may not stop
   * and whose workspace it makes no claim about. This is one Murmur's own running
   * registry named as belonging to a session under this project's workdir.
   *
   * `processStart` travels with it because stopping a reattached capsule re-verifies
   * this pid against it immediately before signalling — see `capsuleRegistry.ts`.
   */
  attach?: AttachTarget;
  /**
   * The door token `url` presents, from `MURMUR_DOOR_TOKEN` or a capsule `mur` lists at
   * that address — see `resolveUrlDoorToken`.
   */
  urlDoorToken?: UrlDoorToken;
  /**
   * Asks `mur` for the door token of a session this window launched: found, none, or
   * `mur` could not list. Defaults to `recordDoorToken`, which runs `mur ps --json` and
   * `mur token` through murmur-sdk-ts; tests replace it so no test depends on the `mur`
   * on `$PATH`.
   */
  recordDoorToken?: (sessionId: string) => Promise<RecordDoorToken>;
  /**
   * Runs `mur install <name>` in a project directory, for the launch that adds
   * `murmur/tool-github` to its manifest. Defaults to `runInstallArtifact`, which
   * spawns the `mur` on `$PATH`; tests replace it so no test depends on that `mur`.
   */
  installArtifact?: InstallArtifactFn;
  /**
   * Asks `mur run --explain-scope --json` which host folders murmur's global config
   * lends a local launch of `manifestPath`. Defaults to `readReportedHostPaths`, which
   * runs the `mur` on `$PATH`; tests replace it so no test depends on that `mur`.
   */
  readHostPaths?: (opts: { manifestPath: string; workdir?: string }) => Promise<HostPathReport>;
  /**
   * The home whose `.nexus/bin` holds the browser link: put first on PATH for a launch
   * whose manifest declares murmur/tool-browser, and written by `/config`'s Browser tool
   * row. Defaults to os.homedir(), read before a contained launch swaps HOME; tests pass
   * a temp folder.
   */
  browserHome?: string;
  /** Finds a browser for the wizard's browser step and `/config`'s Browser tool row. Defaults to detectBrowserOffer(); tests replace it. */
  detectBrowser?: () => BrowserDetection;
  workdir?: string;
  /**
   * The clock and check runner this window's triggers use, their lease timing, and the
   * approval key's path. Defaults to the wall clock, unref'd timers, `runCheckCommand`,
   * TRIGGER_LEASE and `approvalKeyPath()`; tests replace them.
   */
  triggerDeps?: Partial<TriggerDeps> & { lease?: Partial<TriggerLeaseTiming>; keyFile?: string };
  sealed?: boolean;
  /**
   * Launch the local capsule with no containment: no `MURMUR_FILESYSTEM_ALLOW`, no
   * filesystem or sealed overlay, and `unconfined: true`
   * to the SDK. Set only from `--unconfined`; ignored with `watch`, `url` and `attach`.
   */
  unconfined?: boolean;
  resume?: ResumeOptions;
  /**
   * This window joined a capsule that was already running (`planJoin`): it follows the
   * tasks other clients send, never cancels them, and reads and writes its history
   * files under `join.historyWorkdir`. Goes with `attach`.
   */
  join?: JoinPlan;
  /**
   * `nexus attach`: the capsule is not this window's to stop, so every way out leaves it
   * running, and nothing of this window's current folder is read or written. Goes with
   * `attach` and `join`.
   */
  leaveOnly?: boolean;
  /**
   * Set when `url` was probed and named a session this project has no local record
   * of — shown as a warning at the top of the session so an empty scrollback does
   * not read as a complete one.
   */
  remoteHistoryWarning?: string;
  // When true, no murmur.yaml exists yet and stdin is a TTY: show the
  // first-run wizard instead of launching immediately. manifestPath is
  // expected to be undefined in this case — the wizard supplies it once done.
  runWizard?: boolean;
  // Settings for this session. Read from disk by the entry point rather than
  // here, so what the app draws never depends on whose home directory it
  // happens to be running in.
  config?: NexusConfig;
  /**
   * What `/` reaches in this window. Built by the entry point, for the same reason as
   * `config`; without one the window offers nexus's own commands and reads no disk.
   */
  slashRegistry?: SlashRegistry;
  /**
   * Where prompts sent from this window are saved, and Up finds earlier ones. Built by
   * the entry point, for the same reason as `config`; without one the window keeps no
   * history and reads no disk. A watch records under the project it was opened from,
   * never under the member's folder.
   */
  promptHistory?: InputHistory;
  /**
   * A team member this window only watches: it never owns, cancels, stops or records it.
   *
   * Exclusive of every other way in: no `url`, `attach`, `workdir`, `manifestPath` or
   * `resume` goes with it. `workdir` in particular stays unset, since it is where the
   * presentation history is written, and a watch writes none.
   */
  watch?: MemberWatch;
  /**
   * A host to hand back to instead of exiting: leaving the session, and a launch that
   * fails before the session view is up, end here rather than in `process.exit`.
   * Used with `manifestPath`, `workdir`, `resume` and `attach`; never with `watch` or
   * `url`. Called exactly once.
   */
  onLeave?: (leave: AppLeave) => void;
  /**
   * A relaunch that exists only for this conversation, as a stopped transit card's chat is.
   * The capsule launches with `lifecycle.task_acceptance: queue` and `lifecycle.after_task:
   * sleep` whatever its manifest says (written into `murmur.nexus-chat.yaml` beside it), so
   * it answers every message instead of exiting after its first, in this window's process
   * group; and every way out stops it, `q` included. Ignored with `watch` and `url`.
   */
  conversationOnly?: boolean;
  /** Where the hand-off panel reads, follows and opens; each part defaults to the real one. */
  handoffs?: HandoffDeps;
  /**
   * What `/` reaches in a watch this window opens on a hand-off: a registry built without
   * a manifest, since the watched capsule was not launched from this one. Default: this
   * window's own registry when it is itself a watch, else nexus's own commands.
   */
  watchSlashRegistry?: SlashRegistry;
  /**
   * Where images a capsule's tool calls return are kept once fetched from its door. Default
   * `~/.nexus/attachments`; tests point it at a temporary folder so none touches a real home.
   */
  attachmentsDir?: string;
  /** How images are fetched and shown; each part defaults to the real one. */
  images?: ImageDeps;
}

/**
 * What showing an image needs from outside the window. Each one defaults to the real thing;
 * tests replace them so no test depends on the terminal it runs in or on a desktop.
 */
interface ImageDeps {
  /** Whether the terminal draws images. Default: `detectImageSupport`, asked on first use. */
  detect?: () => Promise<ImageSupport>;
  /** Opens a file in the system viewer, or says why it cannot. Default `openWithSystemViewer`. */
  openSystemViewer?: (path: string) => { opened: true } | { refusal: string };
  /** What fetches attachment bytes from the door. Default: the global `fetch`. */
  fetchImpl?: typeof fetch;
}

/**
 * How a window with `onLeave` ended. `quit`: the person left, and `lines` are what
 * this window would otherwise have written to stderr on the way out. `failed`: the
 * launch failed, and `reason` is what its failure screen would have said.
 */
export type AppLeave = { kind: "quit"; lines: string[] } | { kind: "failed"; reason: string };

/**
 * What the hand-off panel needs from outside the window. Each one defaults to the real
 * thing; tests replace them so no test depends on the `mur` on $PATH or a real door.
 */
export interface HandoffDeps {
  /** One `mur ps --json`: where a hand-off's capsule is. Default `readMachineCapsules`. */
  readMachine?: () => Promise<MachineCapsules>;
  /**
   * An observer watch on a child's door, ending when `signal` aborts. Default: connect to
   * the record's door with its own token, then `watchSession`. It never sends, cancels
   * or stops anything.
   */
  follow?: (record: CapsuleRecord, signal: AbortSignal) => AsyncIterable<A2AEvent>;
  /** Opens the watch-only view on a hand-off in place of `host`, until it is left. Default `watchHandoff`. */
  open?: (target: HandoffTarget, host: Component) => Promise<WatchOutcome>;
  now?: () => number;
}

/**
 * Follows a child's door with an observer watch, presenting the token its record holds.
 * A record with no door ({@link hasDoor}) is never dialled: it yields nothing.
 */
async function* followDoor(record: CapsuleRecord, signal: AbortSignal): AsyncIterable<A2AEvent> {
  if (!hasDoor(record)) return;
  // Read off the record itself: the token is non-enumerable and never copied.
  const token = typeof record.doorToken === "string" && record.doorToken !== "" ? record.doorToken : undefined;
  const tokenOption = token === undefined ? {} : { token };
  const handle = await connect(capsuleUrl(record.url), tokenOption);
  yield* handle.watchSession({ signal, ...tokenOption });
}

/** The last image among `items`, or undefined when none returned one. */
function newestAttachment(items: readonly DisplayItem[]): AttachmentRef | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === "tool" && item.attachments && item.attachments.length > 0) return item.attachments.at(-1);
  }
  return undefined;
}

export class App {
  /** The initial component — added to TUI by index.ts on startup. */
  readonly root: Component;

  private startupScreen: StartupScreen | null = null;
  private wizardScreen: WizardScreen | null = null;
  private sessionScreen: SessionScreen | null = null;
  private errorScreen: ErrorScreen | null = null;
  private artifactsMissingScreen: ArtifactsMissingScreen | null = null;
  private installPromptScreen: InstallPromptScreen | null = null;
  private githubTokenScreen: GithubTokenScreen | null = null;

  private capsule: CapsuleHandle | null = null;
  // The token this window presents to its capsule's door, if that door requires one. An
  // ES private field, not TS `private`, so inspecting or logging the App never shows it.
  #doorToken: string | undefined;
  // Whose door a refusal came from, for describing it. Holds no secret.
  private doorContext: DoorContext | undefined;
  // The conversation every message of this session joins, sent with each one. Fixed
  // for the life of the App: a resumed launch reuses the id it was given, so one
  // conversation grows across launches instead of fragmenting into a record per
  // message. See conversationId.ts.
  private readonly conversationId: string;
  private messages: Message[] = [];
  private taskState: TaskState = { status: "idle" };
  // Sends whose task has not yet produced an event. The capsule accepts tasks
  // while one is running, so these are already handed over and waiting in its
  // queue, not held back here.
  private queuedSends: QueuedSend[] = [];
  // Held by the stream that owns the live frame. A queued stream claims it once
  // the one ahead of it settles, which is what makes the transcript serial even
  // though several streams are open at once.
  private liveTaskToken: object | null = null;
  // One `watchSession` connection carries every task's events for the life of
  // the capsule. Each running task drains its own share of it from here, keyed
  // by task id, so several tasks can be in flight while the capsule works
  // through its queue.
  private taskQueues = new Map<string, EventQueue>();
  // Sends issued and not yet settled, counted the moment handleSend is called
  // rather than when the capsule accepts. Two sends in one tick both see the
  // pre-accept count as zero, and the second would be treated as the first.
  private sendsInFlight = 0;
  private watchController: AbortController | null = null;
  // True from the moment a Ctrl-C-triggered cancelTask() RPC is issued until it
  // settles — a second Ctrl-C while this is true kills the session outright,
  // mirroring the idle-Ctrl-C escape hatch.
  private cancelling = false;
  // Set the first time a cancelTask() result reports residueSupported === false —
  // suppresses the "could not check" caveat on every subsequent cancel for the
  // rest of the process's life (there is no session-reset event short of restart).
  private residueUnsupportedNoted = false;
  private presentationHistoryCapNoted = false;
  // The task the live frame shows, which is the one a cancel targets.
  private currentTaskId = "";
  private msgCounter = 0;
  private aliveTimer: ReturnType<typeof setInterval> | null = null;
  private inputValue = "";
  private scope: ScopeInfo = { kind: "remote" };
  // The containment banner for this launch's session, from what mur reported for it.
  private containmentBanner: string | null = null;
  // Warnings computed by the current doLaunch(), shown on the success path and on
  // whichever failure screen a failed launch ends on.
  private launchWarnings: LaunchWarning[] = [];
  // Warnings the first-run wizard handed on, shown by the launch that follows it.
  private pendingWizardWarnings: LaunchWarning[] = [];
  private overlayConflict: string | undefined;
  private overlayRefusal: string | undefined;
  // Undefined whenever the manifest wasn't read this launch (missing/unreadable
  // file, or the --attach/--url path, which never reads a manifest) — kept
  // absent rather than stale from a previous launch.
  private lifecycleStatus: LifecycleStatus | undefined;
  // The transport this session's manifest declares, read at launch. Decides whether
  // the harness login is placed in the capsule's home, and what the header says.
  private transport: InferenceTransport = "http";
  private config: NexusConfig;
  // Whether mur itself reported this window's capsule running unconfined; the
  // `--unconfined` flag alone never counts, as for the banner.
  private reportedUnconfined = false;
  // Ids of triggers this window's inbox added that it will approve without asking.
  private readonly autoApprovals = new Set<string>();
  private slash: SlashRegistry;
  private placer: CapsuleFilePlacer | null = null;
  // Which key has been pressed once towards quitting: Ctrl+C, or q while a turn runs.
  private armedQuit: "ctrl-c" | "q" | null = null;
  private armedQuitTimer: ReturnType<typeof setTimeout> | null = null;
  // Removes each keybinding this App registered — run when a watch detaches, so the
  // screen that hosted it gets its keys back.
  private readonly unregisterBindings: Array<() => void> = [];

  // ── Watch mode (opts.watch) ──
  // Watch-only until the user asks to steer and confirms.
  private watchPhase: WatchPhase = "watching";
  // The question the watched member last asked and nobody has answered yet, as far as
  // its events say.
  private pendingRequest: { taskId: string; prompt: string; screenshot?: AttachmentRef } | null = null;
  // Whether that question is open in the input-required overlay (steering only).
  private requestShown = false;
  // Tasks followed off the watch that this window did not send. Counted apart from
  // sendsInFlight, which only this window's own sends move.
  private observedInFlight = 0;
  // The ids this window's steering sends got back: their tasks need no "── task ──" line,
  // since the message that started them is right above.
  private readonly ownTaskIds = new Set<string>();

  // ── Joined capsule (opts.join) ──
  // Tasks on screen that this window did not send: never cancelled by it.
  private readonly observedTasks = new Set<string>();
  // Tasks whose final event has been routed: a later event of one draws nothing.
  private readonly finishedTasks = new Set<string>();
  // Sends the door has not answered yet, and the events of tasks nobody is known to have
  // sent that arrived meanwhile: one of them may be the answer's own task.
  private pendingSends = 0;
  private heldEvents: A2AEvent[] = [];
  private joinGapSaid = false;

  // ── Other clients' messages ──
  // Set by the first prompt on the stream: this capsule's `mur` sends them.
  private promptsSeen = false;
  // Steering messages accepted and still in the strip, by the task each started.
  private readonly steerSends = new Map<string, QueuedSend>();

  // ── Turn order (opts.join, opts.watch) ──
  // Each task has its own follower, and a burst of events (a replay, or events held back)
  // can outrun an earlier one. So the event a task begins with, and its final one, wait for
  // every task whose final event was routed before it to be drawn.
  private ranBefore: Promise<unknown> = Promise.resolve();
  private readonly waitsFor = new WeakMap<A2AEvent, Promise<unknown>>();
  private readonly drawn = new WeakMap<AsyncIterable<A2AEvent>, () => void>();
  private readonly begun = new WeakSet<EventQueue>();

  // ── Open turns ──
  // Every turn sent or adopted and not yet settled, in execution order: the capsule runs
  // its queue in send order, and insertion order is send order. Written to the
  // open-turns file (openTurns.ts) so a window that closes mid-turn loses nothing.
  private readonly openTurns = new Map<string, OpenTurnEntry>();
  private openTurnSavedAt = -Infinity;
  private openTurnSaveTimer: ReturnType<typeof setTimeout> | null = null;
  // Every task id this window answers for in that file: those it has had open, and those
  // it took over on resume. A write changes these entries and leaves other windows' alone.
  private readonly openTurnIds = new Set<string>();
  // The task ids this window knows the history file has held: a save does not add one of
  // them again after the size cap dropped it.
  private readonly heldTurns = new Set<string>();
  // Set by leave(): nothing is written after the window has handed back.
  private openTurnsClosed = false;
  private unregisterExitFlush: (() => void) | null = null;
  // This window's triggers (its work folder's, which it runs with every other runner),
  // and the exit hook that kills their running checks; none in a watch window.
  private triggerConsole: TriggerConsole | null = null;
  // The work folder's inbox, read after each scan of its triggers: a request a tool that
  // is not the shell writes there is answered from here, and never reaches the capsule.
  private triggerInbox: TriggerInbox | null = null;
  // This window as a runner of its work folder's triggers: minted once per App.
  private readonly triggerRunner: RunnerIdentity = windowRunner();
  private unregisterTriggerKill: (() => void) | null = null;
  // Where this window's triggers' wakes wait for its capsule, and the capsule as they reach it.
  private wakeQueue: WakeQueue | null = null;
  // Set once this window knows its capsule has ended: nothing is sent to it after.
  private capsuleEnded: { reason: string } | null = null;
  // The wakes not sent because the capsule ended, for the error screen to say.
  private endedWakeWarnings: LaunchWarning[] = [];
  // The capsule's exit has been said (the error screen, or in place).
  private capsuleExitShown = false;
  private readonly adoptedTasks = new Map<string, AdoptedTask>();
  private adoptCheckTimer: ReturnType<typeof setTimeout> | null = null;
  // Whether the member keeps a conversation across tasks, from its watch's connection-ack.
  private memberConversation: MemberConversation = "unknown";
  // The member's tasks as the listings and the watch have shown them: where a steering
  // message to a threaded member goes.
  private readonly knownTasks = new KnownTasks();
  // Where the last line committed said steering messages go, and under which policy.
  private announcedTarget: SteeringTarget | null = null;
  private announcedConversation: MemberConversation | null = null;
  // Steering sends, chained so they reach the member in the order typed even when one
  // waits on a listing first.
  private steerChain: Promise<void> = Promise.resolve();
  // Observed tasks waiting for the live frame, oldest first. One takes it whenever it is
  // released, so a task whose events all arrived while another held the frame still renders.
  private liveWaiters: Array<() => void> = [];
  private watchEndNoticed = false;
  private detached = false;
  // With `onLeave`: set once this window has handed back, so nothing it does after reaches the host.
  private left = false;
  private leaving = false;
  // With `onLeave`: the session view shows a failure, and Ctrl+C goes straight back.
  private failedInPlace = false;

  // ── Hand-offs ──
  // The work this window's tasks handed on, as rows of the panel under the input.
  private readonly handoffs = new HandoffTracker();
  private handoffTimer: ReturnType<typeof setInterval> | null = null;
  // When `mur ps --json` was last asked where a hand-off's capsule is, and whether it still is being asked.
  private handoffReachAt = -Infinity;
  private handoffReading = false;
  // What each reachable row opens on, from the last listing that found it.
  private readonly handoffTargets = new Map<string, HandoffTarget>();
  // The observer watch on each followed child's door.
  private readonly handoffFollows = new Map<string, AbortController>();
  // Set while a hand-off's watch has the screen: this window's keys stand aside, and a
  // failure or a detach waits until the watch is left.
  private handoffOpen = false;
  private heldError: Parameters<App["showError"]> | null = null;
  private heldDetach: WatchOutcome | null = null;

  // ── Images ──
  // Every image this window's capsule returned, fetched from its door one at a time.
  private readonly attachments: AttachmentStore;
  // Whether the terminal draws images: asked the first time one is opened, never before.
  private imageSupport: Promise<ImageSupport> | null = null;
  private nextImageId = 1;

  constructor(
    private tui: TUI,
    private opts: AppOptions,
  ) {
    // `mur ps` prints schemeless addresses; connect() and checkUrlSafety() need a scheme.
    if (opts.url) {
      opts = { ...opts, url: capsuleUrl(opts.url) };
      this.opts = opts;
    }
    this.config = opts.config ?? DEFAULT_CONFIG;
    this.slash = opts.slashRegistry ?? SlashRegistry.builtinsOnly(this.config);
    // Nothing is fetched until a frame lists an attachment. The door is read at each fetch:
    // in a watch it is the member's own, with the member's token.
    this.attachments = new AttachmentStore({
      cacheDir: opts.attachmentsDir ?? defaultAttachmentsDir(),
      door: () => ({ url: this.capsule?.url, token: this.tokenOption().token }),
      fetchImpl: opts.images?.fetchImpl,
    });
    this.attachments.onChange = () => this.sessionScreen?.attachmentsChanged();
    this.conversationId = conversationIdForLaunch(opts.resume?.contextId);
    if (opts.runWizard) {
      this.wizardScreen = new WizardScreen(tui, {
        cwd: opts.workdir ?? process.cwd(),
        onComplete: (manifestPath, notes) => this.continueAfterWizard(manifestPath, notes),
        ...(opts.detectBrowser ? { detectBrowserFn: opts.detectBrowser } : {}),
        ...(opts.unconfined === true ? { unconfined: true } : {}),
      });
      this.root = this.wizardScreen;
    } else {
      this.startupScreen = this.newStartupScreen();
      this.root = this.startupScreen;
    }

    if (opts.watch) {
      // A watched member is its team's, or its card's. Ctrl-C only goes back to the team
      // (or leaves, per `watch.exit`), whatever the member is doing: it never cancels its
      // task and never stops it. No `q` binding.
      this.unregisterBindings.push(
        registerKeybinding("ctrl+c", () => {
          if (this.handoffOpen) return;
          this.detach({ kind: "detached" });
          return { consume: true };
        }),
      );
      void this.doLaunch();
      return;
    }

    this.unregisterBindings.push(registerKeybinding("ctrl+c", () => {
      // A hand-off's watch has the screen, and its own Ctrl+C goes back from it.
      if (this.handoffOpen) return;
      if (this.failedInPlace) {
        void this.quit("stop");
        return { consume: true };
      }
      // Messages waiting behind the running turn go first; the turn itself is the next press.
      if (this.queuedSends.length > 0) {
        this.cancelQueued();
        return { consume: true };
      }
      // Any turn in flight is cancelled, not only one that has already streamed: a turn
      // the capsule has accepted but not yet answered has no live frame to read. In a
      // window that joined a capsule, only a turn this window sent counts.
      const inFlight = this.opts.join
        ? this.sendsInFlight > 0
        : this.taskState.status !== "idle" || this.sendsInFlight + this.observedInFlight > 0;
      if (inFlight) {
        this.handleCancel();
        return { consume: true };
      }
      // Quitting takes two presses. Ctrl-C is one keystroke away from half the
      // shortcuts in a terminal, and losing a session to a slip is not worth
      // the keystroke it saves.
      if (this.armedQuit === "ctrl-c") {
        void this.quit("stop");
        return { consume: true };
      }
      // A capsule reached by address is not this window's to stop: the second press
      // only leaves it.
      this.armQuit(
        "ctrl-c",
        this.opts.url || this.opts.leaveOnly
          ? "Press Ctrl+C again to leave — the capsule keeps running"
          : "Press Ctrl+C again to stop the capsule",
      );
      return { consume: true };
    }));
    this.unregisterBindings.push(registerKeybinding("ctrl+s", () => {
      if (this.handoffOpen || this.sessionScreen?.modalOpen) return;
      // Sends the oldest queued message now: the running turn is cancelled, and the
      // capsule starts the next task in its queue.
      if (this.queuedSends.length === 0 || this.sendsInFlight - this.queuedSends.length <= 0) return;
      this.handleCancel(true);
      return { consume: true };
    }));
    this.unregisterBindings.push(registerKeybinding("q", () => {
      if (this.handoffOpen) return;
      // The image view and the safety panel take q themselves: it is not a way out of nexus there.
      if (this.sessionScreen?.modalOpen) return;
      // At an empty prompt q leaves, as the footer's `[q] detach` (or, in a Transit
      // chat, `[q] leave`) promises: the capsule keeps running, stops with the chat,
      // or — when nothing was said to it — the launch is undone. Like Ctrl+C it takes
      // two presses: the first only says what leaving does, and a second within
      // ARM_QUIT_MS leaves. The input is the focus, and a stray q is not worth
      // losing the window (or a turn) to. An armed Ctrl+C does not count as the
      // first press. Any other time the letter goes through untouched, so with text
      // in the prompt it types like any other; a message beginning with "q" is
      // started with a space, which the input trims from what it sends.
      if (this.inputValue === "" && this.sessionScreen?.promptTakesQuit()) {
        if (this.armedQuit !== "q") {
          this.armQuit("q", this.quitNotice());
          return { consume: true };
        }
        void this.quit(this.conversationOnly() ? "stop" : "detach");
        return { consume: true };
      }
    }));

    if (!opts.runWizard) {
      void this.doLaunch();
    }
  }

  /** The screen shown while connecting or launching. */
  private newStartupScreen(): StartupScreen {
    const address = this.opts.url ?? this.opts.watch?.target.url ?? (this.opts.leaveOnly ? this.opts.attach?.url : undefined);
    return new StartupScreen(this.tui, {
      mode: address !== undefined ? "remote" : "local",
      remoteUrl: address,
      manifestPath: this.opts.manifestPath,
    });
  }

  // ── First-run wizard ─────────────────────────────────────────────────────────

  // Mirrors continueAfterInstall(): removes the wizard, mounts a fresh
  // StartupScreen with the manifest path the wizard just wrote, and calls
  // doLaunch() — the already-TTY-gated install-prompt flow then picks up
  // installing whatever artifacts that manifest declares.
  private continueAfterWizard(manifestPath: string, notes?: WizardNotes): void {
    this.pendingWizardWarnings.push(...(notes?.warnings ?? []));
    if (this.wizardScreen) {
      this.tui.removeChild(this.wizardScreen);
      this.wizardScreen.destroy();
      this.wizardScreen = null;
    }

    this.opts.manifestPath = manifestPath;
    this.startupScreen = this.newStartupScreen();
    this.tui.addChild(this.startupScreen);
    this.tui.requestRender();

    void this.doLaunch();
  }

  // ── Startup transition ────────────────────────────────────────────────────────

  private async doLaunch(): Promise<void> {
    this.launchWarnings = [];
    this.launchWarnings.push(...this.pendingWizardWarnings.splice(0));
    this.containmentBanner = null;
    this.overlayConflict = undefined;
    this.overlayRefusal = undefined;
    this.lifecycleStatus = undefined;
    this.transport = "http";
    this.#doorToken = undefined;
    this.doorContext = undefined;
    try {
      let capsule: CapsuleHandle;

      if (this.opts.watch) {
        // Someone else's capsule, reached the way `mur ps` lists it: no URL-safety
        // warning, no manifest and no launch. The target itself, never a spread copy.
        const { target } = this.opts.watch;
        this.scope = { kind: "remote" };
        this.#doorToken = target.doorToken;
        this.doorContext = { url: target.url, via: "local", origin: this.#doorToken ? "record" : "none" };
        capsule = await connect(target.url, this.tokenOption());
      } else if (this.opts.url) {
        this.scope = { kind: "remote" };
        const urlWarning = checkUrlSafety(this.opts.url);
        if (urlWarning) this.launchWarnings.push(urlWarning);
        if (this.opts.remoteHistoryWarning) {
          this.launchWarnings.push({ title: "History unavailable", detail: this.opts.remoteHistoryWarning });
        }
        const transportRefusal = this.opts.urlDoorToken && doorTokenTransportRefusal(this.opts.url, this.opts.urlDoorToken);
        if (transportRefusal) {
          this.showError(transportRefusal);
          return;
        }
        this.#doorToken = this.opts.urlDoorToken?.token;
        this.doorContext = { url: this.opts.url, via: "url", origin: this.opts.urlDoorToken?.origin ?? "none" };
        capsule = await connect(this.opts.url, this.tokenOption());
      } else if (this.opts.attach) {
        if (this.opts.leaveOnly) {
          // Launched elsewhere: no manifest here describes it, and none is read.
          this.scope = { kind: "attached" };
        } else {
          // Its own project, so the scope is the one this manifest and config describe —
          // the capsule was launched under them, by an earlier window of this same app.
          const workdir = this.opts.workdir ?? process.cwd();
          let attachedText = "";
          try {
            attachedText = fs.readFileSync(this.opts.manifestPath ?? "murmur.yaml", "utf8");
            this.transport = readInferenceTransport(attachedText);
          } catch {
            // no readable manifest: keep the default, as the launch path does
          }
          this.scope = {
            kind: "local",
            profile: buildLaunchProfile(workdir, { sealed: !!this.opts.sealed }),
            ...(this.transport === "process" ? { harness: readHarnessGrants(attachedText) } : {}),
          };
        }
        // What mur listed for the capsule this window reattaches to. Only a listed
        // `unconfined: true` says anything; absent is unknown.
        if (this.opts.attach.unconfined === true) {
          this.scope = { kind: "unconfined", requested: false };
          this.reportedUnconfined = true;
          this.containmentBanner = containmentBanner(false, { reported: true, unconfined: true });
        }
        this.#doorToken = this.opts.attach.doorToken;
        this.doorContext = { url: this.opts.attach.url, via: "local", origin: this.#doorToken ? "record" : "none" };
        capsule = await connect(this.opts.attach.url, this.tokenOption());
      } else {
        const workdir = this.opts.workdir ?? process.cwd();
        const profile: LaunchProfile = buildLaunchProfile(workdir, { sealed: !!this.opts.sealed });
        // `--unconfined` gives up everything the profile describes: no overlay narrows the
        // manifest and no MURMUR_FILESYSTEM_ALLOW is set. The
        // manifest's own capabilities.containment is left as it is — a declared floor is
        // the capsule author's to remove, and mur refuses the launch over it.
        const unconfined = this.opts.unconfined === true;
        this.scope = unconfined ? { kind: "unconfined", requested: true } : { kind: "local", profile };

        const manifestPath = this.opts.manifestPath ?? "murmur.yaml";
        // Before anything that might run `mur install`: a manifest on the retired file
        // tool is refused as it stands, never rewritten and never installed for. An
        // unreadable one is launch()'s to report.
        let manifestText: string | undefined;
        try {
          manifestText = fs.readFileSync(manifestPath, "utf8");
        } catch {
          // skip the check
        }
        if (manifestText !== undefined && declaresRetiredFileTool(manifestText)) {
          // The constructor runs doLaunch() this far synchronously, before its caller
          // mounts `root`. Yielding once lets that happen first, so the error screen
          // replaces the startup screen rather than sitting above one mounted after it.
          await Promise.resolve();
          this.showError(retiredFileToolRefusal(manifestPath));
          return;
        }
        if ((await this.reconcileManifest(manifestPath)) === "blocked") return;
        let launchManifestPath = manifestPath;
        // A missing/unreadable manifest here is not this code's concern to report —
        // launch() below will surface the real error for it. Just skip the overlay.
        const conversationOnly = this.conversationOnly();
        // Set when a conversation-only launch could not give the capsule its lifecycle.
        let lifecycleRefusal: string | undefined;
        try {
          const originalText = fs.readFileSync(manifestPath, "utf8");
          const overlay: { text: string; changed: boolean; conflict?: string; refused?: string } = unconfined
            ? { text: originalText, changed: false }
            : applyLaunchProfileOverlay(originalText, profile);
          let lifecycleApplied = false;
          if (conversationOnly) {
            const lifecycle = applyLifecycleOverride(overlay.text, CONVERSATION_LIFECYCLE);
            lifecycleRefusal = lifecycle.refused;
            lifecycleApplied = lifecycle.refused === undefined;
            if (overlay.changed || lifecycle.changed) {
              const chatPath = chatManifestPath(manifestPath);
              try {
                fs.writeFileSync(chatPath, lifecycle.text);
                launchManifestPath = chatPath;
              } catch (err) {
                // The original goes instead. The overlay alone used to fall back silently;
                // the lifecycle never does.
                if (lifecycle.changed) {
                  lifecycleApplied = false;
                  lifecycleRefusal = `${chatPath} could not be written (${errorMessage(err)})`;
                }
              }
            }
          } else if (overlay.changed) {
            launchManifestPath = overlayManifestPath(manifestPath);
            fs.writeFileSync(launchManifestPath, overlay.text);
          }
          this.overlayConflict = overlay.conflict;
          this.overlayRefusal = overlay.refused;
          this.transport = readInferenceTransport(originalText);
          if (!unconfined) this.scope = { kind: "local", profile, ...(this.transport === "process" ? { harness: readHarnessGrants(originalText) } : {}) };
          // What was launched, read from the manifest's own text: the rewritten one is
          // reserialised YAML, which the line scanner is not written for.
          this.lifecycleStatus = readLifecycleStatus(originalText, lifecycleApplied ? { taskAcceptance: CONVERSATION_LIFECYCLE.taskAcceptance } : {});
          if (this.overlayConflict) this.launchWarnings.push({ title: "Filesystem scope narrowed", detail: this.overlayConflict });
          if (this.overlayRefusal) this.launchWarnings.push({ title: "Manifest overlay could not be applied", detail: this.overlayRefusal });
          this.launchWarnings.push(...buildLifecycleWarnings(this.lifecycleStatus));
        } catch (err) {
          // fall through with the original manifestPath and no overlay
          if (conversationOnly && lifecycleRefusal === undefined) {
            lifecycleRefusal = `${manifestPath} could not be read or rewritten (${errorMessage(err)})`;
          }
        }
        if (lifecycleRefusal !== undefined) {
          this.launchWarnings.push({
            title: "Conversation ends after one reply",
            detail:
              `nexus could not set lifecycle.task_acceptance: queue and lifecycle.after_task: sleep for this chat: ${lifecycleRefusal}. ` +
              "The capsule follows its manifest's lifecycle and may exit after its first reply.",
          });
        }

        // `--sealed` empties the shell and network grants of a WASM guest. It cannot
        // contain a harness: that process runs on the host, with the host network,
        // whatever the manifest says — so sealing this capsule would take the model's
        // tools away and confine nothing. Refused rather than half-applied.
        if (profile.sealed && this.transport === "process") {
          throw new Error(
            "--sealed cannot be applied to a capsule with inference.transport: process — the harness runs " +
              "on the host, outside anything murmur can seal, and sealing would only strip the tools the " +
              "model is offered. Relaunch without --sealed.",
          );
        }

        // A manifest that declares a tool-browser, of any scope, may grant a name only
        // ~/.nexus/bin holds (the Linux headless shell, a macOS app bundle), and both mur and
        // tool-browser look names up on the PATH `mur run` starts with.
        const browserPath = this.browserLaunchPath(launchManifestPath);
        const prevPath = process.env.PATH;

        if (unconfined) {
          // As the operator: this process's own HOME and environment, untouched. The one
          // exception is PATH for the browser tool: its grant names a link only
          // ~/.nexus/bin holds.
          if (browserPath !== undefined) process.env.PATH = browserPath;
          try {
            capsule = await launch(launchManifestPath, {
              workdir: this.opts.workdir,
              detached: !conversationOnly,
              unconfined: true,
            });
          } finally {
            if (browserPath !== undefined) restoreEnv("PATH", prevPath);
          }
          this.containmentBanner = containmentBanner(true, capsule.containment);
          this.reportedUnconfined = capsule.containment?.reported === true && capsule.containment.unconfined;
        } else {
          // The host folders murmur reports for this launch, asked on the manifest launch()
          // gets and with the --workdir it passes, so what is shown is what this launch
          // will be held to. A report that cannot be read is said so, and the launch goes
          // ahead: whether it may is murmur's to decide.
          const hostPathReport = await (this.opts.readHostPaths ?? readReportedHostPaths)({
            manifestPath: launchManifestPath,
            workdir: this.opts.workdir,
          });
          if (hostPathReport.kind === "reported") {
            const hostPaths: readonly ReportedHostPath[] = hostPathReport.paths;
            if (hostPaths.length > 0 && this.scope.kind === "local") this.scope = { ...this.scope, hostPaths };
          } else {
            this.launchWarnings.push({ title: "Host folders not read", detail: hostPathReport.reason });
          }

          // The launch runs under the real HOME, as every other launch does: murmur's own
          // grants confine the harness and its tools, so nothing is hidden behind a
          // stand-in home.
          const prevAllow = process.env.MURMUR_FILESYSTEM_ALLOW;
          process.env.MURMUR_FILESYSTEM_ALLOW = profile.filesystemAllow.join(":");
          if (browserPath !== undefined) process.env.PATH = browserPath;
          try {
            capsule = await launch(launchManifestPath, {
              workdir: this.opts.workdir,
              // Its own process group, so a capsule left running by `q` is not taken
              // down by a signal aimed at this window's group, and quitting without
              // killing it actually leaves it serving. A conversation-only capsule is
              // never left running, so it stays in this group and goes down with it.
              detached: !conversationOnly,
            });
          } finally {
            if (prevAllow === undefined) delete process.env.MURMUR_FILESYSTEM_ALLOW;
            else process.env.MURMUR_FILESYSTEM_ALLOW = prevAllow;
            if (browserPath !== undefined) restoreEnv("PATH", prevPath);
          }
          this.containmentBanner = containmentBanner(false, capsule.containment);
          if (capsule.containment?.reported === true && capsule.containment.unconfined) {
            this.reportedUnconfined = true;
            this.scope = { kind: "unconfined", requested: false };
          }
        }
        // `launch()` hands back a handle without the door token, so it is asked of `mur`
        // (`mur token`, through the SDK's listing).
        const outcome = await (this.opts.recordDoorToken ?? recordDoorToken)(capsule.sessionId);
        this.#doorToken = outcome.kind === "found" ? outcome.token : undefined;
        this.doorContext =
          outcome.kind === "found"
            ? { url: capsule.url, via: "local", origin: "record" }
            : outcome.kind === "cannot-list"
              ? { url: capsule.url, via: "local", origin: "none", cannotList: outcome.lines }
              : { url: capsule.url, via: "local", origin: "none" };
      }

      // Nothing is written here: `mur run` itself recorded this capsule before this
      // call returned, and the session picker's next `mur ps --json` lists it.
      this.transitionToSession(capsule);
    } catch (err) {
      const reason = describeError(err, this.doorContext);
      // A missing-artifacts failure can only originate from this local `mur run`
      // invocation — a --url connect never spawns a capsule process at all.
      const missingArtifacts = this.opts.url || this.opts.watch || this.opts.leaveOnly ? null : detectMissingArtifacts(reason);
      if (missingArtifacts) {
        // The interactive install prompt only makes sense with a real terminal on
        // the other end of stdin — piped/CI/scripted runs fall back to the
        // instruct-only screen unchanged from e3d05b76.
        if (process.stdin.isTTY) {
          this.showInstallPrompt(missingArtifacts);
        } else {
          this.showArtifactsMissing(missingArtifacts);
        }
      } else {
        this.showError(reason);
      }
    }
  }

  private transitionToSession(capsule: CapsuleHandle): void {
    if (this.opts.watch) {
      void this.transitionToWatch(capsule, this.opts.watch);
      return;
    }
    // The record is the spine where there is one, enriched with what this window
    // saved; where murmur keeps none, the saved turns are the whole of it.
    const resumeWorkdir = this.historyWorkdir() ?? process.cwd();
    const resumeMessages = !this.opts.resume
      ? null
      : this.opts.resume.conversation
        ? enrichPresentationHistory(
            resumeWorkdir,
            this.opts.resume.contextId,
            conversationToMessages(this.opts.resume.conversation),
          )
        : presentationHistoryMessages(resumeWorkdir, this.opts.resume.contextId);
    // Turns a window left open. Those whose capsule is this one are taken over and
    // followed; the rest ran on a capsule that has ended, and show as interrupted. Only
    // where murmur keeps no record, which holds every turn once it settles.
    const recorded = !!this.opts.resume?.conversation;
    const openWorkdir = this.opts.resume ? this.historyWorkdir() : undefined;
    // `nexus attach` only shows the turns still on this capsule, since the window that
    // sent them may still be open. A record does not hold a turn still running, so these
    // are read whether there is one or not.
    const loadsOpen = openWorkdir !== undefined && (this.opts.leaveOnly === true || !recorded);
    const openTurns = loadsOpen ? loadOpenTurns(openWorkdir, this.opts.resume!.contextId, resumeMessages ?? []) : [];
    const ofThisCapsule = openTurns.filter((turn) => turn.sessionId === capsule.sessionId);
    const adopt = this.opts.leaveOnly ? [] : ofThisCapsule;
    const shownTurns = this.opts.leaveOnly ? ofThisCapsule.filter((turn) => !this.opts.join?.skip.has(turn.taskId)) : [];
    const ofEnded = recorded ? [] : openTurns.filter((turn) => turn.sessionId !== capsule.sessionId);
    const interrupted = ofEnded.flatMap((turn) => interruptedTurnMessages(turn, openWorkdir!));
    const resumeHeaderInfo = this.opts.resume
      ? {
          sessionId: this.opts.resume.sessionId,
          messageCount: (resumeMessages ?? []).length + interrupted.length,
          attached: !!this.opts.attach,
        }
      : undefined;
    const session = new SessionScreen(
      this.tui,
      this.opts.workdir ?? process.cwd(),
      this.scope,
      resumeHeaderInfo,
      this.transport === "process" ? "subscription" : undefined,
    );
    session.onSend        = (text) => this.handleSend(text);
    session.onRespond     = (text) => this.handleRespond(text);
    session.onValueChange = (v)    => { this.inputValue = v; };
    session.setSlashSource(() => {
      this.slash.refresh();
      this.showSlashWarnings();
      return this.slash.entries();
    });
    if (this.opts.promptHistory) session.setPromptHistory(this.opts.promptHistory);
    this.wireHandoffs(session);
    this.wireImages(session);
    session.setLeaveStops(this.conversationOnly());
    session.setCtrlCLeaves(!!this.opts.url || !!this.opts.leaveOnly);

    // Swap startup → session in the TUI child list.
    this.tui.removeChild(this.startupScreen!);
    this.startupScreen!.destroy();
    this.tui.addChild(session);
    this.sessionScreen = session;
    this.capsule = capsule;
    this.tui.onRowClick = this.rowClick(session);
    this.tui.onWidthChange = () => session.reflow();
    // Every adopted turn has its queue before the watch opens, so the door's replay of
    // what it did while no window was open finds it.
    const adopted = this.registerAdoptedTurns(adopt);
    const shown = this.registerShownTurns(shownTurns);
    // Before anything is sent, so no task's opening events are missed. The
    // capsule replays its recent buffer on connect anyway, and events for tasks
    // this session neither sent nor adopted are ignored.
    this.startWatch(capsule);
    session.setConfig(this.config);
    this.showSlashWarnings();

    session.setContainmentBanner(this.containmentBanner);
    for (const warning of this.launchWarnings) session.showWarning(warning.title, warning.detail);
    session.setCapsule(capsule);

    // Replay the recorded conversation into scrollback, in order, before the
    // input area opens — this is rendering-only. The capsule's actual memory
    // comes from the context id sent on every sendTask() call together with
    // the manifest declaring lifecycle.conversation: threaded, not from
    // anything passed once at launch.
    if (resumeMessages) {
      for (const msg of resumeMessages) {
        this.messages.push(msg);
        session.addSettledMessage(msg);
        if (msg.role === "agent" && !msg.replayed) this.heldTurns.add(msg.taskId);
      }
    }
    // A turn whose capsule has ended goes into the history file at once: nothing will
    // settle it later, and it stays in scrollback from now on.
    for (const msg of interrupted) {
      this.messages.push(msg);
      session.addSettledMessage(msg);
    }
    if (interrupted.length > 0) this.persistPresentationHistory();
    for (const notice of this.opts.join?.notices ?? []) session.showSystemMessage(notice);
    if (!this.opts.watch) this.unregisterExitFlush = onProcessExit(() => this.persistOpenTurns(true));
    if (!this.opts.watch) this.startTriggers(session);
    if (adopt.length > 0 || ofEnded.length > 0) {
      // This window takes those turns over: from here the file holds those adopted, and
      // the interrupted ones leave it.
      for (const turn of [...adopt, ...ofEnded]) this.openTurnIds.add(turn.taskId);
      this.persistOpenTurns(true);
    }
    this.followAdoptedTurns(session, adopted);
    this.followShownTurns(session, shown);

    // Only poll local processes for unexpected exit; remote capsules are managed
    // externally, and a lost connection surfaces on the watch instead.
    if (!this.opts.url) {
      let probeInFlight = false;
      this.aliveTimer = setInterval(() => {
        if (probeInFlight) return;
        probeInFlight = true;
        void capsule
          .isAlive()
          .then((alive) => {
            if (!alive) this.capsuleExited(capsule);
          })
          .finally(() => { probeInFlight = false; });
      }, 2000);
    }

    this.tui.requestRender();
  }

  /**
   * The capsule's process is gone: held wakes are not sent, and the exit is said once,
   * on the error screen or in place.
   */
  private capsuleExited(capsule: CapsuleHandle): void {
    this.markCapsuleEnded(describeCapsuleExit(capsule, this.opts.attach));
    if (this.capsuleExitShown) return;
    this.capsuleExitShown = true;
    const stderrTail = capsule.stderr?.buffered.slice(-STDERR_TAIL_LINES);
    const dropped = Math.max(0, (capsule.stderr?.buffered.length ?? 0) - (stderrTail?.length ?? 0));
    this.showError(describeCapsuleExit(capsule, this.opts.attach), capsule.sessionId, stderrTail, dropped);
  }

  /**
   * From here this window's capsule has ended: the wake queue sends nothing more, says
   * each wake it holds, and ends every trigger that wakes the capsule.
   */
  private markCapsuleEnded(reason: string): void {
    if (this.capsuleEnded) return;
    this.capsuleEnded = { reason };
    this.wakeQueue?.poke();
  }

  /**
   * The session view on a watched team member: watch-only, no resume, no alive-poll.
   * With `watch.askSteer` it opens on the steer question, as if `s` had been pressed.
   *
   * It asks the door what the member is working on before opening the watch. That loses
   * nothing: a fresh watch replays the door's whole session buffer before anything live.
   */
  private async transitionToWatch(capsule: CapsuleHandle, watch: MemberWatch): Promise<void> {
    if (this.detached) return;
    // `watch.workdir` labels the header only. It never becomes `opts.workdir`, which is
    // where the presentation history would be written.
    const session = new SessionScreen(this.tui, watch.workdir ?? process.cwd(), this.scope);
    session.onSend        = (text) => this.handleSend(text);
    session.onRespond     = (text) => this.handleRespond(text);
    session.onValueChange = (v)    => { this.inputValue = v; };
    session.setSlashSource(() => {
      this.slash.refresh();
      this.showSlashWarnings();
      return this.slash.entries();
    });
    if (this.opts.promptHistory) session.setPromptHistory(this.opts.promptHistory);
    this.wireImages(session);

    if (this.startupScreen) {
      this.tui.removeChild(this.startupScreen);
      this.startupScreen.destroy();
      this.startupScreen = null;
    }
    this.tui.addChild(session);
    this.sessionScreen = session;
    this.capsule = capsule;
    this.tui.onRowClick = this.rowClick(session);
    this.tui.onWidthChange = () => session.reflow();
    session.setConfig(this.config);
    this.showSlashWarnings();
    session.setCapsule(capsule);

    // The phase the line draws and the one App acts on start the same, so a `y` here
    // steers exactly as it does after `s`.
    this.watchPhase = watch.askSteer ? "confirm" : "watching";
    session.setWatch({
      phase: this.watchPhase,
      member: watch.member,
      requestPending: false,
      canSwitch: watch.nextMember !== undefined,
      owner: watchOwnerOf(watch),
      exit: watch.exit ?? "team",
      steer: this.steerContext(),
    });
    session.onSteerRequested = () => {
      this.setWatchPhase("confirm");
      if (this.memberConversation === "threaded") this.refreshSteerQuestion();
    };
    session.onSteerConfirmed = () => {
      const { conversation, target } = this.steerContext();
      session.showSystemMessage(steeringStartLine(watch.member, conversation, target, watchOwnerOf(watch)));
      this.announcedTarget = target;
      this.announcedConversation = conversation;
      this.setWatchPhase("steering");
      if (this.pendingRequest) {
        this.showRequest(session, this.pendingRequest.prompt, this.pendingRequest.screenshot);
        this.requestShown = true;
      }
    };
    session.onSteerDeclined = () => this.setWatchPhase("watching");
    session.onBack = () => this.detach({ kind: "detached" });
    session.onSwitch = () => this.switchMember();
    this.wireHandoffs(session);
    // What Tab passed over to get here opens this window, ahead of the arrival block.
    for (const line of watch.skipped ?? []) session.showSystemMessage(line);
    this.tui.requestRender();

    let arrival: string[];
    try {
      const tasks = await capsule.listTasks(undefined, this.tokenOption());
      this.knownTasks.noteListing(tasks);
      arrival = formatArrival(watch.member, watch.formationId, tasks, new Date());
    } catch (err) {
      arrival = formatArrival(watch.member, watch.formationId, { error: describeError(err, this.doorContext) }, new Date());
    }
    if (this.detached) return;
    session.showSystemMessage(arrival.join("\n"));
    this.startWatch(capsule);
    this.tui.requestRender();
  }

  /** Moves a watch to `phase`, redrawing its line with whether a question is waiting. */
  private setWatchPhase(phase: WatchPhase): void {
    const watch = this.opts.watch;
    if (!watch) return;
    this.watchPhase = phase;
    this.sessionScreen?.setWatch({
      phase,
      member: watch.member,
      requestPending: this.pendingRequest !== null,
      canSwitch: watch.nextMember !== undefined,
      owner: watchOwnerOf(watch),
      exit: watch.exit ?? "team",
      steer: this.steerContext(),
    });
    this.tui.requestRender();
  }

  /** What steering this watch's member means now: its policy, and where a message would go. */
  private steerContext(): SteerContext {
    return {
      conversation: this.memberConversation,
      target: this.knownTasks.target(this.memberConversation, this.conversationId),
    };
  }

  /**
   * Asks the door again what the member's tasks are, so a threaded member's steering
   * goes to the conversation it is in now. Resolves with why it could not, never throws.
   */
  private async refreshKnownTasks(): Promise<string | undefined> {
    const capsule = this.capsule;
    if (!capsule) return undefined;
    try {
      this.knownTasks.noteListing(await capsule.listTasks(undefined, this.tokenOption()));
      return undefined;
    } catch (err) {
      return describeError(err, this.doorContext);
    }
  }

  /** Lists the member's tasks afresh and redraws the steer question, if it is still asked. */
  private refreshSteerQuestion(): void {
    void this.refreshKnownTasks().then(() => {
      if (!this.detached && this.watchPhase === "confirm") this.setWatchPhase("confirm");
    });
  }

  /**
   * Tab while watching: hands the watch to the next running member, without going back
   * through the team's list, or says there is none and stays. Never while asking or
   * steering, so a half-typed message is never thrown away. The members passed over
   * because their process has ended are said on the window opened next, through the
   * switch's `skipped`; with no one to switch to, they are said here, before the line
   * that says so.
   */
  private switchMember(): void {
    const watch = this.opts.watch;
    if (!watch?.nextMember || watch.formationId === null || this.detached || this.watchPhase !== "watching") return;
    // The listing is as old as the team view's last round, so each candidate's process is
    // read now: one that has ended is passed over, until the walk comes back round.
    const tried = new Set<string>();
    const skipped: string[] = [];
    for (let candidate = watch.nextMember(); candidate !== undefined; candidate = watch.nextMember(candidate)) {
      const { sessionId } = candidate.record;
      if (sessionId === watch.target.sessionId || tried.has(sessionId)) break;
      tried.add(sessionId);
      let proc: ReturnType<typeof freshProcessState>;
      try {
        proc = freshProcessState(candidate.record);
      } catch {
        proc = { kind: "unverified", reason: "its process could not be checked" };
      }
      if (proc.kind !== "gone") {
        this.detach({ kind: "switch", to: candidate, skipped });
        return;
      }
      skipped.push(skippedEndedLine(memberLabel(candidate), proc.reason));
    }
    for (const line of skipped) this.sessionScreen?.showSystemMessage(line);
    this.sessionScreen?.showSystemMessage(noOneToSwitchToLine(watch.formationId));
    this.tui.requestRender();
  }

  /** Forgets `taskId`'s question once a later status says it is no longer waiting. */
  private clearPendingRequest(taskId: string): void {
    if (this.pendingRequest?.taskId !== taskId) return;
    this.pendingRequest = null;
    if (this.requestShown) {
      this.requestShown = false;
      this.sessionScreen?.hideInputRequired();
      this.sessionScreen?.setInputMode("active");
    }
    this.setWatchPhase(this.watchPhase);
  }

  /**
   * Leaves a watch, once: closes the watch, takes this window's screens, history,
   * focus and keybindings off the TUI, and tells the host how it ended. Nothing is
   * cancelled, stopped, recorded or exited — the member carries on with its team.
   */
  private detach(outcome: WatchOutcome): void {
    const watch = this.opts.watch;
    if (!watch || this.detached) return;
    // A hand-off's watch has the screen: this one is left once that one is.
    if (this.handoffOpen) {
      this.heldDetach ??= outcome;
      return;
    }
    this.detached = true;
    this.stopHandoffs();
    this.stopTriggers();

    this.releaseScreens();
    watch.onDetach(outcome);
  }

  // ── Error handling ────────────────────────────────────────────────────────────

  // Launch warnings belong to a launch that failed; once a session screen has been
  // up they are already in its scrollback.
  private failureWarnings(): readonly LaunchWarning[] {
    return this.sessionScreen ? [] : this.launchWarnings;
  }

  private showError(reason: string, sessionId?: string, stderrTail?: readonly string[], stderrDropped?: number): void {
    // A hand-off's watch has the screen: said once that watch is left.
    if (this.handoffOpen) {
      this.heldError ??= [reason, sessionId, stderrTail, stderrDropped];
      return;
    }
    if (this.aliveTimer) { clearInterval(this.aliveTimer); this.aliveTimer = null; }
    if (this.opts.watch) {
      // Never an ErrorScreen: it exits the process on any key, and this window is only
      // a view inside a host. The failure is said in place, or handed back to the host.
      if (this.detached) return;
      if (this.sessionScreen) {
        this.sessionScreen.showRefusal(reason);
        this.sessionScreen.showSystemMessage(exitLine(this.opts.watch.exit));
        this.tui.requestRender();
      } else {
        this.detach({ kind: "failed", reason });
      }
      return;
    }
    // A local `mur` refusal gets a plain-language headline above mur's own message;
    // a --url capsule's failure is not mur's to explain.
    const headline = this.opts.url ? undefined : explainMurFailure(reason);
    if (this.opts.onLeave) {
      // Never an ErrorScreen here either: it exits the process. Said in place once the
      // session is up, else handed back with what the screen would have said.
      if (this.left) return;
      if (this.sessionScreen) {
        this.sessionScreen.showRefusal(reason);
        this.sessionScreen.showSystemMessage("Ctrl+C to go back to triage.");
        this.failedInPlace = true;
        this.tui.requestRender();
      } else {
        this.leave({ kind: "failed", reason: headline ? `${headline}\n${reason}` : reason });
      }
      return;
    }
    // Each wake the ended capsule was not sent, with where its message was saved.
    const warnings = [...this.failureWarnings(), ...this.endedWakeWarnings.splice(0)];
    this.errorScreen = new ErrorScreen(
      this.tui, reason, sessionId, this.opts.manifestPath, stderrTail, warnings, stderrDropped, headline,
    );
    // Leaving the session this way stops its triggers, as every way out does.
    this.stopTriggers();

    // Remove whichever screen is currently active.
    if (this.sessionScreen) {
      this.tui.removeChild(this.sessionScreen);
      this.sessionScreen = null;
    } else {
      this.tui.removeChild(this.startupScreen!);
      this.startupScreen!.destroy();
    }

    this.tui.addChild(this.errorScreen);
    this.tui.requestRender();
  }

  private showArtifactsMissing(artifacts: string[]): void {
    if (this.aliveTimer) { clearInterval(this.aliveTimer); this.aliveTimer = null; }
    const instruction = buildInstallInstruction(this.opts.manifestPath ?? "murmur.yaml", process.cwd());
    if (this.opts.onLeave) {
      this.leave({ kind: "failed", reason: artifactsMissingReason(artifacts, instruction) });
      return;
    }
    this.artifactsMissingScreen = new ArtifactsMissingScreen(this.tui, artifacts, instruction, this.failureWarnings());

    // Remove whichever screen is currently active.
    if (this.sessionScreen) {
      this.tui.removeChild(this.sessionScreen);
      this.sessionScreen = null;
    } else {
      this.tui.removeChild(this.startupScreen!);
      this.startupScreen!.destroy();
    }

    this.tui.addChild(this.artifactsMissingScreen);
    this.tui.requestRender();
  }

  private showInstallPrompt(artifacts: string[]): void {
    if (this.aliveTimer) { clearInterval(this.aliveTimer); this.aliveTimer = null; }
    const manifestPath = this.opts.manifestPath ?? "murmur.yaml";
    const cwd = process.cwd();
    const instruction = buildInstallInstruction(manifestPath, cwd);
    if (this.opts.onLeave) {
      this.leave({ kind: "failed", reason: artifactsMissingReason(artifacts, instruction) });
      return;
    }
    this.installPromptScreen = new InstallPromptScreen(this.tui, {
      artifacts,
      instruction,
      cwd: resolveInstallCwd(manifestPath, cwd),
      warnings: this.failureWarnings(),
      onInstalled: () => this.continueAfterInstall(),
    });

    // Remove whichever screen is currently active.
    if (this.sessionScreen) {
      this.tui.removeChild(this.sessionScreen);
      this.sessionScreen = null;
    } else {
      this.tui.removeChild(this.startupScreen!);
      this.startupScreen!.destroy();
    }

    this.tui.addChild(this.installPromptScreen);
    this.tui.requestRender();
  }

  private githubToolPaths(manifestPath: string): GithubTokenScreenPaths {
    const dir = path.dirname(manifestPath);
    return {
      manifestPath,
      instructionsPath: path.join(dir, "instructions.md"),
      lockPath: path.join(dir, "murmur.lock"),
    };
  }

  /**
   * The one place a launch rewrites the project's manifest, and the
   * instructions.md beside it, in place. It reads each file once, applies these
   * edits in order, and writes each at most once, only when its text changed:
   *
   * - adds `inference.instruction_files` when the `inference:` block has none
   *   (reconcileInstructionFiles); one it cannot edit becomes a launch warning;
   * - on `transport: process` with a driver nexus knows, adds the `capabilities.harness.paths`
   *   and `capabilities.network.allow` entries the driver declares its harness needs, when
   *   the manifest grants neither (reconcileHarnessGrant); mur refuses the launch with
   *   E-CAP-021 otherwise. A need it cannot grant becomes a launch warning;
   * - on an unconfined launch only, adds a `murmur/hook-command-guard` entry with
   *   the README's example rules when the manifest declares no command guard
   *   (commandGuard.ts), pinned at the version `mur install` wrote to murmur.lock,
   *   behind a "Command guard added" notice. A guard already declared, under any
   *   scope and with any config, is left exactly as it is and never installed for.
   *   When the guard cannot be added (an `artifacts:` list nexus does not edit, or
   *   a failed install) the launch is blocked on the error screen and nothing is
   *   written, not even the instruction-files edit;
   * - adds the commit-attribution section to instructions.md when it lacks it
   *   (reconcileCommitAttribution), on every path, GitHub or not;
   * - adds/updates the `murmur/tool-github` entry from the current git remote and
   *   GITHUB_TOKEN resolution state, then gates the launch if the (possibly
   *   just-updated) manifest declares the entry but the token does not resolve.
   *
   * instructions.md is only ever edited, never created: a project without one
   * keeps having none.
   *
   * Adding the entry first runs `mur install murmur/tool-github`, and writes the
   * version mur pinned. When that install fails, no entry is written: the launch goes
   * on without the tool behind a "GitHub tool not added" warning, and the next launch
   * tries again. A manifest that already has the entry never runs `mur install` here.
   *
   * `checkGithubToken` is called at most once per invocation, and only when there is
   * something for it to decide: either the manifest already has the entry (so a
   * failing token must gate the launch) or a GitHub remote was just detected (so a
   * resolving token decides whether to add it). A manifest with no entry in a
   * non-GitHub workdir never calls it at all.
   */
  private async reconcileManifest(manifestPath: string): Promise<"continue" | "blocked"> {
    let original: string;
    try {
      original = fs.readFileSync(manifestPath, "utf8");
    } catch {
      return "continue"; // launch() itself will surface the real missing-manifest error
    }
    const writeManifest = (text: string): void => {
      if (text !== original) fs.writeFileSync(manifestPath, text);
    };

    const files = reconcileInstructionFiles(original);
    if (files.refused !== undefined) this.launchWarnings.push(instructionFilesWarning(manifestPath, files.refused));
    const grant = reconcileHarnessGrant(files.text);
    if (grant.refused !== undefined) this.launchWarnings.push(harnessGrantWarning(manifestPath, grant.refused));
    let manifestText = grant.text;

    if (this.opts.unconfined === true) {
      const guard = await this.reconcileCommandGuard(manifestPath, manifestText);
      if (guard === "blocked") return "blocked";
      manifestText = guard;
    }

    const instructionsPath = path.join(path.dirname(manifestPath), "instructions.md");
    let originalInstructions: string | undefined;
    try {
      originalInstructions = fs.readFileSync(instructionsPath, "utf8");
    } catch {
      originalInstructions = undefined;
    }
    const writeInstructions = (text: string | undefined): void => {
      if (originalInstructions !== undefined && text !== undefined && text !== originalInstructions) {
        fs.writeFileSync(instructionsPath, text);
      }
    };
    const instructionsText =
      originalInstructions === undefined ? undefined : reconcileCommitAttribution(originalInstructions).text;

    const workdir = this.opts.workdir ?? process.cwd();
    const repo = detectGithubRemote(workdir);
    const hadEntry = manifestHasGithubTool(manifestText);
    if (!repo && !hadEntry) {
      writeManifest(manifestText);
      writeInstructions(instructionsText);
      return "continue";
    }

    const tokenResult = checkGithubToken();

    let version: string | undefined;
    if (!hadEntry && repo && tokenResult.ok) {
      const resolution = await resolveGithubToolVersion(
        resolveInstallCwd(manifestPath, process.cwd()),
        this.opts.installArtifact ?? runInstallArtifact,
      );
      if (!resolution.ok) {
        this.launchWarnings.push(githubToolInstallWarning(resolution));
        writeManifest(manifestText);
        writeInstructions(instructionsText);
        return "continue";
      }
      version = resolution.version;
    }

    const reconciled = reconcileGithubTool({
      manifestText,
      instructionsText: instructionsText ?? "",
      repo,
      tokenResolves: tokenResult.ok,
      version,
    });

    writeManifest(reconciled.manifestText);
    writeInstructions(instructionsText === undefined ? undefined : reconciled.instructionsText);

    if (!manifestHasGithubTool(reconciled.manifestText) || tokenResult.ok) return "continue";

    if (process.stdin.isTTY) {
      this.showGithubTokenScreen(this.githubToolPaths(manifestPath), tokenResult);
    } else {
      this.showError(`${tokenResult.reason}\n\n${tokenResult.hint}`);
    }
    return "blocked";
  }

  /**
   * reconcileManifest's command-guard step: the manifest text with the guard added,
   * the text unchanged when one is declared, or "blocked" after showing why the guard
   * could not be added. Writes nothing itself.
   */
  private async reconcileCommandGuard(manifestPath: string, manifestText: string): Promise<string | "blocked"> {
    const list = findDeclaredArtifacts(manifestText);
    if (!list.ok) {
      // Possibly before doLaunch's first await: yield so the error screen replaces a
      // startup screen that is already mounted (see the retired-file-tool refusal).
      await Promise.resolve();
      this.showError(commandGuardRefusal(manifestPath, `nexus cannot add an entry to its artifacts: list: ${list.reason}`));
      return "blocked";
    }
    if (manifestDeclaresCommandGuard(list.items)) return manifestText;

    const resolution = await resolveLockedVersion(
      COMMAND_GUARD_ARTIFACT,
      resolveInstallCwd(manifestPath, process.cwd()),
      this.opts.installArtifact ?? runInstallArtifact,
    );
    if (!resolution.ok) {
      this.showError(commandGuardRefusal(manifestPath, commandGuardInstallCause(resolution)));
      return "blocked";
    }
    const added = addCommandGuardDeclaration(manifestText, resolution.version);
    if (!added.ok) {
      // The list was readable and held no guard a moment ago; the text has not changed.
      this.showError(commandGuardRefusal(manifestPath, "nexus could not add an entry to its artifacts: list"));
      return "blocked";
    }
    this.launchWarnings.push({
      title: COMMAND_GUARD_ADDED_TITLE,
      detail: commandGuardAddedNotice(manifestPath, resolution.version),
    });
    return added.text;
  }

  private showGithubTokenScreen(paths: GithubTokenScreenPaths, failure: { reason: string; hint: string }): void {
    if (this.aliveTimer) { clearInterval(this.aliveTimer); this.aliveTimer = null; }
    if (this.opts.onLeave) {
      this.leave({ kind: "failed", reason: `${failure.reason}\n\n${failure.hint}` });
      return;
    }
    this.githubTokenScreen = new GithubTokenScreen(this.tui, {
      paths,
      reason: failure.reason,
      hint: failure.hint,
      warnings: this.failureWarnings(),
      onResolved: () => this.continueAfterGithubToken(),
      onRemoved: () => this.continueAfterGithubToken(),
    });

    // Remove whichever screen is currently active.
    if (this.sessionScreen) {
      this.tui.removeChild(this.sessionScreen);
      this.sessionScreen = null;
    } else {
      this.tui.removeChild(this.startupScreen!);
      this.startupScreen!.destroy();
    }

    this.tui.addChild(this.githubTokenScreen);
    this.tui.requestRender();
  }

  // Mirrors continueAfterInstall(): the token now resolves, or the entry is gone —
  // either way the next reconcileManifest() call inside doLaunch() will not gate
  // again, so a plain relaunch is enough.
  private continueAfterGithubToken(): void {
    if (this.githubTokenScreen) {
      this.tui.removeChild(this.githubTokenScreen);
      this.githubTokenScreen.destroy();
      this.githubTokenScreen = null;
    }

    this.startupScreen = this.newStartupScreen();
    this.tui.addChild(this.startupScreen);
    this.tui.requestRender();

    void this.doLaunch();
  }

  // Called once `mur install` (run from the interactive prompt) exits 0 — continues
  // straight into a working session without a second `nexus` invocation, by mounting
  // a fresh StartupScreen and re-running doLaunch() in this same process.
  private continueAfterInstall(): void {
    if (this.installPromptScreen) {
      this.tui.removeChild(this.installPromptScreen);
      this.installPromptScreen.destroy();
      this.installPromptScreen = null;
    }

    this.startupScreen = this.newStartupScreen();
    this.tui.addChild(this.startupScreen);
    this.tui.requestRender();

    void this.doLaunch();
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────────

  /**
   * Leaves, and decides what becomes of the capsule.
   *
   * `detach` leaves it serving on its own port for a later window to pick up, which
   * is what `q` means: the window is over, the workspace is not, and a turn still
   * running goes on in the capsule. `stop` ends it, which is what Ctrl-C means. The
   * difference is only ever about the capsule — this process exits either way. What
   * the next window shows depends on the transport: on `http` murmur's conversation
   * record holds every turn once it settles; on `process` there is no such record,
   * so the presentation history holds the settled turns and the open-turns file
   * (written first thing below) holds the ones still running. A later window on the
   * same capsule picks those up from the door's replay; one on a new capsule shows
   * them as interrupted.
   *
   * A window that never said anything is the exception: there is no turn and no
   * workspace, so `detach` would leave a process and a port
   * serving a conversation that does not exist. Those are invisible afterwards —
   * a capsule that ran no task names no context, so no row in the resume list ever
   * accounts for it — and they accumulate one per window opened and closed. Such a
   * launch is undone instead of detached.
   */
  async quit(mode: "detach" | "stop" = "stop"): Promise<void> {
    // Not this window's capsule to stop, however it is left.
    if (this.opts.leaveOnly) mode = "detach";
    this.stopHandoffs();
    this.stopTriggers();
    // Before the capsule is detached or stopped: whatever happens to it, the next
    // window finds the turns this one had open.
    this.persistOpenTurns(true);
    // A watched member is not this window's to detach from or stop, and leaving a watch
    // goes back to the host rather than out of the process.
    if (this.opts.watch) {
      this.detach({ kind: "detached" });
      return;
    }
    if (this.opts.onLeave) {
      if (this.left || this.leaving) return;
      this.leaving = true;
    }
    // What would be written to stderr on the way out; handed to `onLeave` instead when set.
    const lines: string[] = [];
    try {
      // Close the watch first: killing the capsule ends the connection anyway,
      // and an abort here keeps that from surfacing as a transport error.
      this.watchController?.abort();
      this.watchController = null;
      if (!this.capsule) return;

      if (mode === "detach" && !this.leavesNothingBehind()) {
        this.capsule.detach();
        return;
      }

      // A reattached capsule is nobody's child here, so the handle has nothing to
      // signal: stop it by the pid Murmur's running registry recorded instead.
      // A window reached with `--url` only leaves, even when the catalog found the
      // capsule running: its Ctrl+C says so, and the capsule may be a `mur run`
      // someone else started.
      if (this.opts.attach && !this.opts.url) {
        // The target itself, never a spread copy: its door token is non-enumerable.
        const report = await stopCapsuleByMethod(this.opts.attach);
        lines.push(report.line);
      } else {
        const sessionId = this.capsule.sessionId;
        const undoLaunch = this.leavesNothingBehind();
        await this.capsule.kill();
        // Nothing was said: mur removes everything it kept for the session, which leaves no trace at all.
        const leftInPlace = undoLaunch
          ? discardSessionRecords(this.opts.workdir ?? process.cwd(), sessionId)
          : undefined;
        if (leftInPlace) lines.push(...leftInPlace);
      }
    } finally {
      if (this.opts.onLeave) {
        this.leave({ kind: "quit", lines });
      } else {
        if (lines.length > 0) {
          // Off the alt screen first, or the restore on exit wipes what is written.
          this.tui.stop();
          process.stderr.write(lines.join("\n") + "\n");
        }
        process.exit(0);
      }
    }
  }

  /**
   * Hands back to the `onLeave` host, once: stops this window's timers and watch,
   * takes its screens, history, focus and keybindings off the TUI, then tells the
   * host how it ended. The capsule has already been dealt with by the caller.
   */
  private leave(leave: AppLeave): void {
    const onLeave = this.opts.onLeave;
    if (!onLeave || this.left) return;
    this.left = true;
    this.stopHandoffs();
    this.stopTriggers();
    // Before the queues close: the turns are still open on the capsule.
    this.closeOpenTurns();

    if (this.aliveTimer) { clearInterval(this.aliveTimer); this.aliveTimer = null; }
    if (this.armedQuitTimer) { clearTimeout(this.armedQuitTimer); this.armedQuitTimer = null; }
    this.armedQuit = null;
    this.releaseScreens();
    onLeave(leave);
  }

  /** Ends the watch and the queues, and takes every screen, key binding and history row off the TUI. */
  private releaseScreens(): void {
    this.watchController?.abort();
    this.watchController = null;
    for (const queue of this.taskQueues.values()) queue.close();
    this.taskQueues.clear();
    this.liveWaiters = [];

    if (this.sessionScreen) {
      this.sessionScreen.clearLiveTask();
      this.sessionScreen.stopTimers();
      this.tui.removeChild(this.sessionScreen);
      this.sessionScreen = null;
    }
    if (this.startupScreen) {
      this.tui.removeChild(this.startupScreen);
      this.startupScreen.destroy();
      this.startupScreen = null;
    }
    this.tui.replaceHistory([]);
    this.tui.setFocus(null);
    this.tui.onRowClick = null;
    this.tui.onWidthChange = null;
    for (const unregister of this.unregisterBindings.splice(0)) unregister();
  }

  /**
   * Whether this window's capsule is worth leaving running.
   *
   * Nothing said means nothing to come back to. A resumed window counts what it
   * replayed, so continuing a conversation and saying nothing further still leaves
   * the capsule serving it. Only a capsule this window launched is ever undone:
   * an empty window is no reason to end one it merely attached to, or a remote one
   * it does not own.
   */
  private conversationOnly(): boolean {
    return this.opts.conversationOnly === true && !this.opts.watch && !this.opts.url;
  }

  private leavesNothingBehind(): boolean {
    if (this.opts.watch) return false;
    return this.messages.length === 0 && !this.opts.attach && !this.opts.url;
  }

  /**
   * `{ token }` for this window's door when it has one, else `{}` — spread into every
   * door call, so a window without a token asks exactly what it always has.
   */
  private tokenOption(): { token?: string } {
    const token = this.#doorToken;
    return typeof token === "string" && token !== "" ? { token } : {};
  }

  // ── Input handlers ────────────────────────────────────────────────────────────

  /**
   * The task Ctrl+C cancels: the live one, else the running open turn, else the first
   * open one. `undefined` while the capsule has not yet named the turn.
   */
  private cancellableTaskId(): string | undefined {
    if (this.taskState.status !== "idle" && !this.observedTasks.has(this.taskState.taskId)) return this.taskState.taskId;
    const open = [...this.openTurns.values()];
    return (open.find((turn) => turn.state === "running") ?? open[0])?.taskId;
  }

  /** Drops every message waiting in the queue and cancels its task at the capsule. */
  private cancelQueued(): void {
    const entries = this.queuedSends.splice(0);
    this.showQueuedSends();
    for (const entry of entries) {
      entry.discarded = true;
      if (entry.taskId !== undefined) this.cancelQueuedTask(entry.taskId);
    }
    this.tui.showNotice(
      `  \x1b[2m${entries.length === 1 ? "Queued message discarded" : `${entries.length} queued messages discarded`}\x1b[0m`,
      3000,
    );
    this.tui.requestRender();
  }

  private cancelQueuedTask(taskId: string): void {
    this.capsule?.cancelTask(taskId, this.tokenOption()).catch(() => {
      // The terminal event settles the task; a refused cancel leaves it queued and running as before.
    });
  }

  /** `force` is Ctrl+S: cancels the running turn so the queue moves on, and never quits. */
  private handleCancel(force = false): void {
    // A watched member's task is its team's to cancel, never this window's.
    if (this.opts.watch) return;
    if (this.cancelling) {
      if (!force) void this.quit("stop");
      return;
    }
    const taskId = this.cancellableTaskId();
    if (taskId === undefined) {
      this.tui.showNotice("  \x1b[2mThe capsule has not accepted the turn yet — press Ctrl+C again\x1b[0m", 3000);
      return;
    }

    this.cancelling = true;
    this.capsule
      ?.cancelTask(taskId, this.tokenOption())
      .then((result) => {
        if (result.residue.length > 0) {
          this.sessionScreen?.showResidue(result.residue);
        } else if (!result.residueSupported && !this.residueUnsupportedNoted) {
          this.residueUnsupportedNoted = true;
          this.sessionScreen?.showResidueUnsupported();
        }
      })
      .catch((err: unknown) => {
        if (err instanceof A2ATaskNotCancelableError) return;
        // Any other cancelTask() failure isn't fatal either — the runtime's own
        // terminal stream event is what settles the transcript, not this RPC's
        // outcome, so there's nothing to surface here.
      })
      .finally(() => {
        this.cancelling = false;
      });
  }

  private handleSend(message: string): void {
    if (message.trim() === "") return;
    if (!this.capsule || !this.sessionScreen) return;
    // Watch-only: nothing typed reaches the member until the user has chosen to steer.
    if (this.opts.watch && this.watchPhase !== "steering") return;

    if (message.startsWith("/")) {
      this.runSlashCommand(message);
      return;
    }

    if (this.opts.watch) {
      this.sendSteering(message);
      return;
    }

    this.submitMessage(message);
  }

  /**
   * Sends `text` as this window's next message. `invocation` puts a compact row in
   * the transcript instead of the text, and `notes` go under that row when it is
   * committed.
   */
  private submitMessage(
    text: string,
    invocation?: SlashInvocation,
    notes?: readonly string[],
    wakeOutcome?: (outcome: WakeOutcome) => void,
  ): void {
    if (!this.sessionScreen) return;
    const userMsg: UserEntry = { id: `u-${++this.msgCounter}`, role: "user", text, ...(invocation ? { invocation } : {}) };
    const entry: QueuedSend = {
      text,
      userMsg,
      ...(invocation ? { invocation } : {}),
      ...(notes?.length ? { notes } : {}),
      ...(wakeOutcome ? { wakeOutcome } : {}),
    };

    // Handed to the capsule immediately, whatever is running: with
    // lifecycle.task_acceptance: queue it accepts a task while one is in
    // progress and works through them in order.
    // Behind another client's work counts as waiting too.
    const startsNow = this.sendsInFlight === 0 && !(this.opts.join && this.observedInFlight > 0);
    this.sendsInFlight++;
    // Once the capsule is known to send prompts, a joined window puts its own message in
    // where its task starts: another client's may be running ahead of it.
    if (startsNow && this.opts.join && this.promptsSeen) entry.heldForOrder = true;
    if (startsNow && !entry.heldForOrder) {
      // Nothing ahead of it, so it is not queued behind anything — it goes into
      // the transcript now, before the line reporting the turn it starts. Held
      // back until the first event, it appeared *after* that line, and what the
      // developer had just typed arrived second.
      this.commitUserMessage(userMsg, entry.notes);
    } else {
      // Genuinely waiting its turn. It stays out of the transcript until the
      // capsule starts it, so the transcript reads in the order things ran
      // rather than the order they were typed.
      this.queuedSends.push(entry);
      this.showQueuedSends();
    }
    this.tui.requestRender();
    this.startTask(entry);
  }

  /**
   * Opens the single `watchSession` connection and fans its events out to the
   * task that owns each one.
   *
   * This is an observer connection: it submits no task and a task's `final:true`
   * ends that task rather than this connection, which is what lets several tasks
   * be followed while the capsule works through its queue. `streamTask`
   * cannot do that — the capsule closes it on the first final it forwards,
   * whichever task that belonged to.
   */
  private startWatch(capsule: CapsuleHandle): void {
    const controller = new AbortController();
    this.watchController = controller;

    void (async () => {
      try {
        for await (const event of capsule.watchSession({ signal: controller.signal, ...this.tokenOption() })) {
          this.routeWatchEvent(event);
        }
        if (this.opts.watch && !controller.signal.aborted) this.watchOver();
      } catch (err) {
        if (controller.signal.aborted) return; // ordinary shutdown
        if (this.opts.watch) {
          this.watchOver(describeError(err, this.doorContext));
          return;
        }
        this.showError(describeError(err, this.doorContext), capsule.sessionId);
      }
    })();
  }

  /**
   * A watch whose connection ended or failed without being asked to: the member's
   * process is checked at once. Gone, the member has ended and the window goes back to
   * the team; still there (or not verifiable), the end is said and the view stays.
   */
  private watchOver(reason?: string): void {
    const watch = this.opts.watch;
    if (!watch || this.detached) return;
    let proc: ReturnType<typeof freshProcessState>;
    try {
      proc = freshProcessState(watch.target);
    } catch {
      proc = { kind: "unverified", reason: "its process could not be checked" };
    }
    if (proc.kind === "gone") {
      this.detach({ kind: "ended", reason: proc.reason });
      return;
    }
    // Its process is still there, so it has not shut down: only the watch is over.
    this.endWatch(reason ?? "its door closed the watch");
  }

  /**
   * A watch whose connection is over, said once. The view stays up, with what it
   * showed, until the user goes back to the team.
   */
  private endWatch(reason?: string): void {
    const watch = this.opts.watch;
    if (!watch || this.detached) return;
    for (const queue of this.taskQueues.values()) queue.close();
    this.taskQueues.clear();
    // Delivered, and no event is left to put them in: they go in now.
    for (const entry of this.steerSends.values()) this.commitSteering(entry);
    this.steerSends.clear();
    if (this.watchEndNoticed) return;
    this.watchEndNoticed = true;
    this.sessionScreen?.showSystemMessage(closedNotice(watch.member, reason, watch.exit).join("\n"));
    this.tui.requestRender();
  }

  /** `held` marks an event routed before, then held back while a send was unanswered. */
  private routeWatchEvent(event: A2AEvent, held = false): void {
    if (event.type === "CapsuleClosedEvent") {
      // The alive-poll would find this too, a beat later; this is the capsule
      // saying so itself.
      for (const queue of this.taskQueues.values()) queue.close();
      this.taskQueues.clear();
      // A watched member that shut down is gone from its team: back to the list, whatever the phase.
      if (this.opts.watch) this.detach({ kind: "ended", reason: CLOSED_REASON });
      else this.markCapsuleEnded(CLOSED_REASON);
      return;
    }
    if (event.type === "TaskUnknownEvent") return;
    // The windows belong to the login, not to a task, so a report from any task
    // counts (another client's, or one replayed on attach or watch), and it never
    // enters a task queue.
    if (event.type === "TaskQuotaEvent") {
      this.sessionScreen?.applyQuotaReport(event.windows);
      this.tui.requestRender();
      return;
    }

    // Session-level frames belong to no task: narrow structurally on shape,
    // not by naming every session-event type, so a future addition to
    // A2AEvent without a taskId keeps compiling here instead of breaking the
    // build the way SessionLaggedEvent just did.
    if (event.type === "SessionAckEvent" && this.opts.watch) {
      this.noteMemberConversation(event.conversationMode, this.opts.watch);
      return;
    }

    if (!("taskId" in event)) {
      // A fresh watch (no Last-Event-ID) replays the door's session buffer from its
      // start, and is sent a gap first when that buffer no longer starts at the
      // session's first event — the door holds a bounded number of them. The SDK's doc
      // comment saying a gap arrives only on a resumed watch is wrong. A window that
      // owns its capsule shows only its own tasks, so a gap in others' history is not
      // worth a line; a watch says it, since what it replays is all it shows.
      if (event.type === "SessionGapEvent" && this.opts.watch) {
        this.sessionScreen?.showSystemMessage(gapNotice(this.opts.watch.member));
        this.tui.requestRender();
      }
      const join = this.opts.join;
      if (event.type === "SessionGapEvent" && join && !this.joinGapSaid && (join.missing > 0 || join.running)) {
        this.joinGapSaid = true;
        this.sessionScreen?.showSystemMessage(JOIN_GAP_NOTICE);
        this.tui.requestRender();
      }
      if (event.type === "SessionLaggedEvent") {
        this.tui.showNotice(
          `  \x1b[38;5;214m⚠\x1b[0m \x1b[2mConnection lagged: missed ${event.missed} frame${event.missed === 1 ? "" : "s"}\x1b[0m`,
        );
      }
      return;
    }

    // Before the skip below, so that the replayed prompt of a saved turn counts.
    if (event.type === "TaskPromptEvent") this.promptsSeen = true;

    // A task this session did not send: another client's, or a replayed event
    // from before this watch connected. Not ours to render — except in a watch,
    // where every task the member runs is what there is to see, and in a window that
    // joined a capsule, which shows what is not on screen already.
    if (this.opts.watch && !held) {
      this.knownTasks.noteEvent(event.taskId, event.type === "TaskStatusUpdateEvent" ? !event.final : undefined);
    }
    const join = this.opts.join;
    if (join?.skip.has(event.taskId)) return;
    let queue = this.taskQueues.get(event.taskId);
    if (!queue) {
      if (!(this.opts.watch || join) || event.taskId === "") return;
      if (join && this.finishedTasks.has(event.taskId)) return;
      if (this.pendingSends > 0) {
        this.heldEvents.push(event);
        return;
      }
      queue = new EventQueue();
      this.taskQueues.set(event.taskId, queue);
      void this.followTask(event.taskId, queue);
    }

    const adoption = this.adoptedTasks.get(event.taskId);
    if (adoption) adoption.heardFrom = true;
    if (this.opts.watch || join) this.holdOrder(event, queue);
    queue.push(event);
    if (event.type === "TaskStatusUpdateEvent" && event.final) {
      // The task is over, so its consumer's iteration should end with it.
      this.finishedTasks.add(event.taskId);
      this.taskQueues.delete(event.taskId);
      queue.close();
    }
  }

  /** Marks what `event` waits for before its follower draws it (see `ranBefore`). */
  private holdOrder(event: A2AEvent, queue: EventQueue): void {
    const status = event.type === "TaskStatusUpdateEvent" ? event : undefined;
    const begins =
      !this.begun.has(queue) && event.type !== "TaskPromptEvent" && status?.status.state !== "submitted";
    if (begins) this.begun.add(queue);
    if (!begins && !status?.final) return;
    this.waitsFor.set(event, this.ranBefore);
    if (status?.final) {
      const done = new Promise<void>((resolve) => this.drawn.set(queue, resolve));
      this.ranBefore = Promise.all([this.ranBefore, done]);
    }
  }

  /**
   * Routes the held events whose task now has a queue, and, once no send is unanswered,
   * the rest too: those are other clients'.
   */
  private routeHeldEvents(): void {
    const held = this.heldEvents.splice(0);
    for (const event of held) this.routeWatchEvent(event, true);
  }

  /**
   * The watched member's policy, from its watch's connection-ack. A steer question being
   * asked is redrawn with it; a steering window whose start line said otherwise says it
   * again.
   */
  private noteMemberConversation(mode: string, watch: MemberWatch): void {
    this.memberConversation = memberConversationOf(mode);
    if (this.watchPhase === "confirm") {
      this.setWatchPhase(this.watchPhase);
      if (this.memberConversation === "threaded") this.refreshSteerQuestion();
    } else if (this.watchPhase === "steering" && this.memberConversation !== this.announcedConversation) {
      const { conversation, target } = this.steerContext();
      this.sessionScreen?.showSystemMessage(steeringStartLine(watch.member, conversation, target, watchOwnerOf(watch)));
      this.announcedConversation = conversation;
      this.announcedTarget = target;
      this.tui.requestRender();
    }
  }

  private startTask(entry: QueuedSend): void {
    if (!this.capsule || !this.sessionScreen) return;
    const capsule = this.capsule;
    const screen  = this.sessionScreen;

    void (async () => {
      let taskId: string;
      let following: Promise<void>;
      try {
        // `sendTask` submits the task and names it; the watch already running
        // carries its events. Splitting the two is what lets the capsule hold a
        // queue — a `streamTask` per task cannot, since the capsule closes
        // each one on the first final it forwards.
        // Exactly what the person typed (or the skill message): nothing is appended.
        this.pendingSends++;
        try {
          taskId = await capsule.sendTask(entry.text, {
            contextId: this.conversationId,
            ...this.tokenOption(),
          });
        } finally {
          this.pendingSends--;
        }
        this.ownTaskIds.add(taskId);
        // Open from here until it settles. It reads as queued until its first event
        // takes the live frame.
        entry.taskId = taskId;
        entry.userMsg.taskId = taskId;
        entry.wakeOutcome?.({ kind: "started", taskId });
        if (entry.discarded) this.cancelQueuedTask(taskId);
        this.openTurns.set(taskId, { taskId, userText: entry.text, state: "queued", items: () => [] });
        this.persistOpenTurns();
        const queue = new EventQueue();
        this.taskQueues.set(taskId, queue);
        // Waiting on its queue before the held events go out, so this task's are read in
        // the order the door sent them beside the others'.
        following = this.followTask(taskId, queue, entry);
        this.routeHeldEvents();
        // From here there is a turn to report on, whether or not it has sent
        // anything back yet — the wait before the first event is the one most
        // worth showing.
        screen.setTurnActive(true);
      } catch (err) {
        const refused = err instanceof A2ARefusedError;
        // Before the held events go out, so that it stands above what they draw.
        if (!refused) this.keepUnrefused(entry);
        this.routeHeldEvents();
        this.dropQueued(entry);
        // No turn follows to count it off. Left counted, the next message would read as
        // waiting behind another, and one of those is not shown when refused.
        if (entry.heldForOrder) this.sendsInFlight = Math.max(0, this.sendsInFlight - 1);
        if (err instanceof A2ARefusedError) {
          // The capsule understood and declined — a full queue answers this way.
          // That is a refusal of the message, not a failed task, so it never
          // reaches the transcript as one. A message already committed is marked
          // where it sits; a queued one was never committed, and stays out.
          if (this.messages.includes(entry.userMsg)) screen.markRefused(entry.userMsg.id);
          else if (entry.heldForOrder && !entry.discarded) this.commitRefused(entry);
          const manifestNote = this.lifecycleStatus ? queueRefusalManifestNote(this.lifecycleStatus) : undefined;
          if (entry.wakeOutcome) {
            // The wake queue says this one, with what becomes of its trigger.
            const why = describeError(err, this.doorContext);
            entry.wakeOutcome({ kind: "refused", reason: manifestNote ? `${why} — ${manifestNote}` : why });
            this.tui.requestRender();
            return;
          }
          const reason = manifestNote
            ? `Capsule would not accept the message: ${describeError(err, this.doorContext)} — ${manifestNote}`
            : `Capsule would not accept the message: ${describeError(err, this.doorContext)}`;
          screen.showRefusal(reason);
          this.tui.requestRender();
          return;
        }
        if (entry.wakeOutcome) {
          entry.wakeOutcome(await this.wakeSendFailed(capsule, err));
          return;
        }
        this.showError(describeError(err, this.doorContext), capsule.sessionId);
        return;
      }

      await following;
    })();
  }

  /**
   * A message sent while steering a watched member. It goes to the member as any
   * message goes to a capsule, and registers no queue: the watch follows every task the
   * member runs, this one included.
   *
   * A threaded member gets it in the conversation of the task it is working on, or of
   * its last task, as a fresh listing says; any other member gets this window's own
   * conversation, with no listing asked for.
   */
  private sendSteering(text: string, invocation?: SlashInvocation, notes?: readonly string[]): void {
    const capsule = this.capsule;
    const screen = this.sessionScreen;
    const watch = this.opts.watch;
    if (!capsule || !screen || !watch) return;
    const userMsg: UserEntry = { id: `u-${++this.msgCounter}`, role: "user", text, ...(invocation ? { invocation } : {}) };
    const entry: QueuedSend = { text, userMsg, ...(invocation ? { invocation } : {}), ...(notes?.length ? { notes } : {}) };
    // With prompts on the stream the member's other messages are drawn, so this one waits
    // for its task to start, to stand in execution order among them.
    if (this.promptsSeen) {
      entry.heldForOrder = true;
      this.queuedSends.push(entry);
      this.showQueuedSends();
    } else {
      this.commitUserMessage(userMsg, notes);
    }
    this.tui.requestRender();
    this.steerChain = this.steerChain.then(async () => {
      const threaded = this.memberConversation === "threaded";
      if (threaded) {
        const failed = await this.refreshKnownTasks();
        if (failed !== undefined) {
          screen.showSystemMessage(listingFailedLine(watch.member, failed));
          this.tui.requestRender();
        }
      }
      const target = this.knownTasks.target(this.memberConversation, this.conversationId);
      if (threaded && this.announcedTarget !== null && !sameTarget(target, this.announcedTarget)) {
        screen.showSystemMessage(steeringChangedLine(watch.member, target));
        this.tui.requestRender();
      }
      this.announcedTarget = target;
      let taskId: string;
      try {
        this.pendingSends++;
        try {
          taskId = await capsule.sendTask(text, {
            contextId: target.contextId,
            ...this.tokenOption(),
          });
        } finally {
          this.pendingSends--;
        }
      } catch (err) {
        const refused = err instanceof A2ARefusedError;
        if (!refused) this.keepUnrefused(entry);
        this.routeHeldEvents();
        this.dropQueued(entry);
        // Only a refusal is marked: a transport failure may have delivered the message.
        if (err instanceof A2ARefusedError) {
          if (entry.heldForOrder) this.commitRefused(entry);
          else screen.markRefused(userMsg.id);
          screen.showRefusal(`Capsule would not accept the message: ${describeError(err, this.doorContext)}`);
          this.tui.requestRender();
          return;
        }
        this.showError(describeError(err, this.doorContext), capsule.sessionId);
        return;
      }
      userMsg.taskId = taskId;
      entry.taskId = taskId;
      this.ownTaskIds.add(taskId);
      this.knownTasks.noteSent(taskId, target.contextId);
      if (this.queuedSends.includes(entry)) {
        // A watch that is over brings no event to put it in.
        if (this.watchEndNoticed) this.commitSteering(entry);
        else this.steerSends.set(taskId, entry);
      }
      this.routeHeldEvents();
    });
  }

  /** Moves a steering message from the strip into the transcript. */
  private commitSteering(entry: QueuedSend): void {
    this.dropQueued(entry);
    this.commitUserMessage(entry.userMsg, entry.notes);
  }

  /**
   * A message whose send failed other than by refusal. It may have been delivered all the
   * same, so what was typed stays on screen: one held for its turn goes in now. A held
   * prompt with its text is taken for this message, which keeps it from being drawn again
   * above the task it started.
   */
  private keepUnrefused(entry: QueuedSend): void {
    const shown = this.messages.includes(entry.userMsg);
    // Discarded, or waiting behind another turn: it stays out.
    if (entry.discarded || !(shown || entry.heldForOrder)) return;
    const delivered = this.heldEvents.find(
      (e): e is TaskPromptEvent =>
        e.type === "TaskPromptEvent" &&
        e.kind === "task" &&
        promptText(e) === entry.text &&
        !this.ownTaskIds.has(e.taskId) &&
        !this.taskQueues.has(e.taskId) &&
        !this.hasPrompt(e.taskId),
    );
    if (delivered) entry.userMsg.taskId = delivered.taskId;
    if (shown) return;
    this.dropQueued(entry);
    this.commitUserMessage(entry.userMsg, entry.notes);
  }

  /** Whether the transcript holds a user message for this task. */
  private hasPrompt(taskId: string): boolean {
    return this.messages.some((m) => m.role === "user" && m.taskId === taskId);
  }

  /** A message held in the strip that the capsule refused: shown, so the person sees what was. */
  private commitRefused(entry: QueuedSend): void {
    entry.userMsg.refused = true;
    this.commitUserMessage(entry.userMsg, entry.notes);
  }

  /**
   * Renders one task's events, from `events`, into the live frame and then the
   * transcript.
   *
   * `own` is the send this window made, for a task it started. Without it the task is
   * one a watch observed: it never enters or leaves the queued strip, counts in
   * `observedInFlight` rather than `sendsInFlight`, and opens with a line naming it.
   *
   * `adopted` is an open turn a resumed window took over: `seed` is what the window that
   * sent it saved, and what the turn shows is that joined to whatever the door replays
   * (mergeAdoptedItems). A running adopted turn takes the live frame with its seed at once.
   *
   * `adopted` without `own` is an open turn shown and not taken over: it is observed, its
   * saved `prompt` stands where the line naming the task would, and its settled turn is saved.
   *
   * An observed task's prompt off the stream stands there too. A joined window saves such a
   * turn under the conversation the prompt names.
   */
  private async followTask(
    taskId: string,
    events: AsyncIterable<A2AEvent>,
    own?: QueuedSend,
    adopted?: { seed: DisplayItem[]; startedAt?: number; prompt?: Message; running?: boolean },
  ): Promise<void> {
    const screen = this.sessionScreen;
    if (!screen) return;
    const token = {};
    const watch = this.opts.watch;
    const join = this.opts.join;
    if (!own) {
      this.observedInFlight++;
      if (join) this.observedTasks.add(taskId);
      screen.setTurnActive(true);
    }
    // Another client's message that started this task, off the stream, and its conversation.
    let prompt: UserEntry | undefined;
    let promptContext = "";
    // Whether the capsule has begun on the task, as far as its events say.
    let started = false;
    // What opens an observed turn (its prompt, or the line naming it) has been committed.
    let announced = false;
    const announce = () => {
      if (own || announced) return;
      announced = true;
      const steered = this.steerSends.get(taskId);
      if (adopted?.prompt) this.commitUserMessage(adopted.prompt);
      else if (steered) {
        this.steerSends.delete(taskId);
        this.commitSteering(steered);
      } else if (prompt) {
        // Already there when this window sent it and the send then failed.
        if (!this.hasPrompt(taskId)) this.commitUserMessage(prompt);
      }
      else if (!this.ownTaskIds.has(taskId)) screen.showSystemMessage(`── task ${taskId}${join ? " · from another client" : ""} ──`);
    };

    // In a watch, whether there is a message to put above this turn.
    const hasOpening = (): boolean => prompt !== undefined || this.steerSends.has(taskId);

    let settled = false;
    // Timed from when the capsule started the task, not from the send: a task
    // that waited in the queue did not spend that time working.
    let startedAt = 0;
    const items: DisplayItem[] = [];
    const adoption = adopted ? this.adoptedTasks.get(taskId) : undefined;
    // What the turn shows: its own items, or for an adopted turn the saved ones joined to them.
    const shown = (): { items: DisplayItem[]; gap: boolean } =>
      adopted ? mergeAdoptedItems(adopted.seed, items) : { items, gap: false };
    const open = own ? this.openTurns.get(taskId) : undefined;
    if (open) open.items = () => shown().items;
    // Said once, the first time an adopted turn's replay does not join what was saved.
    let gapNoted = false;
    const noteGap = () => {
      if (!adopted || gapNoted) return;
      if (!shown().gap && !(adoption?.noReplay && adopted.seed.length > 0)) return;
      gapNoted = true;
      screen.showSystemMessage(
        `Some of what task ${taskId} did while no window was open is no longer held by the capsule, so steps may be missing here.`,
      );
    };

    // The live frame belongs to whichever task is producing. A queued task
    // accumulates into its own `items` until the one ahead of it settles, so
    // nothing it streamed while waiting is lost — the claim just starts
    // rendering what it already has. A superseded stream never claims again.
    const claimLive = (): boolean => {
      if (this.liveTaskToken === token) return true;
      if (this.liveTaskToken !== null || settled) return false;
      this.liveTaskToken = token;
      this.currentTaskId = taskId;
      this.taskState = { status: "working", taskId, items: [] };
      startedAt = adopted?.startedAt ?? Date.now();
      if (open) {
        open.startedAt ??= startedAt;
        if (open.state !== "running") {
          open.state = "running";
          this.persistOpenTurns();
        }
      }
      enterTranscript();
      announce();
      return true;
    };

    // Moves this send out of the queued strip and into the transcript, at the
    // moment its task starts — so the transcript is in execution order.
    const enterTranscript = () => {
      if (!own) return;
      const entry = own;
      const idx = this.queuedSends.indexOf(entry);
      if (idx < 0) return;
      this.queuedSends.splice(idx, 1);
      this.showQueuedSends();
      this.commitUserMessage(entry.userMsg, entry.notes);
    };

    // An observed task that finds the frame taken waits its turn for it, so what it
    // already streamed is drawn once the task ahead of it lets go.
    let waitingForLive = false;
    const setTask = () => {
      if (open) this.persistOpenTurns();
      if (!claimLive()) {
        if ((!own || join) && !settled && !waitingForLive) {
          waitingForLive = true;
          this.liveWaiters.push(() => {
            waitingForLive = false;
            if (!settled) setTaskNow();
          });
        }
        return;
      }
      noteGap();
      screen.setLiveTask(taskId, "working", dedupeThinking([...shown().items]));
    };

    // Just before an adopted turn settles: its prompt, if still in the queued strip,
    // goes in above its answer, and a gap is said.
    const beforeSettle = () => {
      // Another client's task may still hold the live frame: what opens this turn goes in first.
      if (join || (watch && hasOpening())) {
        enterTranscript();
        announce();
      }
      if (!adopted) return;
      enterTranscript();
      noteGap();
    };

    // Throttled variant for high-frequency streaming events (text/thinking
    // chunks). Trailing-edge at 40 ms so the UI updates at ~25 fps regardless
    // of token rate, via TUI.requestRenderThrottled(). setTaskNow() flushes any
    // pending throttled call immediately — used for tool/message events and
    // before task completion.
    const setTaskThrottled = () => {
      setTask();
      this.tui.requestRenderThrottled();
    };
    const setTaskNow = () => {
      setTask();
      this.tui.requestRender();
    };

    // Puts the settled turn in the transcript and saves it. A joined window does not save
    // an observed turn with no prompt, and saves one from another conversation there.
    const commitTurn = (turn: Extract<Message, { role: "agent" }>) => {
      const mine = !!own || !!adopted?.prompt || promptContext === this.conversationId;
      const msg: typeof turn = join && !mine ? { ...turn, observed: true } : turn;
      this.messages.push(msg);
      screen.addSettledMessage(msg);
      this.persistPresentationHistory();
      const workdir = this.historyWorkdir();
      if (join && !mine && prompt && promptContext !== "" && workdir) {
        savePresentationHistory(workdir, promptContext, [prompt, turn], this.heldTurns);
      }
    };

    const finalizeOpen = () => {
      const last = items[items.length - 1];
      if ((last?.kind === "text" || last?.kind === "thinking") && !last.complete) {
        items[items.length - 1] = { ...last, complete: true };
      }
    };

    // Ids whose artifact has arrived, so a late `started` adds no row.
    const answeredCalls = new Set<string>();
    const pendingIndex = (toolCallId: string): number =>
      items.findIndex((it) => it.kind === "pending" && it.toolCallId === toolCallId);
    const dropPending = () => {
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i].kind === "pending") items.splice(i, 1);
      }
    };

    // An adopted turn that was running shows what was saved for it straight away,
    // before the door's replay has said anything.
    if (adopted && (own ? !this.queuedSends.includes(own) : adopted.running)) setTaskNow();

    try {
      for await (const event of events) {
        const earlier = this.waitsFor.get(event);
        if (earlier) await earlier;
        if (
          event.type === "TaskToolCallStartedEvent" ||
          event.type === "TaskArtifactUpdateEvent" ||
          event.type === "TaskStatusUpdateEvent"
        ) {
          this.noteHandoff({ kind: "session" }, event);
        }
        if (event.type === "TaskPromptEvent") {
          const text = promptText(event);
          if (text === undefined) continue;
          if (event.kind === "task") {
            // Kept, not drawn: it goes in when the turn does. This window's own is on screen.
            if (!own && !adopted?.prompt && !prompt && !this.ownTaskIds.has(taskId)) {
              prompt = { id: `p-${taskId}`, role: "user", text, taskId };
              promptContext = event.contextId;
            }
          } else if (event.kind === "answer" && (join || watch)) {
            enterTranscript();
            announce();
            this.commitUserMessage({ id: `u-${++this.msgCounter}`, role: "user", text, taskId, answer: true });
            this.tui.requestRender();
          }
          continue;
        }
        if (event.type !== "TaskStatusUpdateEvent" || (event.status.state !== "submitted" && event.status.state !== "canceled")) {
          started = true;
        }

        if (event.type === "TaskThinkingOutputEvent") {
          const last = items[items.length - 1];
          if (last?.kind === "thinking" && !last.complete) {
            items[items.length - 1] = { kind: "thinking", content: stripUntrustedFence(last.content + event.text), complete: event.final };
          } else {
            items.push({ kind: "thinking", content: stripUntrustedFence(event.text), complete: event.final });
          }
          setTaskThrottled();

        } else if (event.type === "TaskTextOutputEvent") {
          // Finalize any open thinking item when text starts flowing.
          const prevLast = items[items.length - 1];
          if (prevLast?.kind === "thinking" && !prevLast.complete) {
            items[items.length - 1] = { ...prevLast, complete: true };
          }
          const last = items[items.length - 1];
          if (last?.kind === "text" && !last.complete) {
            items[items.length - 1] = { kind: "text", content: stripUntrustedFence(last.content + event.text), complete: event.final };
          } else {
            items.push({ kind: "text", content: stripUntrustedFence(event.text), complete: event.final });
          }
          setTaskThrottled();

        } else if (event.type === "TaskToolCallStartedEvent") {
          finalizeOpen();
          if (!answeredCalls.has(event.toolCallId) && pendingIndex(event.toolCallId) < 0) {
            items.push({ kind: "pending", toolCallId: event.toolCallId, toolName: event.toolName, inputBytes: undefined });
          }
          setTaskNow();

        } else if (event.type === "TaskToolCallProgressEvent") {
          const at = pendingIndex(event.toolCallId);
          const row = items[at];
          if (row?.kind === "pending") {
            items[at] = { ...row, inputBytes: Math.max(row.inputBytes ?? 0, event.inputBytes) };
            setTaskThrottled();
          }

        } else if (event.type === "TaskArtifactUpdateEvent") {
          finalizeOpen();
          const { tool_name, content, fence_source: fenceSource } = event.artifact;
          const answeredAt = event.artifact.tool_call_id ? pendingIndex(event.artifact.tool_call_id) : -1;
          if (event.artifact.tool_call_id) answeredCalls.add(event.artifact.tool_call_id);
          // `content` is the wire value exactly as parsed, so it can be a
          // string, a number, an object or null. The transcript renders a
          // string; anything else is shown as its JSON rather than dropped,
          // since a tool that answers with an object still said something.
          const summary =
            typeof content === "string" ? content : content == null ? "" : JSON.stringify(content);
          // `is_error`/`truncated` are typed `boolean | undefined`:
          // `undefined` means the connected runtime never reported an
          // outcome, so parseArtifactOutcome reads that directly off the
          // typed field with no need to consult the raw wire object.
          const outcome = parseArtifactOutcome(event.artifact);
          const classification = classifyToolArtifact(tool_name, summary, fenceSource);
          // murmur-sdk-ts does not type `attachments`; the frame is on `raw` exactly as sent.
          const attachments = readAttachments((event.artifact as { raw?: Record<string, unknown> }).raw);
          // An image is never dropped with the row a renderer would not draw.
          if (classification || attachments.length > 0) {
            const toolItem: DisplayItem = {
              kind: "tool",
              source: tool_name,
              summary,
              fenceSource,
              outcome,
            };
            if (attachments.length > 0) {
              toolItem.attachments = attachments;
              for (const ref of attachments) this.attachments.queue(ref);
            }
            if (answeredAt >= 0) {
              // The pending row already sits where the call began.
              items[answeredAt] = toolItem;
            } else if (classification?.placement === "before-closing-text") {
              // Insert before the closing summary text (the last complete text
              // item), so it appears after other tool items and before the
              // agent's closing narrative.
              const lastTextIdx = (() => {
                for (let i = items.length - 1; i >= 0; i--) {
                  const item = items[i];
                  if (item.kind === "text" && item.complete) return i;
                  break; // only look at the very last item
                }
                return -1;
              })();
              if (lastTextIdx >= 0) {
                items.splice(lastTextIdx, 0, toolItem);
              } else {
                items.push(toolItem);
              }
            } else {
              items.push(toolItem);
            }
            setTaskNow();
          } else if (answeredAt >= 0) {
            items.splice(answeredAt, 1);
            setTaskNow();
          }

        } else if (event.type === "TaskMessageEvent") {
          finalizeOpen();
          items.push({ kind: "text", content: stripUntrustedFence(event.text), complete: true });
          setTaskNow();

        } else if (event.type !== "TaskStatusUpdateEvent") {
          // An SSE frame this SDK version doesn't model, or a session-level
          // one the watch dispatcher handles rather than any single task.

        } else {
          const { state } = event.status;
          // Waiting in the capsule's queue: it must not take the live frame from the task running.
          if (state === "submitted" && (join || (watch && hasOpening()))) continue;
          // Another client's message, cancelled before the capsule began on it: nothing ran.
          if (state === "canceled" && prompt && !started) {
            settled = true;
            this.releaseLive(token);
            this.tui.requestRender();
            continue;
          }
          // TaskStatusUpdateEvent — flush any pending throttled render first
          finalizeOpen();
          // A later status says another client's question, replayed or asked earlier, is no
          // longer waiting.
          if (!own && state !== "input-required" && this.taskState.status === "input-required" && this.taskState.taskId === taskId && join) {
            this.taskState =
              this.liveTaskToken === token ? { status: "working", taskId, items: [...shown().items] } : { status: "idle" };
            screen.hideInputRequired();
            screen.setInputMode("active");
          }
          setTaskNow();

          // A later status says a question replayed or asked earlier is no longer waiting.
          if (watch && state !== "input-required") this.clearPendingRequest(taskId);

          switch (state) {
            case "submitted":
            case "working":
              break;

            case "input-required": {
              const prompt = stripUntrustedFence(event.status.prompt);
              dropPending();
              setTaskNow();
              this.taskState = { status: "input-required", taskId, prompt, items: [...shown().items] };
              // A safety check shows this task's last screenshot, else the session's.
              const screenshot = newestAttachment(shown().items) ?? screen.images().at(-1);
              if (watch) {
                // The question is the team's. Watching, it is shown, not opened: only
                // steering lets an answer through.
                this.pendingRequest = { taskId, prompt, screenshot };
                if (this.watchPhase === "steering") {
                  this.showRequest(screen, prompt, screenshot);
                  this.requestShown = true;
                } else {
                  const check = parseSafetyCheckPrompt(prompt);
                  if (check) {
                    const owner = watchOwnerOf(watch);
                    screen.showSystemMessage((width) =>
                      safetyCheckRequestLines(watch.member, check, this.screenshotLine(screenshot, width), owner).join("\n"),
                    );
                  } else {
                    screen.showSystemMessage(requestLines(watch.member, prompt, watchOwnerOf(watch)).join("\n"));
                  }
                  this.setWatchPhase(this.watchPhase);
                }
              } else {
                this.showRequest(screen, prompt, screenshot);
                // A held wake may answer this question, once it is on screen.
                this.pokeWakes();
              }
              // The question stands in for nothing: say whose task asks it.
              if (join) announce();
              this.tui.requestRender();
              break;
            }

            case "completed": {
              const rawResponse = (event.status as { response?: string }).response;
              const response = rawResponse !== undefined ? stripUntrustedFence(rawResponse) : rawResponse;
              beforeSettle();
              let settledItems = reconcileAnswer(finalizeItems([...shown().items]), response);
              // Settled from the door's answer alone: the answer never streamed, so it closes the turn here.
              if (adoption?.noReplay) settledItems = withClosingAnswer(settledItems, response);
              const msg: Extract<Message, { role: "agent" }> = { id: `a-${taskId}`, role: "agent", taskId, finalState: "completed", durationMs: startedAt ? Date.now() - startedAt : undefined, items: settledItems, response };
              commitTurn(msg);
              this.settleOpenTurn(taskId);
              settled = true;
              this.releaseLive(token);
              this.tui.requestRender();
              break;
            }

            case "failed":
            case "rejected": {
              const reason = stripUntrustedFence((event.status as { reason?: string }).reason ?? "unknown");
              beforeSettle();
              const msg: Extract<Message, { role: "agent" }> = { id: `a-${taskId}`, role: "agent", taskId, finalState: "failed", durationMs: startedAt ? Date.now() - startedAt : undefined, reason, items: finalizeItems([...shown().items]) };
              commitTurn(msg);
              this.settleOpenTurn(taskId);
              settled = true;
              this.releaseLive(token);
              this.tui.requestRender();
              break;
            }

            case "canceled": {
              // A queued message the person discarded never ran and was never shown: nothing to report.
              if (own?.discarded) {
                this.settleOpenTurn(taskId);
                settled = true;
                this.releaseLive(token);
                this.tui.requestRender();
                break;
              }
              beforeSettle();
              const msg: Extract<Message, { role: "agent" }> = { id: `a-${taskId}`, role: "agent", taskId, finalState: "cancelled", durationMs: startedAt ? Date.now() - startedAt : undefined, items: finalizeItems([...shown().items]) };
              commitTurn(msg);
              this.settleOpenTurn(taskId);
              settled = true;
              this.releaseLive(token);
              this.tui.requestRender();
              break;
            }

            case "unknown": {
              const raw = stripUntrustedFence((event.status as { raw: string }).raw);
              beforeSettle();
              const msg: Message = {
                id: `a-${taskId}`,
                role: "agent",
                taskId,
                durationMs: startedAt ? Date.now() - startedAt : undefined,
                finalState: "failed",
                reason: `The capsule reported a state this build of nexus does not recognise: "${raw}"`,
                items: finalizeItems([...shown().items]),
              };
              commitTurn(msg);
              this.settleOpenTurn(taskId);
              settled = true;
              this.releaseLive(token);
              this.tui.requestRender();
              break;
            }

            default: {
              const _exhaustive: never = state;
              throw new Error(`Unhandled task state: ${String(_exhaustive)}`);
            }
          }
        }
      }

      // An adopted task its door no longer knows: nothing will settle it, so it is
      // settled here as interrupted, with what was seen and where its record is.
      if (adoption?.interrupt && !adoption.settled && !settled) {
        enterTranscript();
        announce();
        const [, msg] = interruptedTurnMessages(
          { ...adoption.turn, items: withoutPending(shown().items) },
          this.opts.workdir ?? process.cwd(),
        );
        this.messages.push(msg);
        screen.addSettledMessage(msg);
        this.persistPresentationHistory();
        this.settleOpenTurn(taskId);
        settled = true;
        this.releaseLive(token);
      }

      dropPending();
      if (this.liveTaskToken === token) {
        this.releaseLive(token);
        screen.clearLiveTask();
        this.tui.requestRender();
      }

    } catch (err) {
      this.showError(describeError(err, this.doorContext), this.capsule?.sessionId);
    } finally {
      settled = true;
      this.drawn.get(events)?.();
      if (own) this.sendsInFlight = Math.max(0, this.sendsInFlight - 1);
      else this.observedInFlight = Math.max(0, this.observedInFlight - 1);
      screen.setTurnActive(this.sendsInFlight + this.observedInFlight > 0);
      // Only this task's own queue: a later follower of the same id keeps its one.
      if (this.taskQueues.get(taskId) === events) this.taskQueues.delete(taskId);
      // An abandoned task must not sit in the strip forever; if it never
      // started, its message was never committed either.
      if (own) this.dropQueued(own);
      // No-op unless this task still held the live frame — an error path
      // reaches here without passing a terminal arm.
      this.releaseLive(token);
      this.tui.requestRender();
      // A response ended: a held wake may go now, after the settled answer.
      this.pokeWakes();
    }
  }

  /** Drops a send from the queued strip, if it is still listed there. */
  private dropQueued(entry: QueuedSend): void {
    const idx = this.queuedSends.indexOf(entry);
    if (idx < 0) return;
    this.queuedSends.splice(idx, 1);
    this.showQueuedSends();
  }

  private showQueuedSends(): void {
    // Ctrl+C and Ctrl+S act on no queue in a watch.
    this.sessionScreen?.setQueuedSends(this.queuedSends.map(queuedLabel), !this.opts.watch);
  }

  /** Commits a user message to the transcript, in execution order, with `notes` under it. */
  private commitUserMessage(msg: Message, notes?: readonly string[]): void {
    this.messages.push(msg);
    this.sessionScreen?.addSettledMessage(msg);
    for (const note of notes ?? []) this.sessionScreen?.showSystemMessage(note);
  }

  /** Saves rich agent turns used to enrich the authoritative Conversation on resume. */
  private persistPresentationHistory(): void {
    // A watch records nothing, whatever opts.workdir holds: the member is not this project's.
    if (this.opts.watch) return;
    const workdir = this.historyWorkdir();
    if (!workdir) return;
    const trimmed = savePresentationHistory(workdir, this.conversationId, this.messages, this.heldTurns);
    if (trimmed && !this.presentationHistoryCapNoted) {
      this.presentationHistoryCapNoted = true;
      this.sessionScreen?.showWarning(
        "Presentation history cache trimmed",
        "Older turns' extra detail (tool output, thinking) was dropped from the local enrichment "
          + "cache to stay under the 10 MB cap. The conversation itself is unaffected; only the "
          + "richer replay rendering for the oldest turns was lost.",
      );
    }
  }

  /**
   * Writes the open turns: at once with `now`, otherwise at most once per
   * OPEN_TURN_SAVE_MS, with a request never waiting longer than that. Never for a
   * watch, a window with no work folder, one with no session yet, or one whose
   * conversation murmur records (the record holds every turn once it settles).
   */
  private persistOpenTurns(now = false): void {
    const workdir = this.historyWorkdir();
    if (this.opts.watch || !workdir || !this.capsule || this.opts.resume?.conversation) return;
    if (this.openTurnsClosed) return;
    if (!now) {
      const wait = this.openTurnSavedAt + OPEN_TURN_SAVE_MS - Date.now();
      if (wait > 0) {
        if (!this.openTurnSaveTimer) {
          this.openTurnSaveTimer = setTimeout(() => {
            this.openTurnSaveTimer = null;
            this.persistOpenTurns();
          }, wait);
          this.openTurnSaveTimer.unref?.();
        }
        return;
      }
    }
    if (this.openTurnSaveTimer) { clearTimeout(this.openTurnSaveTimer); this.openTurnSaveTimer = null; }
    // A window that never had a turn open leaves the file to whoever wrote it.
    for (const taskId of this.openTurns.keys()) this.openTurnIds.add(taskId);
    if (this.openTurnIds.size === 0) return;
    const savedAt = Date.now();
    this.openTurnSavedAt = savedAt;
    const sessionId = this.capsule.sessionId;
    const turns: OpenTurn[] = [...this.openTurns.values()].map((entry) => ({
      taskId: entry.taskId,
      sessionId,
      userText: entry.userText,
      state: entry.state,
      items: withoutPending(entry.items()),
      ...(entry.startedAt !== undefined ? { startedAt: entry.startedAt } : {}),
      savedAt,
    }));
    saveOpenTurns(workdir, this.conversationId, turns, this.openTurnIds);
  }

  /** The folder whose nexus-history files this window reads and writes. */
  private historyWorkdir(): string | undefined {
    return this.opts.join?.historyWorkdir ?? this.opts.workdir;
  }

  /** A turn that settled leaves the open file, after the history file holds it. */
  private settleOpenTurn(taskId: string): void {
    const adoption = this.adoptedTasks.get(taskId);
    if (adoption) adoption.settled = true;
    if (this.openTurns.delete(taskId)) this.persistOpenTurns(true);
  }

  /** The last write of the open turns, as the window hands back, and the end of every timer that writes them. */
  private closeOpenTurns(): void {
    this.persistOpenTurns(true);
    this.openTurnsClosed = true;
    if (this.openTurnSaveTimer) { clearTimeout(this.openTurnSaveTimer); this.openTurnSaveTimer = null; }
    if (this.adoptCheckTimer) { clearTimeout(this.adoptCheckTimer); this.adoptCheckTimer = null; }
    this.unregisterExitFlush?.();
    this.unregisterExitFlush = null;
  }

  /**
   * Takes over the open turns the last window left on this capsule: each is this
   * window's own from here, with a queue for the door's replay to fill.
   */
  private registerAdoptedTurns(adopt: readonly OpenTurn[]): Array<{ turn: OpenTurn; send: QueuedSend; queue: EventQueue }> {
    return adopt.map((turn) => {
      const queue = new EventQueue();
      this.ownTaskIds.add(turn.taskId);
      this.taskQueues.set(turn.taskId, queue);
      this.sendsInFlight++;
      this.openTurns.set(turn.taskId, {
        taskId: turn.taskId,
        userText: turn.userText,
        state: turn.state,
        items: () => turn.items,
        ...(turn.startedAt !== undefined ? { startedAt: turn.startedAt } : {}),
      });
      this.adoptedTasks.set(turn.taskId, { turn, heardFrom: false, checked: false, settled: false, noReplay: false, interrupt: false });
      const send: QueuedSend = {
        text: turn.userText,
        userMsg: { id: `history-open-u-${turn.taskId}`, role: "user", text: turn.userText, taskId: turn.taskId },
      };
      return { turn, send, queue };
    });
  }

  /**
   * Open turns another window may still be following: each gets a queue for the door's
   * replay, and nothing of this window's is taken for them.
   */
  private registerShownTurns(turns: readonly OpenTurn[]): Array<{ turn: OpenTurn; queue: EventQueue }> {
    return turns.map((turn) => {
      const queue = new EventQueue();
      this.taskQueues.set(turn.taskId, queue);
      this.adoptedTasks.set(turn.taskId, { turn, heardFrom: false, checked: false, settled: false, noReplay: false, interrupt: false });
      return { turn, queue };
    });
  }

  /** Follows the shown turns as observed tasks, each from what was saved for it. */
  private followShownTurns(session: SessionScreen, shown: ReadonlyArray<{ turn: OpenTurn; queue: EventQueue }>): void {
    if (shown.length === 0) return;
    for (const { turn, queue } of shown) {
      void this.followTask(turn.taskId, queue, undefined, {
        seed: turn.items,
        prompt: { id: `history-open-u-${turn.taskId}`, role: "user", text: turn.userText, taskId: turn.taskId },
        running: turn.state === "running",
        ...(turn.startedAt !== undefined ? { startedAt: turn.startedAt } : {}),
      });
    }
    session.setTurnActive(true);
    this.armAdoptCheck();
  }

  private armAdoptCheck(): void {
    this.adoptCheckTimer ??= setTimeout(() => {
      this.adoptCheckTimer = null;
      this.checkAdoptedTasks();
    }, ADOPT_CHECK_MS);
    this.adoptCheckTimer.unref?.();
  }

  /**
   * Follows the adopted turns: the running one goes into the transcript now, after the
   * resumed scrollback, and the queued ones wait in the strip until their task starts.
   * What the door's replay does not settle within ADOPT_CHECK_MS is asked about once.
   */
  private followAdoptedTurns(
    session: SessionScreen,
    adopted: ReadonlyArray<{ turn: OpenTurn; send: QueuedSend; queue: EventQueue }>,
  ): void {
    if (adopted.length === 0) return;
    adopted.forEach(({ turn, send }, i) => {
      if (i === 0 && turn.state === "running") this.commitUserMessage(send.userMsg);
      else this.queuedSends.push(send);
    });
    this.showQueuedSends();
    for (const { turn, send, queue } of adopted) {
      void this.followTask(turn.taskId, queue, send, {
        seed: turn.items,
        ...(turn.startedAt !== undefined ? { startedAt: turn.startedAt } : {}),
      });
    }
    session.setTurnActive(true);
    this.armAdoptCheck();
  }

  /**
   * Asks the door, once, about each adopted task its replay said nothing of. A final
   * state settles the turn through its queue; a task still waiting or working is left
   * to its live events; a door that does not know the task leaves it interrupted.
   */
  private checkAdoptedTasks(): void {
    const capsule = this.capsule;
    if (!capsule || this.openTurnsClosed) return;
    for (const [taskId, task] of this.adoptedTasks) {
      if (task.settled || task.heardFrom || task.checked) continue;
      task.checked = true;
      capsule.getTask(taskId, this.tokenOption()).then(
        (status) => {
          if (this.openTurnsClosed || task.settled || task.heardFrom) return;
          if (status.state === "submitted" || status.state === "working" || status.state === "input-required") return;
          task.noReplay = true;
          this.endAdoptedQueue(taskId, { type: "TaskStatusUpdateEvent", taskId, status, final: true });
        },
        () => {
          if (this.openTurnsClosed || task.settled || task.heardFrom) return;
          task.interrupt = true;
          this.endAdoptedQueue(taskId);
        },
      );
    }
  }

  /** Ends an adopted task's queue, after `last` when given, so its follower settles it. */
  private endAdoptedQueue(taskId: string, last?: A2AEvent): void {
    const queue = this.taskQueues.get(taskId);
    if (!queue) return;
    if (last) queue.push(last);
    this.finishedTasks.add(taskId);
    this.taskQueues.delete(taskId);
    queue.close();
  }

  /** Hands the live frame back and starts whatever was waiting behind it. */
  private releaseLive(token: object): void {
    if (this.liveTaskToken !== token) return;
    this.liveTaskToken = null;
    this.currentTaskId = "";
    this.taskState = { status: "idle" };
    // Only observed tasks ever wait here, so a window that owns its capsule is unchanged.
    while (this.liveTaskToken === null && this.liveWaiters.length > 0) this.liveWaiters.shift()!();
  }

  // A `/` line goes to the entry at its address, whatever kind it is. The entry
  // answers locally, or sends through ctx.send; the typed line is echoed before
  // the first thing it shows, and a send's compact row stands in for it.
  private runSlashCommand(message: string): void {
    const [, address, rest] = /^\/(\S*)\s*([\s\S]*)$/.exec(message) ?? ["", "", ""];
    const argumentText = rest.trim();
    const args = argumentText === "" ? [] : argumentText.split(/\s+/);
    let echoed = false;
    const echo = (): void => {
      if (echoed) return;
      echoed = true;
      this.commitUserMessage({ id: `u-${++this.msgCounter}`, role: "user", text: message });
    };

    this.slash.refresh();
    const entry = this.slash.lookup(address);
    if (!entry) {
      echo();
      const known = this.slash.unreachableAt(address)?.unreachable;
      this.sessionScreen?.showSystemMessage(
        known
          ? [`/${address} is not reachable: ${known.reason}.`, ...(known.hint ? [known.hint] : [])].join("\n")
          : `Unknown command: /${address}`,
      );
      this.showSlashWarnings();
      return;
    }
    const invocation: SlashInvocation = { line: `/${address}${argumentText ? ` ${argumentText}` : ""}`, source: entry.source };
    const ctx: CommandContext = {
      address,
      argumentText,
      line: `${invocation.line} · ${invocation.source}`,
      showSystemMessage: (text) => {
        echo();
        this.sessionScreen?.showSystemMessage(text);
      },
      openConfig: () => {
        echo();
        this.openConfig();
      },
      openTasks: () => {
        echo();
        if (this.handoffs.isEmpty()) this.sessionScreen?.showSystemMessage(NOTHING_HANDED_ON);
        else this.sessionScreen?.focusHandoffs();
      },
      listEntries: () => this.slash.entries(),
      send: ({ text, notes }) => {
        echoed = true;
        // Only reached while steering: handleSend sends nothing while a watch only watches.
        if (this.opts.watch) this.sendSteering(text, invocation, notes);
        else this.submitMessage(text, invocation, notes);
      },
      placeForCapsule: (sourceDir, key) => this.capsulePlacer().place(sourceDir, key),
    };
    const triggers = this.triggerConsole;
    if (triggers) {
      ctx.runTrigger = (text) => {
        const shown = (answer: TriggerAnswer): void => {
          const screen = this.sessionScreen;
          if (answer.confirm && screen) {
            // A cancel asks first, in the input's place, as stopping a team does.
            const { id, label } = answer.confirm;
            screen.askKey(triggerWords.cancelQuestionKey(id, label), (yes) => {
              // The window closed meanwhile: every trigger has stopped, and nothing is said.
              if (this.triggerConsole !== triggers) return;
              if (!yes) {
                screen.showSystemMessage(triggerWords.keptLine(id, label));
                return;
              }
              const done = triggers.answer({ argv: ["cancel", id, "--yes"] }, "person");
              const say = (a: TriggerAnswer) => screen.showSystemMessage([...a.out, ...a.err].join("\n"));
              if (done instanceof Promise) void done.then(say);
              else say(done);
            });
            return;
          }
          const lines = [...answer.out, ...answer.err];
          ctx.showSystemMessage(lines.join("\n"));
        };
        // Answered in place, before anything a first check causes; an add with a board part opens the board first.
        const answer = triggers.answer({ text }, "person");
        if (answer instanceof Promise) void answer.then(shown);
        else shown(answer);
      };
      ctx.runLoop = (text) => {
        const answer = triggers.loop(text);
        ctx.showSystemMessage([...answer.out, ...answer.err].join("\n"));
      };
    }
    entry.run(args, ctx);
    echo();
    this.showSlashWarnings();
  }

  /** Built on first use: a window with no local work folder places nothing. */
  private capsulePlacer(): CapsuleFilePlacer {
    this.placer ??= new CapsuleFilePlacer(this.localWorkdir());
    return this.placer;
  }

  /** The work folder this window's capsule writes on this machine; undefined for none. */
  private localWorkdir(): string | undefined {
    return this.scope.kind === "local"
      ? this.scope.profile.workdir
      : this.scope.kind === "unconfined"
        ? (this.opts.workdir ?? process.cwd())
        : this.scope.kind === "attached"
          ? this.opts.workdir
          : undefined;
  }

  /**
   * Gives this window its triggers, drawn on `session`: the work folder's, run by this
   * window alongside every other window open on it and the project's transit daemon.
   * A folder that is a link, or an approval key that is refused, leaves the window with
   * none, and `/trigger` says why.
   */
  private startTriggers(session: SessionScreen): void {
    if (this.triggerConsole) return;
    const injected = this.opts.triggerDeps ?? {};
    const deps = triggerDepsWith(injected);
    const workdir = this.opts.workdir ?? process.cwd();
    const key = new ApprovalKey(injected.keyFile ?? approvalKeyPath(), workdir);
    const opened = TriggerStore.open(workdir, { key });
    const unavailable = "refused" in opened ? opened.refused : key.refusal();
    const set = new TriggerSet(deps, {
      store: "refused" in opened ? null : opened,
      runner: this.triggerRunner,
      conversation: this.conversationId,
      showsPerson: true,
      lease: injected.lease,
      unavailable,
    });
    this.triggerConsole = new TriggerConsole(
      set,
      {
        setTriggers: (records, status) => session.setTriggers(records, status),
        showLines: (render) => session.showLines(render),
        showSystemMessage: (text) => session.showSystemMessage(text),
        showWarning: (title, detail) => session.showWarning(title, detail),
        requestRender: () => this.tui.requestRender(),
      },
      {
        cwd: workdir,
        now: deps.now,
        takeAutoApproval: (id) => this.autoApprovals.delete(id) && this.triggersSkipApproval(),
      },
    );
    this.wakeQueue = new WakeQueue(set, this.wakeTarget(), {
      showSystemMessage: (text) => session.showSystemMessage(text),
      showWarning: (title, detail) => session.showWarning(title, detail),
      showEnded: (title, detail, text) => {
        // The offer of a fresh launch: a new window in this folder sends it with ↑.
        this.opts.promptHistory?.record(text);
        if (this.endsOnErrorScreen()) this.endedWakeWarnings.push({ title: triggerWords.WAKE_ENDED_SCREEN_TITLE, detail: `${title}\n${detail}` });
        else session.showWarning(title, detail);
      },
      showSaved: (title, detail, text) => {
        // Another conversation's wake: ↑ in this window sends it to this capsule.
        this.opts.promptHistory?.record(text);
        session.showWarning(title, detail);
      },
      requestRender: () => this.tui.requestRender(),
    }, { now: deps.now });
    this.unregisterTriggerKill = onProcessExit(killRunningChecks);
    if (!("refused" in opened) && unavailable === null) {
      this.triggerInbox = new TriggerInbox({
        workdir,
        store: opened,
        now: deps.now,
        board: injected.board,
        autoApprove: (id) => {
          if (!this.triggersSkipApproval()) return false;
          this.autoApprovals.add(id);
          return true;
        },
      });
      set.onFolder((e) => {
        if (e.kind === "scanned") void this.triggerInbox?.poll();
      });
    }
    set.start();
  }

  /**
   * Whether a trigger this window's capsule asks for starts without a person's approval:
   * always when mur reported the capsule unconfined, where it already runs as the person
   * and could approve its own request; otherwise by the `triggerApproval` setting.
   */
  private triggersSkipApproval(): boolean {
    return this.reportedUnconfined || this.config.triggerApproval === "skip";
  }

  /**
   * Whether this window's capsule ending puts up the error screen: a local capsule's
   * alive-poll does, unless the window hands failures back (triage) or has no poll (`--url`).
   */
  private endsOnErrorScreen(): boolean {
    return !this.opts.onLeave && !this.opts.url && !this.opts.watch;
  }

  /** Asks the wake queue to look again on the next tick, once what just happened is drawn. */
  private pokeWakes(): void {
    if (!this.wakeQueue) return;
    setImmediate(() => this.wakeQueue?.poke());
  }

  /** This window's capsule, as its triggers' wakes reach it. */
  private wakeTarget(): WakeTarget {
    return {
      state: () => this.wakeState(),
      startTask: (wake) => this.sendWake(wake),
      answer: (taskId, wake) => this.answerWithWake(taskId, wake),
    };
  }

  private wakeState(): WakeTargetState {
    if (this.capsuleEnded) return { kind: "gone", reason: this.capsuleEnded.reason };
    if (!this.capsule || !this.sessionScreen) return { kind: "gone", reason: triggerWords.CAPSULE_ENDED_DETAIL };
    const task = this.taskState;
    // Another client's question is not one a wake may answer.
    if (task.status === "input-required" && !this.observedTasks.has(task.taskId)) {
      return { kind: "input-required", taskId: task.taskId, safetyCheck: parseSafetyCheckPrompt(task.prompt) !== null };
    }
    if (this.sendsInFlight + this.observedInFlight > 0 || this.cancelling) return { kind: "busy" };
    return { kind: "idle" };
  }

  /**
   * Whether the capsule still runs, asked before a wake is handed over: a local capsule
   * that exited is marked ended (and its exit said) rather than sent to.
   */
  private async wakeCapsuleAlive(capsule: CapsuleHandle): Promise<boolean> {
    let alive = true;
    try {
      alive = await capsule.isAlive();
    } catch {
      alive = true; // not verifiable: the send itself says what is wrong
    }
    if (alive) return true;
    this.markCapsuleEnded(describeCapsuleExit(capsule, this.opts.attach));
    // After the queue has said this wake, the exit is said as the alive-poll says it.
    setImmediate(() => this.capsuleExited(capsule));
    return false;
  }

  /** A wake to an idle capsule: a new task through the same path as a typed message. */
  private async sendWake(wake: Wake): Promise<WakeOutcome> {
    const capsule = this.capsule;
    if (!capsule || !this.sessionScreen) return { kind: "gone", reason: triggerWords.CAPSULE_ENDED_DETAIL };
    if (!(await this.wakeCapsuleAlive(capsule))) return { kind: "gone", reason: this.capsuleEnded?.reason ?? triggerWords.CAPSULE_ENDED_DETAIL };
    // The person may have sent something meanwhile: then it waits again, behind that.
    if (this.wakeState().kind !== "idle" || this.capsule !== capsule) return { kind: "not-now" };
    return new Promise<WakeOutcome>((resolve) => {
      this.submitMessage(wake.text, { line: wake.line, source: wake.id }, [wake.note], resolve);
    });
  }

  /** A wake to a capsule asking an ordinary question: it is the answer, as handleRespond sends one. */
  private async answerWithWake(taskId: string, wake: Wake): Promise<WakeOutcome> {
    const capsule = this.capsule;
    if (!capsule || !this.sessionScreen) return { kind: "gone", reason: triggerWords.CAPSULE_ENDED_DETAIL };
    if (!(await this.wakeCapsuleAlive(capsule))) return { kind: "gone", reason: this.capsuleEnded?.reason ?? triggerWords.CAPSULE_ENDED_DETAIL };
    const state = this.wakeState();
    const screen = this.sessionScreen;
    if (state.kind !== "input-required" || state.taskId !== taskId || state.safetyCheck || !screen || this.capsule !== capsule) {
      return { kind: "not-now" };
    }
    const prevItems = this.taskState.status === "input-required" ? this.taskState.items : [];
    this.taskState = { status: "working", taskId, items: [...prevItems] };
    screen.hideInputRequired();
    screen.setInputMode("working");
    screen.showSystemMessage(triggerWords.wakeAnsweredLine(wake.line, wake.id));
    this.tui.requestRender();
    try {
      await capsule.respond(taskId, wake.text, this.tokenOption());
      return { kind: "answered", taskId };
    } catch (err) {
      return this.wakeSendFailed(capsule, err);
    }
  }

  /** A wake's send or answer threw: an ended capsule is the ended case, else the error is shown as for any send. */
  private async wakeSendFailed(capsule: CapsuleHandle, err: unknown): Promise<WakeOutcome> {
    const reason = describeError(err, this.doorContext);
    let alive = true;
    try {
      alive = await capsule.isAlive();
    } catch {
      alive = true;
    }
    if (!alive) {
      this.markCapsuleEnded(describeCapsuleExit(capsule, this.opts.attach));
      setImmediate(() => this.capsuleExited(capsule));
      return { kind: "gone", reason: this.capsuleEnded?.reason ?? reason };
    }
    this.showError(reason, capsule.sessionId);
    return { kind: "failed", reason };
  }

  /**
   * Lets this window's triggers go quietly: project ones are released for another runner,
   * its session ones end, and running checks are killed.
   */
  private stopTriggers(): void {
    this.triggerInbox?.stop();
    this.triggerInbox = null;
    this.wakeQueue?.stop();
    this.wakeQueue = null;
    this.triggerConsole?.stop();
    this.triggerConsole = null;
    this.unregisterTriggerKill?.();
    this.unregisterTriggerKill = null;
  }

  /** One line per file the slash registry skipped since the last time this asked. */
  private showSlashWarnings(): void {
    for (const warning of this.slash.takeNewWarnings()) {
      this.sessionScreen?.showSystemMessage(`skipped ${warning.path}: ${warning.message}`);
    }
  }

  /** What the first q at an empty prompt says the second will do. */
  private quitNotice(): string {
    if (this.sendsInFlight + this.observedInFlight > 0) {
      return this.conversationOnly()
        ? "Press q again to leave — this stops the turn in progress"
        : "Press q again to leave — the capsule keeps working on this turn";
    }
    if (this.leavesNothingBehind()) return "Press q again to leave — nothing was said, so nothing is left running";
    return this.conversationOnly()
      ? "Press q again to leave — this stops the capsule"
      : "Press q again to detach — the capsule keeps running";
  }

  /**
   * Takes the first of the two Ctrl+C (or q) presses that quit, and says so. Lapses
   * on its own, so a press minutes ago is not still waiting to be completed by an
   * unrelated one.
   */
  private armQuit(key: "ctrl-c" | "q", message: string): void {
    this.armedQuit = key;
    if (this.armedQuitTimer) clearTimeout(this.armedQuitTimer);
    this.armedQuitTimer = setTimeout(() => {
      this.armedQuit = null;
      this.armedQuitTimer = null;
    }, ARM_QUIT_MS);
    this.armedQuitTimer.unref?.();
    this.tui.showNotice(`  \x1b[38;5;214m⚠\x1b[0m \x1b[2m${message}\x1b[0m`, ARM_QUIT_MS);
  }

  /**
   * PATH with ~/.nexus/bin first, for a launch of `manifestPath` when it declares a
   * tool-browser of any scope and that folder exists; undefined when PATH stays as it is. One stat,
   * no detection.
   */
  private browserLaunchPath(manifestPath: string): string | undefined {
    let text: string;
    try {
      text = fs.readFileSync(manifestPath, "utf8");
    } catch {
      return undefined;
    }
    if (!manifestHasBrowserTool(text)) return undefined;
    const next = pathWithNexusBin(process.env.PATH, this.opts.browserHome ?? os.homedir());
    return next === process.env.PATH ? undefined : next;
  }

  /** Opens the settings panel, applying and persisting each change as it is made. */
  private openConfig(): void {
    const session = this.sessionScreen;
    if (!session) return;
    session.showConfigOverlay(
      this.config,
      (next) => {
        this.config = next;
        session.setConfig(next);
        this.slash.setConfig(next);
        this.showSlashWarnings();
        if (!saveConfig(next)) session.showRefusal("Settings changed for this session, but could not be saved.");
      },
      this.browserConfigRow(),
      this.reportedUnconfined,
    );
  }

  /**
   * The `/config` Browser tool row, for a window with a local manifest: a local launch
   * or a reattach in its own project. None for `--url` or a watch. It always edits the
   * original manifest, never the overlay or chat copy launched from it.
   */
  private browserConfigRow(): { state: BrowserRowState; onAdd: (overlay: ConfigOverlay) => void } | undefined {
    if (this.opts.url || this.opts.watch || this.opts.leaveOnly) return undefined;
    const manifestPath = this.opts.manifestPath ?? "murmur.yaml";
    let text: string;
    try {
      text = fs.readFileSync(manifestPath, "utf8");
    } catch {
      return undefined;
    }
    let state: BrowserRowState;
    const declared = browserToolEntryName(text);
    if (declared !== undefined) {
      state = { kind: "declared", name: declared };
    } else {
      const detection = (this.opts.detectBrowser ?? (() => detectBrowserOffer()))();
      state = detection.kind === "found" ? { kind: "offer", found: detection } : detection;
    }
    const onAdd = (overlay: ConfigOverlay): void => {
      const found = state.kind === "offer" || state.kind === "failed" ? state.found : undefined;
      if (found === undefined) return;
      state = { kind: "adding" };
      overlay.setBrowserState(state);
      this.tui.requestRender();
      void addBrowserToProject(manifestPath, found, {
        installArtifact: this.opts.installArtifact ?? runInstallArtifact,
        ...(this.opts.browserHome !== undefined ? { home: this.opts.browserHome } : {}),
      }).then(
        (result) => {
          if (result.kind === "added") {
            state = { kind: "added" };
            this.sessionScreen?.showSystemMessage(
              `Added ${BROWSER_TOOL_ARTIFACT} ${result.version} to ${manifestPath}; it takes effect at the next launch.`,
            );
          } else if (result.kind === "already") {
            state = { kind: "declared" };
          } else if (result.kind === "failed") {
            state = { kind: "failed", reason: result.warning.detail, found };
          } else {
            state = { kind: "failed", reason: result.reason, found };
          }
          overlay.setBrowserState(state);
          this.tui.requestRender();
        },
        (err: unknown) => {
          state = { kind: "failed", reason: errorMessage(err), found };
          overlay.setBrowserState(state);
          this.tui.requestRender();
        },
      );
    };
    return { state, onAdd };
  }

  // ── Hand-offs ────────────────────────────────────────────────────────────────

  private handoffDeps(): Required<HandoffDeps> {
    const deps = this.opts.handoffs ?? {};
    return {
      readMachine: deps.readMachine ?? (() => readMachineCapsules()),
      follow: deps.follow ?? followDoor,
      open:
        deps.open ??
        (async (target, host) => {
          // Imported here, not at the top: memberWatch imports this module.
          const { watchHandoff } = await import("./memberWatch.js");
          return watchHandoff(this.tui, host, target, { config: this.config, slashRegistry: this.watchSlashRegistry() });
        }),
      now: deps.now ?? Date.now,
    };
  }

  private watchSlashRegistry(): SlashRegistry {
    return this.opts.watchSlashRegistry ?? (this.opts.watch ? this.slash : SlashRegistry.builtinsOnly(this.config));
  }

  private wireHandoffs(session: SessionScreen): void {
    session.onHandoffOpen = (rowId) => void this.openHandoff(rowId);
    session.onHandoffDismiss = (rowId) => {
      if (this.handoffs.dismiss(rowId)) this.pushHandoffs();
    };
    session.setHandoffs(this.handoffs.rows(), this.handoffDeps().now());
  }

  /** One event from the session's door, or from a followed child's, given to the hand-off rows. */
  private noteHandoff(source: HandoffSource, event: A2AEvent): void {
    if (!this.handoffs.note(source, event, this.handoffDeps().now())) return;
    this.pushHandoffs();
    this.resolveHandoffReach();
    this.startHandoffFollows();
  }

  /**
   * Draws the rows as they are now, ends the follows of rows that are over or gone, and
   * runs the tick while any row is left.
   */
  private pushHandoffs(): void {
    for (const [rowId, controller] of this.handoffFollows) {
      const row = this.handoffs.get(rowId);
      if (row === undefined || row.state === "done" || row.state === "failed") {
        controller.abort();
        this.handoffFollows.delete(rowId);
      }
    }
    for (const rowId of this.handoffTargets.keys()) {
      if (this.handoffs.get(rowId) === undefined) this.handoffTargets.delete(rowId);
    }
    this.sessionScreen?.setHandoffs(this.handoffs.rows(), this.handoffDeps().now());
    if (this.handoffs.isEmpty()) {
      if (this.handoffTimer) {
        clearInterval(this.handoffTimer);
        this.handoffTimer = null;
      }
    } else if (!this.handoffTimer && !this.detached && !this.left) {
      this.handoffTimer = setInterval(() => this.handoffTick(), HANDOFF_TICK_MS);
      // A repaint timer should never be the reason the process stays alive.
      this.handoffTimer.unref?.();
    }
    this.tui.requestRender();
  }

  private handoffTick(): void {
    this.handoffs.prune(this.handoffDeps().now());
    this.pushHandoffs();
    this.resolveHandoffReach();
    this.startHandoffFollows();
  }

  /** The session that made `row`'s call: this window's for a row of its own, the parent's capsule for a nested one. */
  private callerSessionOf(row: HandoffRow): string | undefined {
    if (row.parentId === undefined) return this.opts.watch?.target.sessionId ?? this.capsule?.sessionId;
    const parent = this.handoffTargets.get(row.parentId);
    if (!parent) return undefined;
    return parent.kind === "member" ? parent.member.record.sessionId : parent.record.sessionId;
  }

  /**
   * Asks `mur ps --json` once where the capsules of rows not found yet are, at most every
   * HANDOFF_REACH_RETRY_MS. A listing that fails leaves them as they were, or says why
   * when it is a `mur` nexus cannot use.
   */
  private resolveHandoffReach(): void {
    const deps = this.handoffDeps();
    if (this.handoffReading || this.detached || this.left || this.handoffs.needingReach().length === 0) return;
    const now = deps.now();
    if (now - this.handoffReachAt < HANDOFF_REACH_RETRY_MS) return;
    this.handoffReachAt = now;
    this.handoffReading = true;
    void deps
      .readMachine()
      .then(
        (machine) => {
          for (const row of this.handoffs.needingReach()) {
            const caller = this.callerSessionOf(row);
            if (caller === undefined) continue;
            const found = resolveHandoffReach(row, caller, machine);
            if (found.target) this.handoffTargets.set(row.id, found.target);
            else this.handoffTargets.delete(row.id);
            this.handoffs.setReach(row.id, found.reach, found.capsule);
          }
        },
        (err: unknown) => {
          const lines = murCannotListLines(err, "nexus");
          if (!lines) return;
          const reason = `mur could not list this machine's running capsules: ${lines[0]}`;
          for (const row of this.handoffs.needingReach()) this.handoffs.setReach(row.id, { kind: "unreachable", reason });
        },
      )
      .finally(() => {
        this.handoffReading = false;
        if (this.detached || this.left) return;
        this.pushHandoffs();
        this.startHandoffFollows();
      });
  }

  /** Opens an observer watch on the door of each row found and not followed yet. */
  private startHandoffFollows(): void {
    if (this.detached || this.left) return;
    const deps = this.handoffDeps();
    for (const row of this.handoffs.toFollow()) {
      const target = this.handoffTargets.get(row.id);
      if (!target) continue;
      // The listing's own record: its door token is non-enumerable.
      const record = target.kind === "member" ? target.member.record : target.record;
      const controller = new AbortController();
      this.handoffFollows.set(row.id, controller);
      this.handoffs.setFollowed(row.id, true);
      const source: HandoffSource = { kind: "row", rowId: row.id };
      void (async () => {
        try {
          for await (const event of deps.follow(record, controller.signal)) {
            if (controller.signal.aborted || event.type === "CapsuleClosedEvent") break;
            this.noteHandoff(source, event);
          }
        } catch {
          // A follow that fails changes nothing: the calling task's end still settles the row.
        } finally {
          controller.abort();
          if (this.handoffFollows.get(row.id) === controller) this.handoffFollows.delete(row.id);
        }
      })();
    }
  }

  /** Ends every hand-off follow and the tick, for a window that is going away. */
  private stopHandoffs(): void {
    if (this.handoffTimer) {
      clearInterval(this.handoffTimer);
      this.handoffTimer = null;
    }
    for (const controller of this.handoffFollows.values()) controller.abort();
    this.handoffFollows.clear();
  }

  /**
   * Enter on a reachable row: the watch-only view on its capsule takes the screen, and
   * this window's transcript keeps everything that arrives meanwhile. Leaving that view
   * draws the transcript again and gives the keys back.
   */
  private async openHandoff(rowId: string): Promise<void> {
    const session = this.sessionScreen;
    const target = this.handoffTargets.get(rowId);
    if (!session || !target || this.handoffOpen || this.detached || this.left) return;
    const label = target.kind === "member" ? memberLabel(target.member) : target.label;
    this.handoffOpen = true;
    session.suspendTranscript();
    this.tui.replaceHistory([]);
    let outcome: WatchOutcome;
    try {
      outcome = await this.handoffDeps().open(target, session);
    } catch (err) {
      outcome = { kind: "failed", reason: errorMessage(err) };
    }
    session.resumeTranscript();
    this.tui.onRowClick = this.rowClick(session);
    this.tui.onWidthChange = () => session.reflow();
    session.returnFocus();
    this.handoffOpen = false;
    if (outcome.kind === "failed") session.showSystemMessage(`nexus could not watch ${label}: ${outcome.reason}`);
    else if (outcome.kind === "ended") session.showSystemMessage(`${label} has ended: ${outcome.reason}`);
    this.pushHandoffs();
    const heldError = this.heldError;
    const heldDetach = this.heldDetach;
    this.heldError = null;
    this.heldDetach = null;
    if (heldError) this.showError(...heldError);
    if (heldDetach) this.detach(heldDetach);
    this.tui.requestRender();
  }

  // ── Images and safety checks ──────────────────────────────────────────────────

  /** A scrollback click: a fold line folds, an image line opens its image. */
  private rowClick(session: SessionScreen): (historyRow: number) => boolean {
    return (historyRow) => {
      if (session.toggleFoldAt(historyRow)) return true;
      const ref = session.imageAt(historyRow);
      if (!ref) return false;
      void this.openImage(session, ref);
      return true;
    };
  }

  /** Gives `session` the image lines this window's fetches say, and Enter's image. */
  private wireImages(session: SessionScreen): void {
    session.setAttachmentLine((ref, width) => attachmentLine(ref, this.attachments.status(ref.sha256), undefined, width));
    session.onOpenNewestImage = () => {
      const newest = session.images().at(-1);
      if (!newest) return false;
      void this.openImage(session, newest);
      return true;
    };
  }

  /** The line a screenshot shows as, in `width` columns, or null for none. */
  private screenshotLine(ref: AttachmentRef | undefined, width?: number): string | null {
    return ref ? attachmentLine(ref, this.attachments.status(ref.sha256), undefined, width) : null;
  }

  /**
   * Opens a waiting task's question: the safety check panel when the prompt is murmur's
   * safety check, otherwise the text overlay, unchanged.
   */
  private showRequest(screen: SessionScreen, prompt: string, screenshot: AttachmentRef | undefined): void {
    const check = parseSafetyCheckPrompt(prompt);
    if (!check) {
      screen.showInputRequired(prompt);
      return;
    }
    if (screenshot) this.attachments.queue(screenshot);
    screen.showSafetyCheck(check, (width) => this.screenshotLine(screenshot, width), () => {
      if (screenshot) void this.openImage(screen, screenshot, this.safetyCheckViewerExtras(check));
    });
  }

  /** In the image view opened from the panel, `y` and `n` still answer the check. */
  private safetyCheckViewerExtras(_check: SafetyCheckPrompt): ImageViewerExtras {
    return {
      footer: ["\x1b[1;33msafety check\x1b[0m  [y] allow  [n] refuse"],
      handleKey: (event) => {
        if (event.ctrl || event.alt || event.super) return false;
        if (event.key !== "y" && event.key !== "n") return false;
        this.handleRespond(event.key === "y" ? "yes" : "no");
        return true;
      },
    };
  }

  private detectImages(): Promise<ImageSupport> {
    this.imageSupport ??= this.opts.images?.detect
      ? this.opts.images.detect()
      : detectImageSupport(this.tui.queryChannel(), process.env);
    return this.imageSupport;
  }

  /**
   * Shows `ref`: drawn full-screen when the terminal said it draws images and the bytes are
   * a format it draws, else opened in the system viewer once fetched, else a message saying
   * where the file is and why neither happened.
   */
  private async openImage(session: SessionScreen, ref: AttachmentRef, extras?: ImageViewerExtras): Promise<void> {
    const support = await this.detectImages();
    const status = await this.attachments.ensure(ref);
    if (this.sessionScreen !== session) return;
    if (status.state === "failed") {
      session.showSystemMessage(`nexus could not fetch that image: ${status.reason}`);
      this.tui.requestRender();
      return;
    }
    if (status.state !== "ready") return;
    let reason: string | null = support.why;
    if (support.protocol !== "none") {
      let dims: ReturnType<typeof imageDimensions>;
      try {
        dims = imageDimensions(fs.readFileSync(status.path));
      } catch {
        dims = undefined;
      }
      reason = undrawableReason(support, ref, dims);
    }
    if (reason === null) {
      session.showImageViewer(this.makeViewer(session, support, ref, extras));
      return;
    }
    const opened = (this.opts.images?.openSystemViewer ?? ((file: string) =>
      openWithSystemViewer(file, { onError: (message) => this.tui.showNotice(`  \x1b[2m${message}\x1b[0m`) })))(status.path);
    const shown = attachmentLine(ref, status).split(" · ").at(-1) ?? status.path;
    if ("refusal" in opened) {
      session.showSystemMessage(`The image is at ${shown}. nexus did not draw it: ${reason}. It did not open it in a viewer: ${opened.refusal}.`);
    } else {
      this.tui.showNotice(`  \x1b[2mopened ${shown} in the system viewer${support.protocol === "none" ? "" : ` (${reason})`}\x1b[0m`);
    }
    this.tui.requestRender();
  }

  private makeViewer(session: SessionScreen, support: ImageSupport, start: AttachmentRef, extras?: ImageViewerExtras): ImageViewer {
    return new ImageViewer({
      images: () => session.images(),
      status: (ref) => this.attachments.status(ref.sha256),
      ensure: (ref) => this.attachments.ensure(ref),
      support,
      height: () => Math.max(1, this.tui.height - 1),
      place: (placement) => (placement ? this.tui.showImage(placement) : this.tui.clearImage()),
      openExternally: (ref) => {
        const status = this.attachments.status(ref.sha256);
        if (status.state !== "ready") return;
        const opened = (this.opts.images?.openSystemViewer ?? ((file: string) => openWithSystemViewer(file)))(status.path);
        this.tui.showNotice(`  \x1b[2m${"refusal" in opened ? `no viewer: ${opened.refusal}` : "opened in the system viewer"}\x1b[0m`);
      },
      requestRender: () => this.tui.requestRender(),
      imageId: this.nextImageId++,
    }, start, extras);
  }

  private handleRespond(response: string): void {
    if (response.trim() === "") return;
    if (!this.capsule || !this.sessionScreen) return;
    if (this.opts.watch) {
      // Answering the team's question is steering, and only an open question has a task to answer.
      const request = this.pendingRequest;
      if (this.watchPhase !== "steering" || !request) return;
      this.requestShown = false;
      this.sessionScreen.hideInputRequired();
      this.sessionScreen.setInputMode("active");
      this.tui.requestRender();
      this.capsule.respond(request.taskId, response, this.tokenOption()).catch((err: unknown) => {
        this.showError(describeError(err, this.doorContext), this.capsule?.sessionId);
      });
      return;
    }
    // Another client's task may ask while this window's own holds the live frame.
    const taskId = this.opts.join && this.taskState.status === "input-required" ? this.taskState.taskId : this.currentTaskId;
    const prevItems = this.taskState.status === "input-required" ? this.taskState.items : [];
    this.taskState = { status: "working", taskId, items: [...prevItems] };
    this.sessionScreen.hideInputRequired();
    this.sessionScreen.setInputMode("working");
    this.tui.requestRender();

    this.capsule.respond(taskId, response, this.tokenOption()).catch((err: unknown) => {
      this.showError(describeError(err, this.doorContext), this.capsule?.sessionId);
    });
  }
}

/** Puts an environment variable back as it was, deleting it when it was unset. */
function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
