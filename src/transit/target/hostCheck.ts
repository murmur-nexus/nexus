// The preset's `host_check`: a shell line that reads the host and says whether a board can
// do its work there. Only `target provision` runs it (./local.ts), in the board's folder with
// the board's environment, through the one script runner (../run/script.ts): `/bin/sh -c`,
// stdin /dev/null, in a process group of its own that is ended when the shell exits and at
// the time limit. A process that calls setsid to leave that group is beyond what is ended.
// The check's whole output goes to `.nexus/transit/board/host-check/output.log` (0600 in a
// 0700 folder, replaced each run) and stays on the host; the document and the record carry
// only its last lines, redacted.

import fs from "node:fs";
import path from "node:path";

import { boardPaths } from "../board/paths.js";
import { cleanText } from "../cleanText.js";
import { shellQuote } from "../host/shell.js";
import type { HostCheckConfig } from "../preset/index.js";
import { spawnScript } from "../run/script.js";
import { redactUrl } from "../workspace/git.js";
import type { HandOverItem, HostCheckEnvSource, TargetHostCheck } from "./document.js";
import { errorMessage } from "../../util.js";

export type { HostCheckEnvSource } from "./document.js";

/** The check's folder under the board directory; a folder of its own, since the runner makes an output file's folder 0700. */
const HOST_CHECK_DIR = "host-check";
/** The check's raw output, in HOST_CHECK_DIR. */
const HOST_CHECK_LOG = "output.log";
/** How many of the check's last non-blank lines the document carries. */
const HOST_CHECK_OUTPUT_LINES = 40;
/** The most characters one carried line keeps, a final `…` included. */
const HOST_CHECK_LINE_MAX = 500;
/** The `host-check` hand-over code of a check that exited non-zero or was killed. */
const HOST_CHECK_CODE = "host-check";
/** The `host-check` hand-over code of a check stopped at its time limit. */
const HOST_CHECK_TIMEOUT_CODE = "host-check-timeout";

/** How much of the end of the log is read back for the carried lines. */
const LOG_TAIL_BYTES = 1024 * 1024;

/** `<project>/.nexus/transit/board/host-check/output.log`. */
export function hostCheckLogOf(project: string): string {
  return path.join(boardPaths(project).dir, HOST_CHECK_DIR, HOST_CHECK_LOG);
}

/**
 * The environment of process `pid`, read from `<procRoot>/<pid>/environ` (NUL-separated
 * `NAME=value`); null when it does not read or holds nothing. Never throws.
 */
export function daemonEnviron(procRoot: string, pid: number): NodeJS.ProcessEnv | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(procRoot, String(pid), "environ"), "utf8");
  } catch {
    return null;
  }
  const env: NodeJS.ProcessEnv = {};
  let any = false;
  for (const entry of text.split("\0")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    env[entry.slice(0, eq)] = entry.slice(eq + 1);
    any = true;
  }
  return any ? env : null;
}

/**
 * The redaction a check's lines and words go through: each `--set` value of 3 or more
 * characters, then the value in `env` of each credential variable in `variables` (3 or more
 * characters), then URL passwords and GitHub tokens.
 */
export function hostCheckRedactor(sets: Readonly<Record<string, string>>, variables: readonly string[], env: NodeJS.ProcessEnv): (text: string) => string {
  const values: [string, string][] = [];
  for (const variable of [...new Set(variables)].sort()) {
    const v = env[variable];
    if (typeof v === "string" && v.length >= 3) values.push([v, `<the value of ${variable}>`]);
  }
  // Longest first, so a value that holds another is replaced whole.
  values.sort((a, b) => b[0].length - a[0].length);
  const setValues = Object.values(sets).filter((v) => v.length >= 3);
  return (text) => {
    let out = text;
    for (const v of setValues) out = out.split(v).join("<the --set value>");
    for (const [v, placeholder] of values) out = out.split(v).join(placeholder);
    return redactUrl(out);
  };
}

interface RunHostCheckInput {
  config: HostCheckConfig;
  projectDir: string;
  env: NodeJS.ProcessEnv;
  envSource: HostCheckEnvSource;
  redact: (text: string) => string;
  /** When the check ran, as `at`; the provision's clock. */
  clock: () => number;
}

/** The end of `file` (at most its last LOG_TAIL_BYTES), and whether the start was cut off; "" when it does not read. */
function readTail(file: string): { text: string; cut: boolean } {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - LOG_TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    let text = buf.toString("utf8");
    if (start > 0) text = text.slice(text.indexOf("\n") + 1);
    return { text, cut: start > 0 };
  } catch {
    return { text: "", cut: false };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The carried lines of `text`: its last non-blank lines, cleaned, trimmed at the end, redacted and cut. */
function hostCheckOutput(text: string, redact: (text: string) => string, cut = false): { output: string[]; truncated: boolean } {
  const lines = text
    .split("\n")
    .map((l) => cleanText(l).trimEnd())
    .filter((l) => l.trim() !== "");
  const kept = lines.slice(-HOST_CHECK_OUTPUT_LINES).map((l) => {
    const r = redact(l);
    return r.length > HOST_CHECK_LINE_MAX ? `${r.slice(0, HOST_CHECK_LINE_MAX - 1)}…` : r;
  });
  return { output: kept, truncated: cut || lines.length > kept.length };
}

/** Runs the check once and reads its result. Never rejects: a shell that does not start is a failed check, exit 127. */
export async function runHostCheck(input: RunHostCheckInput): Promise<TargetHostCheck> {
  const { config } = input;
  const log = hostCheckLogOf(input.projectDir);
  const at = input.clock();
  const started = Date.now();
  const command = input.redact(config.command);
  // The keys in TargetHostCheck's order.
  const result = (r: Pick<TargetHostCheck, "durationMs" | "verdict" | "exitCode" | "signal" | "output" | "truncated" | "why">): TargetHostCheck => ({
    command,
    timeoutSecs: config.timeoutSecs,
    at,
    durationMs: r.durationMs,
    verdict: r.verdict,
    exitCode: r.exitCode,
    signal: r.signal,
    env: input.envSource,
    output: r.output,
    truncated: r.truncated,
    why: r.why,
    log,
  });
  try {
    fs.rmSync(log, { force: true });
  } catch {
    // The runner appends; a log that cannot be removed only holds an older run too.
  }
  let end;
  try {
    const run = await spawnScript({ script: config.command, cwd: input.projectDir, env: input.env, timeoutMs: config.timeoutSecs * 1000, outputFile: log, captureStdout: false });
    end = await run.ended;
  } catch (err) {
    const line = input.redact(cleanText(errorMessage(err)));
    return result({ durationMs: Date.now() - started, verdict: "failed", exitCode: 127, signal: null, output: [line], truncated: false, why: "exited 127" });
  }
  const durationMs = Date.now() - started;
  const tail = readTail(log);
  let { output, truncated } = hostCheckOutput(tail.text, input.redact, tail.cut);
  // A shell that could not start (spawn's error after the fact) wrote nothing to the log: its error is the line.
  if (output.length === 0 && end.stderr.trim() !== "") {
    ({ output, truncated } = hostCheckOutput(end.stderr, input.redact));
  }
  if (end.stoppedByTransit === "deadline") {
    return result({ durationMs, verdict: "timed-out", exitCode: end.exitCode, signal: end.signal, output, truncated, why: `ran past its limit of ${config.timeoutSecs} s and was stopped` });
  }
  if (end.exitCode === 0) return result({ durationMs, verdict: "passed", exitCode: 0, signal: null, output, truncated, why: null });
  const why = end.signal !== null ? `was killed by ${end.signal}` : end.exitCode !== null ? `exited ${end.exitCode}` : "ended without an exit code";
  return result({ durationMs, verdict: "failed", exitCode: end.exitCode, signal: end.signal, output, truncated, why });
}

/** The result of a check that could not run: `why` says why. */
export function hostCheckNotRun(config: HostCheckConfig, at: number, why: string, log: string, command: string = config.command): TargetHostCheck {
  return { command, timeoutSecs: config.timeoutSecs, at, durationMs: 0, verdict: "not-run", exitCode: null, signal: null, env: null, output: [], truncated: false, why, log };
}

/** The `changes` line of a check that ran. */
export function hostCheckChange(result: TargetHostCheck): string {
  switch (result.verdict) {
    case "passed":
      return "ran the host check: passed";
    case "timed-out":
      return `ran the host check: ran past ${result.timeoutSecs} s`;
    case "not-run":
      return `did not run the host check: ${result.why ?? "it could not run"}`;
    default:
      if (result.signal !== null) return `ran the host check: killed by ${result.signal}`;
      return `ran the host check: exited ${result.exitCode ?? "without a code"}`;
  }
}

/**
 * The `host-check` hand-over item of a check that did not pass; null for one that passed or
 * did not run. `livePid`: the daemon that already drives the board, left running; null when
 * provision held the daemon back.
 */
export function hostCheckHandOver(result: TargetHostCheck, ctx: { project: string; host: string; livePid: number | null }): HandOverItem | null {
  if (result.verdict === "passed" || result.verdict === "not-run") return null;
  const timedOut = result.verdict === "timed-out";
  const what = timedOut ? `did not finish within ${result.timeoutSecs} s` : (result.why ?? "failed");
  const last = result.output.length === 0 ? null : result.output[result.output.length - 1];
  const daemon = ctx.livePid === null ? "the daemon was not started" : `the daemon (pid ${ctx.livePid}) still runs`;
  return {
    kind: "host-check",
    code: timedOut ? HOST_CHECK_TIMEOUT_CODE : HOST_CHECK_CODE,
    subject: null,
    why: `the preset's host check ${what} on ${ctx.host}${last === null ? "" : `: ${last}`}; ${daemon}; fix what it names, then run provision again (its whole output is in ${result.log} on ${ctx.host})`,
    command: `cd ${shellQuote([ctx.project])} && ${result.command}`,
    runOn: ctx.host,
  };
}
