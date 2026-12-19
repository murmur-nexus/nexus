import type { DisplayItem } from "./state.js";

/**
 * A rough token count for text streamed from the capsule.
 *
 * Deliberately not a tokenizer. The real count depends on the model's own
 * vocabulary, which nexus does not have and would have to ship per provider to
 * get right — and the number is here to give a sense of scale while a turn runs,
 * not to bill anyone. Whitespace-delimited chunks are the unit a tokenizer
 * mostly works on, and a long one splits about every four characters, so that is
 * what this counts. Expect it to be within a fifth or so of the truth for prose,
 * and to read high for dense punctuation such as minified code.
 */
export function estimateTokens(text: string): number {
  let tokens = 0;
  for (const chunk of text.split(/\s+/)) {
    if (chunk === "") continue;
    tokens += Math.ceil(chunk.length / 4);
  }
  return tokens;
}

/** The same estimate over everything a turn has streamed so far. */
export function estimateItemTokens(items: readonly DisplayItem[]): number {
  let tokens = 0;
  for (const item of items) {
    if (item.kind === "pending") continue;
    tokens += estimateTokens(item.kind === "tool" ? item.summary : item.content);
  }
  return tokens;
}

/** "812 tokens", "1.2k tokens" — short enough to sit on a status line. */
export function formatTokens(tokens: number): string {
  if (tokens < 1000) return `${tokens} token${tokens === 1 ? "" : "s"}`;
  const thousands = tokens / 1000;
  // One decimal up to 10k, then none: "9.8k" is worth the character, "12.4k" is
  // more precision than an estimate has earned.
  return `${thousands < 10 ? thousands.toFixed(1) : Math.round(thousands)}k tokens`;
}
