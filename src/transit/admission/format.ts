import type { AdmissionWait, WaitCard } from "./types.js";

// One line per wait: the rule, what is full, who is in the way, what frees it.

const LISTED = 5;

function cardText(card: WaitCard): string {
  return `#${card.number} ${JSON.stringify(card.title)} (${card.stage}${card.archived === true ? ", archived" : ""})`;
}

/** `<rule>: <summary>[; held by <cards>]; released <release>`, naming at most five cards. */
export function formatWait(wait: AdmissionWait): string {
  let line = `${wait.rule}: ${wait.summary}`;
  if (wait.heldBy.length > 0) {
    const listed = wait.heldBy.slice(0, LISTED).map(cardText).join(", ");
    const more = wait.heldBy.length - LISTED;
    line += `; held by ${listed}${more > 0 ? `, and ${more} more` : ""}`;
  }
  return `${line}; released ${wait.release}`;
}
