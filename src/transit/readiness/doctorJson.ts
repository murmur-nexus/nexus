// `mur doctor --json`, read. Mur prints one document on stdout: the verdict, its tally
// and every finding, errors first in print order, then warnings. Nexus reads it at
// schema 1 (the `commands` map key `doctor --json`) and changes nothing in it: what a
// finding read here says is mur's, verbatim. It is also the only thing nexus knows about a
// harness's login: logins.ts reads these findings for it and adds Transit's own after
// them, in the same shape, under the `nexus-login` codes.

import { execFile } from "node:child_process";
import { errorMessage, isRecord } from "../../util.js";

/** The key of `mur doctor --json` in the `commands` map of `mur version --json`. */
export const DOCTOR_JSON_KEY = "doctor --json";
/** The schema of `mur doctor --json` this nexus reads. */
export const DOCTOR_JSON_SCHEMA = 1;

export interface DoctorFinding {
  severity: "error" | "warning";
  code: string;
  block: string;
  subject: string | null;
  message: string;
  /** The `Fix:` text, verbatim. */
  fix: string;
}

/** `cgroup_host`: whether this host can give capsule runs their own cgroups. Only a mur that knows the key prints it. */
export interface DoctorCgroupHost {
  ready: boolean;
  /** Why it is not ready, verbatim; null when ready. */
  cause: string | null;
  /** What makes it ready, verbatim; null when ready. */
  fix: string | null;
  /** `open_files`: the soft and hard open-file limits mur runs under; null when absent. */
  openFiles: { soft: number; hard: number } | null;
}

/** One entry of `programs.probed` (`mur doctor --json --programs`). */
export interface DoctorProgram {
  program: string;
  /** `runs`, `refused`, … verbatim. */
  status: string;
  /** Whether `capabilities.shell.allow` names it (`in_shell_allow`). */
  inShellAllow: boolean;
  reason: string | null;
  grant: string | null;
}

export interface DoctorReport {
  verdict: "ready" | "refused";
  exitCode: number;
  checksPassed: number;
  errors: number;
  warnings: number;
  /** Errors first, in mur's print order, then warnings. */
  findings: DoctorFinding[];
  /** `cgroup_host`; absent (read as null) when the document has none (an older mur) or it is not an object with a boolean `ready`. */
  cgroupHost?: DoctorCgroupHost | null;
  /** `programs.probed`; absent (read as null) when the document has none (no `--programs`, or an older mur). Entries without a string `program` and `status` are left out. */
  programs?: DoctorProgram[] | null;
}

export type DoctorRun = { kind: "report"; report: DoctorReport } | { kind: "no-report"; reason: string };

function parseFinding(raw: unknown, i: number): { ok: true; finding: DoctorFinding } | { ok: false; problem: string } {
  const at = `findings[${i}]`;
  if (!isRecord(raw)) return { ok: false, problem: `${at} is not an object` };
  if (raw.severity !== "error" && raw.severity !== "warning") {
    return { ok: false, problem: `${at}.severity is ${JSON.stringify(raw.severity)}, not "error" or "warning"` };
  }
  for (const key of ["code", "block", "message", "fix"] as const) {
    if (typeof raw[key] !== "string") return { ok: false, problem: `${at}.${key} is not a string` };
  }
  if (raw.subject !== null && typeof raw.subject !== "string") return { ok: false, problem: `${at}.subject is neither a string nor null` };
  return {
    ok: true,
    finding: {
      severity: raw.severity,
      code: raw.code as string,
      block: raw.block as string,
      subject: raw.subject,
      message: raw.message as string,
      fix: raw.fix as string,
    },
  };
}

/** One `mur doctor --json` document; unknown keys are ignored. The problem names the first fault found. */
export function parseDoctorJson(stdout: string): { ok: true; report: DoctorReport } | { ok: false; problem: string } {
  let doc: unknown;
  try {
    doc = JSON.parse(stdout);
  } catch (err) {
    return { ok: false, problem: `not JSON: ${errorMessage(err)}` };
  }
  if (!isRecord(doc)) return { ok: false, problem: "the document is not a JSON object" };
  if (doc.verdict !== "ready" && doc.verdict !== "refused") {
    return { ok: false, problem: `verdict is ${JSON.stringify(doc.verdict)}, not "ready" or "refused"` };
  }
  for (const key of ["exit_code", "checks_passed", "errors", "warnings"] as const) {
    if (typeof doc[key] !== "number") return { ok: false, problem: `${key} is not a number` };
  }
  if (!Array.isArray(doc.findings)) return { ok: false, problem: "findings is not an array" };
  const findings: DoctorFinding[] = [];
  for (let i = 0; i < doc.findings.length; i++) {
    const parsed = parseFinding(doc.findings[i], i);
    if (!parsed.ok) return parsed;
    findings.push(parsed.finding);
  }
  return {
    ok: true,
    report: {
      verdict: doc.verdict,
      exitCode: doc.exit_code as number,
      checksPassed: doc.checks_passed as number,
      errors: doc.errors as number,
      warnings: doc.warnings as number,
      findings,
      ...optionalKeys(parseCgroupHost(doc.cgroup_host), parsePrograms(doc.programs)),
    },
  };
}

/** The keys an older mur never prints, set only when the document has them, so a report of an older mur reads as before. */
function optionalKeys(cgroupHost: DoctorCgroupHost | null, programs: DoctorProgram[] | null): Pick<DoctorReport, "cgroupHost" | "programs"> {
  return { ...(cgroupHost === null ? {} : { cgroupHost }), ...(programs === null ? {} : { programs }) };
}

function textOrNull(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function parseCgroupHost(raw: unknown): DoctorCgroupHost | null {
  if (!isRecord(raw) || typeof raw.ready !== "boolean") return null;
  const files = raw.open_files;
  const openFiles =
    isRecord(files) && typeof files.soft === "number" && typeof files.hard === "number" ? { soft: files.soft, hard: files.hard } : null;
  return { ready: raw.ready, cause: textOrNull(raw.cause), fix: textOrNull(raw.fix), openFiles };
}

function parsePrograms(raw: unknown): DoctorProgram[] | null {
  if (!isRecord(raw) || !Array.isArray(raw.probed)) return null;
  const out: DoctorProgram[] = [];
  for (const p of raw.probed) {
    if (!isRecord(p) || typeof p.program !== "string" || typeof p.status !== "string") continue;
    out.push({ program: p.program, status: p.status, inShellAllow: p.in_shell_allow === true, reason: textOrNull(p.reason), grant: textOrNull(p.grant) });
  }
  return out;
}

// CSI and OSC sequences, and the two-byte escapes.
const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

function firstLine(text: string): string | null {
  const found = text
    .replace(ESCAPES, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l !== "");
  return found ?? null;
}

/**
 * `<mur> doctor --json` in `dir`, which holds the murmur.yaml or roster.yaml to check,
 * with `opts.env` (default: this process's environment, unchanged), on whose PATH a bare
 * `mur` is looked up; `--programs` is added when `opts.programs`.
 * A document decides whatever the exit status (0 or 1); anything else is a `no-report`
 * saying why. Never rejects.
 */
export function runDoctorJson(dir: string, opts: { mur: string; timeoutMs: number; programs?: boolean; env?: NodeJS.ProcessEnv }): Promise<DoctorRun> {
  return new Promise((resolve) => {
    execFile(
      opts.mur,
      opts.programs === true ? ["doctor", "--json", "--programs"] : ["doctor", "--json"],
      { cwd: dir, encoding: "utf8", timeout: opts.timeoutMs, maxBuffer: 16 * 1024 * 1024, env: opts.env ?? process.env },
      (err, stdout, stderr) => {
        const out = stdout ?? "";
        if (err !== null) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "EACCES") {
            resolve({ kind: "no-report", reason: `${opts.mur} could not be run (${code})` });
            return;
          }
          if (err.killed === true && opts.timeoutMs > 0) {
            resolve({ kind: "no-report", reason: `mur doctor --json did not finish in ${opts.timeoutMs / 1000} s` });
            return;
          }
          const exit = typeof err.code === "number" ? err.code : null;
          if (exit !== 1) {
            const said = firstLine(stderr ?? "");
            const how = exit === null ? (err.signal ? `killed by ${err.signal}` : "failed") : `exited ${exit}`;
            resolve({ kind: "no-report", reason: `mur doctor --json ${how}${said === null ? "" : `: ${said}`}` });
            return;
          }
        }
        if (out.trim() === "") {
          resolve({ kind: "no-report", reason: "mur doctor --json printed no JSON document" });
          return;
        }
        const parsed = parseDoctorJson(out);
        if (parsed.ok) resolve({ kind: "report", report: parsed.report });
        else if (parsed.problem.startsWith("not JSON")) resolve({ kind: "no-report", reason: "mur doctor --json printed no JSON document" });
        else resolve({ kind: "no-report", reason: `mur doctor --json printed a document nexus cannot read: ${parsed.problem}` });
      },
    );
  });
}
