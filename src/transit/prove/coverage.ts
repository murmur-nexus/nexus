import type { AdmissionPoint, AdmissionRule } from "../admission/index.js";
import type { BoardEvent, Report, ReportOutcome, Transition } from "../board/index.js";
import { parseAddress, REPORT_OUTCOMES, type Exit, type Preset, type Stage, type Track } from "../preset/index.js";
import { cappedExits, effectiveExit } from "../run/rounds.js";
import { exitFor } from "../run/route.js";
import type { CanaryKind } from "./canary.js";

// What a proving run exercised of its preset, computed from the board's own records
// of every canary card that ran (pure). The universe of each section comes from the
// preset: every stage and track, every outcome of every runnable address, every exit
// back, in place and forward, every cap and every gate. A row is `exercised` when a
// record shows it happened; a gate only when it held a card.

/** One admission hold a tick reported (`waiting` entry): the only record of one. */
export interface WaitObservation {
  rule: AdmissionRule;
  point: AdmissionPoint;
  /** At dispatch, the key; at enter, the card's stage. */
  address: string;
  /** The address the card would enter at `enter`; null at dispatch. */
  to: string | null;
}

/** Everything the board holds of one canary card, read after the run. */
export interface CardRecord {
  canary: string;
  kind: CanaryKind;
  copy: number;
  cardId: string;
  number: number;
  /** Where the card was created: creation records no transition. */
  createdStage: string;
  transitions: Transition[];
  reports: Report[];
  events: BoardEvent[];
  waits: WaitObservation[];
  /** The last workspace a run of the card was launched in; null when none. */
  workspace: string | null;
}

interface StageRow {
  address: string;
  /** Distinct cards. */
  entered: number;
  /** Reports; null for a row where nothing runs (a stage of tracks counts on its track rows). */
  ran: number | null;
  exercised: boolean;
}

interface OutcomeRow {
  address: string;
  outcome: ReportOutcome;
  /** Reports with this outcome. */
  count: number;
  leadsTo: string;
  exercised: boolean;
}

export interface ExitRow {
  /** The stage's name, or `Stage.track` for a track's own entry. */
  owner: string;
  outcome: ReportOutcome;
  to: string;
  /** `to`, `return_to` or `to_chosen`. */
  written: string;
  direction: "back" | "self" | "forward";
  /** Routed transitions that took it. */
  taken: number;
  exercised: boolean;
}

interface CapRow {
  kind: "max_visits" | "max_rounds";
  owner: string;
  /** The exit's outcome for max_rounds; null for max_visits. */
  outcome: ReportOutcome | null;
  limit: number;
  /** Cap stalls. */
  reached: number;
  exercised: boolean;
}

interface GateRow {
  stage: string;
  gate: string;
  held: number;
  passed: number;
  exercised: boolean;
}

export interface Total {
  exercised: number;
  of: number;
}

export interface Coverage {
  stages: StageRow[];
  outcomes: OutcomeRow[];
  loops: ExitRow[];
  exits: ExitRow[];
  caps: CapRow[];
  gates: GateRow[];
  totals: Record<"stages" | "outcomes" | "loops" | "exits" | "caps" | "gates", Total>;
}

function total(rows: readonly { exercised: boolean }[]): Total {
  return { exercised: rows.filter((r) => r.exercised).length, of: rows.length };
}

/** Every runnable address in preset order: a single stage, or each track of a stage of tracks. */
export function runnableAddresses(preset: Preset): { stage: Stage; track: Track | null; address: string; script: boolean }[] {
  const out: { stage: Stage; track: Track | null; address: string; script: boolean }[] = [];
  for (const stage of preset.stages) {
    const { work } = stage;
    if (work.kind === "single") out.push({ stage, track: null, address: stage.name, script: work.executor.type === "script" });
    else if (work.kind === "tracks") {
      for (const track of work.tracks) out.push({ stage, track, address: track.address, script: track.executor.type === "script" });
    }
  }
  return out;
}

/** Where `outcome` at (stage, track) leads, as the report prints it. */
function leadsTo(preset: Preset, stage: Stage, track: Track | null, outcome: ReportOutcome): string {
  // A fan_out track's result goes to the join, which the stage after it declares.
  if (track !== null && stage.work.kind === "tracks" && stage.work.mode === "fan_out") return `join (${preset.stages[stage.index + 1]?.join ?? "all"})`;
  const exit = exitFor({ stage, track }, outcome);
  if (exit !== undefined) return exitText(exit);
  if (outcome !== "success") return "stall";
  switch (stage.advanceOn) {
    case "executor_success": {
      const next = preset.stages[stage.index + 1];
      return next === undefined ? "complete" : `advance to ${next.name}`;
    }
    case "manual":
      return "hold for a person";
    case "external_confirmation":
      return `await ${stage.confirmedBy ?? ""}`;
  }
}

function exitText(exit: Exit): string {
  switch (exit.kind) {
    case "stall":
      return "stall";
    case "chosen":
      return `→ chosen by ${exit.by}: ${exit.allowed.map((a) => a.written).join(", ")}`;
    case "route":
      return `→ ${exit.to.address} (${exit.written}, ${exit.direction})${exit.maxRounds === null ? "" : ` max_rounds ${exit.maxRounds}`}`;
  }
}

/** Every exit row of the preset, loops and forward exits together, in stage order, a stage's entries before its tracks'. */
function exitRows(preset: Preset): (Omit<ExitRow, "taken" | "exercised"> & { stage: string; track: string | null; chosen: boolean })[] {
  const rows: (Omit<ExitRow, "taken" | "exercised"> & { stage: string; track: string | null; chosen: boolean })[] = [];
  const add = (owner: string, stage: string, track: string | null, outcome: ReportOutcome, exit: Exit) => {
    if (exit.kind === "route") {
      rows.push({ owner: exit.owner, stage, track, outcome, to: exit.to.address, written: exit.written, direction: exit.direction, chosen: false });
    } else if (exit.kind === "chosen") {
      for (const a of exit.allowed) rows.push({ owner, stage, track, outcome, to: a.to.address, written: "to_chosen", direction: a.direction, chosen: true });
    }
  };
  for (const stage of preset.stages) {
    for (const outcome of REPORT_OUTCOMES) {
      const exit = stage.onOutcome[outcome];
      if (exit !== undefined) add(stage.name, stage.name, null, outcome, exit);
    }
    if (stage.work.kind !== "tracks") continue;
    for (const track of stage.work.tracks) {
      for (const outcome of REPORT_OUTCOMES) {
        const exit = track.onOutcome[outcome];
        if (exit === undefined || exit === stage.onOutcome[outcome]) continue;
        add(track.address, stage.name, track.name, outcome, exit);
      }
    }
  }
  return rows;
}

function payloadOf(event: BoardEvent): Record<string, unknown> {
  return typeof event.payload === "object" && event.payload !== null ? (event.payload as Record<string, unknown>) : {};
}

/** The stage a wait holds a card out of: the key's stage at dispatch, the destination's at enter. */
function waitStage(wait: WaitObservation): string {
  return parseAddress(wait.point === "dispatch" || wait.to === null ? wait.address : wait.to).stage;
}

/** Whether the card entered `stage` (on `track`, when given): created there, or moved there. */
function entered(card: CardRecord, stage: string, track: string | null): boolean {
  if (track === null && card.createdStage === stage) return true;
  if (card.transitions.some((t) => t.toStage === stage && (track === null || t.toTrack === track))) return true;
  // A fan_out track is never moved onto: a run there is the record that the card was in it.
  return track !== null && card.reports.some((r) => r.stage === stage && r.track === track);
}

function postConditionFailures(report: Report): string[] | null {
  const extra = report.extra;
  if (typeof extra !== "object" || extra === null) return null;
  const pc = (extra as { postConditions?: unknown }).postConditions;
  if (typeof pc !== "object" || pc === null) return null;
  const failures = (pc as { failures?: unknown }).failures;
  return Array.isArray(failures) ? failures.map(String) : [];
}

/** What `records` (every canary card that ran) exercised of `preset`. Pure. */
export function computeCoverage(preset: Preset, records: readonly CardRecord[]): Coverage {
  const countCards = (pred: (c: CardRecord) => boolean) => records.filter(pred).length;
  const allReports = records.flatMap((c) => c.reports);
  const allTransitions = records.flatMap((c) => c.transitions);
  const allEvents = records.flatMap((c) => c.events);

  // ── stages ──
  const stages: StageRow[] = [];
  for (const stage of preset.stages) {
    const n = countCards((c) => entered(c, stage.name, null));
    const ran = stage.work.kind === "single" ? allReports.filter((r) => r.stage === stage.name).length : null;
    stages.push({ address: stage.name, entered: n, ran, exercised: n > 0 });
    if (stage.work.kind !== "tracks") continue;
    for (const track of stage.work.tracks) {
      const t = countCards((c) => entered(c, stage.name, track.name));
      const ranT = allReports.filter((r) => r.stage === stage.name && r.track === track.name).length;
      stages.push({ address: track.address, entered: t, ran: ranT, exercised: t > 0 });
    }
  }

  // ── outcomes ──
  const outcomes: OutcomeRow[] = [];
  for (const at of runnableAddresses(preset)) {
    const universe: readonly ReportOutcome[] = at.script ? ["success", "failed"] : REPORT_OUTCOMES;
    for (const outcome of universe) {
      const count = allReports.filter((r) => r.stage === at.stage.name && (r.track ?? null) === (at.track?.name ?? null) && r.outcome === outcome).length;
      outcomes.push({ address: at.address, outcome, count, leadsTo: leadsTo(preset, at.stage, at.track, outcome), exercised: count > 0 });
    }
  }

  // ── loops and forward exits ──
  const loops: ExitRow[] = [];
  const exits: ExitRow[] = [];
  for (const row of exitRows(preset)) {
    const { to } = row;
    const target = parseAddress(to);
    const taken = allTransitions.filter((t) => {
      if (t.outcome !== "routed" || t.fromStage !== row.stage || t.reportOutcome !== row.outcome) return false;
      if (row.chosen) {
        if (t.chosenBy === null) return false;
        if (row.track !== null && t.fromTrack !== row.track) return false;
        return t.toStage === target.stage && (t.toTrack ?? null) === target.track;
      }
      if (t.chosenBy !== null) return false;
      const exit = effectiveExit(preset, t.fromStage, t.fromTrack, row.outcome);
      return exit !== undefined && exit.kind === "route" && exit.owner === row.owner;
    }).length;
    const out: ExitRow = { owner: row.owner, outcome: row.outcome, to, written: row.written, direction: row.direction, taken, exercised: taken > 0 };
    (row.direction === "forward" ? exits : loops).push(out);
  }

  // ── caps ──
  const stalls = allEvents.filter((e) => e.kind === "card-stalled").map((e) => payloadOf(e).cap).filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null);
  const caps: CapRow[] = [];
  for (const stage of preset.stages) {
    if (stage.maxVisits === null) continue;
    const reached = stalls.filter((c) => c.stage === stage.name).length;
    caps.push({ kind: "max_visits", owner: stage.name, outcome: null, limit: stage.maxVisits, reached, exercised: reached > 0 });
  }
  for (const cap of cappedExits(preset)) {
    const reached = stalls.filter((c) => c.exit === cap.owner && c.outcome === cap.outcome).length;
    caps.push({ kind: "max_rounds", owner: cap.owner, outcome: cap.outcome, limit: cap.maxRounds, reached, exercised: reached > 0 });
  }

  // ── gates ──
  const gates: GateRow[] = [];
  const gate = (stage: string, name: string, held: number, passed: number) => gates.push({ stage, gate: name, held, passed, exercised: held > 0 });
  const heldBy = (rule: AdmissionRule, stage: string) => countCards((c) => c.waits.some((w) => w.rule === rule && waitStage(w) === stage));
  const last = preset.stages.length - 1;
  for (const stage of preset.stages) {
    const enteredHere = countCards((c) => entered(c, stage.name, null));
    if (stage.requires.length > 0) gate(stage.name, `requires ${stage.requires.join(", ")}`, heldBy("requires", stage.name), enteredHere);
    if (stage.requiresFields.length > 0) gate(stage.name, `requires_fields ${stage.requiresFields.join(", ")}`, heldBy("requires-fields", stage.name), enteredHere);
    if (stage.postConditions.length > 0) {
      const checked = allReports.filter((r) => r.stage === stage.name).map(postConditionFailures).filter((f): f is string[] => f !== null);
      gate(stage.name, "post_conditions", checked.filter((f) => f.length > 0).length, checked.filter((f) => f.length === 0).length);
    }
    if (stage.advanceOn === "manual" && stage.index < last) {
      const held = countCards(
        (c) =>
          c.events.some((e) => e.kind === "card-held" && payloadOf(e).stage === stage.name) ||
          (stage.work.kind === "none" && entered(c, stage.name, null)),
      );
      const passed = countCards((c) => c.transitions.some((t) => t.fromStage === stage.name && t.outcome === "manual"));
      gate(stage.name, "manual", held, passed);
    }
    if (stage.advanceOn === "external_confirmation") {
      const held = countCards((c) =>
        c.events.some((e) => e.kind === "card-awaiting" && typeof payloadOf(e).track === "string" && parseAddress(payloadOf(e).track as string).stage === stage.name),
      );
      const passed = countCards((c) =>
        c.events.some((e) => (e.kind === "card-advanced" || e.kind === "card-waiting") && payloadOf(e).from === stage.name && payloadOf(e).confirmedBy !== undefined),
      );
      gate(stage.name, `external_confirmation ${stage.confirmedBy ?? ""}`.trimEnd(), held, passed);
    }
    if (stage.depsMustReachTerminal) gate(stage.name, "dependencies", heldBy("dependencies", stage.name), enteredHere);
    if (stage.epicSlots !== null) gate(stage.name, `epic_slots ${stage.epicSlots}`, heldBy("epic-slots", stage.name), enteredHere);
    if (stage.stageSlots !== null) gate(stage.name, `stage_slots ${stage.stageSlots}`, heldBy("stage-slots", stage.name), enteredHere);
  }

  return {
    stages,
    outcomes,
    loops,
    exits,
    caps,
    gates,
    totals: { stages: total(stages), outcomes: total(outcomes), loops: total(loops), exits: total(exits), caps: total(caps), gates: total(gates) },
  };
}

/** The address a record's card is at now: its stage, with the track its latest move there named. */
export function addressNow(stage: string, transitions: readonly Transition[]): { stage: string; track: string | null } {
  const lastIn = [...transitions].reverse().find((t) => t.toStage !== null);
  return { stage, track: lastIn !== undefined && lastIn.toStage === stage ? lastIn.toTrack : null };
}

