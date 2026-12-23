// The seams of `nexus transit target`, for tests: everything provision, status and
// teardown do outside the board and the files of `<boards_dir>/<board>`. Each default
// is the real thing.

import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";

import { pidAlive } from "murmur-sdk-ts";

import { boardPaths } from "../board/paths.js";
import type { TransitCliIo } from "../command.js";
import type { Preset } from "../preset/index.js";
import { checkReadiness, type ReadinessReport } from "../readiness/index.js";
import { startDaemonDetached, type StartDaemonOptions } from "../run/daemonStart.js";
import { CLONE_TIMEOUT_MS } from "./project.js";
import { START_COMMAND_TIMEOUT_MS } from "./startCommand.js";
import { readDriverLock } from "../run/driverLock.js";
import type { TargetOperatorIo } from "./operator.js";
import { startDaemonInUnit, stopDaemonUnit, type UnitStart, type UnitStartOptions } from "./ownUnit.js";
import type { SpawnFn } from "./route.js";
import { parseAllowedScopes } from "./scopes.js";

export interface TargetIo {
  /** Starts the board's daemon detached and returns its pid; default `startDaemonDetached`. */
  startDaemon?: (opts: StartDaemonOptions) => number | Promise<number>;
  /** Starts the board's daemon in a systemd user unit of its own, tried before `startDaemon`; default `startDaemonInUnit`. */
  startDaemonInUnit?: (opts: UnitStartOptions) => Promise<UnitStart>;
  /** Sees that unit gone, for teardown; default `stopDaemonUnit`. */
  stopDaemonUnit?: (opts: { board: string; project: string; env?: NodeJS.ProcessEnv }) => Promise<"gone" | "stopped" | "still-running">;
  /** The live holder of the board's driver lock, or null; default `readDriverLock`. */
  driverAlive?: (projectDir: string) => { pid: number } | null;
  /** Sends `signal` to `pid`; default `process.kill`, ignoring a process already gone. */
  signal?: (pid: number, signal: NodeJS.Signals) => void;
  /** Readiness of the installed preset; default `checkReadiness`. */
  readiness?: (preset: Preset, opts: { projectDir: string; host: string; programs: boolean }) => Promise<ReadinessReport>;
  /** Mur's registry allow list, as `parseAllowedScopes` reads `mur config scopes` run in `projectDir`; null when it printed none. */
  allowedScopes?: (projectDir: string) => Promise<string[] | "*" | null>;
  /** Mur's global config, where the operator's credential is looked for; default `~/.murmur/config.yaml`. */
  murConfigFile?: string;
  /** The operator's steps; each given function replaces its default. */
  operator?: Partial<TargetOperatorIo>;
  /** Spawns a command target's child; default node's spawn. */
  spawn?: SpawnFn;
  /** Where `--request -` reads the request; default process.stdin. */
  stdin?: NodeJS.ReadableStream;
  /** How long teardown waits for the daemon to let the driver lock go after SIGTERM; default 60 s. */
  daemonStopWaitMs?: number;
  /** How long provision waits for a daemon it started to take the driver lock; default 10 s. */
  daemonStartWaitMs?: number;
  /** How often those waits look; default 250 ms. */
  pollMs?: number;
  /** The environment the start command, the clone and the daemon start from; default process.env. */
  env?: NodeJS.ProcessEnv;
  /** How long the preset's `start_command` may run before it reaches the daemon; default 1 hour. */
  startCommandTimeoutMs?: number;
  /** How long `--repo`'s clone may take; default 600 s. */
  cloneTimeoutMs?: number;
  /** Where `<pid>/cgroup` and `self/cgroup` are read; default `/proc`. */
  procRoot?: string;
  /** Whether a process is alive (a zombie is not); default murmur-sdk-ts `pidAlive`. */
  pidAlive?: (pid: number) => boolean;
  /** How long after a daemon provision started took the board it looks again; default 2 s. */
  daemonSettleMs?: number;
}

const DAEMON_STOP_WAIT_MS = 60_000;
const DAEMON_START_WAIT_MS = 10_000;
const TARGET_POLL_MS = 250;
const DAEMON_SETTLE_MS = 2_000;

/** The seams with their defaults filled in. */
export interface ResolvedTargetIo {
  startDaemon: (opts: StartDaemonOptions) => number | Promise<number>;
  startDaemonInUnit: (opts: UnitStartOptions) => Promise<UnitStart>;
  stopDaemonUnit: (opts: { board: string; project: string; env?: NodeJS.ProcessEnv }) => Promise<"gone" | "stopped" | "still-running">;
  driverAlive: (projectDir: string) => { pid: number } | null;
  signal: (pid: number, signal: NodeJS.Signals) => void;
  readiness: (preset: Preset, opts: { projectDir: string; host: string; programs: boolean }) => Promise<ReadinessReport>;
  allowedScopes: (projectDir: string) => Promise<string[] | "*" | null>;
  murConfigFile: string;
  daemonStopWaitMs: number;
  daemonStartWaitMs: number;
  pollMs: number;
  env: NodeJS.ProcessEnv;
  startCommandTimeoutMs: number;
  cloneTimeoutMs: number;
  procRoot: string;
  pidAlive: (pid: number) => boolean;
  daemonSettleMs: number;
}

function defaultSignal(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
  }
}

/** `mur config scopes` in `projectDir`, read; null when it cannot be run or prints no allow list. */
function murAllowedScopes(projectDir: string): Promise<string[] | "*" | null> {
  return new Promise((resolve) => {
    execFile("mur", ["config", "scopes"], { cwd: projectDir, encoding: "utf8", timeout: 30_000 }, (_err, stdout) => resolve(parseAllowedScopes(stdout ?? "")));
  });
}

export function resolveTargetIo(io: Pick<TransitCliIo, "target">): ResolvedTargetIo {
  const t = io.target ?? {};
  return {
    startDaemon: t.startDaemon ?? startDaemonDetached,
    startDaemonInUnit: t.startDaemonInUnit ?? ((opts) => startDaemonInUnit(opts)),
    stopDaemonUnit: t.stopDaemonUnit ?? ((opts) => stopDaemonUnit(opts)),
    driverAlive: t.driverAlive ?? ((projectDir) => readDriverLock({ paths: boardPaths(projectDir) })),
    signal: t.signal ?? defaultSignal,
    readiness:
      t.readiness ??
      ((preset, opts) => checkReadiness(preset, { projectDir: opts.projectDir, rerun: `nexus transit doctor --project ${opts.projectDir}`, host: opts.host, programs: opts.programs })),
    allowedScopes: t.allowedScopes ?? murAllowedScopes,
    murConfigFile: t.murConfigFile ?? path.join(os.homedir(), ".murmur", "config.yaml"),
    daemonStopWaitMs: t.daemonStopWaitMs ?? DAEMON_STOP_WAIT_MS,
    daemonStartWaitMs: t.daemonStartWaitMs ?? DAEMON_START_WAIT_MS,
    pollMs: t.pollMs ?? TARGET_POLL_MS,
    env: t.env ?? process.env,
    startCommandTimeoutMs: t.startCommandTimeoutMs ?? START_COMMAND_TIMEOUT_MS,
    cloneTimeoutMs: t.cloneTimeoutMs ?? CLONE_TIMEOUT_MS,
    procRoot: t.procRoot ?? "/proc",
    pidAlive: t.pidAlive ?? pidAlive,
    daemonSettleMs: t.daemonSettleMs ?? DAEMON_SETTLE_MS,
  };
}

/** A writable that keeps what is written to it. */
export class TextSink extends Writable {
  text = "";
  override _write(chunk: Buffer | string, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    this.text += chunk.toString();
    done();
  }
}

/** `io` for an existing command run in-process, its output kept, nothing asked and no JSON refusal slot. */
export function capturedIo(io: TransitCliIo, cwd: string): { io: TransitCliIo; out: TextSink; err: TextSink } {
  const out = new TextSink();
  const err = new TextSink();
  const { refusal: _refusal, ...rest } = io;
  return { io: { ...rest, cwd, stdout: out, stderr: err, interactive: false }, out, err };
}

/** The last non-blank line of `text`, or null. */
export function lastLine(text: string): string | null {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
  return lines.length === 0 ? null : lines[lines.length - 1];
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
