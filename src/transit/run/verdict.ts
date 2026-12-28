import type { CapsuleReportConcluded, ReportDeliverable } from "murmur-sdk-ts";

import type { ReportOutcome } from "../board/index.js";
import { SCRIPT_REFUSAL_EXIT, type Preset } from "../preset/index.js";
import type { RunEnd } from "./launcher.js";
import type { ReportRead } from "./reports.js";
import { joinDeliverableProblems } from "./scriptDeliverables.js";
import { isScriptRefusal } from "./refusal.js";

// What a run's end means for its card (preset spec "Run Integrity").
// Pure. A concluded task report decides; a missing one is never a success
// report, so without it only an exit code of 0 under a stage that does not set
// `require_report` reads as success, and the verdict says the exit code
// decided. A report file the SDK refuses is always a failure, and so is a run
// whose report could not be located because the SDK refuses the mur: transit
// cannot tell whether the capsule filed a failed verdict.

/**
 * What decided the outcome. `script`: a script's exit status, since a script files no report.
 * `mur-refused`: the report could not be located because the SDK refuses the mur on $PATH.
 */
export type VerdictSource = "report" | "exit-code" | "no-report" | "refused-report" | "mur-refused" | "script";

export interface RunVerdict {
  outcome: ReportOutcome;
  source: VerdictSource;
  /** The stored summary and, for a non-success, the stall reason. */
  summary: string;
  /** The concluded report's own verdict; null for any other read. `reportedAt` is epoch ms. */
  reported: { outcome: ReportOutcome; summary: string; revision: number; reportedAt: number } | null;
  /** Null until guardVerdict ran. */
  postConditions: { failures: string[] } | null;
}

/** How a run ended, in one sentence, from its process alone. */
export function runSummary(id: string, end: RunEnd, deadlineSecs: number): string {
  if (end.stoppedByTransit === "deadline") {
    return `run ${id} was stopped by transit at its ${deadlineSecs}s deadline (its manifest has no inference: block, so mur takes no --deadline)`;
  }
  if (end.exitCode === null && end.signal !== null) return `run ${id} ended by ${end.signal}`;
  return `run ${id} ended with exit code ${end.exitCode}${end.firstError === null ? "" : `: ${end.firstError}`}`;
}

function firstLine(text: string): string {
  return text.split("\n")[0];
}

/** Why a read that is not a verdict gives none, for the `require_report` summary. */
function noVerdict(read: Exclude<ReportRead, { state: "concluded" | "refused" }>): string {
  if (read.state === "no-store") return read.problem.trim().replace(/\.$/, "");
  const report = read.report;
  if (report.state === "progress-only") {
    const last = report.notes[report.notes.length - 1];
    return `it filed ${report.progressCount} progress notes and no verdict (last: "${firstLine(last?.note ?? "")}")`;
  }
  return `no report at ${report.path}`;
}

export function judgeRun(input: {
  runId: string;
  end: RunEnd;
  deadlineSecs: number;
  stage: string;
  requireReport: boolean;
  read: ReportRead;
}): RunVerdict {
  const { runId, end, deadlineSecs, read } = input;
  if (read.state === "refused") {
    return {
      outcome: "failed",
      source: "refused-report",
      summary: `the task report of run ${runId} was refused: ${read.message}`,
      reported: null,
      postConditions: null,
    };
  }
  if (read.state === "concluded" && read.report.state === "concluded") {
    const report = read.report;
    const summary = report.summary.trim() === "" ? `run ${runId} reported "${report.outcome}" with no summary` : report.summary;
    return {
      outcome: report.outcome,
      source: "report",
      summary,
      reported: { outcome: report.outcome, summary: report.summary, revision: report.revision, reportedAt: report.reportedAt.getTime() },
      postConditions: null,
    };
  }
  const exit = runSummary(runId, end, deadlineSecs);
  if (read.state === "no-store" && read.murRefusal !== undefined) {
    const cause = read.murRefusal.trim().replace(/\.$/, "");
    return {
      outcome: "failed",
      source: "mur-refused",
      summary: `${cause}, so the task report of run ${runId} could not be located and transit cannot tell what the run concluded. ${exit}`,
      reported: null,
      postConditions: null,
    };
  }
  if (input.requireReport) {
    const why = noVerdict(read);
    return {
      outcome: "failed",
      source: "no-report",
      summary: `run ${runId} ended without a task report, and stage "${input.stage}" sets require_report: ${why}. ${exit}`,
      reported: null,
      postConditions: null,
    };
  }
  return { outcome: end.exitCode === 0 ? "success" : "failed", source: "exit-code", summary: exit, reported: null, postConditions: null };
}

/**
 * A script run's verdict: exit 0, not stopped by transit, is a success unless
 * its deliverables did not check (`deliverableProblems`); any other end is a
 * failure whose summary gives the exit status, signal or timeout and the first
 * non-blank stderr line. The summary names the output file.
 */
export function judgeScript(input: {
  scriptId: string;
  /** The run's address, named in the summary: the stage, or `Stage.track`. */
  stage: string;
  end: RunEnd & { stderr?: string };
  deadlineSecs: number;
  outputFile: string;
  /** Why the run's deliverables file was refused; empty or absent when it checked or was not read. */
  deliverableProblems?: readonly string[];
  /**
   * Whether the stage's `on_outcome.rejected` routes the card, so the refusal
   * exit (SCRIPT_REFUSAL_EXIT, not stopped by transit) is a `rejected` verdict.
   * False or absent: that exit is a failure like any other.
   */
  refusalRoutes?: boolean;
}): RunVerdict {
  const { stage, end, deadlineSecs, outputFile } = input;
  const where = `its output is in ${outputFile}`;
  if (input.refusalRoutes === true && isScriptRefusal(end)) {
    const line = end.firstError;
    return {
      outcome: "rejected",
      source: "script",
      summary: `the apply script of "${stage}" refused the card (exit ${SCRIPT_REFUSAL_EXIT})${line === null ? "" : `: ${line}`}; ${where}`,
      reported: null,
      postConditions: null,
    };
  }
  if (end.exitCode === 0 && end.stoppedByTransit === null) {
    const problems = input.deliverableProblems ?? [];
    if (problems.length > 0) {
      return {
        outcome: "failed",
        source: "script",
        summary: `the apply script of "${stage}" exited 0, but its deliverables did not check: ${joinDeliverableProblems(problems)}; ${where}`,
        reported: null,
        postConditions: null,
      };
    }
    return { outcome: "success", source: "script", summary: `the apply script of "${stage}" exited 0; ${where}`, reported: null, postConditions: null };
  }
  const how =
    end.stoppedByTransit === "deadline"
      ? `timed out after ${deadlineSecs}s`
      : end.exitCode !== null
        ? `exit ${end.exitCode}`
        : `signal ${end.signal ?? "unknown"}`;
  const line = end.firstError;
  return {
    outcome: "failed",
    source: "script",
    summary: `the apply script of "${stage}" failed (${how})${line === null ? "" : `: ${line}`}; ${where}`,
    reported: null,
    postConditions: null,
  };
}

/** How a stall's summary starts when the stage's post_conditions refused the run; the needs list looks for it. */
export const POST_CONDITIONS_FAILED = "post_conditions failed: ";

/** A success the stage's post_conditions refused is a failure. They can only take a success away. */
export function guardVerdict(verdict: RunVerdict, failures: string[]): RunVerdict {
  if (failures.length === 0) return { ...verdict, postConditions: { failures: [] } };
  return {
    ...verdict,
    outcome: "failed",
    summary: `${POST_CONDITIONS_FAILED}${failures.join("; ")}. The run reported: ${verdict.summary}`,
    postConditions: { failures },
  };
}

/**
 * A success whose `touches_from` file could not be read or is not a valid touch
 * list becomes `failed`; `problem` starts `touches_from: the <kind> deliverable
 * "<name>"`. The declaration is left as it was.
 */
export function guardTouchesFrom(verdict: RunVerdict, problem: string | null): RunVerdict {
  if (problem === null || verdict.outcome !== "success") return verdict;
  return { ...verdict, outcome: "failed", summary: `${problem}. The run reported: ${verdict.summary}` };
}

/** A success of a run that did not finish the merge left in its workspace becomes `failed`; `problem` names the commit. */
export function guardLeftMerge(verdict: RunVerdict, problem: string | null): RunVerdict {
  if (problem === null || verdict.outcome !== "success") return verdict;
  return { ...verdict, outcome: "failed", summary: `${problem}. The run reported: ${verdict.summary}` };
}

export interface ReportAttachments {
  deliverables: ReportDeliverable[];
  /** One per stage, under the preset's own stage name, bodies joined by a blank line in report order. */
  notes: { stage: string; body: string }[];
  /** Why each item that is not attached was dropped. */
  dropped: string[];
}

export const NO_ATTACHMENTS: ReportAttachments = { deliverables: [], notes: [], dropped: [] };

/** The preset stage a note's `stage` names: a stage name, or `Stage.track`, matched case-insensitively. */
function noteStage(preset: Preset, written: string): string | null {
  const byName = (name: string) => preset.stages.find((s) => s.name.toLowerCase() === name.toLowerCase())?.name ?? null;
  const whole = byName(written.trim());
  if (whole !== null) return whole;
  const dot = written.indexOf(".");
  return dot === -1 ? null : byName(written.slice(0, dot).trim());
}

/** What of a concluded report lands on the board: its deliverables of declared kinds, and its notes for stages of the preset. */
export function reportAttachments(preset: Preset, report: CapsuleReportConcluded): ReportAttachments {
  const kinds = new Set(preset.deliverableKinds.map((k) => k.name));
  const dropped: string[] = [];
  const deliverables: ReportDeliverable[] = [];
  for (const d of report.deliverables) {
    if (kinds.size === 0 || kinds.has(d.kind)) deliverables.push({ name: d.name, kind: d.kind, uri: d.uri });
    else dropped.push(`deliverable "${d.name}" has kind "${d.kind}", which the preset does not declare; not attached`);
  }
  const bodies = new Map<string, string[]>();
  for (const note of report.notesFor) {
    const stage = noteStage(preset, note.stage);
    if (stage === null) {
      dropped.push(`a note for "${note.stage}", which is not a stage of this preset; not kept`);
      continue;
    }
    const list = bodies.get(stage) ?? [];
    list.push(note.body);
    bodies.set(stage, list);
  }
  const notes = [...bodies].map(([stage, list]) => ({ stage, body: list.join("\n\n") }));
  return { deliverables, notes, dropped };
}

/** What a report row keeps of a run's attachments, so a card's verdict history survives later moves, reruns and notes. */
export function verdictHistory(attachments: ReportAttachments): {
  attached: { name: string; kind: string; uri: string }[];
  notes: { stage: string; body: string }[];
} {
  return {
    attached: attachments.deliverables.map((d) => ({ name: d.name, kind: d.kind, uri: d.uri })),
    notes: attachments.notes.map((n) => ({ stage: n.stage, body: n.body })),
  };
}
