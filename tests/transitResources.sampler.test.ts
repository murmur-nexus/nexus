// The run sampler: one sample at start, then one per interval on a single
// shared unref'd timer; it keeps the peak, the last CPU, the ramp and the last
// unmeasured reason, and a gone sample changes nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { cgroupReader, PEAK_CORES_MIN_INTERVAL_MS, RAMP_FRACTION, RunSampler, SAMPLE_EVERY_MS, type CgroupReader, type CgroupSample, type RunUsage } from "../src/transit/resources/index.js";
import { APP, fixture, host, ownScopeRun } from "./support/cgroupFixture.js";

function measured(current: number, peak: number, cpuUsec: number, wholeScopes: string[] = []): CgroupSample {
  return { measured: true, memoryCurrentBytes: current, memoryPeakBytes: peak, cpuUsec, units: wholeScopes.length > 0 ? wholeScopes : ["/u"], wholeScopes };
}

/** A reader that answers each sample from a queue (the last answer repeats), with a clock the test moves. */
function scripted(answers: CgroupSample[]): { reader: CgroupReader; calls: number[][] } {
  const calls: number[][] = [];
  let i = 0;
  return {
    calls,
    reader: {
      sample(pids) {
        calls.push([...pids]);
        const answer = answers[Math.min(i, answers.length - 1)]!;
        i++;
        return answer;
      },
    },
  };
}

function sampler(reader: CgroupReader, clock: { now: number }, onSample?: (key: string, usage: RunUsage) => void): RunSampler {
  return new RunSampler({ reader, clock: () => clock.now, everyMs: 60_000, ...(onSample ? { onSample } : {}) });
}

/** Runs the sampler's interval callback by hand: what the shared timer does every `everyMs`. */
function tick(s: RunSampler): void {
  (s as unknown as { sampleAll(): void }).sampleAll();
}

test("the defaults are a 5 s interval and a ramp at 90% of the peak", () => {
  assert.equal(SAMPLE_EVERY_MS, 5000);
  assert.equal(RAMP_FRACTION, 0.9);
});

test("peak is the largest memory.peak seen, CPU the largest (latest) usage_usec, and the ramp ends at the first sample at 90% of the peak", () => {
  const clock = { now: 1000 };
  const { reader, calls } = scripted([
    measured(1e8, 2e8, 100),
    measured(5e8, 6e8, 2_000),
    measured(9.5e8, 1e9, 9_000),
    measured(4e8, 1e9, 12_000),
  ]);
  const s = sampler(reader, clock);
  s.start("run", [4242], 0);
  assert.deepEqual(calls, [[4242]], "one sample at once");
  clock.now = 6000;
  tick(s);
  clock.now = 11000;
  tick(s);
  clock.now = 16000;
  tick(s);
  const usage = s.finish("run");
  assert.deepEqual(usage, {
    measured: true,
    memoryPeakBytes: 1e9,
    cpuUsec: 12_000,
    memoryCurrentBytes: 4e8,
    rampMs: 11000,
    unmeasured: null,
    wholeScope: false,
    peakCores: 0.0014,
    oomKills: null,
    leftOut: null,
    samples: 4,
  });
  assert.equal(s.finish("run"), null, "finish forgets the run");
  s.stop();
});

test("CPU never goes down when a later sample sees a smaller unit than an earlier one", () => {
  const clock = { now: 0 };
  const s = sampler(scripted([measured(5e8, 6e8, 9_000_000), measured(4e8, 4e8, 7_000_000)]).reader, clock);
  s.start("run", [1], 0);
  tick(s);
  const usage = s.finish("run")!;
  assert.equal(usage.cpuUsec, 9_000_000);
  assert.equal(usage.memoryPeakBytes, 6e8);
  assert.equal(usage.memoryCurrentBytes, 4e8, "current is the latest reading");
});

test("a gone sample keeps the last one, and an unmeasured one keeps its reason", () => {
  const clock = { now: 0 };
  const { reader } = scripted([measured(3e8, 3e8, 500), { gone: true }]);
  const s = sampler(reader, clock);
  s.start("run", [1], 0);
  clock.now = 5000;
  tick(s);
  tick(s);
  const usage = s.finish("run")!;
  assert.equal(usage.memoryPeakBytes, 3e8);
  assert.equal(usage.cpuUsec, 500);
  assert.equal(usage.samples, 1, "gone samples change nothing");

  const never = scripted([{ measured: false, reason: "cgroup /x also holds pid 9 (sleep 60), which is not part of this run" }]);
  const t = sampler(never.reader, clock);
  t.start("run", [1], 0);
  tick(t);
  assert.deepEqual(t.finish("run"), {
    measured: false,
    memoryPeakBytes: null,
    cpuUsec: null,
    memoryCurrentBytes: null,
    rampMs: null,
    unmeasured: "cgroup /x also holds pid 9 (sleep 60), which is not part of this run",
    wholeScope: null,
    peakCores: null,
    oomKills: null,
    leftOut: null,
    samples: 2,
  });
});

test("an unmeasured sample after a measured one makes the run unmeasured; one before the first measured sample does not", () => {
  const clock = { now: 0 };
  const stranger = "cgroup /app/murmur-1-0.scope/murmur-ses_x also holds pid 77 (tl-ballast), which is not part of this run";
  const joined = sampler(scripted([measured(3e7, 4e7, 100), { measured: false, reason: stranger }, measured(3e7, 4e7, 200)]).reader, clock);
  joined.start("run", [1], 0);
  tick(joined);
  tick(joined);
  const spoiled = joined.finish("run")!;
  assert.equal(spoiled.measured, false, "the small early readings would understate the run");
  assert.equal(spoiled.unmeasured, stranger);

  const late = sampler(scripted([{ measured: false, reason: "cgroup /nexus also holds pid 10 (node), which is not part of this run" }, measured(5e8, 6e8, 300)]).reader, clock);
  late.start("run", [1], 0);
  tick(late);
  const settled = late.finish("run")!;
  assert.equal(settled.measured, true, "the runtime had not yet moved into its own scope");
  assert.equal(settled.memoryPeakBytes, 6e8);
});

test("onSample fires after every sample with the usage so far", () => {
  const seen: [string, number | null][] = [];
  const s = sampler(scripted([measured(1, 1, 1), measured(2, 2, 2)]).reader, { now: 0 }, (key, usage) => seen.push([key, usage.memoryCurrentBytes]));
  s.start("a", [1], 0);
  tick(s);
  s.stop();
  assert.deepEqual(seen, [["a", 1], ["a", 2]]);
});

test("one unref'd interval serves every run, and none is left once no run is sampled", async () => {
  const realSet = globalThis.setInterval;
  let created = 0;
  let unrefed = 0;
  globalThis.setInterval = ((fn: () => void, ms: number) => {
    created++;
    const handle = realSet(fn, ms);
    const unref = handle.unref.bind(handle);
    handle.unref = () => {
      unrefed++;
      return unref();
    };
    return handle;
  }) as typeof setInterval;
  try {
    const s = new RunSampler({ reader: scripted([measured(1, 1, 1)]).reader, clock: Date.now, everyMs: 10 });
    assert.equal(s.active, false);
    s.start("a", [1], 0);
    s.start("b", [2], 0);
    assert.equal(created, 1, "one shared interval");
    assert.equal(unrefed, 1);
    assert.equal(s.active, true);
    s.finish("a");
    assert.equal(s.active, true, "still sampling b");
    s.finish("b");
    assert.equal(s.active, false, "cleared once nothing is sampled");
    s.start("c", [3], 0);
    s.stop();
    assert.equal(s.active, false);
  } finally {
    globalThis.setInterval = realSet;
  }
  // If a timer leaked, the per-file runner would kill this file at its timeout.
  await new Promise((resolve) => setTimeout(resolve, 30));
});

test("wholeScope is true when any measured sample counted the run's own Murmur scope, false when none did, null when never measured", () => {
  const clock = { now: 0 };
  const scope = "/app/murmur-1-0.scope";
  const some = sampler(scripted([measured(1e8, 1e8, 10), measured(2e8, 2e8, 20, [scope]), measured(2e8, 2e8, 30)]).reader, clock);
  some.start("run", [1], 0);
  tick(some);
  tick(some);
  const counted = some.finish("run")!;
  assert.equal(counted.measured, true);
  assert.equal(counted.wholeScope, true);

  const none = sampler(scripted([measured(1e8, 1e8, 10), measured(2e8, 2e8, 20)]).reader, clock);
  none.start("run", [1], 0);
  tick(none);
  assert.equal(none.finish("run")!.wholeScope, false);

  const never = sampler(scripted([{ gone: true }, { measured: false, reason: "no cgroup v2 hierarchy" }]).reader, clock);
  never.start("run", [1], 0);
  tick(never);
  const unmeasured = never.finish("run")!;
  assert.equal(unmeasured.measured, false);
  assert.equal(unmeasured.wholeScope, null);

  const nothing = sampler(scripted([{ gone: true }]).reader, clock);
  nothing.start("run", [1], 0);
  assert.equal(nothing.finish("run")!.wholeScope, null);
});

/** A measured sample of `units` at `cpuUsec`; null is a gone one, a string an unmeasured one with that reason. */
type Step = [atMs: number, sample: { cpu: number; units?: string[] } | string | null];

function peakCoresOf(steps: Step[]): number | null {
  const clock = { now: 0 };
  const s = sampler(
    scripted(
      steps.map(([, sample]): CgroupSample => {
        if (sample === null) return { gone: true };
        if (typeof sample === "string") return { measured: false, reason: sample };
        return { measured: true, memoryCurrentBytes: 1e8, memoryPeakBytes: 1e8, cpuUsec: sample.cpu, units: sample.units ?? ["/u"], wholeScopes: [] };
      }),
    ).reader,
    clock,
  );
  steps.forEach(([at], i) => {
    clock.now = at;
    if (i === 0) s.start("run", [1], 0);
    else tick(s);
  });
  return s.finish("run")!.peakCores;
}

test("peakCores is the largest use between two samples, not the average of the run", () => {
  assert.equal(PEAK_CORES_MIN_INTERVAL_MS, 1000);
  // 0.2, then 3, then 0.1 cores.
  assert.equal(peakCoresOf([[0, { cpu: 0 }], [5000, { cpu: 1_000_000 }], [10_000, { cpu: 16_000_000 }], [15_000, { cpu: 16_500_000 }]]), 3);
  assert.equal(peakCoresOf([[0, { cpu: 700 }], [5000, { cpu: 700 }]]), 0, "an idle run has a reading, of 0");
  assert.equal(peakCoresOf([[0, { cpu: 0 }], [5000, null], [10_000, { cpu: 10_000_000 }]]), 1, "a gone sample changes nothing");
});

test("peakCores: a sample closer than a second keeps the baseline, so the next one counts from before it", () => {
  assert.equal(peakCoresOf([[0, { cpu: 0 }], [999, { cpu: 5_000_000 }]]), null);
  assert.equal(peakCoresOf([[0, { cpu: 0 }], [999, { cpu: 5_000_000 }], [2000, { cpu: 6_000_000 }]]), 3);
  assert.equal(peakCoresOf([[0, { cpu: 0 }], [1000, { cpu: 2_000_000 }]]), 2, "a second apart is enough");
});

test("peakCores: no reading from one sample, across other cgroups, across an unmeasured sample, or from a counter that went down", () => {
  assert.equal(peakCoresOf([[0, { cpu: 5_000_000 }]]), null);
  assert.equal(peakCoresOf([[0, null]]), null);

  const moved: Step[] = [[0, { cpu: 0, units: ["/a"] }], [5000, { cpu: 50_000_000, units: ["/a", "/b"] }]];
  assert.equal(peakCoresOf(moved), null);
  assert.equal(peakCoresOf([...moved, [10_000, { cpu: 55_000_000, units: ["/a", "/b"] }]]), 1, "the new cgroups are the baseline");
  assert.equal(peakCoresOf([[0, { cpu: 0, units: ["/a"] }], [500, { cpu: 9, units: ["/b"] }], [1500, { cpu: 1_000_009, units: ["/b"] }]]), 1, "replaced at once, however close");

  assert.equal(peakCoresOf([[0, { cpu: 0 }], [5000, "not yet"], [10_000, { cpu: 50_000_000 }]]), null);
  assert.equal(peakCoresOf([[0, { cpu: 9_000_000 }], [5000, { cpu: 1_000_000 }]]), null);
  assert.equal(peakCoresOf([[0, { cpu: 9_000_000 }], [5000, { cpu: 1_000_000 }], [10_000, { cpu: 6_000_000 }]]), 1, "counted on from the lower reading");
});

// f3316fa8: kills at the memory limit. The run's own Murmur scope was made for it, so its
// largest oom_kill counts whole; any other unit counts only what rose while the run was sampled.
test("oomKills: a whole scope counts its largest value, another unit its rise; null when no sample read the counter", () => {
  const clock = { now: 0 };
  const scope = "/app/murmur-1-0.scope";
  const kills = (sample: CgroupSample, oomKills: Record<string, number>): CgroupSample => ({ ...sample, oomKills }) as CgroupSample;
  const own = sampler(
    scripted([kills(measured(1e8, 1e8, 1, [scope]), { [scope]: 0 }), kills(measured(2e8, 5e8, 2, [scope]), { [scope]: 1 })]).reader,
    clock,
  );
  own.start("run", [1], 0);
  tick(own);
  assert.equal(own.finish("run")!.oomKills, 1);

  // A whole scope that already held a kill at its first sample still counts it: the scope is this run's.
  const early = sampler(scripted([kills(measured(1e8, 1e8, 1, [scope]), { [scope]: 1 })]).reader, clock);
  early.start("run", [1], 0);
  assert.equal(early.finish("run")!.oomKills, 1);

  // A shared parent unit had 3 kills before the run; one more while it ran counts 1.
  const unit = "/u";
  const shared = sampler(
    scripted([kills(measured(1e8, 1e8, 1), { [unit]: 3 }), kills(measured(1e8, 2e8, 2), { [unit]: 4 }), kills(measured(1e8, 2e8, 3), { [unit]: 4 })]).reader,
    clock,
  );
  shared.start("run", [1], 0);
  tick(shared);
  tick(shared);
  assert.equal(shared.finish("run")!.oomKills, 1);

  // Two units sum; a unit first seen later counts its rise from then.
  const twoUnits = (cpu: number): CgroupSample => ({ measured: true, memoryCurrentBytes: 1e8, memoryPeakBytes: 1e8, cpuUsec: cpu, units: [scope, unit], wholeScopes: [scope] });
  const sum = sampler(
    scripted([kills(measured(1e8, 1e8, 1, [scope]), { [scope]: 1 }), kills(twoUnits(2), { [scope]: 2, [unit]: 5 }), kills(twoUnits(3), { [scope]: 2, [unit]: 6 })]).reader,
    clock,
  );
  sum.start("run", [1], 0);
  tick(sum);
  tick(sum);
  assert.equal(sum.finish("run")!.oomKills, 3);

  // No sample read the counter.
  const plain = sampler(scripted([measured(1e8, 1e8, 1)]).reader, clock);
  plain.start("run", [1], 0);
  assert.equal(plain.finish("run")!.oomKills, null);
});

test("leftOut keeps the most processes and the most memory, each on its own, and fromScopes is asked for only after a sample that left some out", () => {
  const clock = { now: 0 };
  const scope = "/app/murmur-1-0.scope";
  const leaving = (processes: number, memoryBytes: number | null): CgroupSample => ({ ...measured(1e8, 1e8, 1, [scope]), leftOut: { processes, memoryBytes } }) as CgroupSample;
  const answers: CgroupSample[] = [
    { measured: false, reason: "not yet in a scope" },
    measured(1e8, 1e8, 1),
    leaving(1, null),
    leaving(3, 2e7),
    leaving(1, 4.5e7),
    measured(1e8, 1e8, 1, [scope]),
    { gone: true },
  ];
  const asked: unknown[][] = [];
  const seen: RunUsage["leftOut"][] = [];
  const s = sampler({ sample: (...args) => (asked.push(args), answers[asked.length - 1]!) }, clock, (_, usage) => seen.push(usage.leftOut));
  s.start("run", [1], 0);
  for (let i = 1; i < answers.length; i++) tick(s);
  assert.deepEqual(seen, [null, null, { processes: 1, memoryBytes: null }, { processes: 3, memoryBytes: 2e7 }, { processes: 3, memoryBytes: 4.5e7 }, { processes: 3, memoryBytes: 4.5e7 }]);
  const from = [[1], { fromScopes: true }];
  assert.deepEqual(asked, [[[1]], [[1]], [[1]], from, from, from, from]);
  const usage = s.finish("run")!;
  assert.equal(usage.measured, true);
  assert.deepEqual(usage.leftOut, { processes: 3, memoryBytes: 4.5e7 });
});

test("a capsule's scope that goes away before the launching mur ends leaves the run measured", () => {
  const h = host();
  const daemon = `${APP}/nexus.scope`;
  const run = ownScopeRun(100);
  const f = fixture(
    [...h.procs, { pid: 90, ppid: 10, cgroup: daemon, comm: "mur", rssKb: 44_000 }, ...run.procs.map((p) => (p.ppid === 10 ? { ...p, ppid: 90 } : p))],
    [...h.groups, ...run.groups],
  );
  const s = sampler(cgroupReader(f), { now: 0 });
  s.start("run", [90], 0);
  for (const { pid } of run.procs) fs.rmSync(path.join(f.procRoot, String(pid)), { recursive: true });
  fs.rmSync(path.join(f.cgroupRoot, run.scope), { recursive: true });
  tick(s);
  const usage = s.finish("run")!;
  assert.equal(usage.measured, true, String(usage.unmeasured));
  assert.equal(usage.unmeasured, null);
  assert.equal(usage.memoryPeakBytes, 1_800_000_000);
  assert.deepEqual(usage.leftOut, { processes: 1, memoryBytes: 45_056_000 });
  assert.equal(usage.samples, 1, "the later reading is gone");
});
