// The effort and thinking values each driver Nexus writes into a manifest declares, copied from
// the murmur-artifacts release v0.54.0's `drivers/<name>/murmur.yaml` on 2026-12-14
// (`version`, `serves_only_listed_models`, `inference_settings` and every `models:` entry).
// driver-claude-code is at v0.57.0's 0.16.0, which declares the same values.
//
// A snapshot, not a live read: refresh it by hand when a release changes what a driver declares
// or Nexus writes a model it does not list (tests/inferenceSettings.test.ts checks MODEL_TABLE
// and every fixture manifest against it). The versions are the first of each driver that
// declares these values; this folder is exempt from the version guard.

/** The values one driver declares for `inference.effort` and `inference.thinking`. */
export interface DeclaredInferenceSettings {
  readonly effort: readonly string[];
  readonly thinking: readonly string[];
}

/** What one driver version declares. */
export interface DeclaringDriver {
  readonly version: string;
  /** `serves_only_listed_models`: true when a model not in `models` is refused outright. */
  readonly servesOnlyListedModels: boolean;
  /** `inference_settings`: the values for a model not in `models`; null when the driver declares none. */
  readonly inferenceSettings: DeclaredInferenceSettings | null;
  /** `models`: the values each listed model takes. */
  readonly models: Readonly<Record<string, DeclaredInferenceSettings>>;
}

/** Keyed by artifact name (`murmur/driver-…`). */
export const DECLARING_DRIVERS: Readonly<Record<string, DeclaringDriver>> = {
  "murmur/driver-anthropic": {
    version: "0.26.0",
    servesOnlyListedModels: false,
    inferenceSettings: null,
    models: {
      "claude-fable-5-1": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled"] },
      "claude-opus-5-5": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled"] },
      "claude-sonnet-5-5": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled", "disabled"] },
      "claude-opus-5-6": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled"] },
      "claude-sonnet-5-6": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled", "disabled"] },
      "claude-haiku-5-5": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled", "disabled"] },
      "claude-fable-5": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled"] },
      "claude-opus-5": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled", "disabled"] },
      "claude-sonnet-5": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled", "disabled"] },
      "claude-opus-4-8": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled", "disabled"] },
      "claude-opus-4-7": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled", "disabled"] },
      "claude-opus-4-6": { effort: ["low", "medium", "high", "max"], thinking: ["enabled", "disabled"] },
      "claude-sonnet-4-6": { effort: ["low", "medium", "high", "max"], thinking: ["enabled", "disabled"] },
      "claude-opus-4-5-20251101": { effort: ["low", "medium", "high"], thinking: ["enabled", "disabled"] },
      "claude-opus-4-5": { effort: ["low", "medium", "high"], thinking: ["enabled", "disabled"] },
      "claude-sonnet-4-5-20250929": { effort: [], thinking: ["enabled", "disabled"] },
      "claude-sonnet-4-5": { effort: [], thinking: ["enabled", "disabled"] },
      "claude-haiku-4-5-20251001": { effort: [], thinking: ["enabled", "disabled"] },
      "claude-haiku-4-5": { effort: [], thinking: ["enabled", "disabled"] },
    },
  },
  "murmur/driver-openai": {
    version: "0.25.0",
    servesOnlyListedModels: true,
    inferenceSettings: null,
    models: {
      "gpt-6-astra": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled"] },
      "gpt-6.1-sol": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled"] },
      "gpt-6-luna": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled", "disabled"] },
      "gpt-5.6-cyber": { effort: [], thinking: ["enabled"] },
      "gpt-oss-120b": { effort: ["low", "medium", "high"], thinking: ["enabled"] },
      "gpt-oss-20b": { effort: ["low", "medium", "high"], thinking: ["enabled"] },
      "gpt-6-sol": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled", "disabled"] },
      "gpt-5.6-sol": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled", "disabled"] },
      "gpt-5.6-terra": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled", "disabled"] },
      "gpt-5.6-luna": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled", "disabled"] },
      "gpt-5.5": { effort: ["low", "medium", "high", "xhigh"], thinking: ["enabled", "disabled"] },
      "gpt-5.5-pro": { effort: ["medium", "high", "xhigh"], thinking: ["enabled"] },
      "gpt-5.4": { effort: ["low", "medium", "high", "xhigh"], thinking: ["enabled", "disabled"] },
      "gpt-5.4-pro": { effort: ["medium", "high", "xhigh"], thinking: ["enabled"] },
      "gpt-5.4-mini": { effort: ["low", "medium", "high", "xhigh"], thinking: ["enabled", "disabled"] },
      "gpt-5.2": { effort: ["low", "medium", "high", "xhigh"], thinking: ["enabled", "disabled"] },
      "gpt-5.2-pro": { effort: ["medium", "high", "xhigh"], thinking: ["enabled"] },
      "chat-latest": { effort: [], thinking: [] },
    },
  },
  "murmur/driver-claude-code": {
    version: "0.16.0",
    servesOnlyListedModels: false,
    inferenceSettings: { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled"] },
    models: {
      "claude-opus-5": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled", "disabled"] },
      "claude-sonnet-5": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled", "disabled"] },
      "claude-opus-4-8": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled", "disabled"] },
      "claude-opus-4-7": { effort: ["low", "medium", "high", "xhigh", "max"], thinking: ["enabled", "disabled"] },
      "claude-opus-4-6": { effort: ["low", "medium", "high", "max"], thinking: ["enabled", "disabled"] },
      "claude-sonnet-4-6": { effort: ["low", "medium", "high", "max"], thinking: ["enabled", "disabled"] },
      "claude-opus-4-5": { effort: ["low", "medium", "high"], thinking: ["enabled", "disabled"] },
      "claude-sonnet-4-5": { effort: [], thinking: ["enabled", "disabled"] },
      "claude-haiku-4-5": { effort: [], thinking: ["enabled", "disabled"] },
    },
  },
};

/** The values `driver` declares for `model`: its `models` entry, else `inference_settings` when it serves unlisted models. */
export function declaredFor(driver: DeclaringDriver, model: string | undefined): DeclaredInferenceSettings | undefined {
  const listed = model === undefined ? undefined : driver.models[model];
  if (listed) return listed;
  if (!driver.servesOnlyListedModels && driver.inferenceSettings !== null) return driver.inferenceSettings;
  return undefined;
}
