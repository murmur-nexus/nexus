import type { ReportOutcome } from "../board/index.js";
import type { ChosenAddress, Exit } from "../preset/index.js";
import { readDeliverableFile } from "./deliverableContent.js";
import { resolveDeliverableUri } from "./postConditions.js";

// A `to_chosen` exit's choice (preset spec "A stage that chooses the track"):
// the run's one deliverable of kind `by` holds exactly one `Track: <address>`
// line outside fenced code, naming one of `allowed` exactly as the preset
// writes it. Anything else refuses the move; nothing falls back to an address.

export type TrackLine =
  | { kind: "one"; value: string }
  | { kind: "none" }
  | { kind: "several"; count: number }
  | { kind: "empty" };

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const TRACK_LINE = /^ {0,3}track:(.*)$/i;

/**
 * The `Track:` lines of `text`: lines of up to three spaces' indent whose key
 * reads `track:` in any case, outside fenced code. A fence opened by three or
 * more backticks or tildes closes on a later line of at least as many of the
 * same character with only whitespace after; an unclosed fence runs to the end.
 * One candidate's value is trimmed, and one pair of backticks around it is
 * stripped.
 */
export function parseTrackLine(text: string): TrackLine {
  const values: string[] = [];
  let fence: { char: string; length: number } | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (fence !== null) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (close !== null && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
      continue;
    }
    const opens = FENCE_OPEN.exec(line);
    if (opens !== null) {
      fence = { char: opens[1][0], length: opens[1].length };
      continue;
    }
    const match = TRACK_LINE.exec(line);
    if (match !== null) values.push(match[1]);
  }
  if (values.length === 0) return { kind: "none" };
  if (values.length > 1) return { kind: "several", count: values.length };
  let value = values[0].trim();
  if (value.length > 2 && value.startsWith("`") && value.endsWith("`")) value = value.slice(1, -1).trim();
  return value === "" ? { kind: "empty" } : { kind: "one", value };
}

/** The deliverable whose `Track:` line chose: its place in the run's attachments, and what they named it. */
export interface ChoosingDeliverable {
  index: number;
  name: string;
  kind: string;
  uri: string;
}

export type TrackChoice = { ok: true; chosen: ChosenAddress; deliverable: ChoosingDeliverable } | { ok: false; reason: string };

export interface TrackChoiceInput {
  exit: Extract<Exit, { kind: "chosen" }>;
  outcome: ReportOutcome;
  /** Whose exit it is: the run's stage, or `Stage.track` when its branch track writes the entry. */
  owner: string;
  /** The run's attachments, in order. */
  deliverables: readonly { name: string; kind: string; uri: string }[];
  workspace: string | null;
  /** The run's result summary, quoted at the end of a refusal. */
  summary: string;
}

const quote = (text: string): string => JSON.stringify(text);

/** Reads a run's choice for a `to_chosen` exit. Never rejects: anything wrong is a refusal whose reason starts `to_chosen:`. */
export async function readTrackChoice(input: TrackChoiceInput): Promise<TrackChoice> {
  const { exit, outcome, owner, summary } = input;
  const allowed = exit.allowed.map((a) => a.written).join(", ");
  const refuse = (middle: string): TrackChoice => ({
    ok: false,
    reason: `to_chosen: the ${outcome} exit of ${quote(owner)} reads its address from ${middle}; allowed: ${allowed}. The run's result: ${summary}`,
  });
  const matching = input.deliverables.flatMap((d, index) => (d.kind === exit.by ? [{ ...d, index }] : []));
  if (matching.length === 0) return refuse(`a ${exit.by} deliverable, and this run attached none`);
  if (matching.length > 1) {
    return refuse(
      `a ${exit.by} deliverable, and this run attached ${matching.length} (${matching.map((d) => quote(d.name)).join(", ")}); it reads exactly one`,
    );
  }
  const d = matching[0];
  const which = `${exit.by} deliverable ${quote(d.name)} (${d.uri}), `;
  const file = resolveDeliverableUri(d.uri, input.workspace);
  if ("problem" in file) return refuse(`${which}which could not be read: ${file.problem}`);
  const read = await readDeliverableFile(file.path);
  if (!("bytes" in read)) return refuse(`${which}which could not be read: ${read.problem}`);
  const line = parseTrackLine(read.bytes.toString("utf8"));
  switch (line.kind) {
    case "none":
      return refuse(`${which}which has no "Track:" line`);
    case "several":
      return refuse(`${which}which has ${line.count} "Track:" lines; it must have exactly one`);
    case "empty":
      return refuse(`${which}whose "Track:" line names no address`);
    case "one": {
      const chosen = exit.allowed.find((a) => a.written === line.value);
      if (chosen === undefined) return refuse(`${which}which chose ${quote(line.value)}, not an allowed address`);
      return { ok: true, chosen, deliverable: { index: d.index, name: d.name, kind: d.kind, uri: d.uri } };
    }
  }
}
