// Test-only harness that drives a real App + TUI, backed by a stub Terminal, through
// a scripted sequence of capsule stream events — without touching a real TTY or
// spawning a real `mur` process.
//
// `../../src/client.js` is module-mocked once, at import time, so `App`'s
// `launch`/`connect` calls resolve to a fake CapsuleHandle whose `sendTask` queues
// whatever event array the currently active scenario configured. Node's module mocks
// are installed by resolved specifier and last for the process, which is why this
// mock is set up unconditionally here rather than per-test — reinstalling would be a
// no-op after the first import of `App.js` anyway, since ESM caches the module graph.
import { mock, after } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  A2AError,
  A2ATransportError,
  A2AAbortError,
  A2AProtocolError,
  A2ARefusedError,
  A2ATaskNotCancelableError,
  A2AUnauthorizedError,
  SessionNotFoundError,
} from "murmur-sdk-ts";
import type { LaunchOptions, CancelResult, RequestOptions, TaskSnapshot, ListTasksQuery, AchievedContainment, TaskStatus } from "murmur-sdk-ts";
import type { InputHandler } from "../../src/tui/terminal.js";

// Scratch files a launch or a test makes under os.tmpdir() go into one directory this
// test process owns and removes itself; os.tmpdir() reads TMPDIR on each call.
const harnessTmp = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-harness-"));
process.env.TMPDIR = harnessTmp;
process.once("exit", () => fs.rmSync(harnessTmp, { recursive: true, force: true }));

// Tests that launch against this project's own real murmur.yaml (relative to
// process.cwd(), by App's own default) inherit its murmur/tool-github entry, which
// gates the launch behind a resolving GITHUB_TOKEN. None of these scenarios are testing
// that gate (see App.githubToken.test.ts for that), so a harness-only token keeps them
// launching as they would without the entry.
process.env.GITHUB_TOKEN ??= "nexus-test-harness-token";

export type FakeEvent = Record<string, unknown> & { type: string };

export interface FakeStreamOptions {
  signal?: AbortSignal;
  /** The conversation a send joins — `SendOptions.contextId` on the real handle. */
  contextId?: string;
  /** The door token, when the window has one — `RequestOptions.token` on the real handle. */
  token?: string;
}

export type IsAliveFn = () => Promise<boolean>;

export interface FakeCapsule {
  url: string | undefined;
  pid: number | null;
  sessionId: string;
  name: string;
  version: string;
  inferenceDriverArtifact: string | undefined;
  inferenceModel: string | undefined;
  inferenceEffort: string | undefined;
  inferenceThinking: string | undefined;
  exitCode: number | null;
  signalCode: string | null;
  stderr: { buffered: readonly string[] } | undefined;
  containment: AchievedContainment | undefined;
  isAlive(): Promise<boolean>;
  kill(): Promise<void>;
  detach(): void;
  respond(taskId: string, message: string, options?: RequestOptions): Promise<void>;
  sendTask(payload: string, options?: FakeStreamOptions): Promise<string>;
  watchSession(options?: FakeStreamOptions): AsyncGenerator<FakeEvent>;
  cancelTask(taskId: string, options?: RequestOptions): Promise<CancelResult>;
  listTasks(query?: ListTasksQuery, options?: RequestOptions): Promise<TaskSnapshot[]>;
  getTask(taskId: string, options?: RequestOptions): Promise<TaskStatus>;
}

export type GetTaskFn = (taskId: string, options?: RequestOptions) => Promise<TaskStatus>;

export type CancelTaskFn = (taskId: string) => Promise<CancelResult>;

let nextEvents: FakeEvent[] = [];
let isAliveImpl: IsAliveFn = () => Promise.resolve(true);
let isAliveCallCount = 0;
let streamError: Error | null = null;
let watchError: Error | null = null;
let watchQueue: FakeEvent[] = [];
let watchWake: (() => void) | null = null;
let taskSeq = 0;
let lastWatchOptions: FakeStreamOptions | undefined;
// Which way a window left: what `quit()` asked of the capsule, in call order.
let exitCalls: Array<"kill" | "detach"> = [];
let respondError: Error | null = null;
let launchError: Error | null = null;
let lastStreamOptions: FakeStreamOptions | undefined;
let streamedPayloads: string[] = [];
let lastLaunchOptions: LaunchOptions | undefined;
// MURMUR_FILESYSTEM_ALLOW as the last launch() saw it: App sets it only around the call.
let lastLaunchFilesystemAllow: string | undefined;
let lastLaunchManifestPath: string | undefined;
// HOME as the last launch() saw it: nexus's own, which a launch leaves as it is.
let lastLaunchHome: string | undefined;
let lastLaunchPath: string | undefined;
// Run inside launch(), while App's launch environment is still in place.
let launchHook: (() => void) | null = null;
let containmentValue: AchievedContainment | undefined;
let launchCallCount = 0;
let connectCallCount = 0;
let lastConnectUrl: string | undefined;
let lastConnectOptions: RequestOptions | undefined;
let lastCancelOptions: RequestOptions | undefined;
let lastRespondOptions: RequestOptions | undefined;
let cancelTaskImpl: CancelTaskFn = () =>
  Promise.resolve({ status: { state: "canceled" }, residue: [], residueSupported: true });
let cancelTaskCalls: string[] = [];
let exitCodeValue: number | null = null;
let signalCodeValue: string | null = null;
let stderrBufferedValue: readonly string[] = [];
let listTasksResult: TaskSnapshot[] | Error = [];
let respondCalls: Array<{ taskId: string; message: string; options?: RequestOptions }> = [];
let capsuleUrlValue: string | undefined;
const defaultGetTask: GetTaskFn = () => Promise.reject(new Error("test harness: getTask is not scripted"));
let getTaskImpl: GetTaskFn = defaultGetTask;
let getTaskCalls: Array<{ taskId: string; options?: RequestOptions }> = [];

/** Resets every script back to its default. Call at the top of each test/scenario. */
export function resetFakeCapsuleScripts(): void {
  exitCalls = [];
  nextEvents = [];
  isAliveImpl = () => Promise.resolve(true);
  isAliveCallCount = 0;
  streamError = null;
  watchError = null;
  watchQueue = [];
  watchWake = null;
  taskSeq = 0;
  lastWatchOptions = undefined;
  respondError = null;
  launchError = null;
  lastStreamOptions = undefined;
  streamedPayloads = [];
  lastLaunchOptions = undefined;
  lastLaunchFilesystemAllow = undefined;
  lastLaunchManifestPath = undefined;
  lastLaunchHome = undefined;
  lastLaunchPath = undefined;
  launchHook = null;
  containmentValue = undefined;
  launchCallCount = 0;
  connectCallCount = 0;
  lastConnectUrl = undefined;
  lastConnectOptions = undefined;
  lastCancelOptions = undefined;
  lastRespondOptions = undefined;
  cancelTaskImpl = () => Promise.resolve({ status: { state: "canceled" }, residue: [], residueSupported: true });
  cancelTaskCalls = [];
  exitCodeValue = null;
  signalCodeValue = null;
  stderrBufferedValue = [];
  listTasksResult = [];
  respondCalls = [];
  capsuleUrlValue = undefined;
  getTaskImpl = defaultGetTask;
  getTaskCalls = [];
}

/** Scripts `getTask()`; looked up fresh on every call. Default: rejects, as a door that does not know the task. */
export function scriptGetTask(impl: GetTaskFn): void {
  getTaskImpl = impl;
}

/** Every `getTask()` call, in order. */
export function getGetTaskCalls(): ReadonlyArray<{ taskId: string; options?: RequestOptions }> {
  return getTaskCalls;
}

/** Scripts `capsule.url` — the door attachments are fetched from — for the next fake capsule. Default none. */
export function scriptCapsuleUrl(url: string | undefined): void {
  capsuleUrlValue = url;
}

/** Scripts what `listTasks()` resolves with, or the error it rejects with. Default `[]`. */
export function scriptListTasks(result: TaskSnapshot[] | Error): void {
  listTasksResult = result;
}

/** Every `respond()` call, in order. */
export function getRespondCalls(): ReadonlyArray<{ taskId: string; message: string; options?: RequestOptions }> {
  return respondCalls;
}

/** Scripts `capsule.exitCode`/`capsule.signalCode` for the next fake capsule. */
export function scriptExit(exitCode: number | null, signalCode: string | null = null): void {
  exitCodeValue = exitCode;
  signalCodeValue = signalCode;
}

/** Scripts `capsule.containment` — what mur reported — for the next fake capsule. Default `undefined`. */
export function scriptContainment(containment: AchievedContainment | undefined): void {
  containmentValue = containment;
}

/** Scripts `capsule.stderr.buffered` for the next fake capsule. */
export function scriptStderrBuffered(lines: readonly string[]): void {
  stderrBufferedValue = lines;
}

/** Scripts `cancelTask()`'s behavior; the implementation is looked up fresh on every call. */
export function scriptCancelTask(impl: CancelTaskFn): void {
  cancelTaskImpl = impl;
}

/** Every `taskId` argument `cancelTask()` was called with, in call order. */
export function getCancelTaskCalls(): string[] {
  return cancelTaskCalls;
}

/** Scripts `isAlive()`'s resolved value; the implementation is looked up fresh on every call. */
export function scriptIsAlive(impl: IsAliveFn): void {
  isAliveImpl = impl;
}

/** What the app asked of the capsule on the way out — "kill" or "detach". */
export function getExitCalls(): ReadonlyArray<"kill" | "detach"> {
  return exitCalls;
}

export function getIsAliveCallCount(): number {
  return isAliveCallCount;
}

/** Makes `sendTask()` reject, simulating a capsule that will not take the task. */
export function scriptStreamError(err: Error): void {
  streamError = err;
}

/**
 * Scripts the event array each `sendTask()` puts on the shared watch, as that
 * task's events.
 * Unlike `runScenario()` (which sets this internally and drives a single
 * `handleSend()` call to completion), this is for tests that need to call
 * `handleSend()`/`handleCancel()` multiple times themselves with precise control
 * over the timing between calls.
 */
export function scriptEvents(events: FakeEvent[]): void {
  nextEvents = events;
}

/**
 * Pushes a single connection-level frame (no `taskId`) directly onto the
 * shared watch queue, mirroring `sendTask()`'s push but without task-tagging
 * it — the only way to get a frame like `SessionLaggedEvent` or
 * `CapsuleClosedEvent` onto the fake watch stream, since `sendTask()` always
 * stamps a `taskId` onto every event it pushes.
 */
export function scriptWatchEvent(event: FakeEvent): void {
  watchQueue.push(event);
  const wake = watchWake;
  watchWake = null;
  wake?.();
}

/** The `options` most recently passed to `watchSession()`. */
export function getLastWatchOptions(): FakeStreamOptions | undefined {
  return lastWatchOptions;
}

/** Makes `watchSession()` throw instead of yielding, simulating a lost watch. */
export function scriptWatchError(err: Error): void {
  watchError = err;
}

/** Makes `respond()` reject with the given error. */
export function scriptRespondError(err: Error): void {
  respondError = err;
}

/** Makes `launch()`/`connect()` reject with the given error, simulating a doLaunch() failure. */
export function scriptLaunchError(err: Error): void {
  launchError = err;
}

/** The `options` most recently passed to `sendTask()` — used to assert the abort seam. */
export function getLastStreamOptions(): FakeStreamOptions | undefined {
  return lastStreamOptions;
}

/** Every `payload` argument `sendTask()` was called with, in call order. */
export function getStreamedPayloads(): string[] {
  return streamedPayloads;
}

/** The `options` most recently passed to the mocked `launch()` — used to assert --continue/--resume wiring. */
export function getLastLaunchOptions(): LaunchOptions | undefined {
  return lastLaunchOptions;
}

export function getLastLaunchFilesystemAllow(): string | undefined {
  return lastLaunchFilesystemAllow;
}

/** The manifest path the last `launch()` was given. */
export function getLastLaunchManifestPath(): string | undefined {
  return lastLaunchManifestPath;
}

/** Runs `hook` inside each `launch()`, while App's launch environment is in place. */
export function scriptLaunchHook(hook: (() => void) | null): void {
  launchHook = hook;
}

/** The HOME the last `launch()` ran with. */
export function getLastLaunchHome(): string | undefined {
  return lastLaunchHome;
}

/** The PATH the last `launch()` ran with. */
export function getLastLaunchPath(): string | undefined {
  return lastLaunchPath;
}

export function getLaunchCallCount(): number {
  return launchCallCount;
}

export function getLastConnectUrl(): string | undefined {
  return lastConnectUrl;
}

export function getConnectCallCount(): number {
  return connectCallCount;
}

/** The `options` most recently passed to the mocked `connect()` — where a door token reaches it. */
export function getLastConnectOptions(): RequestOptions | undefined {
  return lastConnectOptions;
}

/** The `options` most recently passed to `cancelTask()`. */
export function getLastCancelOptions(): RequestOptions | undefined {
  return lastCancelOptions;
}

/** The `options` most recently passed to `respond()`. */
export function getLastRespondOptions(): RequestOptions | undefined {
  return lastRespondOptions;
}

function makeFakeCapsule(): FakeCapsule {
  const events = nextEvents;
  return {
    url: capsuleUrlValue,
    pid: 4821,
    sessionId: "session-abcdef0123456789",
    name: "coding-agent",
    version: "1.0.0",
    inferenceDriverArtifact: undefined,
    inferenceModel: undefined,
    inferenceEffort: undefined,
    inferenceThinking: undefined,
    exitCode: exitCodeValue,
    signalCode: signalCodeValue,
    stderr: { buffered: stderrBufferedValue },
    containment: containmentValue,
    isAlive: () => {
      isAliveCallCount++;
      return isAliveImpl();
    },
    kill: async () => { exitCalls.push("kill"); },
    detach: () => { exitCalls.push("detach"); },
    respond: async (taskId: string, message: string, options?: RequestOptions) => {
      respondCalls.push({ taskId, message, options });
      lastRespondOptions = options;
      if (respondError) throw respondError;
    },
    // The real client submits with message/send and reads every task's events
    // off one stream/watch connection, so the fake does the same: sendTask
    // queues this task's scripted events onto the shared watch, tagged with the
    // id it just minted.
    async sendTask(payload: string, options?: FakeStreamOptions) {
      lastStreamOptions = options;
      streamedPayloads.push(payload);
      if (streamError) throw streamError;
      // Scripted events name their own task; reuse that id so a test can assert
      // on it. A second send of the same script gets a distinct id, since two
      // live tasks cannot share one.
      const n = ++taskSeq;
      const scripted = events.find((e) => typeof (e as { taskId?: unknown }).taskId === "string");
      const scriptedId = (scripted as { taskId?: string } | undefined)?.taskId;
      const taskId = scriptedId ? (n === 1 ? scriptedId : `${scriptedId}-${n}`) : `tsk_${n}`;
      for (const event of events) {
        watchQueue.push({ ...(event as object), taskId } as unknown as FakeEvent);
      }
      const wake = watchWake;
      watchWake = null;
      wake?.();
      return taskId;
    },
    async *watchSession(options?: FakeStreamOptions) {
      lastWatchOptions = options;
      if (watchError) throw watchError;
      // Never ends on its own, exactly as the observer endpoint does not.
      while (true) {
        while (watchQueue.length > 0) yield watchQueue.shift() as FakeEvent;
        await new Promise<void>((resolve) => {
          watchWake = resolve;
        });
      }
    },
    cancelTask: (taskId: string, options?: RequestOptions) => {
      cancelTaskCalls.push(taskId);
      lastCancelOptions = options;
      return cancelTaskImpl(taskId);
    },
    listTasks: async () => {
      if (listTasksResult instanceof Error) throw listTasksResult;
      return listTasksResult;
    },
    getTask: (taskId: string, options?: RequestOptions) => {
      getTaskCalls.push({ taskId, options });
      return getTaskImpl(taskId, options);
    },
  };
}

mock.module(new URL("../../src/client.ts", import.meta.url).href, {
  namedExports: {
    launch: async (manifestPath: string, options?: LaunchOptions) => {
      launchCallCount++;
      lastLaunchManifestPath = manifestPath;
      lastLaunchOptions = options;
      lastLaunchFilesystemAllow = process.env.MURMUR_FILESYSTEM_ALLOW;
      lastLaunchHome = process.env.HOME;
      lastLaunchPath = process.env.PATH;
      if (launchHook) launchHook();
      if (launchError) throw launchError;
      return makeFakeCapsule();
    },
    connect: async (url?: string, options?: RequestOptions) => {
      connectCallCount++;
      lastConnectUrl = url;
      lastConnectOptions = options;
      if (launchError) throw launchError;
      return makeFakeCapsule();
    },
    // App.ts also imports these directly from client.js — pass the real classes
    // through unchanged so `instanceof`/`.kind` checks in App.ts's error helper work.
    A2AError,
    A2ATransportError,
    A2AAbortError,
    A2AProtocolError,
    A2ARefusedError,
    A2ATaskNotCancelableError,
    A2AUnauthorizedError,
    // getConversation isn't exercised through App at all — nexus's
    // --continue/--resume resolution runs entirely in index.ts, before App exists.
    // These are only here so App.ts's `import { ... } from "./client.js"` (a single
    // module specifier) resolves against a consistent mock; the session resolution
    // tests (resumeResolution.ts) call the real, unmocked client.js directly instead.
    getConversation: async () => undefined,
    SessionNotFoundError,
  },
});

export class StubTerminal {
  width = 80;
  height = 24;
  writes: string[] = [];
  private pressHandler: InputHandler | undefined;
  write(data: string): void { this.writes.push(data); }
  start(_onResize: () => void): void {}
  stop(): void {}
  addInputHandler(handler?: InputHandler): void { this.pressHandler = handler; }
  /** Presses one key through everything the TUI routes keys to, as the real terminal does. */
  press(event: import("../../src/tui/keys.js").KeyEvent): { consume: boolean } | void {
    if (!this.pressHandler) throw new Error("no input handler: start the TUI first");
    return this.pressHandler(event);
  }
}

function flush(ticks = 1): Promise<void> {
  return (async () => {
    for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve));
  })();
}

export interface ScenarioResult {
  /** Every `tui.commit(lines)` call made during the scenario, in order. */
  commits: string[][];
  /** The live-frame `render()` output captured after the stream settled. */
  finalLiveFrame: string[];
  /** A snapshot of the in-flight `items` array taken on every `setLiveTask` call, in order. */
  liveTaskSnapshots: import("../../src/state.js").DisplayItem[][];
  /** `App`'s settled message list after the stream finished. */
  messages: import("../../src/state.js").Message[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app: any;
}

// Every App launchApp() builds. A local launch starts a ref'd liveness interval that
// only the App's own exit paths clear, so an App a test forgets to tear down would
// keep the file's process alive after every test passed. The file-level `after` hook
// below clears whatever is left once the file's tests have all run.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const launchedApps: any[] = [];
let clearLaunchedAppsHooked = false;

function clearLaunchedApps(): void {
  for (const app of launchedApps.splice(0)) {
    if (app.aliveTimer) clearInterval(app.aliveTimer);
  }
}

// Launches a fresh App/TUI pair against a fake capsule and waits for `doLaunch()` to
// settle, without sending any message. Useful for tests that only care about launch
// failures or the liveness-poll timer, not the stream-handling flow.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function launchApp(
  appOptions: Partial<import("../../src/App.js").AppOptions> = {},
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<{ app: any; tui: any; term: StubTerminal }> {
  // Deliberately does not clear `nextEvents`: scriptEvents() is documented as
  // scripting the *next* fake capsule, and this is where that capsule is built.
  // Clearing here made every scriptEvents() call before launchApp() a no-op.
  // Callers isolate themselves with resetFakeCapsuleScripts(), which does clear it.
  const { App } = await import("../../src/App.js");
  const { TUI } = await import("../../src/tui/tui.js");

  const term = new StubTerminal();
  const tui = new TUI(term as unknown as import("../../src/tui/terminal.js").Terminal);
  tui.start();

  // A launch asks `mur token` for its door token, and one that adds the GitHub tool runs
  // `mur install`. No fake capsule has a token, and no harness test may depend on the
  // `mur` on $PATH; a test that exercises the install passes its own installArtifact. A
  // local launch asks `mur run --explain-scope --json` for its host folders, answered
  // here with none; a test that exercises it passes its own readHostPaths. `/config`'s
  // Browser tool row runs `mur version --json` and looks for a browser on this machine,
  // answered here with a mur that cannot run the tool; a test of the row passes its own
  // detectBrowser.
  const app = new App(tui, {
    recordDoorToken: async () => ({ kind: "none" as const }),
    readHostPaths: async () => ({ kind: "reported" as const, paths: [] }),
    detectBrowser: () => ({ kind: "needs-mur" as const, hint: "test harness: no browser detection" }),
    installArtifact: async () => {
      throw new Error("test harness: mur install is not allowed");
    },
    ...appOptions,
  });
  tui.addChild(app.root);

  launchedApps.push(app);
  if (!clearLaunchedAppsHooked) {
    clearLaunchedAppsHooked = true;
    after(clearLaunchedApps);
  }

  await flush(5); // let doLaunch()'s launch() promise resolve (or reject) and settle

  return { app, tui, term };
}

// Drives one scripted stream through a fresh App/TUI pair and returns everything
// `App.ts`'s stream handling produced: the scroll-buffer commits (in order) and the
// settled live frame. `waitMs` must comfortably clear the ~40ms render throttle.
export async function runScenario(
  events: FakeEvent[],
  message = "hello",
  waitMs = 300,
  appOpts: Partial<import("../../src/App.js").AppOptions> = {},
): Promise<ScenarioResult> {
  nextEvents = events;

  const { App } = await import("../../src/App.js");
  const { TUI } = await import("../../src/tui/tui.js");

  const term = new StubTerminal();
  const tui = new TUI(term as unknown as import("../../src/tui/terminal.js").Terminal);
  tui.start();

  const app = new App(tui, {
    workdir: "/test/workdir",
    recordDoorToken: async () => ({ kind: "none" as const }),
    readHostPaths: async () => ({ kind: "reported" as const, paths: [] }),
    ...appOpts,
  });
  tui.addChild(app.root);

  const commits: string[][] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tuiAny = tui as any;
  const originalCommit = tuiAny.commit.bind(tui);
  tuiAny.commit = (lines: string[]) => {
    commits.push(lines);
    originalCommit(lines);
  };

  await flush(5); // let doLaunch()'s launch() promise resolve and transitionToSession run

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const appAny = app as any;

  const liveTaskSnapshots: import("../../src/state.js").DisplayItem[][] = [];
  const sessionScreen = appAny.sessionScreen;
  const originalSetLiveTask = sessionScreen.setLiveTask.bind(sessionScreen);
  sessionScreen.setLiveTask = (taskId: string, status: "working", items: import("../../src/state.js").DisplayItem[]) => {
    liveTaskSnapshots.push(structuredClone(items));
    originalSetLiveTask(taskId, status, items);
  };

  appAny.handleSend(message);

  await new Promise((resolve) => setTimeout(resolve, waitMs));

  const finalLiveFrame = sessionScreen.render(term.width);
  const messages = structuredClone(appAny.messages);

  if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
  sessionScreen.clearLiveTask();

  return { commits, finalLiveFrame, liveTaskSnapshots, messages, app: appAny };
}

// The byte-for-byte transcript fixture only covers what a user actually sees: the
// scroll-buffer commits and the settled live frame — not internal snapshot/message
// bookkeeping, which the dedicated behavior tests assert on directly instead.
export function serializeTranscript(result: Pick<ScenarioResult, "commits" | "finalLiveFrame">): string {
  return JSON.stringify({ commits: result.commits, finalLiveFrame: result.finalLiveFrame }, null, 2) + "\n";
}
