// The maths behind `suggested limits` of `nexus transit capacity`: the largest measured
// peak with headroom, rounded up, within a parameter's bounds and the host.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CPU_LIMIT_STEP_PERCENT,
  LIMIT_HEADROOM,
  MEMORY_LIMIT_STEP_BYTES,
  REACHED_LIMIT_FRACTION,
  measuredPeaks,
  reachedLimit,
  suggestCpuPercent,
  suggestMemoryBytes,
  type ProfileRun,
} from "../src/transit/resources/index.js";

const MiB = 2 ** 20;
const GiB = 2 ** 30;

function run(over: Partial<ProfileRun> = {}): ProfileRun {
  return { startedAt: 0, endedAt: 10_000, memoryPeakBytes: 1e9, cpuUsec: 10_000_000, rampMs: null, unmeasured: null, ...over };
}
const UNMEASURED = run({ memoryPeakBytes: null, cpuUsec: null, unmeasured: "not sampled" });

test("the constants: 1.5 times the peak, steps of 512 MiB and half a core, 95% is reached", () => {
  assert.deepEqual([LIMIT_HEADROOM, MEMORY_LIMIT_STEP_BYTES, CPU_LIMIT_STEP_PERCENT, REACHED_LIMIT_FRACTION], [1.5, 512 * MiB, 50, 0.95]);
});

test("memory: the peak with headroom, rounded up to the next 512 MiB", () => {
  assert.deepEqual(suggestMemoryBytes(2_000_000_000), { value: 3221225472, bound: null });
  assert.deepEqual(suggestMemoryBytes(GiB), { value: 1.5 * GiB, bound: null }, "a whole step stays");
  assert.deepEqual(suggestMemoryBytes(GiB + 1), { value: 2 * GiB, bound: null });
  assert.deepEqual(suggestMemoryBytes(0), { value: 512 * MiB, bound: null }, "never a limit of 0");
});

test("cpu: the peak with headroom, rounded up to the next half core, at least one step", () => {
  assert.deepEqual(suggestCpuPercent(1500), { value: 250, bound: null });
  assert.deepEqual(suggestCpuPercent(1000), { value: 150, bound: null }, "a whole step stays");
  assert.deepEqual(suggestCpuPercent(1001), { value: 200, bound: null });
  assert.deepEqual(suggestCpuPercent(0), { value: 50, bound: null });
});

test("bounds: the last one that changed the value is named; one that changed nothing is not", () => {
  assert.deepEqual(suggestMemoryBytes(2e9, { min: GiB, max: 2 * GiB }), { value: 2 * GiB, bound: "max" });
  assert.deepEqual(suggestMemoryBytes(2e8, { min: GiB, max: 2 * GiB }), { value: GiB, bound: "min" });
  assert.deepEqual(suggestMemoryBytes(2e9, { min: GiB, max: 3 * GiB }), { value: 3 * GiB, bound: null });
  assert.deepEqual(suggestMemoryBytes(2e9, { min: null, max: null }), { value: 3 * GiB, bound: null });
  assert.deepEqual(suggestCpuPercent(1500, { bounds: { min: 50, max: 225 } }), { value: 225, bound: "max" });
  assert.deepEqual(suggestCpuPercent(100, { bounds: { min: 75, max: 225 } }), { value: 75, bound: "min" });
});

test("cpu: no more than the host has, and the parameter's bounds come after the host's", () => {
  assert.deepEqual(suggestCpuPercent(3900, { vcpus: 4 }), { value: 400, bound: "host" });
  assert.deepEqual(suggestCpuPercent(2500, { vcpus: 4 }), { value: 400, bound: null }, "exactly the host");
  assert.deepEqual(suggestCpuPercent(3900, { vcpus: null }), { value: 600, bound: null });
  assert.deepEqual(suggestCpuPercent(3900, { vcpus: 4, bounds: { min: 50, max: 300 } }), { value: 300, bound: "max" });
  assert.deepEqual(suggestCpuPercent(3900, { vcpus: 4, bounds: { min: 50, max: 6400 } }), { value: 400, bound: "host" });
  assert.deepEqual(suggestCpuPercent(900, { vcpus: 1, bounds: { min: 200, max: null } }), { value: 200, bound: "min" });
});

test("a peak at 95% of the limit reached it; without a limit nothing is reached", () => {
  assert.equal(reachedLimit(95, 100), true);
  assert.equal(reachedLimit(94.9, 100), false);
  assert.equal(reachedLimit(120, 100), true);
  assert.equal(reachedLimit(1e12, null), false);
});

test("measuredPeaks: the largest of each figure over the measured rows alone", () => {
  assert.equal(measuredPeaks([]), null);
  assert.equal(measuredPeaks([UNMEASURED]), null);
  assert.deepEqual(
    measuredPeaks([
      run({ memoryPeakBytes: 2e9, peakCoresMilli: 700 }),
      UNMEASURED,
      run({ memoryPeakBytes: 1e9, cpuUsec: 25_000_000, peakCoresMilli: 3200 }),
    ]),
    { runs: 2, memoryPeakBytes: 2e9, coreRuns: 2, peakCoresMilli: 3200, averageCores: 2.5 },
  );
});

test("measuredPeaks: rows without a cores peak are counted apart; a peak of 0 is a peak", () => {
  assert.deepEqual(measuredPeaks([run(), run({ peakCoresMilli: 1200 }), run({ peakCoresMilli: null })]), {
    runs: 3,
    memoryPeakBytes: 1e9,
    coreRuns: 1,
    peakCoresMilli: 1200,
    averageCores: 1,
  });
  assert.equal(measuredPeaks([run()])!.peakCoresMilli, null);
  assert.deepEqual([measuredPeaks([run({ peakCoresMilli: 0 })])!.coreRuns, measuredPeaks([run({ peakCoresMilli: 0 })])!.peakCoresMilli], [1, 0]);
});
