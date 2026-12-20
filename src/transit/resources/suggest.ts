import { coresOf, type ProfileRun } from "./profile.js";

// The limits `nexus transit capacity` suggests for a capsule, from the largest
// use its runs were measured at. Admission never reads these: what a run is
// expected to need is profile.ts's.

/** A suggested limit is the largest measured peak times this, then rounded up. */
export const LIMIT_HEADROOM = 1.5;
export const MEMORY_LIMIT_STEP_BYTES = 512 * 2 ** 20;
export const CPU_LIMIT_STEP_PERCENT = 50;
/** A peak at or above this fraction of the present limit counts as having reached it. */
export const REACHED_LIMIT_FRACTION = 0.95;

export interface MeasuredPeaks {
  /** Measured runs read. */
  runs: number;
  memoryPeakBytes: number;
  /** Of `runs`, those with a recorded cores peak. */
  coreRuns: number;
  /** The largest cores peak, in thousandths of a core; null when no run recorded one. */
  peakCoresMilli: number | null;
  /** The largest `coresOf` of the runs. */
  averageCores: number;
}

/** The largest use among the measured rows of `profiles`; null when no row is measured. */
export function measuredPeaks(profiles: readonly ProfileRun[]): MeasuredPeaks | null {
  const measured = profiles.filter((p) => p.unmeasured === null && p.memoryPeakBytes !== null);
  if (measured.length === 0) return null;
  const cores = measured.map((p) => p.peakCoresMilli ?? null).filter((c) => c !== null);
  return {
    runs: measured.length,
    memoryPeakBytes: Math.max(...measured.map((p) => p.memoryPeakBytes!)),
    coreRuns: cores.length,
    peakCoresMilli: cores.length === 0 ? null : Math.max(...cores),
    averageCores: Math.max(...measured.map(coresOf)),
  };
}

export interface LimitBounds {
  min: number | null;
  max: number | null;
}

export interface SuggestedLimit {
  /** Bytes, or percent of one core. */
  value: number;
  /** What moved the value after rounding; null when nothing did. */
  bound: "min" | "max" | "host" | null;
}

function within(suggested: SuggestedLimit, bounds: LimitBounds | undefined): SuggestedLimit {
  let { value, bound } = suggested;
  const max = bounds?.max ?? null;
  const min = bounds?.min ?? null;
  if (max !== null && value > max) [value, bound] = [max, "max"];
  if (min !== null && value < min) [value, bound] = [min, "min"];
  return { value, bound };
}

/** A memory limit for a measured peak: with LIMIT_HEADROOM, rounded up to a whole step (at least one), then within `bounds`. */
export function suggestMemoryBytes(peakBytes: number, bounds?: LimitBounds): SuggestedLimit {
  const steps = Math.max(1, Math.ceil((peakBytes * LIMIT_HEADROOM) / MEMORY_LIMIT_STEP_BYTES));
  return within({ value: steps * MEMORY_LIMIT_STEP_BYTES, bound: null }, bounds);
}

/**
 * A CPU limit, in percent of one core, for a measured peak: with LIMIT_HEADROOM,
 * rounded up to a whole step (at least one), no more than the host's `vcpus`
 * when known, then within `bounds`.
 */
export function suggestCpuPercent(peakCoresMilli: number, opts: { bounds?: LimitBounds; vcpus?: number | null } = {}): SuggestedLimit {
  const steps = Math.max(1, Math.ceil((peakCoresMilli * LIMIT_HEADROOM) / (CPU_LIMIT_STEP_PERCENT * 10)));
  const rounded = steps * CPU_LIMIT_STEP_PERCENT;
  const host = opts.vcpus === undefined || opts.vcpus === null ? Infinity : opts.vcpus * 100;
  return within(rounded > host ? { value: host, bound: "host" } : { value: rounded, bound: null }, opts.bounds);
}

/** Whether a run's peak came up to its limit (REACHED_LIMIT_FRACTION); false without a limit. */
export function reachedLimit(peak: number, limit: number | null): boolean {
  return limit !== null && peak >= REACHED_LIMIT_FRACTION * limit;
}
