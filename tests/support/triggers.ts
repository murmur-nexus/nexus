// A fake clock and a scripted check runner for the trigger tests: the clock's timers
// fire only when a test advances it, and each check's result (and how long it takes on
// that clock) comes from a script.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { TriggerBoardDeps } from "../../src/triggers/board.js";
import type { CheckResult } from "../../src/triggers/check.js";
import type { TriggerDeps } from "../../src/triggers/runner.js";
import type { TriggerRecord } from "../../src/triggers/record.js";
import type { TriggerSurface } from "../../src/triggers/console.js";
import type { Wake, WakeOutcome, WakeSurface, WakeTarget, WakeTargetState } from "../../src/triggers/wake.js";
import { TriggerConsole } from "../../src/triggers/console.js";
import { TriggerSet, type TriggerSetOptions } from "../../src/triggers/runner.js";
import { ApprovalKey, approvalKeyPath } from "../../src/triggers/seal.js";
import { TriggerStore, type RunnerIdentity, type TriggerStoreOptions } from "../../src/triggers/store.js";
import { decodeTriggerFile, type DecodedTriggerFile } from "../../src/triggers/file.js";
import { INBOX_DIR, TRIGGER_DIR } from "../../src/triggers/words.js";
import { TriggerInbox, type TriggerInboxOptions } from "../../src/triggers/inbox.js";

// A test run outside scripts/run-tests.mjs still never reads or makes the person's key.
if (!process.env.NEXUS_TRIGGER_KEY_FILE) {
  process.env.NEXUS_TRIGGER_KEY_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-approval-key-")), "approval.key");
}

/** Lets every pending promise callback run. */
export const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export class FakeClock {
  t: number;
  private seq = 0;
  private timers: { id: number; at: number; fn: () => void }[] = [];
  /** Every delay a timer was armed with, in order. */
  readonly delays: number[] = [];

  constructor(start = Date.UTC(2026, 10, 22, 12, 0, 0)) {
    this.t = start;
  }

  now = (): number => this.t;

  setTimer = (fn: () => void, ms: number): unknown => {
    this.delays.push(ms);
    const id = ++this.seq;
    this.timers.push({ id, at: this.t + Math.max(0, ms), fn });
    return id;
  };

  clearTimer = (handle: unknown): void => {
    this.timers = this.timers.filter((t) => t.id !== handle);
  };

  pending(): number {
    return this.timers.length;
  }

  /**
   * Moves the wall clock on by `ms` without running any timer, as a machine's sleep does:
   * a Node timer does not count the time asleep.
   */
  sleep(ms: number): void {
    this.t += ms;
  }

  /** Runs, at the current time and without moving the clock, every timer whose moment has passed. */
  async runDue(): Promise<void> {
    for (;;) {
      await settle();
      const due = this.timers.filter((t) => t.at <= this.t).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((t) => t !== due);
      due.fn();
    }
    await settle();
  }

  /** Moves the clock on by `ms`, running each timer due on the way, in order. */
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      await settle();
      const due = this.timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((t) => t !== due);
      this.t = due.at;
      due.fn();
    }
    this.t = end;
    await settle();
  }
}

export interface ScriptedCheck {
  exit: number;
  output?: string;
  /** How long the check takes on the fake clock; 0 resolves at once. Infinity never finishes. */
  takesMs?: number;
}

export interface CheckCall {
  command: string;
  cwd: string;
  limitMs: number;
  signal: AbortSignal;
  startedAt: number;
}

/** A runCheck that answers from `script(n)` for the n-th check (1-based). */
export function scriptedRunner(clock: FakeClock, script: (n: number) => ScriptedCheck) {
  const calls: CheckCall[] = [];
  let running = 0;
  let maxRunning = 0;
  const runCheck = (command: string, cwd: string, limitMs: number, signal: AbortSignal): Promise<CheckResult> => {
    calls.push({ command, cwd, limitMs, signal, startedAt: clock.now() });
    const step = script(calls.length);
    running++;
    maxRunning = Math.max(maxRunning, running);
    const result = { exit: step.exit, lastOutput: step.output ?? "" };
    return new Promise((resolve) => {
      const done = (r: CheckResult) => {
        running--;
        resolve(r);
      };
      if (!step.takesMs) {
        done(result);
        return;
      }
      const handle = step.takesMs === Infinity ? null : clock.setTimer(() => done(result), step.takesMs);
      signal.addEventListener("abort", () => {
        if (handle !== null) clock.clearTimer(handle);
        done({ exit: 124, lastOutput: "" });
      }, { once: true });
    });
  };
  return {
    runCheck,
    calls,
    get running() {
      return running;
    },
    get maxRunning() {
      return maxRunning;
    },
  };
}

export function fakeDeps(clock: FakeClock, runCheck: TriggerDeps["runCheck"], board?: TriggerBoardDeps): TriggerDeps {
  return { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, runCheck, ...(board ? { board } : {}) };
}

/**
 * Waits, in real time, until `ok()` holds: for work a fake clock does not drive (a board
 * read or an event recorded through Transit). Fails after `ms` with `what`.
 */
export async function until(what: string, ok: () => boolean, ms = 15_000): Promise<void> {
  const by = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > by) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A surface that records every call, with the rows of each `showLines` drawn at 100 columns. */
export function recordingSurface() {
  const calls: { kind: string; text?: string; title?: string; detail?: string; lines?: string[] }[] = [];
  const triggerSets: TriggerRecord[][] = [];
  const surface: TriggerSurface = {
    setTriggers: (records) => {
      triggerSets.push([...records]);
    },
    showLines: (render) => {
      calls.push({ kind: "lines", lines: render(100) });
    },
    showSystemMessage: (text) => {
      calls.push({ kind: "system", text });
    },
    showWarning: (title, detail) => {
      calls.push({ kind: "warning", title, detail });
    },
    requestRender: () => {},
  };
  return { surface, calls, triggerSets };
}

export const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

/**
 * A WakeTarget whose state a test sets. A started task makes it busy, as the window's
 * own send path does; `outcome` scripts what the next hand-over comes to.
 */
export function fakeWakeTarget(initial: WakeTargetState = { kind: "idle" }) {
  const started: Wake[] = [];
  const answered: { taskId: string; wake: Wake }[] = [];
  let state: WakeTargetState = initial;
  let next: (() => Promise<WakeOutcome>) | null = null;
  let seq = 0;
  const target: WakeTarget = {
    state: () => state,
    startTask: (wake) => {
      started.push(wake);
      const scripted = next;
      next = null;
      if (scripted) return scripted();
      state = { kind: "busy" };
      return Promise.resolve({ kind: "started", taskId: `tsk_${++seq}` });
    },
    answer: (taskId, wake) => {
      answered.push({ taskId, wake });
      const scripted = next;
      next = null;
      if (scripted) return scripted();
      state = { kind: "busy" };
      return Promise.resolve({ kind: "answered", taskId });
    },
  };
  return {
    target,
    started,
    answered,
    set(s: WakeTargetState) {
      state = s;
    },
    /** What the next startTask or answer comes to. */
    outcome(fn: () => Promise<WakeOutcome>) {
      next = fn;
    },
  };
}

/** A WakeSurface that records every call. */
export function recordingWakeSurface() {
  const calls: { kind: "system" | "warning" | "ended" | "saved"; text?: string; title?: string; detail?: string }[] = [];
  const surface: WakeSurface = {
    showSystemMessage: (text) => calls.push({ kind: "system", text }),
    showWarning: (title, detail) => calls.push({ kind: "warning", title, detail }),
    showEnded: (title, detail, text) => calls.push({ kind: "ended", title, detail, text }),
    showSaved: (title, detail, text) => calls.push({ kind: "saved", title, detail, text }),
    requestRender: () => {},
  };
  return { surface, calls };
}

// ── Work folders: a store, a window over it, and reading its files ───────────
const folders: string[] = [];
process.once("exit", () => {
  for (const dir of folders) fs.rmSync(dir, { recursive: true, force: true });
});

/** A fresh temp work folder, removed when the test process exits. */
export function tempFolder(prefix = "nexus-triggers-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  folders.push(dir);
  return dir;
}

/** The store of `workdir`, with this file's approval key. */
export function openStore(workdir: string, internals?: TriggerStoreOptions["internals"]): TriggerStore {
  const opened = TriggerStore.open(workdir, { key: new ApprovalKey(approvalKeyPath(), workdir), ...(internals ? { internals } : {}) });
  if ("refused" in opened) throw new Error(opened.refused);
  return opened;
}

let runners = 0;
/** A runner identity with a readable id: `win_test1`, `dmn_test2`, …. */
export function testRunner(kind: "window" | "daemon" = "window", pid = 4000 + runners): RunnerIdentity {
  runners++;
  return { id: `${kind === "window" ? "win" : "dmn"}_test${runners}`, kind, pid, host: os.hostname() };
}

/** A set over `workdir`'s store, on its own fake clock and scripted checks; not started. */
export function folderSet(
  workdir: string,
  options: {
    clock?: FakeClock;
    script?: (n: number) => ScriptedCheck;
    runner?: RunnerIdentity;
    internals?: TriggerStoreOptions["internals"];
    board?: TriggerBoardDeps;
  } & Omit<TriggerSetOptions, "store" | "runner"> = {},
) {
  const clock = options.clock ?? new FakeClock();
  const checks = scriptedRunner(clock, options.script ?? (() => ({ exit: 1 })));
  const store = openStore(workdir, options.internals);
  const runner = options.runner ?? testRunner();
  const { clock: _c, script: _s, runner: _r, internals: _i, board, ...rest } = options;
  const set = new TriggerSet(fakeDeps(clock, checks.runCheck, board), { store, runner, ...rest });
  return { clock, checks, store, set, runner };
}

/** A window over `workdir`: a showing set, its console on a recording surface; started. */
export function folderWindow(
  workdir: string,
  options: Parameters<typeof folderSet>[1] = {},
  consoleOptions: Partial<ConstructorParameters<typeof TriggerConsole>[2]> = {},
) {
  const made = folderSet(workdir, { showsPerson: true, ...options });
  const { surface, calls, triggerSets } = recordingSurface();
  const console = new TriggerConsole(made.set, surface, { cwd: workdir, now: made.clock.now, ...consoleOptions });
  made.set.start();
  return { ...made, console, calls, triggerSets, stop: () => console.stop() };
}

/** Reads and decodes `<workdir>/.nexus/<words>/<id>.toml`. */
export function readTrigger(workdir: string, id: string): DecodedTriggerFile {
  const name = `${id}.toml`;
  const decoded = decodeTriggerFile(fs.readFileSync(path.join(workdir, TRIGGER_DIR, name), "utf8"), name);
  if ("unreadable" in decoded) throw new Error(decoded.unreadable);
  return decoded;
}

export function triggerFile(workdir: string, id: string): string {
  return path.join(workdir, TRIGGER_DIR, `${id}.toml`);
}

/** The text of every call a recording surface took, plain. */
export function surfaceText(calls: ReturnType<typeof recordingSurface>["calls"]): string[] {
  return calls.flatMap((c) => (c.lines ? c.lines.map(stripAnsi) : [c.text ?? "", c.title ?? "", c.detail ?? ""].filter((x) => x !== "")));
}

// ── The inbox: requests written as a second writer would, and their answers ──

/** `<workdir>/.nexus/<words>/inbox`. */
export function inboxDir(workdir: string): string {
  return path.join(workdir, INBOX_DIR);
}

/** Writes a request as the protocol says: `<rid>.tmp`, then renamed to `<rid>.json`; makes the inbox. */
export function writeRequest(workdir: string, rid: string, body: string | Buffer | object): string {
  const dir = inboxDir(workdir);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `${rid}.tmp`);
  fs.writeFileSync(tmp, typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  const request = path.join(dir, `${rid}.json`);
  fs.renameSync(tmp, request);
  return request;
}

export interface InboxAnswer {
  v: number;
  exit: number;
  out: string[];
  err: string[];
}

/** The answer to `rid`, its exact bytes checked (one object, then a newline); null when there is none. */
export function readAnswer(workdir: string, rid: string): InboxAnswer | null {
  const file = path.join(inboxDir(workdir), `${rid}.answer.json`);
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, "utf8");
  if (!text.endsWith("}\n")) throw new Error(`answer does not end with a newline: ${JSON.stringify(text)}`);
  const answer = JSON.parse(text) as InboxAnswer;
  if (JSON.stringify(Object.keys(answer)) !== JSON.stringify(["v", "exit", "out", "err"])) throw new Error(`answer keys: ${text}`);
  return answer;
}

/** An inbox over `store`, on `clock`. */
export function folderInbox(workdir: string, store: TriggerStore, clock: FakeClock, options: Omit<TriggerInboxOptions, "workdir" | "store" | "now"> = {}): TriggerInbox {
  return new TriggerInbox({ workdir, store, now: clock.now, ...options });
}
