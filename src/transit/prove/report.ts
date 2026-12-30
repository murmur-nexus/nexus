import type { Report, Transition } from "../board/index.js";
import { displayText } from "../presetPackage/index.js";
import type { Coverage, ExitRow, Total } from "./coverage.js";
import type { CanaryOutcome, EvidenceDeliverable, JudgeResult } from "./results.js";
import { columns } from "../../util.js";

// The proving report: the text `nexus transit prove` prints (and writes as report.md),
// the JSON document (`--json`, report.json) and the evidence files. The text's line
// shapes are fixed: tests pin them.

export interface Handover {
  kind: "person" | "script" | "live" | "never";
  /** The stage or address; null for `never`. */
  at: string | null;
  detail: string;
  cards: number[];
}

export interface CleanupResult {
  /** What the run removed: the temporary folder, and each briefing file. */
  removed: string[];
  /** The temporary folder, when `--keep` left it. */
  kept: string | null;
  /** What a live run left outside the temporary folder: each live session's records dir. */
  left: string[];
  /** `<path>: <error>` for each removal that failed. */
  errors: string[];
}

/** A package run's package: each parameter's value and where it came from (`sourceLabel`: `--set`, `default`, `$NAME`, …). */
export interface ReportPackage {
  name: string;
  version: string | null;
  /** The package folder, absolute. */
  dir: string;
  parameters: { name: string; value: string | boolean | number; source: string }[];
}

export interface ProvingReport {
  /** `file` is the source preset file, never the run's copy. */
  preset: { name: string; file: string; digest: string };
  /** Null for a plain preset. */
  package: ReportPackage | null;
  /** Absolute proving folder, in the source: `proving/` beside the preset file, or a package's `<package folder>.proving/`. */
  proving: string;
  nexus: string;
  /** Epoch ms. */
  startedAt: number;
  endedAt: number;
  live: boolean;
  repeat: number;
  deadlineSecs: number;
  /** Canary files by kind. */
  counts: { steered: number; planted: number; control: number };
  handovers: Handover[];
  canaries: CanaryOutcome[];
  coverage: Coverage;
  judges: JudgeResult[];
  /** What failed while running, outside any one canary. */
  problems: string[];
  /** The temporary folder. */
  root: string;
  cleanup: CleanupResult;
  exitCode: number;
}

const LABEL = 15;

function mark(exercised: boolean): string {
  return (exercised ? "exercised" : "not exercised").padEnd(LABEL);
}

function header(name: string, t: Total, rows: number): string {
  return rows === 0 ? `${name}: none in this preset` : `${name}: ${t.exercised} of ${t.of} exercised`;
}

function exitLine(row: ExitRow): string {
  return `${row.owner} ${row.outcome} → ${row.to} (${row.written}, ${row.direction})  taken ${row.taken}`;
}

function cardsText(cards: readonly number[]): string {
  return `${cards.length === 1 ? "card" : "cards"} ${cards.join(", ")}`;
}

/** `moves cards 1, 2 to Gather` / `records merged on cards 3`. */
export function personDetail(kind: "move" | "event", target: string, cards: readonly number[]): string {
  return kind === "move" ? `moves ${cardsText(cards)} to ${target}` : `records ${target} on ${cardsText(cards)}`;
}

function pct(rate: number): string {
  return `${Math.round(rate * 100)}%`;
}

/** The report as text, every line ending in a newline. */
export function formatProvingReport(r: ProvingReport): string {
  const sections: string[][] = [];
  sections.push([
    `proving ${r.preset.name}  ${r.preset.file}`,
    `canaries: ${r.counts.steered} steered, ${r.counts.planted} planted, ${r.counts.control} control; live: ${r.live ? "yes" : "no"}; repeat: ${r.repeat}`,
  ]);

  if (r.package !== null) {
    const rows = columns(r.package.parameters.map((p) => [p.name, displayText(p.value), p.source]));
    sections.push(["parameters", ...(rows.length === 0 ? ["  none"] : rows.map((row) => `  ${row}`))]);
  }

  sections.push(["handovers", ...r.handovers.map((h) => `  ${h.kind.padEnd(8)}${h.at === null ? "" : `${h.at}: `}${h.detail}`)]);

  const width = Math.max(0, ...r.canaries.filter((c) => c.skipped === null).map((c) => c.name.length));
  const canaryLines = ["canaries"];
  for (const c of r.canaries) {
    if (c.skipped !== null) {
      canaryLines.push(`  ${"not run".padEnd(9)}${c.name}  ${c.skipped}`);
      continue;
    }
    const ended = c.ended === null ? "not on the board" : `ended ${c.ended.stage} ${c.ended.status}`;
    canaryLines.push(`  ${(c.met ? "met" : "UNMET").padEnd(9)}${c.name.padEnd(width)}  card ${c.card ?? "-"}  ${ended}`);
    for (const p of c.problems) canaryLines.push(`  ${"".padEnd(9)}problem: ${p}`);
    for (const l of c.leftOut) {
      canaryLines.push(`  ${"".padEnd(9)}left out: ${l.path} (${l.reason === "git-ignored" ? "git-ignored" : "copied by write, not named in files or patch"})`);
    }
  }
  sections.push(canaryLines);
  if (r.problems.length > 0) sections.push(["problems", ...r.problems.map((p) => `  ${p}`)]);

  const cov = r.coverage;
  sections.push([
    header("stages", cov.totals.stages, cov.stages.length),
    ...cov.stages.map((s) => `  ${mark(s.exercised)}${s.address}  entered ${s.entered}${s.ran === null ? "" : `, ran ${s.ran}`}`),
  ]);
  sections.push([
    header("outcomes", cov.totals.outcomes, cov.outcomes.length),
    ...cov.outcomes.map((o) => `  ${mark(o.exercised)}${o.address} ${o.outcome}  ${o.count}  ${o.leadsTo}`),
  ]);
  sections.push([header("loops", cov.totals.loops, cov.loops.length), ...cov.loops.map((l) => `  ${mark(l.exercised)}${exitLine(l)}`)]);
  sections.push([header("forward exits", cov.totals.exits, cov.exits.length), ...cov.exits.map((l) => `  ${mark(l.exercised)}${exitLine(l)}`)]);
  sections.push([
    header("caps", cov.totals.caps, cov.caps.length),
    ...cov.caps.map(
      (c) => `  ${mark(c.exercised)}${c.kind === "max_visits" ? `${c.owner} max_visits ${c.limit}` : `${c.owner} ${c.outcome} max_rounds ${c.limit}`}  reached ${c.reached}`,
    ),
  ]);
  sections.push([
    header("gates", cov.totals.gates, cov.gates.length),
    ...cov.gates.map(
      (g) => `  ${mark(g.exercised)}${g.stage} ${g.gate}  held ${g.held}, passed ${g.passed}`,
    ),
  ]);

  const judges = ["judges"];
  if (r.judges.length === 0) judges.push("  no judges: no canary is planted or control");
  for (const j of r.judges) {
    if (!j.measured) {
      judges.push(`  ${j.address}: not measured: needs --live (${j.notRun.planted} planted, ${j.notRun.control} control)`);
      continue;
    }
    const decided = j.planted.caught + j.planted.missed;
    const rate = j.catchRate === null ? "no rate" : pct(j.catchRate);
    const inconclusive = j.planted.inconclusive === 0 ? "" : `; ${j.planted.inconclusive} inconclusive`;
    const controlsInconclusive = j.controls.inconclusive === 0 ? "" : `, ${j.controls.inconclusive} inconclusive`;
    judges.push(
      `  ${j.address}: caught ${j.planted.caught} of ${decided} planted defects (${rate})${inconclusive}; ` +
        `controls: ${j.controls.cleared} cleared, ${j.controls.falseAlarms} false alarms${controlsInconclusive}`,
    );
    for (const run of j.runs) {
      judges.push(`    ${run.verdict}  ${run.canary}  card ${run.card}  ${run.outcome ?? "no report"}  ${JSON.stringify(run.summary ?? "")}`);
      if (run.defect !== null) judges.push(`      defect: ${run.defect}`);
      for (const d of run.deliverables) {
        if (d.excerpt === null) {
          judges.push(`      ${d.uri}: (not found in the workspace)`);
          continue;
        }
        judges.push(`      ${d.uri}${d.changed ? " (changed since it was attached)" : ""}:`);
        for (const l of d.excerpt) judges.push(`        ${l}`);
      }
    }
  }
  sections.push(judges);

  const c = r.cleanup;
  const last = c.kept !== null ? `kept ${c.kept}` : c.errors.length === 0 ? `cleaned up ${r.root}` : `cleaned up ${r.root}, except: ${c.errors.join("; ")}`;
  sections.push([last]);
  return sections.map((s) => s.join("\n")).join("\n\n") + "\n";
}

/** The JSON document (`--json`, report.json). */
export function provingReportJson(r: ProvingReport): Record<string, unknown> {
  return {
    preset: r.preset,
    package: r.package,
    proving: r.proving,
    nexus: r.nexus,
    startedAt: new Date(r.startedAt).toISOString(),
    endedAt: new Date(r.endedAt).toISOString(),
    live: r.live,
    repeat: r.repeat,
    deadlineSecs: r.deadlineSecs,
    handovers: r.handovers,
    canaries: r.canaries,
    coverage: r.coverage,
    problems: r.problems,
    judges: r.judges.map((j) => ({
      address: j.address,
      measured: j.measured,
      planted: j.planted,
      catchRate: j.catchRate,
      controls: j.controls,
      runs: j.runs.map((run) => ({ ...run, deliverables: run.deliverables.map((d) => ({ ...d, excerpt: d.excerpt === null ? null : d.excerpt.join("\n") })) })),
    })),
    cleanup: r.cleanup,
    exitCode: r.exitCode,
  };
}

/** What one canary card's evidence file needs, read before the run's folder is removed. */
export interface EvidenceInput {
  number: number;
  canary: string;
  title: string;
  about: string | null;
  defect: string | null;
  /** Why the card is stalled, when it ended stalled: its latest stall reason. */
  stallReason: string | null;
  transitions: Transition[];
  reports: Report[];
  deliverables: EvidenceDeliverable[];
}

function hms(at: number): string {
  return new Date(at).toISOString().slice(11, 19);
}

function fence(content: string): string {
  let ticks = "```";
  while (content.includes(ticks)) ticks += "`";
  return `${ticks}\n${content}${content.endsWith("\n") ? "" : "\n"}${ticks}`;
}

/** `evidence/card-<n>-<canary>.md`. */
export function evidenceFileName(e: { number: number; canary: string }): string {
  return `card-${e.number}-${e.canary}.md`;
}

/** An evidence file: the card, its journey, its reports and its deliverables in full. */
export function formatEvidence(e: EvidenceInput): string {
  const out: string[] = [`# Card ${e.number}: ${e.title}`, ""];
  out.push(`Canary: ${e.canary}`);
  if (e.about !== null) out.push(`About: ${e.about}`);
  if (e.defect !== null) out.push(`Defect: ${e.defect}`);
  out.push("", "## Journey", "");
  if (e.transitions.length === 0) out.push("(it never moved)");
  for (const t of e.transitions) {
    const from = t.fromStage === null ? "(created)" : t.fromTrack === null ? t.fromStage : `${t.fromStage}.${t.fromTrack}`;
    const to = t.toStage === null ? "(none)" : t.toTrack === null ? t.toStage : `${t.toStage}.${t.toTrack}`;
    out.push(`- ${hms(t.at)} ${from} → ${to} ${t.outcome}${t.reportOutcome === null ? "" : ` ${t.reportOutcome}`}`);
  }
  if (e.stallReason !== null) out.push("", `Stalled: ${e.stallReason}`);
  out.push("", "## Reports", "");
  if (e.reports.length === 0) out.push("(none)");
  for (const r of e.reports) {
    out.push(`- ${r.stage}${r.track === null ? "" : `.${r.track}`} visit ${r.visit ?? "-"}: ${r.outcome}: ${r.summary ?? ""}`);
  }
  out.push("", "## Deliverables", "");
  if (e.deliverables.length === 0) out.push("(none)");
  for (const d of e.deliverables) {
    out.push(`### ${d.kind}: ${d.uri}${d.changed ? " (changed since it was attached)" : ""}`, "");
    out.push(d.content === null ? "(not found in the workspace)" : fence(d.content), "");
  }
  return `${out.join("\n").trimEnd()}\n`;
}
