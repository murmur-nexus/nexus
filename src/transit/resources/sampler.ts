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

/** How often a running capsule's cgroups are read. */
export const SAMPLE_EVERY_MS = 5000;
/** The ramp ends at the first sample whose memory.current reached this fraction of the run's peak. */
export const RAMP_FRACTION = 0.9;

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
      sample = this.reader.sample(t.pids);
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
    } else {
      t.unmeasured = sample.reason;
      if (t.measured) t.spoiled = true;
    }
    this.onSample?.(key, usageOf(t));
  }
}
