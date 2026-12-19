import type { SubscriptionEvent } from "./types.js";

// The text of the A2A task each delivery is: a headline a person can read, the
// event as JSON, and the at-least-once note. It says what happened and nothing
// about what to do with it: that is the operator capsule's own instruction.

/** The closing line of every delivery task. */
export const REDELIVERY_NOTE = "Transit sends each event at least once: an id you have already handled is a redelivery and needs nothing more.";

function firstLine(s: string): string {
  return s.split(/\r?\n/)[0];
}

/** The longest run of backticks in `s`. */
function longestBacktickRun(s: string): number {
  let longest = 0;
  for (const run of s.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return longest;
}

/** The headline: `Transit <kind> on card <n> at <address>: <reason>`, or `Transit preset_reloaded: <reason>`. */
export function deliveryHeadline(e: SubscriptionEvent): string {
  const reason = firstLine(e.reason);
  if (e.card === null) return `Transit ${e.kind}: ${reason}`;
  const at = e.address === null ? "" : ` at ${e.address}`;
  return `Transit ${e.kind} on card ${e.card.number ?? "?"}${at}: ${reason}`;
}

/**
 * The task text: the headline, a blank line, a `json` fenced block holding the
 * event on one line (the fence longer than any backtick run in it, at least
 * 3), a blank line, then REDELIVERY_NOTE. Pure.
 */
export function formatDeliveryTask(e: SubscriptionEvent): string {
  const json = JSON.stringify(e);
  const fence = "`".repeat(Math.max(3, longestBacktickRun(json) + 1));
  return `${deliveryHeadline(e)}\n\n${fence}json\n${json}\n${fence}\n\n${REDELIVERY_NOTE}`;
}
