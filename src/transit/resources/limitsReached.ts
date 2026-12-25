import { isRecord } from "../../util.js";
import { CPU_LIMIT_STEP_PERCENT, LIMIT_HEADROOM, MEMORY_LIMIT_STEP_BYTES } from "./suggest.js";

// What mur recorded each session reached of its limits (`resources_used` of the trace's
// `session_end`), and the figures `nexus transit capacity` shows of it. Admission never reads these.

/** What one session reached of one limit, and the value it ran under; null for none. */
export interface ResourceUse {
  peak: number;
  limit: number | null;
}

/** By the limit's name in the manifest's `capabilities.resources`. A key mur did not measure is absent. */
export type ResourcesUsed = Record<string, ResourceUse>;

/** What one member's session of a run reached of its limits. */
export interface MemberResources {
  member: string | null;
  used: ResourcesUsed;
}

/** The limits mur records a peak of, in the order they are shown. */
export const RECORDED_LIMITS: readonly string[] = ["workdir_max_bytes", "cgroup_memory_bytes", "cgroup_cpu_percent", "cgroup_pids_max"];

const LIMIT_KEY = /^[a-z][a-z0-9_]{0,63}$/;
const PIDS_LIMIT_STEP = 32;

/** A whole number, 0 or more; a declared limit may be above 2^53, so not only a safe one. */
function isWhole(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** A copy of a `resources_used` with only `peak` and `limit`. Throws a TypeError, which never holds a refused key or value, for anything else. */
export function parseResourcesUsed(value: unknown): ResourcesUsed {
  if (!isRecord(value)) throw new TypeError("resources_used is not an object");
  const used: ResourcesUsed = {};
  for (const [key, use] of Object.entries(value)) {
    if (!LIMIT_KEY.test(key)) throw new TypeError("resources_used has a key that is not the name of a limit");
    const { peak, limit } = isRecord(use) ? use : {};
    if (!isWhole(peak)) throw new TypeError(`resources_used.${key} has no valid peak`);
    if (limit !== null && !isWhole(limit)) throw new TypeError(`resources_used.${key} has no valid limit`);
    used[key] = { peak, limit };
  }
  return used;
}

function limitStep(key: string): number {
  if (key.endsWith("_bytes")) return MEMORY_LIMIT_STEP_BYTES;
  if (key.endsWith("_percent")) return CPU_LIMIT_STEP_PERCENT;
  return key === "cgroup_pids_max" ? PIDS_LIMIT_STEP : 1;
}

/** A limit for the largest peak: with LIMIT_HEADROOM, rounded up to a whole step of the key's unit (at least one). */
export function suggestLimit(key: string, largestPeak: number): number {
  const step = limitStep(key);
  return Math.max(1, Math.ceil((largestPeak * LIMIT_HEADROOM) / step)) * step;
}

export interface KeyFigures {
  /** Runs that recorded the key. */
  runs: number;
  averagePeak: number | null;
  largestPeak: number | null;
  lowestLimit: number | null;
  highestLimit: number | null;
  /** Of `runs`, those that ran under no limit. */
  runsWithoutLimit: number;
  suggestedLimit: number | null;
  /** `session-average`: mur records the key as an average over the whole session, so its peaks are not the busiest moments. */
  peakIs: "largest" | "session-average";
}

export interface MemberLimits {
  member: string | null;
  /** Runs with figures of this member. */
  recorded: number;
  /** RECORDED_LIMITS first, always, then any other key a run recorded, sorted. */
  keys: Record<string, KeyFigures>;
}

export interface LimitsReached {
  runs: number;
  /** Of `runs`, those with figures. */
  recorded: number;
  members: MemberLimits[];
}

function keyFigures(key: string, sessions: readonly ResourcesUsed[]): KeyFigures {
  // hasOwn: `constructor` is a valid key, and every object inherits one.
  const uses = sessions.filter((used) => Object.hasOwn(used, key)).map((used) => used[key]);
  const peaks = uses.map((u) => u.peak);
  const limits = uses.map((u) => u.limit).filter((l) => l !== null);
  const largestPeak = peaks.length === 0 ? null : Math.max(...peaks);
  return {
    runs: uses.length,
    averagePeak: peaks.length === 0 ? null : Math.round(peaks.reduce((sum, p) => sum + p, 0) / peaks.length),
    largestPeak,
    lowestLimit: limits.length === 0 ? null : Math.min(...limits),
    highestLimit: limits.length === 0 ? null : Math.max(...limits),
    runsWithoutLimit: uses.length - limits.length,
    suggestedLimit: largestPeak === null ? null : suggestLimit(key, largestPeak),
    peakIs: key === "cgroup_cpu_percent" ? "session-average" : "largest",
  };
}

/** What `runs` reached of each limit, by member in the order first seen. */
export function limitsReached(runs: readonly { resourcesUsed: readonly MemberResources[] | null }[]): LimitsReached {
  const recorded = runs.map((r) => r.resourcesUsed).filter((r) => r !== null);
  const sessions = new Map<string | null, ResourcesUsed[]>();
  for (const { member, used } of recorded.flat()) {
    const held = sessions.get(member);
    if (held === undefined) sessions.set(member, [used]);
    else held.push(used);
  }
  return {
    runs: runs.length,
    recorded: recorded.length,
    members: [...sessions].map(([member, used]) => {
      const others = [...new Set(used.flatMap((u) => Object.keys(u)))].filter((k) => !RECORDED_LIMITS.includes(k)).sort();
      return { member, recorded: used.length, keys: Object.fromEntries([...RECORDED_LIMITS, ...others].map((k) => [k, keyFigures(k, used)])) };
    }),
  };
}
