import type { CardStatus, Report, ReportOutcome } from "../board/index.js";
import type { Canary, CanaryKind } from "./canary.js";
import type { LeftOut } from "./steerCommit.js";

// What each canary ended as against what it expected, and what each judge's verdicts
// measured: planted defects caught, missed or left inconclusive, and its controls'
// false alarms. Pure: the run collects the records and files, these only judge them.

interface Ended {
  stage: string;
  track: string | null;
  status: CardStatus;
}

export interface CanaryOutcome {
  /** `<canary>` or `<canary>#<k>`. */
  name: string;
  /** Absolute canary file. */
  file: string;
  kind: CanaryKind;
  copy: number;
  card: number | null;
  about: string | null;
  ended: Ended | null;
  expect: { stage?: string; status?: CardStatus } | null;
  /** Null when it did not run. */
  met: boolean | null;
  problems: string[];
  /** Why it did not run (`needs --live`); null when it ran. */
  skipped: string | null;
  /** Each path its committing steers wrote and did not commit, once, sorted by path; never changes `met`. */
  leftOut: LeftOut[];
}

interface CanaryProblemInput {
  canary: Canary;
  /** Launches per address. */
  runs: ReadonlyMap<string, number>;
  /** `no steer for <address> (run <k>)`, in order. */
  noSteer: readonly string[];
  /** True once its judge's real capsule ran: what comes after is not owed. */
  measured: boolean;
  /** How many of its person steps were applied, from the first. */
  personsApplied: number;
  /** The person step a command refused, if one did. */
  personRefused: { index: number; line: string } | null;
  ended: Ended;
  /** `the deadline (<n>s) passed while it was <stage> <status>`, when it did. */
  deadline: string | null;
}

function endedText(e: { stage: string; status: string }): string {
  return `${e.stage} ${e.status}`;
}

/** A canary's problem lines, in the report's order. */
export function canaryProblems(input: CanaryProblemInput): string[] {
  const { canary, measured } = input;
  const problems: string[] = [...input.noSteer];
  if (!measured) {
    const byAddress = new Map<string, number>();
    for (const steer of canary.steers) byAddress.set(steer.at, (byAddress.get(steer.at) ?? 0) + 1);
    for (const [address, n] of byAddress) {
      const ran = input.runs.get(address) ?? 0;
      for (let i = ran; i < n; i++) problems.push(n === 1 ? `the steer at ${address} was never used` : `the steer at ${address} was never used (steer ${i + 1} of ${n})`);
    }
    canary.persons.forEach((step, i) => {
      if (i < input.personsApplied || input.personRefused?.index === i) return;
      problems.push(`the person step at ${step.at} (${step.move !== null ? "move" : "event"}) was never applied`);
    });
  }
  const exp = canary.expect;
  if (exp !== null && ((exp.stage !== undefined && exp.stage !== input.ended.stage) || (exp.status !== undefined && exp.status !== input.ended.status))) {
    problems.push(`expected ${[exp.stage, exp.status].filter((p) => p !== undefined).join(" ")}, ended ${endedText(input.ended)}`);
  }
  if (input.deadline !== null) problems.push(input.deadline);
  if (input.personRefused !== null) problems.push(input.personRefused.line);
  return problems;
}

type JudgeVerdict = "caught" | "missed" | "inconclusive" | "cleared" | "false alarm";

/** A judge's verdict on one copy: from its capsule's own outcome; null (no report of its own) or a deadline is inconclusive. */
function judgeVerdict(kind: CanaryKind, caughtBy: readonly ReportOutcome[], outcome: ReportOutcome | null, deadline: boolean): JudgeVerdict {
  if (deadline || outcome === null) return "inconclusive";
  if (kind === "planted") return caughtBy.includes(outcome) ? "caught" : outcome === "success" ? "missed" : "inconclusive";
  if (outcome === "success") return "cleared";
  return caughtBy.includes(outcome) ? "false alarm" : "inconclusive";
}

/** The outcome the judge's capsule itself reported: null unless the report decided the run. */
function judgeOutcome(report: Report | null): ReportOutcome | null {
  if (report === null) return null;
  const extra = (typeof report.extra === "object" && report.extra !== null ? report.extra : {}) as { source?: unknown; report?: { outcome?: unknown } };
  if (extra.source !== "report") return null;
  const own = extra.report?.outcome;
  return typeof own === "string" ? (own as ReportOutcome) : report.outcome;
}

/** The judge's own summary, else the stored one. */
function judgeSummary(report: Report | null): string | null {
  if (report === null) return null;
  const extra = (typeof report.extra === "object" && report.extra !== null ? report.extra : {}) as { report?: { summary?: unknown } };
  const own = extra.report?.summary;
  return typeof own === "string" ? own : report.summary;
}

export interface EvidenceDeliverable {
  kind: string;
  uri: string;
  /** The file's content as it is in the workspace; null when it is not there. */
  content: string | null;
  /** Whether its sha256 differs from the one the board recorded when it was attached. */
  changed: boolean;
}

export interface JudgeRunInput {
  canary: Canary;
  name: string;
  copy: number;
  card: number;
  /** The first report at the judge address; null when none was filed. */
  report: Report | null;
  deadline: boolean;
  session: string | null;
  recordsDir: string | null;
  deliverables: EvidenceDeliverable[];
}

interface JudgeRunResult {
  canary: string;
  kind: CanaryKind;
  copy: number;
  card: number;
  /** The stored outcome; null with no report. */
  outcome: ReportOutcome | null;
  verdict: JudgeVerdict;
  /** First 400 characters. */
  summary: string | null;
  defect: string | null;
  session: string | null;
  recordsDir: string | null;
  deliverables: { kind: string; uri: string; excerpt: string[] | null; changed: boolean }[];
}

export interface JudgeResult {
  address: string;
  measured: boolean;
  planted: { caught: number; missed: number; inconclusive: number };
  /** caught / (caught + missed); null when that is 0. */
  catchRate: number | null;
  controls: { cleared: number; falseAlarms: number; inconclusive: number };
  runs: JudgeRunResult[];
  /** Canaries that did not run (no --live), by kind. */
  notRun: { planted: number; control: number };
}

const SUMMARY_EXCERPT_CHARS = 400;
const FILE_EXCERPT_LINES = 10;

function firstChars(text: string | null, n: number): string | null {
  if (text === null) return null;
  const chars = [...text];
  return chars.length <= n ? text : chars.slice(0, n).join("");
}

/** The first `n` lines of `content`, without a trailing empty line. */
function excerptOf(content: string, n = FILE_EXCERPT_LINES): string[] {
  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines.slice(0, n);
}

/** One result per judge address of `canaries` (in first-named order), measured from `runs`. */
export function judgeResults(canaries: readonly Canary[], runs: readonly JudgeRunInput[], live: boolean): JudgeResult[] {
  const addresses: string[] = [];
  for (const c of canaries) if (c.judge !== null && !addresses.includes(c.judge)) addresses.push(c.judge);
  return addresses.map((address): JudgeResult => {
    const mine = runs.filter((r) => r.canary.judge === address);
    const notRun = live
      ? { planted: 0, control: 0 }
      : {
          planted: canaries.filter((c) => c.judge === address && c.kind === "planted").length,
          control: canaries.filter((c) => c.judge === address && c.kind === "control").length,
        };
    const results = mine.map((r): JudgeRunResult => {
      const own = judgeOutcome(r.report);
      return {
        canary: r.name,
        kind: r.canary.kind,
        copy: r.copy,
        card: r.card,
        outcome: r.report?.outcome ?? null,
        verdict: judgeVerdict(r.canary.kind, r.canary.caughtBy, own, r.deadline),
        summary: firstChars(judgeSummary(r.report), SUMMARY_EXCERPT_CHARS),
        defect: r.canary.defect,
        session: r.session,
        recordsDir: r.recordsDir,
        deliverables: r.deliverables.map((d) => ({ kind: d.kind, uri: d.uri, excerpt: d.content === null ? null : excerptOf(d.content), changed: d.changed })),
      };
    });
    const count = (v: JudgeVerdict) => results.filter((r) => r.verdict === v).length;
    const planted = { caught: count("caught"), missed: count("missed"), inconclusive: results.filter((r) => r.kind === "planted" && r.verdict === "inconclusive").length };
    const decided = planted.caught + planted.missed;
    return {
      address,
      measured: live && results.length > 0,
      planted,
      catchRate: decided === 0 ? null : planted.caught / decided,
      controls: { cleared: count("cleared"), falseAlarms: count("false alarm"), inconclusive: results.filter((r) => r.kind === "control" && r.verdict === "inconclusive").length },
      runs: results,
      notRun,
    };
  });
}
