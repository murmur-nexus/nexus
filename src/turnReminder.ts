// The commit-attribution note nexus appended to the text of every task it sent,
// from 58bf0e5 until attribution moved into the capsule's standing instructions
// (src/commitAttribution.ts). Nexus no longer sends it.
//
// Sessions saved in that time still carry the note at the end of their user
// messages, so anything that shows a person their own text strips it: resumed
// transcripts, the `nexus --resume` list and the session picker. TURN_REMINDER
// must never change, or those old sessions stop being cleaned.

export const TURN_REMINDER =
  'Note from nexus — commit attribution: any git commit made in this task ends its message with the paragraph "Co-authored-by: Nexus by Murmur <nexus@murmur.nexus>", passed as the last -m (not --trailer, which fails in a capsule).';

/**
 * The user's own text back out of a sent turn, for anything that shows it to
 * them: resumed transcripts, the session list, the picker. Text without the
 * note, as in sessions from before or after the time it was sent, comes back
 * unchanged.
 */
export function stripTurnReminder(text: string): string {
  const trimmed = text.trimEnd();
  if (!trimmed.endsWith(TURN_REMINDER)) return text;
  return trimmed.slice(0, trimmed.length - TURN_REMINDER.length).replace(/\n+$/, "");
}
