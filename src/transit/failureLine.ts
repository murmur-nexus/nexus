// The line of a failed command's output that says what failed. `preset install`, the
// provision hand-over and the `--repo` clone all show this line, so they agree on it.

import { cleanText } from "./cleanText.js";

/** The longest line `failureLine` returns; a longer one is cut to this length, ending in `…`. */
export const FAILURE_LINE_MAX = 500;

const MUR_DIAGNOSTIC = /^(?:\[[^\]]*\]\s*)?(error\[[^\]]+\]:.*)$/i;
const ERROR_OR_FATAL = /^(?:error|fatal)\s*:/i;

function lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => cleanText(l).trim())
    .filter((l) => l !== "");
}

/**
 * The line of a failed command's output that says what failed, or null when no line does.
 *
 * Each stream is split into lines, each cleaned with `cleanText` and trimmed; empty lines
 * are dropped. Two tiers of line match:
 * 1. a mur diagnostic, `error[<code>]: …`, optionally after a `[<member>] ` prefix, which
 *    is dropped from the result;
 * 2. a line starting `error:` or `fatal:` (any case), returned whole.
 *
 * The search runs tier 1 in `stderr`, tier 1 in `stdout`, tier 2 in `stderr`, tier 2 in
 * `stdout`, and the first match wins, so a summary or progress line printed after the error
 * is never chosen. `warning:`, `hint:` and lines that only name a `W-…` code never match.
 * A result longer than `FAILURE_LINE_MAX` is cut to `FAILURE_LINE_MAX - 1` characters plus `…`.
 */
export function failureLine(stderr: string, stdout = ""): string | null {
  const err = lines(stderr);
  const out = lines(stdout);
  let found: string | null = null;
  for (const stream of [err, out]) {
    for (const l of stream) {
      const m = MUR_DIAGNOSTIC.exec(l);
      if (m !== null) {
        found = m[1];
        break;
      }
    }
    if (found !== null) break;
  }
  if (found === null) {
    for (const stream of [err, out]) {
      found = stream.find((l) => ERROR_OR_FATAL.test(l)) ?? null;
      if (found !== null) break;
    }
  }
  if (found === null) return null;
  return found.length > FAILURE_LINE_MAX ? `${found.slice(0, FAILURE_LINE_MAX - 1)}…` : found;
}
