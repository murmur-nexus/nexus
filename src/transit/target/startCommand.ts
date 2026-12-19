// A preset's `start_command`, the board's own start (`bash .nexus/transit/scripts/board.sh
// start`), run so the daemon `target provision` starts has the environment that start
// builds. The command runs in the board folder with a private `nexus` stand-in first on
// PATH; when it reaches `nexus transit daemon` for this board the stand-in writes the
// environment it was given to a capture file and exits, and provision then starts the real
// daemon with exactly that environment. Nothing here logs, prints or stores a captured
// value; callers report only the names.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { shellQuote } from "../host/shell.js";

/** The variable naming the stand-in's capture file. */
const START_CAPTURE_VARIABLE = "NEXUS_TRANSIT_START_CAPTURE";
/** The prefix of the stand-in's temporary folder in `os.tmpdir()`. */
const START_TEMP_PREFIX = "nexus-start-";
/**
 * How long the start command may run before it reaches the daemon, by default. Minutes, not
 * seconds: a start command may first check the host and ask a remote service, one slow call
 * after another, and stopping it there starts no daemon on a board that has all it needs.
 */
export const START_COMMAND_TIMEOUT_MS = 300_000;
/** Variables every shell keeps for itself: never counted among the names a start command set. */
const SHELL_BOOKKEEPING = new Set(["_", "PWD", "OLDPWD", "SHLVL"]);

interface StartCommandOptions {
  /** The preset's `start_command`, run as `/bin/sh -c <command>`. */
  command: string;
  /** The board folder: the command's working directory, and the board its daemon must name. */
  projectDir: string;
  /** The environment the command starts from. */
  baseEnv: NodeJS.ProcessEnv;
  /** The command's stdout and stderr are appended here (the board's `daemon.log`). */
  logFile: string;
  timeoutMs: number;
}

type StartCommandResult =
  | { ok: true; env: NodeJS.ProcessEnv; names: string[] }
  | { ok: false; why: string };

/** The sorted names of `env` whose value differs from `baseEnv`'s or that `baseEnv` lacks, the shell's own bookkeeping left out. */
function envNamesSet(baseEnv: NodeJS.ProcessEnv, env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env)
    .filter((k) => env[k] !== undefined && env[k] !== baseEnv[k] && !SHELL_BOOKKEEPING.has(k))
    .sort();
}

/** The stand-in's program: write `{ argv, cwd, env }` to the capture file, mode 0600, and exit 0. */
const CAPTURE_JS =
  'const fs=require("fs");const f=process.env.' +
  START_CAPTURE_VARIABLE +
  ';fs.writeFileSync(f,JSON.stringify({argv:process.argv.slice(1),cwd:process.cwd(),env:process.env}),{mode:0o600});';

function standIn(): string {
  return `#!/bin/sh\nexec ${shellQuote([process.execPath])} -e ${shellQuote([CAPTURE_JS])} -- "$@"\n`;
}

/** The `--project` value of a daemon argv (after `transit daemon`); null when it gives none. */
function projectFlag(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--project") return args[i + 1] ?? "";
    if (args[i].startsWith("--project=")) return args[i].slice("--project=".length);
  }
  return null;
}

function realOrNull(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** `PATH` without its first entry `dir`; undefined when nothing is left of a PATH that held only it. */
function withoutEntry(pathValue: string | undefined, dir: string): string | undefined {
  if (pathValue === undefined) return undefined;
  const parts = pathValue.split(":");
  const at = parts.indexOf(dir);
  if (at >= 0) parts.splice(at, 1);
  return parts.length === 0 ? undefined : parts.join(":");
}

interface Capture {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
}

function readCapture(file: string): Capture | null {
  let doc: unknown;
  try {
    doc = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  const d = doc as Partial<Capture>;
  if (typeof doc !== "object" || doc === null || !Array.isArray(d.argv) || typeof d.cwd !== "string" || typeof d.env !== "object" || d.env === null) return null;
  return { argv: d.argv.map(String), cwd: d.cwd, env: d.env };
}

/** Runs the shell; resolves with whether it ran past the timeout, its exit code or signal, and the last non-blank line it wrote to stderr. */
function runShell(opts: StartCommandOptions, env: NodeJS.ProcessEnv): Promise<{ timedOut: boolean; code: number | null; signal: NodeJS.Signals | null; lastErr: string | null }> {
  return new Promise((resolve, reject) => {
    const fd = fs.openSync(opts.logFile, "a");
    let tail = "";
    let settled = false;
    let timedOut = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("/bin/sh", ["-c", opts.command], { cwd: opts.projectDir, detached: true, stdio: ["ignore", fd, "pipe"], env });
    } catch (err) {
      fs.closeSync(fd);
      reject(err);
      return;
    }
    child.stderr!.on("data", (chunk: Buffer) => {
      try {
        fs.writeSync(fd, chunk);
      } catch {
        // the log is best effort
      }
      tail = (tail + chunk.toString("utf8")).slice(-8192);
    });
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      child.stderr!.destroy();
      fs.closeSync(fd);
      const lines = tail.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
      resolve({ timedOut, code, signal, lastErr: lines.length === 0 ? null : lines[lines.length - 1] });
    };
    let grace: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, opts.timeoutMs);
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fs.closeSync(fd);
      reject(err);
    });
    // `exit` comes before the stderr pipe closes; a helper the command left behind may hold
    // the pipe open, so the rest of stderr is waited for only briefly.
    child.on("exit", (code, signal) => {
      if (settled) return;
      if (child.stderr!.readableEnded) finish(code, signal);
      else {
        child.stderr!.once("end", () => finish(code, signal));
        grace = setTimeout(() => finish(code, signal), 250);
      }
    });
  });
}

/**
 * Runs `start_command` in the board folder until it reaches `nexus transit daemon` for this
 * board, and returns the environment it built there (without the capture variable, PATH
 * without the stand-in's folder) and the names it set; or why it did not. The temporary
 * folder is always removed.
 */
export async function runStartCommand(opts: StartCommandOptions): Promise<StartCommandResult> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), START_TEMP_PREFIX));
  try {
    fs.chmodSync(dir, 0o700);
    const stub = path.join(dir, "nexus");
    fs.writeFileSync(stub, standIn(), { mode: 0o700 });
    const captureFile = path.join(dir, "capture.json");
    const basePath = opts.baseEnv.PATH;
    const env: NodeJS.ProcessEnv = { ...opts.baseEnv, PATH: basePath === undefined || basePath === "" ? dir : `${dir}:${basePath}`, [START_CAPTURE_VARIABLE]: captureFile };
    const ran = await runShell(opts, env);
    if (ran.timedOut) return { ok: false, why: `ran past ${opts.timeoutMs / 1000} s` };
    const capture = fs.existsSync(captureFile) ? readCapture(captureFile) : null;
    if (capture === null) {
      if (ran.code !== 0 || ran.signal !== null) {
        const how = ran.code === null ? `was killed by ${ran.signal}` : `exited ${ran.code}`;
        return { ok: false, why: ran.lastErr === null ? how : `${how}: ${ran.lastErr}` };
      }
      return { ok: false, why: 'finished without starting "nexus transit daemon"' };
    }
    if (capture.argv[0] !== "transit" || capture.argv[1] !== "daemon") {
      return { ok: false, why: `ran "nexus ${capture.argv.join(" ")}", not "nexus transit daemon"` };
    }
    const given = projectFlag(capture.argv.slice(2));
    const named = given === null ? capture.cwd : path.resolve(capture.cwd, given);
    const here = realOrNull(opts.projectDir);
    if (here === null || realOrNull(named) !== here) return { ok: false, why: `started a daemon for ${given ?? capture.cwd}, not this board` };

    const out: NodeJS.ProcessEnv = { ...capture.env };
    delete out[START_CAPTURE_VARIABLE];
    const fixedPath = withoutEntry(out.PATH, dir);
    if (fixedPath === undefined) delete out.PATH;
    else out.PATH = fixedPath;
    if (basePath === undefined && out.PATH === "") delete out.PATH;
    // A shell sets `_` to the program it runs: here the stand-in, which is about to be removed.
    if (typeof out._ === "string" && (out._ === dir || out._.startsWith(`${dir}/`))) delete out._;
    return { ok: true, env: out, names: envNamesSet(opts.baseEnv, out) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
