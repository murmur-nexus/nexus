import type { Caps } from "./caps.js";

// What a run of a stage is expected to need, learned from the stage's past
// runs of the same capsule: the stage's `expected_memory` (when set) or its
// caps until PROFILE_MIN_RUNS runs have been measured, then the
// PROFILE_PERCENTILE of the newest PROFILE_WINDOW.

/** Measured runs needed before a stage's profile replaces its caps. */
export const PROFILE_MIN_RUNS = 3;
/** The newest measured runs a profile is taken from. */
export const PROFILE_WINDOW = 20;
/** The percentile of those runs a profile expects. */
export const PROFILE_PERCENTILE = 0.9;

/** One past run, as the board's `run_profiles` holds it (`RunProfile`). */
export interface ProfileRun {
  address?: string;
  capsuleKey?: string;
  startedAt: number;
  endedAt: number;
  memoryPeakBytes: number | null;
  cpuUsec: number | null;
  rampMs: number | null;
  unmeasured: string | null;
  /** The run's largest use between two samples, in thousandths of a core. `expectedDemand` does not read it. */
  peakCoresMilli?: number | null;
}

/** What one run is expected to need. */
export interface RunDemand {
  memoryBytes: number;
  cores: number;
  /**
   * `measured` from past runs; `setting` from the stage's `expected_memory`
   * (memory only, cores from the caps); `caps` from the capsule's declared caps.
   */
  source: "caps" | "setting" | "measured";
  /** Measured runs the profile read (at most PROFILE_WINDOW). */
  measuredRuns: number;
  /** Two runs of the stage start at least this far apart; null or 0 for no spacing. */
  spacingMs: number | null;
  spacingSource: "setting" | "learned" | null;
  /** Runs with a ramp the learned spacing was taken from; 0 otherwise. */
  spacingRuns: number;
  /** The caps' note, when they are mur's defaults and the memory figure comes from them. */
  note?: string;
}

/** Nearest rank: the value at index `ceil(p·n) − 1` of the sorted values; null for none. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

/** Cores a run used on average over its life. */
export function coresOf(run: Pick<ProfileRun, "cpuUsec" | "startedAt" | "endedAt">): number {
  const seconds = Math.max(1, run.endedAt - run.startedAt) / 1000;
  return (run.cpuUsec ?? 0) / 1e6 / seconds;
}

/**
 * The demand of a run: `profiles` are newest first; with `key`, a row of
 * another address or capsule is ignored, as is every unmeasured row. Until
 * PROFILE_MIN_RUNS rows are measured, `memorySetting` (the stage's
 * `expected_memory` in bytes, the whole run's figure) replaces the caps'
 * memory when it is not null. A
 * `spacingSetting` (seconds) other than null sets the spacing; otherwise it is
 * learned from at least PROFILE_MIN_RUNS measured ramps, or null.
 */
export function expectedDemand(input: {
  caps: Caps;
  profiles: readonly ProfileRun[];
  spacingSetting: number | null;
  memorySetting?: number | null;
  key?: { address: string; capsuleKey: string };
}): RunDemand {
  const { caps, key } = input;
  const measured = input.profiles
    .filter((p) => key === undefined || ((p.address ?? key.address) === key.address && (p.capsuleKey ?? key.capsuleKey) === key.capsuleKey))
    .filter((p) => p.unmeasured === null && p.memoryPeakBytes !== null)
    .slice(0, PROFILE_WINDOW);
  const enough = measured.length >= PROFILE_MIN_RUNS;
  const setting = input.memorySetting ?? null;
  const source: RunDemand["source"] = enough ? "measured" : setting !== null ? "setting" : "caps";
  const memoryBytes =
    source === "measured"
      ? percentile(measured.map((p) => p.memoryPeakBytes!), PROFILE_PERCENTILE)!
      : source === "setting"
        ? setting!
        : caps.memoryBytes;
  const cores = enough ? percentile(measured.map(coresOf), PROFILE_PERCENTILE)! : caps.cores;

  let spacingMs: number | null = null;
  let spacingSource: RunDemand["spacingSource"] = null;
  let spacingRuns = 0;
  if (input.spacingSetting !== null) {
    spacingMs = input.spacingSetting * 1000;
    spacingSource = "setting";
  } else {
    const ramps = measured.filter((p) => p.rampMs !== null).map((p) => p.rampMs!);
    if (ramps.length >= PROFILE_MIN_RUNS) {
      spacingMs = percentile(ramps, PROFILE_PERCENTILE);
      spacingSource = "learned";
      spacingRuns = ramps.length;
    }
  }
  return {
    memoryBytes,
    cores,
    source,
    measuredRuns: measured.length,
    spacingMs,
    spacingSource,
    spacingRuns,
    ...(source !== "caps" || caps.note === undefined ? {} : { note: caps.note }),
  };
}
