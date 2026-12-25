import type { CgroupReader } from "./cgroup.js";
import { errorMessage } from "../../util.js";

// Samples each running capsule's cgroups while it runs: a run's cgroups are
// removed when it ends, so its peak must be read live. One shared, unref'd
// interval serves every run, and runs only while some run is sampled.
//
// A run is measured only when its samples agree. Samples taken before the
// first measured one may be unmeasured (the runtime still finding its own
// cgroup); an unmeasured sample after a measured one spoils the run: a process
// outside the run's tree joined its cgroups (a shell command's daemonized
// child, reparented away), so the earlier, smaller readings miss what came
// after, and a profile taken from them would expect too little.
//
// A run measured from its Murmur scopes alone, the launching mur left out, is
// asked for with `fromScopes` from then on: its scopes go away before that mur
// ends, and a sample taken in between is then gone, not unmeasured.

/** How often a running capsule's cgroups are read. */
export const SAMPLE_EVERY_MS = 5000;
/** The ramp ends at the first sample whose memory.current reached this fraction of the run's peak. */
export const RAMP_FRACTION = 0.9;
/** Two samples closer together than this give no cores reading. */
export const PEAK_CORES_MIN_INTERVAL_MS = 1000;

/** What a run used, as its samples saw it. */
export interface RunUsage {
  /** True when some sample measured the run and no unmeasured sample came after one that did. */
  measured: boolean;
  /** The largest memory.peak seen; null when never measured. */
  memoryPeakBytes: number | null;
  /** The largest (cumulative, so the latest) cpu.stat usage_usec seen; null when never measured. */
  cpuUsec: number | null;
  /** The last memory.current seen; null when never measured. */
  memoryCurrentBytes: number | null;
  /** From the run's start to the first sample at RAMP_FRACTION of its peak; null when none reached it. */
  rampMs: number | null;
  /** The last reason a sample was not measured; null when none was. When `measured` is false and samples were taken, why. */
  unmeasured: string | null;
  /** Whether a measured sample counted the run as its whole Murmur scope (non-empty `wholeScopes`); null when never measured. */
  wholeScope: boolean | null;
  /** The most cores used between two samples of the same cgroups; null when no two samples gave a reading. */
  peakCores: number | null;
  /**
   * Processes the kernel killed at the run's memory limit while it ran, from its units'
   * `memory.events` `oom_kill`: a unit that is the run's own Murmur scope counts its largest
   * value (the scope was made for this run), any other unit its largest less its first.
   * Summed over every unit seen; null when no sample read the counter.
   */
  oomKills: number | null;
  /**
   * The run's processes outside its own Murmur scopes, which the figures do not count: the
   * most of them, and the most memory they held, each over the measured samples on its own.
   * Null when no measured sample left any out.
   */
  leftOut: { processes: number; memoryBytes: number | null } | null;
  samples: number;
}

interface Tracked {
  pids: readonly number[];
  startedAt: number;
  peak: number | null;
  cpu: number | null;
  current: number | null;
  /** Each sample whose memory.current set a new running maximum. */
  rises: { at: number; current: number }[];
  measured: boolean;
  /** An unmeasured sample came after a measured one. */
  spoiled: boolean;
  unmeasured: string | null;
  /** Some measured sample had a non-empty `wholeScopes`. */
  wholeScope: boolean;
  peakCores: number | null;
  /** The measured sample the next cores reading counts from. */
  coresFrom: { at: number; cpuUsec: number; units: readonly string[] } | null;
  /** Per unit, the first and the largest `oom_kill` seen, and whether a sample counted it as the run's whole scope. */
  oom: Map<string, { first: number; largest: number; whole: boolean }>;
  leftOut: { processes: number; memoryBytes: number | null } | null;
  samples: number;
}

export interface RunSamplerOptions {
  reader: CgroupReader;
  /** Epoch ms. */
  clock: () => number;
  everyMs?: number;
  /** Called after each sample of a run. */
  onSample?: (key: string, usage: RunUsage) => void;
}

/** Takes a cores reading from a measured sample at `at`, when it is one the baseline can be compared with. */
function readCores(t: Tracked, at: number, sample: { cpuUsec: number; units: readonly string[] }): void {
  const from = t.coresFrom;
  // Other cgroups have other counters: what lies between the two is not this run's use.
  if (from !== null && sameUnits(from.units, sample.units)) {
    const ms = at - from.at;
    if (ms < PEAK_CORES_MIN_INTERVAL_MS) return;
    const usec = sample.cpuUsec - from.cpuUsec;
    if (usec >= 0) t.peakCores = Math.max(t.peakCores ?? 0, usec / (ms * 1000));
  }
  t.coresFrom = { at, cpuUsec: sample.cpuUsec, units: sample.units };
}

/** Both lists are sorted. */
function sameUnits(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((unit, i) => unit === b[i]);
}

/** The kills `t`'s samples saw; null when none read the counter. */
function oomKillsOf(t: Tracked): number | null {
  if (t.oom.size === 0) return null;
  let kills = 0;
  for (const unit of t.oom.values()) kills += unit.whole ? unit.largest : unit.largest - unit.first;
  return kills;
}

function usageOf(t: Tracked): RunUsage {
  let rampMs: number | null = null;
  if (t.peak !== null) {
    const rise = t.rises.find((r) => r.current >= RAMP_FRACTION * t.peak!);
    if (rise !== undefined) rampMs = Math.max(0, rise.at - t.startedAt);
  }
  const measured = t.measured && !t.spoiled;
  return {
    measured,
    memoryPeakBytes: t.peak,
    cpuUsec: t.cpu,
    memoryCurrentBytes: t.current,
    rampMs,
    unmeasured: t.unmeasured,
    wholeScope: t.measured ? t.wholeScope : null,
    peakCores: t.peakCores,
    oomKills: oomKillsOf(t),
    leftOut: t.leftOut,
    samples: t.samples,
  };
}

export class RunSampler {
  private readonly reader: CgroupReader;
  private readonly clock: () => number;
  private readonly everyMs: number;
  private readonly onSample?: (key: string, usage: RunUsage) => void;
  private readonly runs = new Map<string, Tracked>();
  private timer: NodeJS.Timeout | null = null;

  constructor(opts: RunSamplerOptions) {
    this.reader = opts.reader;
    this.clock = opts.clock;
    this.everyMs = opts.everyMs ?? SAMPLE_EVERY_MS;
    this.onSample = opts.onSample;
  }

  /** Starts sampling the run `key` whose process tree starts at `pids`: one sample now, then one every `everyMs`. */
  start(key: string, pids: readonly number[], startedAt: number): void {
    const tracked: Tracked = {
      pids: [...pids],
      startedAt,
      peak: null,
      cpu: null,
      current: null,
      rises: [],
      measured: false,
      spoiled: false,
      unmeasured: null,
      wholeScope: false,
      peakCores: null,
      coresFrom: null,
      oom: new Map(),
      leftOut: null,
      samples: 0,
    };
    this.runs.set(key, tracked);
    this.sampleOne(key, tracked);
    if (this.timer === null && this.runs.size > 0) {
      this.timer = setInterval(() => this.sampleAll(), this.everyMs);
      this.timer.unref();
    }
  }

  /** What run `key` used, and forgets it; null for a run never started. */
  finish(key: string): RunUsage | null {
    const tracked = this.runs.get(key);
    if (tracked === undefined) return null;
    this.runs.delete(key);
    if (this.runs.size === 0) this.clearTimer();
    return usageOf(tracked);
  }

  /** Forgets every run and clears the interval. */
  stop(): void {
    this.runs.clear();
    this.clearTimer();
  }

  /** True while the shared interval is set. */
  get active(): boolean {
    return this.timer !== null;
  }

  private clearTimer(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  private sampleAll(): void {
    for (const [key, tracked] of [...this.runs]) {
      if (this.runs.get(key) === tracked) this.sampleOne(key, tracked);
    }
  }

  private sampleOne(key: string, t: Tracked): void {
    let sample;
    try {
      sample = t.leftOut === null ? this.reader.sample(t.pids) : this.reader.sample(t.pids, { fromScopes: true });
    } catch (err) {
      sample = { measured: false as const, reason: `the run's cgroups could not be read: ${errorMessage(err)}` };
    }
    const at = this.clock();
    if (sample.gone === true) return;
    t.samples++;
    if (sample.measured) {
      t.measured = true;
      t.peak = Math.max(t.peak ?? 0, sample.memoryPeakBytes);
      // Cumulative, so the largest reading is the latest; a sample that saw a smaller unit than the last never lowers it.
      t.cpu = Math.max(t.cpu ?? 0, sample.cpuUsec);
      const top = t.rises.at(-1)?.current ?? -1;
      if (sample.memoryCurrentBytes > top) t.rises.push({ at, current: sample.memoryCurrentBytes });
      t.current = sample.memoryCurrentBytes;
      if (sample.wholeScopes.length > 0) t.wholeScope = true;
      if (sample.leftOut !== undefined) {
        const { processes, memoryBytes } = sample.leftOut;
        const most = t.leftOut?.memoryBytes ?? null;
        t.leftOut = {
          processes: Math.max(t.leftOut?.processes ?? 0, processes),
          memoryBytes: memoryBytes === null ? most : Math.max(most ?? 0, memoryBytes),
        };
      }
      for (const [unit, kills] of Object.entries(sample.oomKills ?? {})) {
        const whole = sample.wholeScopes.includes(unit);
        const seen = t.oom.get(unit);
        if (seen === undefined) t.oom.set(unit, { first: kills, largest: kills, whole });
        else {
          seen.largest = Math.max(seen.largest, kills);
          if (whole) seen.whole = true;
        }
      }
      readCores(t, at, sample);
    } else {
      t.unmeasured = sample.reason;
      t.coresFrom = null;
      if (t.measured) t.spoiled = true;
    }
    this.onSample?.(key, usageOf(t));
  }
}
