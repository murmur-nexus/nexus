// One check: a shell command run on the host, judged by its exit code.
//
// It runs as `/bin/sh -c <command>` in its own process group, with stdin closed and
// nexus's own environment. A time limit or an abort kills the whole group, so nothing
// a check started outlives it; neither does anything it left running in the
// background once its shell has exited.

import { spawn } from "node:child_process";
import { formatDuration } from "./parse.js";
import { CHECK_NOT_STARTED_EXIT, CHECK_TIMED_OUT_EXIT, TRIGGER_LIMITS } from "./record.js";
import { errorMessage } from "../util.js";

export interface CheckResult {
  exit: number;
  /** The last non-empty output line, cleaned and cut; "" when there was none. */
  lastOutput: string;
}

export type RunCheck = (command: string, cwd: string, limitMs: number, signal: AbortSignal) => Promise<CheckResult>;

// Process groups of checks still running, for killRunningChecks.
const runningGroups = new Set<number>();

// After the shell exits, how long its output pipes may stay open (held by something it
// left in the background) before the group is killed and the streams closed.
const PIPE_GRACE_MS = 100;

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** Kills every check still running, synchronously. Safe in a process `exit` listener. */
export function killRunningChecks(): void {
  for (const pid of [...runningGroups]) killGroup(pid);
  runningGroups.clear();
}

// ESC-introduced sequences first, so their parameters do not survive as text.
const ESCAPE_SEQUENCE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\-_])/g;
const CONTROL = /[\x00-\x1f\x7f-\x9f]/g;

const LAST_OUTPUT_CHARS = TRIGGER_LIMITS.lastOutputChars;

function cut(text: string, chars: number): string {
  return [...text].slice(0, chars).join("");
}

/** The last non-empty line of `output`, control characters removed, cut to the limit. */
export function lastOutputLine(output: string): string {
  const lines = output.replace(ESCAPE_SEQUENCE, "").split(/\r\n|\n|\r/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].replace(CONTROL, "").trim();
    if (line.length > 0) return cut(line, LAST_OUTPUT_CHARS);
  }
  return "";
}

/** Keeps the last `max` bytes of what is appended. */
class Tail {
  private chunks: Buffer[] = [];
  private size = 0;
  constructor(private readonly max: number) {}
  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size - this.chunks[0].length >= this.max) this.size -= this.chunks.shift()!.length;
  }
  text(): string {
    const all = Buffer.concat(this.chunks);
    return all.subarray(Math.max(0, all.length - this.max)).toString("utf8");
  }
}

/**
 * Runs one check. Resolves `{ exit, lastOutput }`: the command's exit code, 128 + the
 * signal number for a command killed by a signal, 124 when `limitMs` killed it, 127
 * when it could not start. When `signal` aborts, the group is killed and the promise
 * resolves; the caller discards that result. Never rejects.
 */
export function runCheckCommand(command: string, cwd: string, limitMs: number, signal: AbortSignal): Promise<CheckResult> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve({ exit: CHECK_TIMED_OUT_EXIT, lastOutput: "" });
      return;
    }
    const tail = new Tail(TRIGGER_LIMITS.outputKeepBytes);
    let settled = false;
    let timedOut = false;
    let exitCode: number | null = null;
    let limitTimer: ReturnType<typeof setTimeout> | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let pid: number | undefined;

    const finish = (result: CheckResult): void => {
      if (settled) return;
      settled = true;
      if (limitTimer) clearTimeout(limitTimer);
      if (graceTimer) clearTimeout(graceTimer);
      signal.removeEventListener("abort", onAbort);
      if (pid !== undefined) {
        killGroup(pid);
        runningGroups.delete(pid);
      }
      resolve(result);
    };
    const settleFromExit = (): void => {
      if (timedOut) {
        finish({ exit: CHECK_TIMED_OUT_EXIT, lastOutput: `check timed out after ${formatDuration(limitMs)}` });
      } else {
        finish({ exit: exitCode ?? CHECK_TIMED_OUT_EXIT, lastOutput: lastOutputLine(tail.text()) });
      }
    };
    const onAbort = (): void => {
      if (pid !== undefined) killGroup(pid);
      finish({ exit: CHECK_TIMED_OUT_EXIT, lastOutput: "" });
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("/bin/sh", ["-c", command], {
        cwd,
        env: process.env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      finish({ exit: CHECK_NOT_STARTED_EXIT, lastOutput: lastOutputLine(errorMessage(err)) });
      return;
    }
    pid = child.pid;
    if (pid !== undefined) runningGroups.add(pid);
    signal.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => tail.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => tail.push(chunk));
    child.on("error", (err) => {
      finish({ exit: CHECK_NOT_STARTED_EXIT, lastOutput: lastOutputLine(err.message) });
    });
    child.on("exit", (code, sig) => {
      if (pid === undefined) return;
      exitCode = code ?? (sig ? 128 + signalNumber(sig) : null);
      // Output may still be in the pipes; `close` reads it. Something the command left in
      // the background can hold them open, so that wait is bounded.
      graceTimer = setTimeout(() => {
        if (pid !== undefined) killGroup(pid);
        child.stdout?.destroy();
        child.stderr?.destroy();
        settleFromExit();
      }, PIPE_GRACE_MS);
      graceTimer.unref?.();
    });
    // A command that could not start reports through `error` alone.
    child.on("close", () => {
      if (pid !== undefined) settleFromExit();
    });

    limitTimer = setTimeout(() => {
      timedOut = true;
      if (pid !== undefined) killGroup(pid);
    }, limitMs);
    limitTimer.unref?.();
  });
}

const SIGNAL_NUMBERS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGSEGV: 11, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15 };

function signalNumber(sig: NodeJS.Signals): number {
  return SIGNAL_NUMBERS[sig] ?? 0;
}
