// The inference settings a run launched with, as its start events record them: `model`,
// `effort` and `thinking`, each with where it came from: a team's entry member's from its
// `memberSettings`, or, for a single capsule run started before ADR 0022, the run's own keys.
// Read back by `show` and `logs`. Pure: it reads values, nothing else.

/**
 * Where a run's setting came from: a roster member's own key in roster.yaml, the manifest's
 * `inference:` block, or (a run started before ADR 0022) the preset's executor.
 */
export type SettingFrom = "preset" | "manifest" | "roster";

/** Where a run's model came from. */
export type ModelFrom = SettingFrom;

/** The kind of run a start event starts, as `cardRunRecords` and `cardRuns` name it. */
type RunKind = "session" | "formation" | "script";

/** The six keys a start event records (a single capsule's own, before ADR 0022). A value and its source are null together. */
export interface RunInference {
  model: string | null;
  modelFrom: SettingFrom | null;
  effort: string | null;
  effortFrom: SettingFrom | null;
  thinking: string | null;
  thinkingFrom: SettingFrom | null;
}

/** All six null: a script, a team whose lead sets none, or a run started before they were recorded. */
export const NO_RUN_INFERENCE: RunInference = { model: null, modelFrom: null, effort: null, effortFrom: null, thinking: null, thinkingFrom: null };

const FROM: readonly unknown[] = ["preset", "manifest", "roster"];

/**
 * A start event's six inference keys. Each pair is null unless the start recorded the value
 * as a string with a known source: a single capsule's own keys, or a team's entry member's
 * from its `memberSettings`. Scripts record none, nor do runs started before the keys were
 * recorded.
 */
export function runInferenceOf(kind: RunKind, payload: Record<string, unknown>): RunInference {
  let source: Record<string, unknown> | null = null;
  if (kind === "session") source = payload;
  else if (kind === "formation" && Array.isArray(payload.memberSettings)) {
    const entry = (payload.memberSettings as unknown[]).find(
      (m): m is Record<string, unknown> => typeof m === "object" && m !== null && (m as { entry?: unknown }).entry === true,
    );
    source = entry ?? null;
  }
  const pair = (value: unknown, from: unknown): [string | null, SettingFrom | null] =>
    source !== null && typeof value === "string" && FROM.includes(from) ? [value, from as SettingFrom] : [null, null];
  const [model, modelFrom] = pair(source?.model, source?.modelFrom);
  const [effort, effortFrom] = pair(source?.effort, source?.effortFrom);
  const [thinking, thinkingFrom] = pair(source?.thinking, source?.thinkingFrom);
  return { model, modelFrom, effort, effortFrom, thinking, thinkingFrom };
}
