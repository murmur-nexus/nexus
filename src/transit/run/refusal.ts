import { open } from "node:fs/promises";

import { cleanText } from "../cleanText.js";
import { SCRIPT_REFUSAL_EXIT } from "../preset/index.js";
import type { RunEnd } from "./launcher.js";
import { errorMessage } from "../../util.js";

// A script stage's refusal (preset spec "Tracks and exits"): its `apply` exits
// with SCRIPT_REFUSAL_EXIT on a stage whose `on_outcome.rejected` is a
// `return_to`. The card goes back, and the tail of the script's output file
// becomes a stage note for the stage it goes back to.

/** At most this many lines of the script's output make the note. */
export const REFUSAL_NOTE_MAX_LINES = 20;
/** At most this many characters (lines joined by `\n`) make the note. */
export const REFUSAL_NOTE_MAX_CHARS = 2000;
/** How much of the output file's end is read for the note. */
export const REFUSAL_NOTE_READ_BYTES = 65_536;

/** Whether a script run ended with the refusal exit on its own (not stopped by transit). */
export function isScriptRefusal(end: RunEnd): boolean {
  return end.exitCode === SCRIPT_REFUSAL_EXIT && end.stoppedByTransit === null;
}

function emptyNote(stage: string): string {
  return `the apply script of "${stage}" refused the card (exit ${SCRIPT_REFUSAL_EXIT}) and wrote no output`;
}

/**
 * The note a refusal leaves: the last lines of `text` (at most
 * REFUSAL_NOTE_MAX_LINES lines and REFUSAL_NOTE_MAX_CHARS characters), each
 * cleaned of controls. When anything non-blank was left out, or `leftOut` says
 * the text is itself only the end of the output, the first line says so and
 * names the file. Pure.
 */
export function refusalNote(text: string, opts: { stage: string; outputFile: string; leftOut?: boolean }): string {
  const all = text.split(/\r\n|\r|\n/).map((line) => cleanText(line).trimEnd());
  let end = all.length;
  while (end > 0 && all[end - 1] === "") end--;
  const lines = all.slice(0, end);
  const start = Math.max(0, lines.length - REFUSAL_NOTE_MAX_LINES);
  let cut = lines.slice(0, start).some((line) => line !== "");
  let kept = lines.slice(start);
  while (kept.length > 0 && kept[0] === "") kept.shift();
  if (kept.length === 0) return emptyNote(opts.stage);
  while (kept.length > 1 && kept.join("\n").length > REFUSAL_NOTE_MAX_CHARS) {
    const dropped = kept.shift()!;
    if (dropped !== "") cut = true;
    while (kept.length > 0 && kept[0] === "") kept.shift();
  }
  if (kept.length === 1 && kept[0].length > REFUSAL_NOTE_MAX_CHARS) {
    kept = [kept[0].slice(kept[0].length - REFUSAL_NOTE_MAX_CHARS)];
    cut = true;
  }
  const body = kept.join("\n");
  if (cut || opts.leftOut === true) return `(earlier output left out; all of it is in ${opts.outputFile})\n${body}`;
  return body;
}

/**
 * The refusal note from the end of `outputFile`: at most its last
 * REFUSAL_NOTE_READ_BYTES, the window's first (partial) line dropped when the
 * file is longer. Never rejects: an unreadable file gives a note that says so.
 */
export async function readRefusalNote(outputFile: string, stage: string): Promise<string> {
  try {
    const handle = await open(outputFile, "r");
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, REFUSAL_NOTE_READ_BYTES);
      const buffer = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const { bytesRead } = await handle.read(buffer, read, length - read, size - length + read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      let text = buffer.subarray(0, read).toString("utf8");
      const leftOut = size > length;
      if (leftOut) {
        const nl = text.search(/\r\n|\r|\n/);
        text = nl === -1 ? "" : text.slice(nl).replace(/^(\r\n|\r|\n)/, "");
      }
      return refusalNote(text, { stage, outputFile, leftOut });
    } finally {
      await handle.close();
    }
  } catch (err) {
    const message = errorMessage(err);
    return `the apply script of "${stage}" refused the card (exit ${SCRIPT_REFUSAL_EXIT}); its output could not be read (${cleanText(message)}); it was to be in ${outputFile}`;
  }
}
