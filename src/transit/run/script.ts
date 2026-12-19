import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { SCRIPT_ID_PATTERN, type Card, type CardField } from "../board/index.js";
import { CO_AUTHOR_VAR, identityEnv, type ResolvedCommitIdentity } from "../commitIdentity.js";
import type { LaunchedRun, RunEnd } from "./launcher.js";
import { errorMessage } from "../../util.js";

// The one way transit runs a script: `/bin/sh -c` on the host, in its own
// process group (preset spec "Script"). The tick runs the `apply` of a stage's
// own script, or of a track's, through it, and a backward move runs the same
// script's `reverse` through it. A run ends with
// its group: at its timeout, on `stop()`, and after the shell exits, whatever
// is left in the group is sent SIGTERM and then SIGKILL. A script run's id
// names its group and the start token of the process that leads it, and every
// process the script starts inherits NEXUS_TRANSIT_SCRIPT_ID=<run id>. So
// another process (`nexus transit stop`, a restarted driver) can end the group
// later without signalling a stranger: while the leader still has that start
// token, or, once the leader has exited, while a process left in the group
// carries the marker. A script that clears its environment can only be ended
// by the driver that runs it.

export { SCRIPT_ID_PATTERN };

/** How long a script's group is given after SIGTERM before SIGKILL. */
export const SCRIPT_KILL_GRACE_MS = 5_000;
/** How much of a script's stderr, and of a captured stdout, is kept in memory; all of it goes to the output file. */
const STDERR_KEEP_BYTES = 64 * 1024;
const POLL_MS = 100;
const SCRIPT_DIR = path.join(".nexus", "transit", "scripts");

/** The variable every process of a script run inherits; its value is the run id. */
export const SCRIPT_MARKER_VAR = "NEXUS_TRANSIT_SCRIPT_ID";
/** The variable naming an `apply` run's deliverables file, where the script may write `<kind> <uri>` lines. */
export const SCRIPT_DELIVERABLES_VAR = "TRANSIT_DELIVERABLES";

/**
 * The shell transit spawns: it reads the run id from stdin (known only once the
 * shell's pid and start token are), exports it, then execs the script as
 * `/bin/sh -c <script>` with `$0` = /bin/sh, no arguments and stdin from
 * /dev/null. exec keeps the pid, the group, the session and the start token.
 */
const TRAMPOLINE = `IFS= read -r ${SCRIPT_MARKER_VAR} || exit 125; export ${SCRIPT_MARKER_VAR}; exec /bin/sh -c "$1" /bin/sh </dev/null`;

export interface ScriptSpawnRequest {
  script: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Where stdout and stderr go, appended; created 0600 in a 0700 directory. Null: stdout is dropped unless captured. */
  outputFile: string | null;
  /** Keep the first 64 KiB of stdout in memory as `ScriptEnd.stdout`, still appending it to `outputFile` when there is one. */
  captureStdout?: boolean;
}

/**
 * The run's end, and the first 64 KiB of its stderr. `firstError` is the first
 * non-blank stderr line. `stdout`, its first 64 KiB, is set only when the
 * request asked to capture it.
 */
export type ScriptEnd = RunEnd & { stderr: string; stdout?: string };

export interface ScriptRun {
  /** The shell's pid, which is also its process group id. */
  pid: number;
  scriptId: string;
  /** Resolves once the shell has exited and its group has been ended. Never rejects. */
  ended: Promise<ScriptEnd>;
  /** Ends the whole group (SIGTERM, then SIGKILL after the grace) and waits for `ended`. */
  stop(): Promise<void>;
}

export interface ScriptStopReport {
  /** True only when the group is confirmed gone. */
  ended: boolean;
  line: string;
}

export interface ScriptLaunchRequest {
  script: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  deadlineSecs: number;
  outputFile: string;
}

/** A launched script, as the tick engine keeps it: a run like any other, plus where its output is. */
export interface LaunchedScript extends LaunchedRun {
  runId: { scriptId: string };
  outputFile: string;
  pid: number;
  ended: Promise<ScriptEnd>;
}

export interface ScriptLauncher {
  /** Rejects when the script did not start. */
  launch(req: ScriptLaunchRequest): Promise<LaunchedScript>;
  /** Ends a script group from any process; see `stopScriptGroup`. */
  stop(scriptId: string): Promise<ScriptStopReport>;
}

function message(err: unknown): string {
  return errorMessage(err);
}

function errno(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

/** The first 8 hex digits of sha256(`text`). */
export function sha8(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 8);
}

/**
 * What tells this process apart from a later one with the same pid: on Linux
 * field 22 (starttime) of `/proc/<pid>/stat`, counted after the parenthesised
 * command name; elsewhere `ps -o lstart= -p <pid>` under `LC_ALL=C TZ=UTC`.
 * Null when the process does not exist or cannot be read.
 */
export async function processStartToken(pid: number): Promise<string | null> {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  if (process.platform === "linux") {
    try {
      return starttimeOf(await readFile(`/proc/${pid}/stat`, "utf8"));
    } catch {
      return null;
    }
  }
  return new Promise((resolve) => {
    execFile("ps", PS_ARGS(pid), { env: PS_ENV() }, (err, stdout) => resolve(err ? null : nonEmpty(String(stdout))));
  });
}

/**
 * `processStartToken`, synchronously: read right after the spawn, before the
 * event loop can reap a shell that has already exited, so even a script that
 * ends at once still has its token read.
 */
function processStartTokenSync(pid: number): string | null {
  try {
    if (process.platform === "linux") return starttimeOf(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
    return nonEmpty(execFileSync("ps", PS_ARGS(pid), { env: PS_ENV(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  } catch {
    return null;
  }
}

const PS_ARGS = (pid: number) => ["-o", "lstart=", "-p", String(pid)];
const PS_ENV = () => ({ ...process.env, LC_ALL: "C", TZ: "UTC" });

function nonEmpty(text: string): string | null {
  const trimmed = text.trim();
  return trimmed === "" ? null : trimmed;
}

/** Field `n` (from 3) of a `/proc/<pid>/stat` line, counted after the parenthesised command name. */
function statField(stat: string, n: number): string | null {
  const close = stat.lastIndexOf(")");
  if (close === -1) return null;
  return nonEmpty(stat.slice(close + 2).trim().split(/\s+/)[n - 3] ?? "");
}

/** Field 22 (starttime) of a `/proc/<pid>/stat` line. */
function starttimeOf(stat: string): string | null {
  return statField(stat, 22);
}

/** `scr_<pid>_<first 8 hex of sha256(token)>`, with `00000000` when the token could not be read. */
export function scriptIdFor(pid: number, token: string | null): string {
  return `scr_${pid}_${token === null ? "00000000" : sha8(token)}`;
}

/** The process group and start-token hash a script id names, or null when `id` is not one. */
export function parseScriptId(id: string): { pgid: number; token: string } | null {
  if (!SCRIPT_ID_PATTERN.test(id)) return null;
  const [, pgid, token] = id.split("_");
  const n = Number(pgid);
  return Number.isSafeInteger(n) ? { pgid: n, token } : null;
}

/** `<projectDir>/.nexus/transit/scripts/<cardId>/<first 8 hex of sha256(address)>-<fence>.log` */
export function scriptOutputPath(projectDir: string, cardId: string, address: string, fence: number): string {
  return path.join(projectDir, SCRIPT_DIR, cardId, `${sha8(address)}-${fence}.log`);
}

/**
 * `<projectDir>/.nexus/transit/scripts/<cardId>/<first 8 hex of sha256(address)>-<fence>.deliverables`:
 * beside the run's `.log`, outside its workspace.
 */
export function scriptDeliverablesPath(projectDir: string, cardId: string, address: string, fence: number): string {
  return path.join(projectDir, SCRIPT_DIR, cardId, `${sha8(address)}-${fence}.deliverables`);
}

/** `<projectDir>/.nexus/transit/scripts/<cardId>/<first 8 hex of sha256(address)>-reverse-<at>.log`; the address is the stage, or `Stage.track` for a track's reverse. */
export function reverseOutputPath(projectDir: string, cardId: string, address: string, at: number): string {
  return path.join(projectDir, SCRIPT_DIR, cardId, `${sha8(address)}-reverse-${at}.log`);
}

/** Makes `file`'s directory 0700. */
function privateDir(file: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

/** Creates an `apply` run's deliverables file empty, 0600 in a 0700 directory, truncating any leftover. Throws when it cannot. */
export function createScriptDeliverablesFile(file: string): void {
  privateDir(file);
  const fd = fs.openSync(file, "w", 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * A script's environment, for `apply` and `reverse` alike: `base`, then
 * `card_id`, `number`, `title`, `stage`, `epic` (empty when null), each card
 * field by name (empty when null), then `workspace` (empty when the script runs
 * in none), then, for a track's script, `track` (the track's name). A field
 * named like a variable already in `base` replaces it, and `workspace` and
 * `track` replace a field of that name. A stage's own script (`track` null)
 * gets no `track` variable. Then the board's commit identity
 * (`identityEnv`): `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`,
 * `GIT_COMMITTER_EMAIL` and `TRANSIT_CO_AUTHOR`, which no field can replace;
 * `TRANSIT_CO_AUTHOR` is absent when there is no identity or no co-author, so
 * `base` cannot leak one in, while `base`'s `GIT_*` stay with no identity.
 * Last, TRANSIT_DELIVERABLES is `deliverablesFile`, or absent when there is
 * none, so neither a field nor `base` can set it. Pure.
 */
export function scriptEnv(
  card: Pick<Card, "cardId" | "number" | "title" | "stage" | "epic">,
  fields: readonly CardField[],
  workspace: string | null,
  base: NodeJS.ProcessEnv = process.env,
  deliverablesFile: string | null = null,
  track: string | null = null,
  identity: ResolvedCommitIdentity | null = null,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...base,
    card_id: card.cardId,
    number: String(card.number),
    title: card.title,
    stage: card.stage,
    epic: card.epic ?? "",
  };
  for (const field of fields) env[field.name] = field.value ?? "";
  env.workspace = workspace ?? "";
  if (track !== null) env.track = track;
  Object.assign(env, identityEnv(identity));
  if (identity === null || identity.trailer === null) delete env[CO_AUTHOR_VAR];
  if (deliverablesFile === null) delete env[SCRIPT_DELIVERABLES_VAR];
  else env[SCRIPT_DELIVERABLES_VAR] = deliverablesFile;
  return env;
}

/** The first non-blank line of `text`, trimmed, or null. */
export function firstStderrLine(text: string): string | null {
  return text.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? null;
}

function openOutput(file: string): number {
  privateDir(file);
  const fd = fs.openSync(file, "a", 0o600);
  fs.fchmodSync(fd, 0o600);
  return fd;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Sends `signal` to group `-pgid`; false when there is no such group. EPERM and the rest are thrown. */
function signalGroup(pgid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (err) {
    if (errno(err) === "ESRCH") return false;
    throw err;
  }
}

/**
 * Runs `req.script` as `/bin/sh -c` in a new process group. Rejects only when
 * the shell did not start (no pid); an error after that resolves `ended` with
 * exit code 127 and the error as its stderr.
 */
export async function spawnScript(req: ScriptSpawnRequest): Promise<ScriptRun> {
  const fd = req.outputFile === null ? null : openOutput(req.outputFile);
  const closeOutput = () => {
    if (fd === null) return;
    try {
      fs.closeSync(fd);
    } catch {
      // Already closed.
    }
  };
  // detached: the child calls setsid, so its pid is its process group id.
  const child = spawn("/bin/sh", ["-c", TRAMPOLINE, "nexus-transit-script", req.script], {
    cwd: req.cwd,
    env: req.env,
    stdio: ["pipe", req.captureStdout === true ? "pipe" : (fd ?? "ignore"), "pipe"],
    detached: true,
  });
  // A shell that died before it read the run id makes the write fail with EPIPE; its exit says the rest.
  child.stdin?.on("error", () => {});
  if (child.pid === undefined) {
    closeOutput();
    throw await new Promise<Error>((resolve) => child.once("error", resolve));
  }
  // Nothing below awaits before every listener is on: a shell that exits at once must still be seen to.
  const pid = child.pid;
  const spawnToken = processStartTokenSync(pid);
  const scriptId = scriptIdFor(pid, spawnToken);
  // The shell waits on this read, so the token above was read before the script could start.
  child.stdin!.end(`${scriptId}\n`);

  let stoppedBy: RunEnd["stoppedByTransit"] = null;
  let exited = false;
  /** Appends each chunk of `stream` to the output file and keeps its first 64 KiB; resolves on its close. */
  const collect = (stream: NodeJS.ReadableStream, chunks: Buffer[]): Promise<void> => {
    let kept = 0;
    stream.on("data", (chunk: Buffer) => {
      if (fd !== null) {
        try {
          fs.writeSync(fd, chunk);
        } catch {
          // The output file is best effort; the run goes on.
        }
      }
      if (kept < STDERR_KEEP_BYTES) {
        chunks.push(chunk.subarray(0, STDERR_KEEP_BYTES - kept));
        kept += Math.min(chunk.length, STDERR_KEEP_BYTES - kept);
      }
    });
    return new Promise<void>((resolve) => {
      stream.once("close", resolve);
      stream.once("error", () => resolve());
    });
  };
  const stderrChunks: Buffer[] = [];
  const stderrClosed = collect(child.stderr!, stderrChunks);
  const stdoutChunks: Buffer[] | null = child.stdout === null ? null : [];
  // Piped only when captured: otherwise stdout went to the output file's descriptor, or nowhere.
  const stdoutClosed = stdoutChunks === null ? Promise.resolve() : collect(child.stdout!, stdoutChunks);

  /**
   * Whether group `pid` may be signalled now. While the shell is unreaped the
   * pid is ours. After it exits, a process holding the pid again must have the
   * shell's start token; with no process at that pid, only what is left of our
   * group can still carry that group id.
   */
  const mayTouchGroup = async (): Promise<boolean> => {
    if (!exited) return true;
    const now = await processStartToken(pid);
    return now === null || (spawnToken !== null && now === spawnToken);
  };
  const tryGroup = async (signal: NodeJS.Signals | 0): Promise<boolean> => {
    if (!(await mayTouchGroup())) return false;
    try {
      return signalGroup(pid, signal);
    } catch {
      return false;
    }
  };

  /** SIGTERM, polling up to the grace, then SIGKILL and up to a second more. */
  const endGroup = async (): Promise<void> => {
    if (!(await tryGroup("SIGTERM"))) return;
    const termBy = Date.now() + SCRIPT_KILL_GRACE_MS;
    while (Date.now() < termBy) {
      await sleep(POLL_MS);
      if (!(await tryGroup(0))) return;
    }
    if (!(await tryGroup("SIGKILL"))) return;
    const killBy = Date.now() + 1000 - POLL_MS;
    while (Date.now() < killBy) {
      await sleep(POLL_MS);
      if (!(await tryGroup(0))) return;
    }
  };

  let deadlineTimer: NodeJS.Timeout | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  /** At the deadline or on stop(): SIGTERM to the group now, SIGKILL after the grace if the shell is still there. */
  const terminate = (by: "deadline" | "stop") => {
    // A shell that exited on its own was not stopped, whatever is still being cleaned up after it.
    if (exited) return;
    stoppedBy ??= by;
    if (killTimer !== undefined) return;
    void tryGroup("SIGTERM");
    killTimer = setTimeout(() => void tryGroup("SIGKILL"), SCRIPT_KILL_GRACE_MS);
  };
  deadlineTimer = setTimeout(() => terminate("deadline"), req.timeoutMs);

  const ended = new Promise<ScriptEnd>((resolve) => {
    let settled = false;
    const finish = (exitCode: number | null, signal: NodeJS.Signals | null, stderrOverride?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      clearTimeout(killTimer);
      closeOutput();
      const stderr = stderrOverride ?? Buffer.concat(stderrChunks).toString("utf8");
      const end: ScriptEnd = { exitCode, signal, firstError: firstStderrLine(stderr), stoppedByTransit: stoppedBy, endedAt: Date.now(), stderr };
      if (stdoutChunks !== null) end.stdout = Buffer.concat(stdoutChunks).toString("utf8");
      resolve(end);
    };
    child.once("error", (err) => {
      if (!exited) finish(127, null, err.message);
    });
    child.once("exit", (code, signal) => {
      exited = true;
      clearTimeout(deadlineTimer);
      clearTimeout(killTimer);
      let boundTimer: NodeJS.Timeout | undefined;
      const bound = new Promise<void>((resolve) => {
        boundTimer = setTimeout(resolve, SCRIPT_KILL_GRACE_MS + 1000);
      });
      void (async () => {
        // What is left of the group goes with the shell; a process that left the group may still hold stderr or stdout.
        await Promise.race([endGroup(), bound]);
        await Promise.race([Promise.all([stderrClosed, stdoutClosed]), bound]);
        clearTimeout(boundTimer);
        child.stderr!.destroy();
        child.stdout?.destroy();
        finish(code, signal);
      })();
    });
  });

  return {
    pid,
    scriptId,
    ended,
    async stop() {
      terminate("stop");
      await ended;
    },
  };
}

/** Whether script `scriptId`'s group leader is still the process its id names. Never rejects. */
export async function scriptGroupRunning(scriptId: string, startToken: (pid: number) => Promise<string | null> = processStartToken): Promise<boolean> {
  const parsed = parseScriptId(scriptId);
  if (parsed === null) return false;
  const token = await startToken(parsed.pgid).catch(() => null);
  return token !== null && sha8(token) === parsed.token;
}

/** Whether `command` (from `ps -E`) holds the environment entry `entry` as a whole word. */
function commandHasEntry(command: string, entry: string): boolean {
  for (let at = command.indexOf(` ${entry}`); at !== -1; at = command.indexOf(` ${entry}`, at + 1)) {
    const next = command[at + 1 + entry.length];
    if (next === undefined || /\s/.test(next)) return true;
  }
  return false;
}

function execText(file: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(file, args, { env: { ...process.env, LC_ALL: "C" }, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) =>
      resolve(err ? null : String(stdout)),
    );
  });
}

/**
 * The pid of a process in group `pgid` whose environment holds exactly
 * `NEXUS_TRANSIT_SCRIPT_ID=<scriptId>`, or null. On Linux it reads `/proc`;
 * elsewhere `ps -A -o pid=,pgid=` and `ps -E -ww -o command= -p <pid>`. A
 * process that vanishes or cannot be read is skipped. Never rejects.
 */
export async function findMarkedMember(pgid: number, scriptId: string): Promise<number | null> {
  const entry = `${SCRIPT_MARKER_VAR}=${scriptId}`;
  try {
    if (process.platform === "linux") {
      for (const name of await readdir("/proc")) {
        if (!/^[1-9][0-9]*$/.test(name)) continue;
        try {
          if (statField(await readFile(`/proc/${name}/stat`, "utf8"), 5) !== String(pgid)) continue;
          if ((await readFile(`/proc/${name}/environ`, "utf8")).split("\0").includes(entry)) return Number(name);
        } catch {
          // Gone, or another uid's.
        }
      }
      return null;
    }
    const table = await execText("ps", ["-A", "-o", "pid=,pgid="]);
    if (table === null) return null;
    for (const row of table.split("\n")) {
      const [pid, group] = row.trim().split(/\s+/).map(Number);
      if (group !== pgid || !Number.isSafeInteger(pid) || pid < 1) continue;
      const command = await execText("ps", ["-E", "-ww", "-o", "command=", "-p", String(pid)]);
      if (command !== null && commandHasEntry(command.trimEnd(), entry)) return pid;
    }
    return null;
  } catch {
    return null;
  }
}

export interface StopScriptDeps {
  startToken: (pid: number) => Promise<string | null>;
  kill: (pid: number, signal: NodeJS.Signals | 0) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** A process in the group carrying the run's marker; asked only once the leader has exited. */
  markedMember: (pgid: number, scriptId: string) => Promise<number | null>;
}

const DEFAULT_STOP_DEPS: StopScriptDeps = {
  startToken: processStartToken,
  kill: (pid, signal) => process.kill(pid, signal),
  sleep,
  now: Date.now,
  markedMember: findMarkedMember,
};

/**
 * Ends script `scriptId`'s process group from any process: SIGTERM, then
 * SIGKILL if the group is still there after SCRIPT_KILL_GRACE_MS. Nothing is
 * signalled unless the process now at the group's pid has the start token the
 * id names or, with no process at that pid, a process left in the group
 * carries `NEXUS_TRANSIT_SCRIPT_ID=<scriptId>`. While such a process is in the
 * group no new process can take its number, so the group is still the run's.
 * Never rejects.
 */
export async function stopScriptGroup(scriptId: string, deps: Partial<StopScriptDeps> = {}): Promise<ScriptStopReport> {
  const d = { ...DEFAULT_STOP_DEPS, ...deps };
  const parsed = parseScriptId(scriptId);
  if (parsed === null) return { ended: false, line: `${scriptId} is not a script run id` };
  const { pgid } = parsed;
  const token = await d.startToken(pgid).catch(() => null);
  const already: ScriptStopReport = { ended: true, line: `script ${scriptId} had already ended` };
  if (token !== null && sha8(token) !== parsed.token) {
    return { ended: true, line: `script ${scriptId} had already ended: process ${pgid} is now another process` };
  }
  /** True while the group is there; throws on anything but ESRCH. */
  const alive = (signal: NodeJS.Signals | 0): boolean => {
    try {
      d.kill(-pgid, signal);
      return true;
    } catch (err) {
      if (errno(err) === "ESRCH") return false;
      throw err;
    }
  };
  const goneWithin = async (ms: number): Promise<boolean> => {
    const until = d.now() + ms;
    while (d.now() < until) {
      await d.sleep(POLL_MS);
      if (!alive(0)) return true;
    }
    return !alive(0);
  };
  /** SIGTERM, then SIGKILL after the grace; `ended(how)` words a group that went. */
  const terminateGroup = async (ended: (how: string) => string): Promise<ScriptStopReport> => {
    if (!alive("SIGTERM")) return already;
    if (await goneWithin(SCRIPT_KILL_GRACE_MS)) return { ended: true, line: ended("SIGTERM") };
    if (!alive("SIGKILL")) return { ended: true, line: ended("SIGTERM") };
    if (await goneWithin(1000)) return { ended: true, line: ended(`SIGKILL, ${SCRIPT_KILL_GRACE_MS / 1000}s after SIGTERM`) };
    return { ended: false, line: `script ${scriptId}'s process group ${pgid} survived SIGKILL` };
  };
  try {
    if (token !== null) return await terminateGroup((how) => `transit ended script ${scriptId} and every process in its group with ${how}`);
    if (!alive(0)) return already;
    const member = await d.markedMember(pgid, scriptId).catch(() => null);
    if (member === null) {
      return {
        ended: false,
        line:
          `script ${scriptId}'s shell has exited, but its process group ${pgid} still has processes and none of them ` +
          `carries ${SCRIPT_MARKER_VAR}=${scriptId}; transit did not signal the group`,
      };
    }
    return await terminateGroup((how) => `transit ended the processes left in script ${scriptId}'s group with ${how}; its shell had exited`);
  } catch (err) {
    const code = errno(err);
    return {
      ended: false,
      line:
        code === "EPERM"
          ? `transit may not signal script ${scriptId}'s process group ${pgid} (EPERM)`
          : `script ${scriptId}'s process group ${pgid} could not be signalled: ${message(err)}`,
    };
  }
}

/** The ScriptLauncher on this host: `spawnScript` with the run's deadline, and `stopScriptGroup`. */
export function hostScriptLauncher(): ScriptLauncher {
  return {
    async launch(req) {
      const run = await spawnScript({
        script: req.script,
        cwd: req.cwd,
        env: req.env,
        timeoutMs: req.deadlineSecs * 1000,
        outputFile: req.outputFile,
      });
      return {
        runId: { scriptId: run.scriptId },
        sessions: [],
        reportSessionId: null,
        taskId: null,
        deadlineEnforcedBy: "transit",
        readiness: null,
        ended: run.ended,
        stop: () => run.stop(),
        outputFile: req.outputFile,
        pid: run.pid,
      };
    },
    stop: (scriptId) => stopScriptGroup(scriptId),
  };
}
