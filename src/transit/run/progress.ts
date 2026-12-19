import { readCapsuleReport } from "murmur-sdk-ts";
import { errorMessage } from "../../util.js";

// How a running card is doing, as its capsule asserted it (ADR 0015): the time
// since the claim, and the last `progress` note the capsule filed through
// tool-report. Progress is asserted, never inferred: nothing here reads stream
// output, stderr or token counts, and nothing ends a run for lack of progress.

/** `card-claimed.report`: the session whose report the run files, and where, as recorded at dispatch. */
export interface ClaimReport {
  sessionId: string;
  stateDir: string | null;
  problem: string | null;
}

export const DISPATCHED_BEFORE_REPORTS = "the run was dispatched before transit recorded where its report is";

/** `YYYY-MM-DD HH:MM UTC`. */
export function utcMinute(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** `<s>s` under a minute, `<m>m` under an hour, `<h>h<mm>m` under a day, `<d>d<h>h` beyond. Negative ages read as 0. */
export function formatAge(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h${String(mins % 60).padStart(2, "0")}m`;
  return `${Math.floor(hours / 24)}d${hours % 24}h`;
}

function firstLine(text: string): string {
  return text.split("\n")[0];
}

/** The `<progress>` part of a running line, from the run's report file read once. Never rejects. */
export async function readRunProgress(report: ClaimReport | undefined, now: number): Promise<string> {
  if (report === undefined) return `progress not readable: ${DISPATCHED_BEFORE_REPORTS}`;
  if (report.stateDir === null) return `progress not readable: ${report.problem ?? "no report store was recorded"}`;
  try {
    const read = await readCapsuleReport({ stateDir: report.stateDir }, report.sessionId);
    if (read.state === "concluded") return `reported ${read.outcome} ${formatAge(now - read.reportedAt.getTime())} ago`;
    if (read.state === "progress-only") {
      const last = read.notes[read.notes.length - 1];
      return `last progress ${formatAge(now - read.lastProgressAt.getTime())} ago: ${firstLine(last.note)}`;
    }
    return "no progress reported";
  } catch (err) {
    return `progress not readable: ${errorMessage(err)}`;
  }
}

/** `card <n>  <address>  running <age>  <progress>` */
export function runningLine(input: { number: number; address: string; ageMs: number; progress: string }): string {
  return `card ${input.number}  ${input.address}  running ${formatAge(input.ageMs)}  ${input.progress}`;
}

/** The claim's `report` payload, or undefined when the claim has none (dispatched by an earlier build). */
export function claimReportOf(payload: unknown): ClaimReport | undefined {
  const report = (payload as { report?: unknown } | null)?.report;
  if (typeof report !== "object" || report === null) return undefined;
  const r = report as Record<string, unknown>;
  if (typeof r.sessionId !== "string") return undefined;
  return {
    sessionId: r.sessionId,
    stateDir: typeof r.stateDir === "string" ? r.stateDir : null,
    problem: typeof r.problem === "string" ? r.problem : null,
  };
}
