import fs from "node:fs";
import path from "node:path";

import type { Card, CardField, DeliverableContent } from "../board/index.js";
import { cleanText } from "../cleanText.js";
import type { EffectConfig } from "../preset/index.js";
import type { ConfirmCheckEnd, ConfirmCheckRunner } from "./confirmCheck.js";
import { recordDeliverableContent } from "./deliverableContent.js";
import { firstStderrLine, sha8 } from "./script.js";
import { errorMessage } from "../../util.js";

// A card's expected effect (preset `effect:`, stage `measure_effect`): the
// card states what should change (`effect_claim`), the value or range expected
// (`effect_expected`) and which of the preset's measures checks it
// (`effect_measure`). After a successful run of the measuring stage the tick
// runs that measure on the host, once, and the board records what it said: an
// `effect` deliverable, an `effect-*` event and the report's `extra.effect`.
// The result never changes the card's route; a missed or unmeasurable effect
// raises needs_human instead. Everything here but `measureEffect` and
// `writeEffectRecord` is pure.

/** The most characters of a measured value: the measure's first non-blank stdout line. */
export const EFFECT_MEASURED_MAX = 500;

/** What a measure said: exit 0 met, exit 1 missed, anything else (or nothing run) not measurable. */
export type EffectResult = "met" | "missed" | "not-measurable";

/** The event each result writes on the card. */
export const EFFECT_EVENT_KINDS = {
  met: "effect-met",
  missed: "effect-missed",
  "not-measurable": "effect-not-measurable",
} as const satisfies Readonly<Record<EffectResult, string>>;

/** Whether `kind` is an effect event that raises needs_human: `effect-missed` or `effect-not-measurable`. Pure. */
export function isEffectRaiseKind(kind: string): boolean {
  return kind === EFFECT_EVENT_KINDS.missed || kind === EFFECT_EVENT_KINDS["not-measurable"];
}

/** The words a result reads as: `met`, `missed`, `not measurable`. */
export function effectResultWords(result: EffectResult): string {
  return result === "not-measurable" ? "not measurable" : result;
}

/**
 * A card's effect, from its fields. `none`: all three `effect_*` fields absent
 * or blank. `stated`: all three set. `incomplete`: some but not all, with the
 * missing names in the order claim, expected, measure. Values are kept as
 * stored; a blank one reads as absent.
 */
export type CardEffect =
  | { state: "none" }
  | { state: "stated"; claim: string; expected: string; measure: string }
  | { state: "incomplete"; claim: string | null; expected: string | null; measure: string | null; missing: string[] };

/** {@link CardEffect} of `fields`. Pure. */
export function cardEffect(fields: readonly Pick<CardField, "name" | "value">[]): CardEffect {
  const value = (name: string): string | null => {
    const v = fields.find((f) => f.name === name)?.value ?? null;
    return v === null || v.trim() === "" ? null : v;
  };
  const claim = value("effect_claim");
  const expected = value("effect_expected");
  const measure = value("effect_measure");
  if (claim === null && expected === null && measure === null) return { state: "none" };
  if (claim !== null && expected !== null && measure !== null) return { state: "stated", claim, expected, measure };
  const missing: string[] = [];
  if (claim === null) missing.push("effect_claim");
  if (expected === null) missing.push("effect_expected");
  if (measure === null) missing.push("effect_measure");
  return { state: "incomplete", claim, expected, measure, missing };
}

/** What one measure's end says. `measured` is recorded for every result; `why` is set only when not measurable. */
export interface MeasureJudgement {
  result: EffectResult;
  measured: string | null;
  why: string | null;
}

function cut(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

/**
 * The rule a confirm check's exit status follows, for a measure: a timeout is
 * not measurable (`timed out after Ns`), exit 0 met, exit 1 missed, any other
 * exit not measurable (`exit N` or `exit N: <first stderr line>`), a signal
 * not measurable (`by SIGNAME`). `measured` is the first non-blank stdout line,
 * trimmed and cut to EFFECT_MEASURED_MAX, or null. Pure.
 */
export function judgeMeasure(end: ConfirmCheckEnd, timeoutSecs: number): MeasureJudgement {
  const line = firstStderrLine(end.stdout);
  const measured = line === null ? null : cut(line, EFFECT_MEASURED_MAX);
  const notMeasurable = (why: string): MeasureJudgement => ({ result: "not-measurable", measured, why });
  if (end.timedOut) return notMeasurable(`timed out after ${timeoutSecs}s`);
  if (end.exitCode === 0) return { result: "met", measured, why: null };
  if (end.exitCode === 1) return { result: "missed", measured, why: null };
  if (end.exitCode !== null) {
    const err = firstStderrLine(end.stderr);
    return notMeasurable(err === null ? `exit ${end.exitCode}` : `exit ${end.exitCode}: ${err}`);
  }
  if (end.signal !== null) return notMeasurable(`by ${end.signal}`);
  return notMeasurable("ended with neither an exit status nor a signal");
}

/** Everything the board records of one measured effect. */
export interface EffectRecord {
  number: number;
  title: string;
  claim: string | null;
  expected: string | null;
  measure: string | null;
  /** The measure's shell line; null when nothing ran. */
  command: string | null;
  measured: string | null;
  result: EffectResult;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  /** The preset's `effect.timeout_secs` the measure ran under. */
  timeoutSecs: number;
  /** Why it was not measurable; null for met and missed. */
  why: string | null;
  /** The measuring run's address, visit and fence. */
  address: string;
  visit: number;
  fence: number;
  /** Epoch ms, by the engine clock. */
  at: number;
}

/** The folder of a card's effect records: `<project>/.nexus/transit/scripts/<cardId>`, nexus's own, 0700. */
export function effectRecordDir(projectDir: string, cardId: string): string {
  return path.join(projectDir, ".nexus", "transit", "scripts", cardId);
}

/** The ending of every effect record file's name. */
export const EFFECT_RECORD_SUFFIX = ".effect.md";

/** `<project>/.nexus/transit/scripts/<cardId>/<first 8 hex of sha256(address)>-<fence>.effect.md`, beside a script run's output. */
export function effectRecordPath(projectDir: string, cardId: string, address: string, fence: number): string {
  return path.join(effectRecordDir(projectDir, cardId), `${sha8(address)}-${fence}${EFFECT_RECORD_SUFFIX}`);
}

function oneLine(text: string): string {
  return cleanText(text.replace(/\r?\n/g, " ")).trim();
}

function exitWords(r: Pick<EffectRecord, "command" | "exitCode" | "signal" | "timedOut" | "timeoutSecs">): string {
  if (r.command === null) return "not run";
  if (r.timedOut) return `timed out after ${r.timeoutSecs}s`;
  if (r.exitCode !== null) return String(r.exitCode);
  if (r.signal !== null) return `signal ${r.signal}`;
  return "none";
}

function utcSecond(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

/** The record file's Markdown: a heading and one `- Label: value` line per fact, every value on one line. Pure. */
export function formatEffectRecord(r: EffectRecord): string {
  const v = (value: string | null, absent: string) => (value === null ? absent : oneLine(value));
  const lines = [
    `# Effect of card ${r.number}: ${oneLine(r.title)}`,
    "",
    `- Claim: ${v(r.claim, "not stated")}`,
    `- Expected: ${v(r.expected, "not stated")}`,
    `- Measure: ${v(r.measure, "not stated")}`,
    `- Command: ${v(r.command, "not run")}`,
    `- Measured: ${v(r.measured, "nothing printed")}`,
    `- Result: ${effectResultWords(r.result)}`,
    `- Exit: ${exitWords(r)}`,
  ];
  if (r.result === "not-measurable") lines.push(`- Why: ${v(r.why, "unknown")}`);
  lines.push(`- Stage: ${oneLine(r.address)}, visit ${r.visit}, fence ${r.fence}`, `- Measured at: ${utcSecond(r.at)} UTC`);
  return `${lines.join("\n")}\n`;
}

/**
 * The reason of an `effect-missed` or `effect-not-measurable` raise, one line;
 * null for `met`, which raises nothing. Pure.
 */
export function effectRaiseReason(r: Pick<EffectRecord, "number" | "address" | "result" | "expected" | "measured" | "measure" | "why">): string | null {
  const tail = "; the card went on as its stage decided, and a person decides what follows";
  const at = oneLine(r.address);
  if (r.result === "met") return null;
  if (r.result === "missed") {
    return (
      `card ${r.number}'s effect was missed at ${at}: expected ${oneLine(r.expected ?? "nothing")}, ` +
      `measured ${r.measured === null ? "nothing" : oneLine(r.measured)} (measure ${oneLine(r.measure ?? "none")}, exit 1)${tail}`
    );
  }
  return `card ${r.number}'s effect could not be measured at ${at}: ${oneLine(r.why ?? "unknown")} (measure ${r.measure === null ? "none" : oneLine(r.measure)})${tail}`;
}

/** What `measureEffect` decided, kept on the flight so a retried reap writes the same record. */
export interface EffectOutcome {
  record: EffectRecord;
  /** The record file, absolute. */
  file: string;
  /** The record file's content row; its note says why when the file could not be written. */
  content: DeliverableContent;
}

/** A report's `extra.effect`. */
export interface EffectExtra {
  result: EffectResult;
  claim: string | null;
  expected: string | null;
  measure: string | null;
  command: string | null;
  measured: string | null;
  why: string | null;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  file: string;
}

/** {@link EffectExtra} of an outcome. Pure. */
export function effectExtra(o: EffectOutcome): EffectExtra {
  const r = o.record;
  return {
    result: r.result,
    claim: r.claim,
    expected: r.expected,
    measure: r.measure,
    command: r.command,
    measured: r.measured,
    why: r.why,
    exitCode: r.exitCode,
    signal: r.signal,
    timedOut: r.timedOut,
    file: o.file,
  };
}

/** Writes `text` to `file`, 0600 in a 0700 directory. Returns the error's message, or null when it was written. */
export function writeEffectRecord(file: string, text: string): string | null {
  try {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    fs.writeFileSync(file, text, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    return null;
  } catch (err) {
    return errorMessage(err);
  }
}

function message(err: unknown): string {
  return errorMessage(err);
}

export interface MeasureEffectInput {
  effect: EffectConfig;
  /** The card's effect; never `none` (nothing is measured or recorded then). */
  stated: Exclude<CardEffect, { state: "none" }>;
  card: Pick<Card, "cardId" | "number" | "title">;
  address: string;
  visit: number;
  fence: number;
  projectDir: string;
  /** Where the measure runs: the run's workspace, else the project directory. */
  cwd: string;
  env: NodeJS.ProcessEnv;
  runner: ConfirmCheckRunner;
  /** Epoch ms for the record's `Measured at`. */
  now: () => number;
}

/**
 * Measures a card's stated effect once and writes its record file: an
 * incomplete effect, or a measure the preset does not allow, is not measurable
 * and runs nothing; otherwise the measure runs through `runner` (a rejection
 * reads as exit 127). A record file that cannot be written is noted on the
 * content row; the outcome still carries every value. Never rejects.
 */
export async function measureEffect(input: MeasureEffectInput): Promise<EffectOutcome> {
  const { effect, stated } = input;
  const base = {
    number: input.card.number,
    title: input.card.title,
    claim: stated.claim,
    expected: stated.expected,
    measure: stated.measure,
    timeoutSecs: effect.timeoutSecs,
    address: input.address,
    visit: input.visit,
    fence: input.fence,
  };
  const notRun = (why: string): Omit<EffectRecord, keyof typeof base | "at"> => ({
    command: null,
    measured: null,
    result: "not-measurable",
    exitCode: null,
    signal: null,
    timedOut: false,
    why,
  });
  let judged: Omit<EffectRecord, keyof typeof base | "at">;
  if (stated.state === "incomplete") {
    judged = notRun(`the card's effect has no ${stated.missing.join(", ")}`);
  } else {
    const measure = effect.measures.find((m) => m.name === stated.measure);
    if (measure === undefined) {
      judged = notRun(`the preset allows no measure named "${stated.measure}"`);
    } else {
      const end = await input
        .runner({ command: measure.command, cwd: input.cwd, env: input.env, timeoutSecs: effect.timeoutSecs })
        .catch((err): ConfirmCheckEnd => ({ exitCode: 127, signal: null, timedOut: false, stdout: "", stderr: message(err) }));
      const verdict = judgeMeasure(end, effect.timeoutSecs);
      judged = {
        command: measure.command,
        measured: verdict.measured,
        result: verdict.result,
        exitCode: end.exitCode,
        signal: end.signal,
        timedOut: end.timedOut,
        why: verdict.why,
      };
    }
  }
  const record: EffectRecord = { ...base, ...judged, at: input.now() };
  const file = effectRecordPath(input.projectDir, input.card.cardId, input.address, input.fence);
  const failed = writeEffectRecord(file, formatEffectRecord(record));
  const content: DeliverableContent =
    failed === null
      ? await recordDeliverableContent({ uri: file, workspace: null, fileCommit: null })
      : { sha256: null, size: null, contentNote: `the effect record could not be written: ${failed}`, gitBlob: null, gitCommit: null, commitNote: null };
  return { record, file, content };
}
