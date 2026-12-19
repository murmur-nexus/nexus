// How a stage's `skip_if` reads in a tick line, a log line and an event payload.
// Whether a rule holds for a card is admission's question (`skipRuleHolds`).

import type { SkipRule } from "./types.js";

/**
 * A `skip_if` as an event payload records it: the rule as written, field values
 * keyed by field name. `track` is present only when the rule names one.
 */
export interface SkipRulePayload {
  fields: Record<string, string[]>;
  has: string[];
  lacks: string[];
  track?: string;
}

function quoted(values: readonly string[], joiner: "or" | "and"): string {
  return values.map((v) => JSON.stringify(v)).join(` ${joiner} `);
}

/**
 * `rule` in one line: each field in written order as `<name> is "<v>"` (more
 * values chained with ` or `), then `has "<k>"` and `lacks "<k>"` (more kinds
 * chained with ` and `), then `enters track "<t>"` when the rule names a track,
 * joined by `; `. For example
 * `change is "proofs" or "docs"; has "proof-plan"; lacks "code-plan"; enters track "careful"`.
 */
export function formatSkipRule(rule: SkipRule): string {
  const parts = rule.fields.map((f) => `${f.name} is ${quoted(f.values, "or")}`);
  if (rule.has.length > 0) parts.push(`has ${quoted(rule.has, "and")}`);
  if (rule.lacks.length > 0) parts.push(`lacks ${quoted(rule.lacks, "and")}`);
  if (rule.track !== null) parts.push(`enters track ${JSON.stringify(rule.track)}`);
  return parts.join("; ");
}

/** `rule` as the `skipIf` key of a `card-advanced` or `card-waiting` payload; no `track` key when the rule names none. */
export function skipRulePayload(rule: SkipRule): SkipRulePayload {
  const payload: SkipRulePayload = {
    fields: Object.fromEntries(rule.fields.map((f) => [f.name, [...f.values]])),
    has: [...rule.has],
    lacks: [...rule.lacks],
  };
  if (rule.track !== null) payload.track = rule.track;
  return payload;
}
