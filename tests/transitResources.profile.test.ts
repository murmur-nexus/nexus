// The expected need of a run: the stage's expected_memory or the caps until
// three runs are measured, then the
// 90th percentile (nearest rank) of the newest twenty; spacing set or learned.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  INSTALLED_CAPS_NOTE,
  MUR_DEFAULT_CGROUP_MEMORY_BYTES,
  PROFILE_MIN_RUNS,
  PROFILE_PERCENTILE,
  PROFILE_WINDOW,
  expectedDemand,
  percentile,
  type Caps,
  type ProfileRun,
} from "../src/transit/resources/index.js";

const CAPS: Caps = { memoryBytes: 4 * 2 ** 30, cores: 1 };
const KEY = { address: "Work", capsuleKey: "manifest:abc" };

/** A measured run of 10 s: `peak` bytes, `cores` average cores, `ramp` ms. */
function run(peak: number, opts: { cores?: number; ramp?: number | null; address?: string; capsuleKey?: string } = {}): ProfileRun {
  const seconds = 10;
  return {
    address: opts.address ?? KEY.address,
    capsuleKey: opts.capsuleKey ?? KEY.capsuleKey,
    startedAt: 1_000_000,
    endedAt: 1_000_000 + seconds * 1000,
    memoryPeakBytes: peak,
    cpuUsec: Math.round((opts.cores ?? 1) * seconds * 1e6),
    rampMs: opts.ramp === undefined ? null : opts.ramp,
    unmeasured: null,
  };
}

function unmeasured(reason = "cgroup /x also holds pid 7 (sleep 60), which is not part of this run"): ProfileRun {
  return { ...run(0), memoryPeakBytes: null, cpuUsec: null, rampMs: null, unmeasured: reason };
}

test("the constants are 3 runs, a window of 20, the 90th percentile", () => {
  assert.deepEqual([PROFILE_MIN_RUNS, PROFILE_WINDOW, PROFILE_PERCENTILE], [3, 20, 0.9]);
});

test("percentile is nearest rank: the value at ceil(p·n) − 1 of the sorted values", () => {
  assert.equal(percentile([], 0.9), null);
  assert.equal(percentile([5], 0.9), 5);
  assert.equal(percentile([3, 1, 2], 0.9), 3);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9), 9);
  assert.equal(percentile([10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 11], 0.9), 10, "ceil(9.9) − 1 = 9: the tenth smallest");
  assert.equal(percentile(Array.from({ length: 20 }, (_, i) => i + 1), 0.9), 18);
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2);
});

test("with 0, 1 or 2 measured runs the demand is the caps; at 3 it is measured", () => {
  for (const n of [0, 1, 2]) {
    const d = expectedDemand({ caps: CAPS, profiles: Array.from({ length: n }, () => run(1.2e9)), spacingSetting: null, key: KEY });
    assert.equal(d.source, "caps", `${n} runs`);
    assert.equal(d.memoryBytes, CAPS.memoryBytes);
    assert.equal(d.cores, CAPS.cores);
    assert.equal(d.measuredRuns, n);
  }
  const d = expectedDemand({ caps: CAPS, profiles: [run(1.2e9, { cores: 0.5 }), run(1.0e9, { cores: 0.25 }), run(1.1e9, { cores: 2 })], spacingSetting: null, key: KEY });
  assert.equal(d.source, "measured");
  assert.equal(d.memoryBytes, 1.2e9);
  assert.equal(d.cores, 2);
  assert.equal(d.measuredRuns, 3);
});

test("the caps' note travels with a caps demand, not with a measured one", () => {
  const caps = { ...CAPS, note: INSTALLED_CAPS_NOTE };
  assert.equal(expectedDemand({ caps, profiles: [], spacingSetting: null }).note, caps.note);
  assert.equal(expectedDemand({ caps, profiles: [run(1), run(1), run(1)], spacingSetting: null }).note, undefined);
});

test("only the newest 20 measured runs count", () => {
  // Newest first: 20 runs of 1 GB, then 10 older runs of 9 GB that fall outside the window.
  const profiles = [...Array.from({ length: 20 }, () => run(1e9)), ...Array.from({ length: 10 }, () => run(9e9))];
  const d = expectedDemand({ caps: CAPS, profiles, spacingSetting: null, key: KEY });
  assert.equal(d.memoryBytes, 1e9);
  assert.equal(d.measuredRuns, 20);
});

test("rows of another address or capsule, and unmeasured rows, are ignored", () => {
  const profiles = [
    run(9e9, { address: "Review" }),
    run(9e9, { capsuleKey: "manifest:other" }),
    unmeasured(),
    run(1e9),
    unmeasured(),
    run(2e9),
  ];
  const d = expectedDemand({ caps: CAPS, profiles, spacingSetting: null, key: KEY });
  assert.equal(d.source, "caps", "two measured runs of this key are not enough");
  assert.equal(d.measuredRuns, 2);
  const three = expectedDemand({ caps: CAPS, profiles: [...profiles, run(1.5e9)], spacingSetting: null, key: KEY });
  assert.equal(three.source, "measured");
  assert.equal(three.memoryBytes, 2e9);
});

test("spacing: a setting wins (0 is none), else learned from 3 ramps, else null", () => {
  const ramped = [run(1e9, { ramp: 10_000 }), run(1e9, { ramp: 30_000 }), run(1e9, { ramp: 20_000 })];
  const set = expectedDemand({ caps: CAPS, profiles: ramped, spacingSetting: 45, key: KEY });
  assert.deepEqual([set.spacingMs, set.spacingSource], [45_000, "setting"]);
  const zero = expectedDemand({ caps: CAPS, profiles: ramped, spacingSetting: 0, key: KEY });
  assert.deepEqual([zero.spacingMs, zero.spacingSource], [0, "setting"]);
  const learned = expectedDemand({ caps: CAPS, profiles: ramped, spacingSetting: null, key: KEY });
  assert.deepEqual([learned.spacingMs, learned.spacingSource, learned.spacingRuns], [30_000, "learned", 3]);
  const tooFew = expectedDemand({ caps: CAPS, profiles: [run(1e9, { ramp: 10_000 }), run(1e9, { ramp: 5 }), run(1e9)], spacingSetting: null, key: KEY });
  assert.deepEqual([tooFew.spacingMs, tooFew.spacingSource], [null, null]);
  const none = expectedDemand({ caps: CAPS, profiles: [], spacingSetting: null });
  assert.equal(none.spacingMs, null);
});

test("expected_memory replaces the caps' memory until three runs are measured, and the caps' cores stay", () => {
  const GiB = 2 ** 30;
  const big: Caps = { memoryBytes: 16 * GiB, cores: 2 };
  for (const n of [0, 1, 2]) {
    const d = expectedDemand({ caps: big, profiles: Array.from({ length: n }, () => run(1.2e9)), spacingSetting: null, memorySetting: 6 * GiB, key: KEY });
    assert.deepEqual([d.memoryBytes, d.cores, d.source, d.measuredRuns], [6442450944, 2, "setting", n], `${n} runs`);
  }
  const measured = expectedDemand({
    caps: big,
    profiles: [run(1.2e9), run(1.0e9), run(1.1e9)],
    spacingSetting: null,
    memorySetting: 6 * GiB,
    key: KEY,
  });
  assert.deepEqual([measured.memoryBytes, measured.source], [1.2e9, "measured"]);

  // A roster's caps are per member; the setting is the whole run's figure.
  const roster: Caps = { memoryBytes: 2 * MUR_DEFAULT_CGROUP_MEMORY_BYTES, cores: 2, note: "per member" };
  const team = expectedDemand({ caps: roster, profiles: [], spacingSetting: null, memorySetting: 3 * GiB, key: KEY });
  assert.deepEqual([team.memoryBytes, team.cores, team.source, team.note], [3 * GiB, 2, "setting", undefined]);
  assert.equal(expectedDemand({ caps: roster, profiles: [], spacingSetting: null, memorySetting: null }).source, "caps", "null is unset");
});
