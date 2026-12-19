// The run sampler: one sample at start, then one per interval on a single
// shared unref'd timer; it keeps the peak, the last CPU, the ramp and the last
// unmeasured reason, and a gone sample changes nothing.
import { test } from "node:test";
import assert from "node:assert/strict";

import { RAMP_FRACTION, RunSampler, SAMPLE_EVERY_MS, type CgroupReader, type CgroupSample, type RunUsage } from "../src/transit/resources/index.js";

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
