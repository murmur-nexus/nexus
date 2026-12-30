// The rule for a script executor's `purpose`: one line that says what the script does. `preset
// pack` and `preset verify` hold a preset to it; loading, installing and running one never do,
// so a board installed without purposes keeps working. A merge_queue executor may carry one too:
// it is not required, but one that is written must follow the same rule.

import { parsePresetText } from "../preset/parse.js";
import { executorsOf } from "./summary.js";

/** The longest `purpose`, in characters (code points). */
export const PURPOSE_MAX = 120;

/** What is wrong with `purpose`, else null. */
function purposeProblem(purpose: unknown): string | null {
  if (purpose === undefined || purpose === null) return "is missing";
  if (typeof purpose !== "string") return "is not text";
  if (purpose.trim() === "") return "is blank";
  if (/[\n\r\u0085\u2028\u2029]/.test(purpose)) return "holds a line break";
  const length = [...purpose].length;
  return length > PURPOSE_MAX ? `is ${length} characters long` : null;
}

/**
 * One problem for each script stage or track of the preset `presetText`, in preset order, that
 * has no valid `purpose`, naming `file`, the stage and the track. None for a text that does not
 * read as a preset: other checks report that.
 */
export function purposeProblems(presetText: string, file: string): string[] {
  const doc = parsePresetText(presetText).value;
  if (doc === undefined) return [];
  return executorsOf(doc).flatMap(({ stage, track, executor, field }) => {
    const queue = executor.type === "merge_queue";
    if (executor.type !== "script" && !(queue && executor.purpose !== undefined && executor.purpose !== null)) return [];
    const problem = purposeProblem(executor.purpose);
    if (problem === null) return [];
    const inTrack = field.includes(".tracks[");
    const where = stage === null || (inTrack && track === null) ? field.replace(/\.executor$/, "") : `stage ${JSON.stringify(stage)}${inTrack ? `, track ${JSON.stringify(track)}` : ""}`;
    return [`${file}: ${where}: executor.purpose ${problem}; write one line, at most ${PURPOSE_MAX} characters, that says what the ${queue ? "queue" : "script"} does`];
  });
}
