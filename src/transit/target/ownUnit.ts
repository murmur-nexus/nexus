// The board's daemon in a transient systemd user unit of its own, `nexus-transit-<board>`
// (Linux only). In a control group of its own the daemon is no longer in the login or the
// service that ran provision, so it outlives both. And started from a unit of the user
// manager, `mur` gives each capsule run a scope beside the daemon's unit
// (`murmur-<pid>-<n>.scope`), which is what nexus reads a run's memory from
// (../resources/cgroup.ts); from an ssh login's scope it does not.
//
// The unit has no `Delegate=yes`. `mur` would then try to use the unit's own control group,
// which the daemon sits in: its run would share the daemon's group and go unmeasured.
//
// A host where the unit cannot be used is an answer, never an error: provision then starts
// the daemon detached (../run/daemonStart.ts) and hands over a `no-own-unit` item.
//
// Only the names of environment variables are ever in an argument, a unit property or an
// answer: systemd shows a unit's properties to anyone who runs as the same user. The daemon
// gets the values from a file in the user's runtime folder, which only that user can read and
// which is deleted as soon as `systemd-run` has returned.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { daemonArgv, type StartDaemonOptions } from "../run/daemonStart.js";
import type { HandOverItem } from "./document.js";

/** The `daemon` hand-over code of a daemon provision could not start in a systemd unit of its own. */
export const NO_OWN_UNIT_CODE = "no-own-unit";

/** The systemd user unit of the board's daemon, without `.service`. Board ids are valid in a unit name. */
export function ownUnitName(board: string): string {
  return `nexus-transit-${board}`;
}

/** The unit as systemd lists it: `nexus-transit-<board>.service`. */
export function ownUnitService(board: string): string {
  return `${ownUnitName(board)}.service`;
}

export type NoOwnUnitReason = "no-systemd" | "no-user-manager" | "no-linger" | "unit-in-use" | "no-private-file" | "start-failed";

export type UnitStart =
  /**
   * systemd runs the daemon. `pid`: null when it had already exited. `adopted`: another
   * provision of this board started it. `skipped`: the names of the variables the daemon was
   * started without, because systemd does not take their name or their value.
   */
  | { kind: "started"; pid: number | null; adopted: boolean; skipped: string[] }
  | { kind: "not-linux" }
  /** `detail`: the program (`no-systemd`), the folder (`unit-in-use`), where no file could be written (`no-private-file`), else what the host said. */
  | { kind: "unavailable"; reason: NoOwnUnitReason; detail: string };

/** `code`: null when it ran past its timeout or did not start. `missing`: there is no such program. */
export interface HostCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  missing: boolean;
}

export type HostCommand = (program: string, args: readonly string[], opts: { env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<HostCommandResult>;

export interface OwnUnitIo {
  /** Runs one program to its end; default `execFile`, with no shell. */
  run?: HostCommand;
  /** Default `process.platform`. */
  platform?: NodeJS.Platform;
  /** Whose lingering is asked for; default this process's. */
  uid?: number;
  /** How often a unit that is ending is looked at; default 250 ms. */
  pollMs?: number;
  /** How long a unit is given to end by itself; default 10 s. */
  goneWaitMs?: number;
}

export interface UnitStartOptions extends StartDaemonOptions {
  board: string;
  /** Whether a live driver holds the board's lock. */
  held: () => boolean;
}

const ASK_TIMEOUT_MS = 10_000;
const START_TIMEOUT_MS = 30_000;
/** Longer than the 90 s systemd gives a unit's processes between SIGTERM and SIGKILL. */
const STOP_TIMEOUT_MS = 100_000;
const POLL_MS = 250;
const GONE_WAIT_MS = 10_000;

/** The names systemd takes for a variable; one other name in `UnsetEnvironment=` fails the whole call. */
const UNIT_VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** systemd refuses a whole `EnvironmentFile=` that holds one of these, and writes the value that does to the journal. */
const NONCHARACTER = /\p{Noncharacter_Code_Point}/u;
/** What `mur` reaches the user manager with: left as the manager sets them when the daemon's environment lacks them. */
const MANAGER_ADDRESS = new Set(["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]);

/** The default `run`. */
export const runHostCommand: HostCommand = (program, args, opts) =>
  new Promise((resolve) => {
    // Only an error's code is kept of one that did not start: node puts arguments in its message.
    const notStarted = (err: unknown): HostCommandResult => {
      const code = (err as NodeJS.ErrnoException).code ?? "an unknown error";
      return { code: null, stdout: "", stderr: `${program} did not start: ${code}`, missing: code === "ENOENT" };
    };
    try {
      execFile(program, [...args], { env: opts.env, timeout: opts.timeoutMs, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err === null) resolve({ code: 0, stdout, stderr, missing: false });
        else if (typeof err.code === "string") resolve(notStarted(err));
        else resolve({ code: err.killed === true ? null : (err.code ?? null), stdout, stderr, missing: false });
      });
    } catch (err) {
      resolve(notStarted(err));
    }
  });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The first line a failed command wrote to stderr, else how it ended. */
function failureOf(result: HostCommandResult, timeoutMs: number): string {
  const line = result.stderr.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "");
  if (line !== undefined) return line;
  return result.code === null ? `it did not end within ${timeoutMs / 1000} s` : `it exited ${result.code}`;
}

/** One line of an `EnvironmentFile=`. In double quotes systemd expands nothing, and a backslash gives these four as they are. */
function environmentLine(name: string, value: string): string {
  return `${name}="${value.replace(/["\\`$]/g, "\\$&")}"\n`;
}

/** What the user manager says of the unit. `live`: loaded, and neither inactive nor failed. */
type UnitLook =
  | { kind: "unit"; live: boolean; pid: number | null; folder: string }
  | { kind: "missing"; program: string }
  | { kind: "no-answer"; detail: string };

/** The environment the host's programs are asked with: a login without XDG_RUNTIME_DIR still finds a running user manager. */
function askingEnv(env: NodeJS.ProcessEnv, uid: number | undefined): NodeJS.ProcessEnv {
  if ((env.XDG_RUNTIME_DIR ?? "") !== "" || uid === undefined) return env;
  const dir = `/run/user/${uid}`;
  return fs.existsSync(dir) ? { ...env, XDG_RUNTIME_DIR: dir } : env;
}

async function lookAt(run: HostCommand, board: string, env: NodeJS.ProcessEnv): Promise<UnitLook> {
  const r = await run("systemctl", ["--user", "show", ownUnitService(board), "-p", "LoadState", "-p", "ActiveState", "-p", "MainPID", "-p", "WorkingDirectory"], { env, timeoutMs: ASK_TIMEOUT_MS });
  if (r.missing) return { kind: "missing", program: "systemctl" };
  if (r.code !== 0) return { kind: "no-answer", detail: failureOf(r, ASK_TIMEOUT_MS) };
  const of = (key: string): string => r.stdout.split("\n").find((l) => l.startsWith(`${key}=`))?.slice(key.length + 1) ?? "";
  const state = of("ActiveState");
  const pid = Number(of("MainPID"));
  return {
    kind: "unit",
    live: of("LoadState") !== "not-found" && state !== "" && state !== "inactive" && state !== "failed",
    pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
    folder: of("WorkingDirectory"),
  };
}

/** Whether the unit's working folder `a` is `b`; never for a unit that names none. */
function sameFolder(a: string, b: string): boolean {
  if (a === "") return false;
  if (path.resolve(a) === path.resolve(b)) return true;
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

/**
 * Starts `daemonArgv(opts)` in `opts.projectDir` under the user unit `nexus-transit-<board>`,
 * its output appended to `opts.logFile`, and answers once systemd has executed it. Starts
 * nothing beside a unit that already runs this board's daemon, and never stops a unit.
 */
export async function startDaemonInUnit(opts: UnitStartOptions, io: OwnUnitIo = {}): Promise<UnitStart> {
  if ((io.platform ?? process.platform) !== "linux") return { kind: "not-linux" };
  const run = io.run ?? runHostCommand;
  const uid = io.uid ?? process.getuid?.();
  const daemonEnv = opts.env ?? process.env;
  const env = askingEnv(daemonEnv, uid);
  const adopted = (pid: number | null): UnitStart => ({ kind: "started", pid, adopted: true, skipped: [] });

  // One call is both the look at the unit and the test for a manager. `is-system-running`
  // is not: a manager that answers `degraded` starts units.
  const deadline = Date.now() + (io.goneWaitMs ?? GONE_WAIT_MS);
  let seen: { pid: number | null } | null = null;
  for (;;) {
    const unit = await lookAt(run, opts.board, env);
    if (unit.kind !== "unit") {
      // A manager that stops answering says nothing of a daemon seen a moment ago.
      if (seen !== null) return adopted(seen.pid);
      return unit.kind === "missing" ? { kind: "unavailable", reason: "no-systemd", detail: unit.program } : { kind: "unavailable", reason: "no-user-manager", detail: unit.detail };
    }
    if (!unit.live) break;
    if (!sameFolder(unit.folder, opts.projectDir)) return { kind: "unavailable", reason: "unit-in-use", detail: unit.folder === "" ? "a folder it does not name" : unit.folder };
    // This board's daemon: one another provision is starting, or one that let the lock go and is ending.
    if (opts.held() || Date.now() >= deadline) return adopted(unit.pid);
    seen = { pid: unit.pid };
    await sleep(io.pollMs ?? POLL_MS);
  }

  const linger = await run("loginctl", ["show-user", String(uid), "-p", "Linger", "--value"], { env, timeoutMs: ASK_TIMEOUT_MS });
  if (linger.missing) return { kind: "unavailable", reason: "no-systemd", detail: "loginctl" };
  if (linger.code !== 0 || linger.stdout.trim() !== "yes") return { kind: "unavailable", reason: "no-linger", detail: "" };

  const names = Object.keys(daemonEnv).filter((n) => daemonEnv[n] !== undefined).sort();
  const carried = new Set(names.filter((n) => UNIT_VARIABLE.test(n) && !NONCHARACTER.test(daemonEnv[n]!)));
  const skipped = names.filter((n) => !carried.has(n));

  // The manager adds its own variables to the unit's: those the daemon would not have had are taken away again.
  const managers = await run("systemctl", ["--user", "show-environment"], { env, timeoutMs: ASK_TIMEOUT_MS });
  const unset =
    managers.code !== 0
      ? []
      : managers.stdout
          .split("\n")
          .map((l) => l.slice(0, Math.max(0, l.indexOf("="))))
          .filter((n) => UNIT_VARIABLE.test(n) && !carried.has(n) && !MANAGER_ADDRESS.has(n));

  fs.closeSync(fs.openSync(opts.logFile, "a"));
  // systemd expands `$NAME` and `${NAME}` in the arguments, and writes `$$` as `$`; the
  // program's own path it takes as it is, and does not find one with a doubled `$`.
  const [program, ...args] = daemonArgv(opts);
  const runtime = env.XDG_RUNTIME_DIR ?? "";
  if (!path.isAbsolute(runtime)) return { kind: "unavailable", reason: "no-private-file", detail: "XDG_RUNTIME_DIR, which names no absolute path" };
  // A name of its own, so that two provisions never write or delete each other's file.
  const file = path.join(runtime, `nexus-transit-${randomUUID()}.env`);
  let started: HostCommandResult;
  // False when the file could not be opened: then there is none, and asking to delete it can fail too.
  let created = true;
  try {
    try {
      fs.writeFileSync(file, [...carried].map((n) => environmentLine(n, daemonEnv[n]!)).join(""), { flag: "wx", mode: 0o600 });
    } catch (err) {
      const { code, syscall } = err as NodeJS.ErrnoException;
      created = syscall !== "open";
      // Only the code: node's message is not known to hold no value.
      return { kind: "unavailable", reason: "no-private-file", detail: `${runtime} (${code ?? "an unknown error"})` };
    }
    started = await run(
      "systemd-run",
      [
        "--user",
        // A unit that ended, even one that failed, is unloaded, so nothing is left that blocks the next start.
        "--collect",
        // Answers once the program was executed, so a program that cannot be is an error here.
        "--service-type=exec",
        `--unit=${ownUnitName(opts.board)}`,
        `--working-directory=${opts.projectDir}`,
        // A user service's default is `stop`: a script stage the kernel kills for memory in the
        // daemon's own control group would then take the daemon down with it.
        "-p",
        "OOMPolicy=continue",
        "-p",
        `StandardOutput=append:${opts.logFile}`,
        "-p",
        `StandardError=append:${opts.logFile}`,
        ...(unset.length === 0 ? [] : ["-p", `UnsetEnvironment=${unset.join(" ")}`]),
        "-p",
        `EnvironmentFile=${file}`,
        "--",
        program,
        ...args.map((a) => a.replaceAll("$", "$$$$")),
      ],
      { env, timeoutMs: START_TIMEOUT_MS },
    );
  } finally {
    // Any error but a missing file is thrown: a token left behind silently is worse.
    if (created) fs.rmSync(file, { force: true });
  }
  if (started.missing) return { kind: "unavailable", reason: "no-systemd", detail: "systemd-run" };
  const unit = await lookAt(run, opts.board, env);
  if (started.code !== 0) {
    // Another provision of this board may have started the unit first, or systemd was slow to answer.
    if (unit.kind === "unit" && unit.live && sameFolder(unit.folder, opts.projectDir)) return adopted(unit.pid);
    return { kind: "unavailable", reason: "start-failed", detail: failureOf(started, START_TIMEOUT_MS) };
  }
  return { kind: "started", pid: unit.kind === "unit" ? unit.pid : null, adopted: false, skipped };
}

/**
 * Sees the board's unit gone, once its daemon has let the board go: `gone` when there is
 * none, it ended by itself, or it runs another folder; else it is stopped with `systemctl`.
 */
export async function stopDaemonUnit(opts: { board: string; project: string; env?: NodeJS.ProcessEnv }, io: OwnUnitIo = {}): Promise<"gone" | "stopped" | "still-running"> {
  if ((io.platform ?? process.platform) !== "linux") return "gone";
  const run = io.run ?? runHostCommand;
  const env = askingEnv(opts.env ?? process.env, io.uid ?? process.getuid?.());
  const runsHere = async (): Promise<boolean> => {
    const unit = await lookAt(run, opts.board, env);
    return unit.kind === "unit" && unit.live && sameFolder(unit.folder, opts.project);
  };
  const deadline = Date.now() + (io.goneWaitMs ?? GONE_WAIT_MS);
  while (await runsHere()) {
    if (Date.now() < deadline) {
      await sleep(io.pollMs ?? POLL_MS);
      continue;
    }
    await run("systemctl", ["--user", "stop", ownUnitService(opts.board)], { env, timeoutMs: STOP_TIMEOUT_MS });
    return (await runsHere()) ? "still-running" : "stopped";
  }
  return "gone";
}

/** Why there is no unit, what puts it right, and the command that starts on it. */
function noOwnUnitCause(reason: NoOwnUnitReason, detail: string, board: string): { because: string; fix: string; command: string | null } {
  const linger = "loginctl enable-linger";
  switch (reason) {
    case "no-systemd":
      return { because: `this host has no ${detail}`, fix: `put ${detail} on this host's PATH, where the host runs systemd`, command: null };
    case "no-user-manager":
      return { because: `no systemd user manager answers: ${detail}`, fix: `turn lingering on, which keeps one running (${linger})`, command: linger };
    case "no-linger":
      return { because: "this user's systemd user manager ends when you log out, and the daemon with it", fix: `turn lingering on (${linger})`, command: linger };
    case "unit-in-use":
      return { because: `the unit ${ownUnitService(board)} already runs for ${detail}`, fix: "tear down the board in that folder", command: `systemctl --user status ${ownUnitService(board)}` };
    case "no-private-file":
      return { because: `nexus could not write the daemon's variables to a private file in ${detail}`, fix: "make XDG_RUNTIME_DIR name a folder this user can write to", command: null };
    case "start-failed":
      return { because: `systemd did not start it: ${detail}`, fix: "put right what systemd names", command: null };
  }
}

/** The `no-own-unit` item of the daemon `pid`, which provision started without a unit of its own. */
export function noOwnUnitHandOver(input: { reason: NoOwnUnitReason; detail: string; board: string; pid: number; host: string }): HandOverItem {
  const { because, fix, command } = noOwnUnitCause(input.reason, input.detail, input.board);
  return {
    kind: "daemon",
    code: NO_OWN_UNIT_CODE,
    subject: String(input.pid),
    why:
      `the daemon (pid ${input.pid}) runs without a systemd unit of its own, because ${because}; ` +
      "so the memory its capsules use is not measured while they share its control group, and their limits are not learned; " +
      `${fix}, then stop the daemon when no card is running (kill ${input.pid}) and run provision again`,
    command,
    runOn: input.host,
  };
}
