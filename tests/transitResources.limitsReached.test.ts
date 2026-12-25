// The figures of `limits reached` (src/transit/resources/limitsReached.ts): what a
// `resources_used` may hold, the limit suggested for a peak, and the sums over a stage's runs.
import { test } from "node:test";
import assert from "node:assert/strict";

import { RECORDED_LIMITS, limitsReached, parseResourcesUsed, suggestLimit, type KeyFigures, type ResourcesUsed } from "../src/transit/resources/index.js";

const MiB = 2 ** 20;
const GiB = 2 ** 30;

test("parseResourcesUsed copies peak and limit alone, keeps a measured zero and takes a limit above 2^53", () => {
  const given = { cgroup_memory_bytes: { peak: 0, limit: 2 ** 60, unit: "bytes" }, x: { peak: 3, limit: null } };
  const used = parseResourcesUsed(given);
  assert.deepEqual(used, { cgroup_memory_bytes: { peak: 0, limit: 2 ** 60 }, x: { peak: 3, limit: null } });
  assert.notEqual(used.x, given.x);
  assert.deepEqual(parseResourcesUsed({}), {});
});

test("parseResourcesUsed refuses anything else with a TypeError that says which part", () => {
  const refused: [unknown, string][] = [
    ...[null, undefined, [], "x", 1].map((v): [unknown, string] => [v, "resources_used is not an object"]),
    ...["", "Peak", "1x", "a-b", "a\u001b[2J", "a".repeat(65)].map((k): [unknown, string] => [{ [k]: { peak: 1, limit: 1 } }, "resources_used has a key that is not the name of a limit"]),
    ...[-1, 1.5, "1", null, undefined, Infinity, NaN].map((peak): [unknown, string] => [{ k: { peak, limit: 1 } }, "resources_used.k has no valid peak"]),
    [{ k: null }, "resources_used.k has no valid peak"],
    [{ k: 5 }, "resources_used.k has no valid peak"],
    ...[-1, 1.5, "1", undefined, Infinity].map((limit): [unknown, string] => [{ k: { peak: 1, limit } }, "resources_used.k has no valid limit"]),
  ];
  for (const [value, message] of refused) assert.throws(() => parseResourcesUsed(value), { name: "TypeError", message }, JSON.stringify(value));
  assert.deepEqual(parseResourcesUsed({ ["a".repeat(64)]: { peak: 1, limit: 1 } }), { ["a".repeat(64)]: { peak: 1, limit: 1 } });
});

test("suggestLimit: the peak × 1.5, up to a whole step of the key's unit, at least one", () => {
  const cases: [string, number, number][] = [
    ["workdir_max_bytes", 0, 512 * MiB],
    ["workdir_max_bytes", 314572800, 512 * MiB],
    ["cgroup_memory_bytes", GiB, 1536 * MiB],
    ["cgroup_memory_bytes", GiB + 1, 2 * GiB],
    ["cgroup_cpu_percent", 0, 50],
    ["cgroup_cpu_percent", 140, 250],
    ["cgroup_pids_max", 0, 32],
    ["cgroup_pids_max", 62, 96],
    ["cgroup_pids_max", 64, 96],
    ["open_files", 0, 1],
    ["open_files", 5, 8],
  ];
  for (const [key, peak, want] of cases) assert.equal(suggestLimit(key, peak), want, `${key} ${peak}`);
});

const none = (peakIs: KeyFigures["peakIs"] = "largest"): KeyFigures => ({
  runs: 0,
  averagePeak: null,
  largestPeak: null,
  lowestLimit: null,
  highestLimit: null,
  runsWithoutLimit: 0,
  suggestedLimit: null,
  peakIs,
});
const run = (used: ResourcesUsed, member: string | null = "lead") => ({ resourcesUsed: [{ member, used }] });

test("limitsReached: no rows, and rows with no figures", () => {
  assert.deepEqual(limitsReached([]), { runs: 0, recorded: 0, members: [] });
  assert.deepEqual(limitsReached([{ resourcesUsed: null }, { resourcesUsed: null }]), { runs: 2, recorded: 0, members: [] });
});

test("limitsReached: an absent key is never a zero, a measured zero counts, limits that differ and a run without one", () => {
  const got = limitsReached([
    run({ workdir_max_bytes: { peak: 0, limit: 4 * GiB }, cgroup_pids_max: { peak: 5, limit: null } }),
    { resourcesUsed: null },
    run({ workdir_max_bytes: { peak: 3, limit: 2 * GiB }, cgroup_cpu_percent: { peak: 90, limit: 200 } }),
    run({ workdir_max_bytes: { peak: 1, limit: null } }),
  ]);
  assert.deepEqual([got.runs, got.recorded, got.members.length], [4, 3, 1]);
  const [lead] = got.members;
  assert.equal(lead!.recorded, 3);
  assert.deepEqual(Object.keys(lead!.keys), RECORDED_LIMITS);
  assert.deepEqual(lead!.keys, {
    workdir_max_bytes: { runs: 3, averagePeak: 1, largestPeak: 3, lowestLimit: 2 * GiB, highestLimit: 4 * GiB, runsWithoutLimit: 1, suggestedLimit: 512 * MiB, peakIs: "largest" },
    cgroup_memory_bytes: none(),
    cgroup_cpu_percent: { runs: 1, averagePeak: 90, largestPeak: 90, lowestLimit: 200, highestLimit: 200, runsWithoutLimit: 0, suggestedLimit: 150, peakIs: "session-average" },
    cgroup_pids_max: { runs: 1, averagePeak: 5, largestPeak: 5, lowestLimit: null, highestLimit: null, runsWithoutLimit: 1, suggestedLimit: 32, peakIs: "largest" },
  });
  assert.deepEqual(limitsReached([run({ open_files: { peak: 1, limit: 1 } })]).members[0]!.keys.cgroup_cpu_percent, none("session-average"));
});

test("limitsReached: a key this nexus does not know comes after the known ones, sorted; one named like an inherited property is only counted where it is", () => {
  const got = limitsReached([run({ zeta: { peak: 1, limit: 1 }, cgroup_pids_max: { peak: 1, limit: 1 } }), run({ constructor: { peak: 2, limit: null } } as unknown as ResourcesUsed)]);
  const { keys } = got.members[0]!;
  assert.deepEqual(Object.keys(keys), [...RECORDED_LIMITS, "constructor", "zeta"]);
  assert.deepEqual([keys.constructor, keys.zeta].map((k) => (k as unknown as KeyFigures).runs), [1, 1]);
});

test("limitsReached: two members, in the order first seen, each with its own runs", () => {
  const lead = { member: "lead", used: { cgroup_pids_max: { peak: 10, limit: 64 } } };
  const worker = { member: "worker", used: { cgroup_pids_max: { peak: 20, limit: 32 } } };
  const got = limitsReached([{ resourcesUsed: [worker] }, { resourcesUsed: [lead, worker] }, { resourcesUsed: null }]);
  assert.deepEqual([got.runs, got.recorded], [3, 2]);
  assert.deepEqual(got.members.map((m) => [m.member, m.recorded, m.keys.cgroup_pids_max!.largestPeak]), [["worker", 2, 20], ["lead", 1, 10]]);
});
