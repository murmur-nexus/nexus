// The inference settings a capsule run launched with, as its `capsule-starting` and
// `capsule-spawned` events record them: `model`, `effort` and `thinking`, each with where it
// came from. Read back by `show`, `logs` and resume. Pure: it reads values, nothing else.

/**
 * Where a run's setting came from: the preset's executor, the manifest's `inference:` block, or
 * a roster member's own key in roster.yaml.
 */
export type SettingFrom = "preset" | "manifest" | "roster";

/** Where a run's model came from: the preset's `executor.model`, or the manifest's `inference.model`. */
export type ModelFrom = SettingFrom;

/** The kind of run a start event starts, as `cardRunRecords` and `cardRuns` name it. */
type RunKind = "session" | "formation" | "script";

/** The three `inference:` settings, each null when not set. */
interface InferenceSettings {
  model: string | null;
  effort: string | null;
  thinking: string | null;
}

/** The six keys a single capsule's start event records. A value and its source are null together. */
export interface RunInference {
  model: string | null;
  modelFrom: SettingFrom | null;
  effort: string | null;
  effortFrom: SettingFrom | null;
  thinking: string | null;
  thinkingFrom: SettingFrom | null;
}

/** All six null: a team, a script, an installed capsule, or a run started before they were recorded. */
export const NO_RUN_INFERENCE: RunInference = { model: null, modelFrom: null, effort: null, effortFrom: null, thinking: null, thinkingFrom: null };

/**
 * What a run launched with, from the preset's `override` and what the manifest's own
 * `inference:` block set. A preset's value wins. A preset that sets `model` drops the
 * manifest's `effort` and `thinking` (the copy removes them) unless it sets them too; one
 * that sets neither keeps the manifest's.
 */
export function launchInference(override: InferenceSettings, manifest: InferenceSettings): RunInference {
  const pair = (key: "effort" | "thinking"): [string | null, SettingFrom | null] => {
    if (override[key] !== null) return [override[key], "preset"];
    if (override.model !== null || manifest[key] === null) return [null, null];
    return [manifest[key], "manifest"];
  };
  const model: [string | null, SettingFrom | null] =
    override.model !== null ? [override.model, "preset"] : manifest.model !== null ? [manifest.model, "manifest"] : [null, null];
  const [effort, effortFrom] = pair("effort");
  const [thinking, thinkingFrom] = pair("thinking");
  return { model: model[0], modelFrom: model[1], effort, effortFrom, thinking, thinkingFrom };
}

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
