// f3316fa8: the memory limits a board learns. The raise formula, the file's read and write
// (its exact text, the merge that keeps the larger limit, a malformed file, another schema),
// the host's ceiling, the limit a run launches with, the manifest copy's memory override and
// the trace's count of kills at the limit. Pure but for temp files.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parse } from "yaml";

import { applyMemoryLimitOverride } from "../src/manifestOverlay.js";
import type { LimitParameter } from "../src/transit/presetPackage/index.js";
import {
  LEARNED_LIMITS_FILE,
  LEARNED_LIMITS_SCHEMA,
  MUR_DEFAULT_CGROUP_MEMORY_BYTES,
  hostMostMemoryBytes,
  launchMemoryOf,
  learnedLimitsFile,
  raisedMemoryBytes,
  readLearnedLimits,
  wantedMemoryBytes,
  writeLearnedLimit,
} from "../src/transit/resources/index.js";
import { prepareLaunchManifest } from "../src/transit/run/modelManifest.js";
import { countMemoryLimitKills } from "../src/transit/trace/traceFile.js";

const GiB = 2 ** 30;
const MiB = 2 ** 20;
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-learned-")));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

let n = 0;
function dir(): string {
  const d = path.join(TMP, `t${++n}`);
  fs.mkdirSync(d);
  return d;
}

// ── The raise ──────────────────────────────────────────────────────────────

test("the raise: the larger of twice the limit and the peak × 1.5, rounded up to 512 MiB, at most the host's ceiling", () => {
  const cases: [limit: number, peak: number | null, ceiling: number, expected: ReturnType<typeof raisedMemoryBytes>][] = [
    [2 * GiB, 2 * GiB, 31 * GiB, { kind: "raise", toBytes: 4 * GiB }],
    // 2.85 GiB rounds up to 3 GiB.
    [1 * GiB, 2040109465, 31 * GiB, { kind: "raise", toBytes: 3 * GiB }],
    [6 * GiB, 1 * GiB, 8 * GiB, { kind: "raise", toBytes: 8 * GiB }],
    [6 * GiB, 20 * GiB, 8 * GiB, { kind: "raise", toBytes: 8 * GiB }],
    [8 * GiB, 1 * GiB, 8 * GiB, { kind: "at-host-most" }],
    [8 * GiB, null, 8 * GiB, { kind: "at-host-most" }],
    [9 * GiB, null, 8 * GiB, { kind: "at-host-most" }],
    // No peak measured: twice the limit.
    [512 * MiB, null, GiB, { kind: "raise", toBytes: GiB }],
    // A limit off the step: twice it, rounded up.
    [700 * MiB, null, 31 * GiB, { kind: "raise", toBytes: 1536 * MiB }],
  ];
  for (const [limitBytes, peakBytes, hostMostBytes, expected] of cases) {
    assert.deepEqual(raisedMemoryBytes({ limitBytes, peakBytes, hostMostBytes }), expected, `${limitBytes} ${peakBytes} ${hostMostBytes}`);
  }
  assert.equal(wantedMemoryBytes(8 * GiB, 1 * GiB), 16 * GiB, "what a limit the board leaves would want");
});

test("hostMostMemoryBytes is the total less capacity.memory_reserve, never below 0", () => {
  assert.equal(hostMostMemoryBytes({ memTotalBytes: 32 * GiB }, { memoryReserveBytes: GiB }), 31 * GiB);
  assert.equal(hostMostMemoryBytes({ memTotalBytes: 2 * GiB }, { memoryReserveBytes: GiB }), GiB);
  assert.equal(hostMostMemoryBytes({ memTotalBytes: GiB / 2 }, { memoryReserveBytes: GiB }), 0);
});

// ── The file ───────────────────────────────────────────────────────────────

test("no file is nothing learned; a write gives exactly this text, with no host, path or time", () => {
  const transit = dir();
  assert.equal(learnedLimitsFile(transit), path.join(transit, LEARNED_LIMITS_FILE));
  assert.equal(LEARNED_LIMITS_FILE, "learned-limits.json");
  assert.equal(LEARNED_LIMITS_SCHEMA, 1);
  assert.deepEqual(readLearnedLimits(transit), { ok: true, limits: { schema: 1, memory: {} } });
  const written = writeLearnedLimit(transit, "Build", "rsdlc-builder", { limitBytes: 4294967296, reachedBytes: 2147483648 });
  assert.deepEqual(written, { ok: true, file: learnedLimitsFile(transit), kept: { limitBytes: 4294967296, reachedBytes: 2147483648 } });
  assert.equal(
    fs.readFileSync(learnedLimitsFile(transit), "utf8"),
    `{
  "schema": 1,
  "memory": {
    "Build": {
      "rsdlc-builder": {
        "limitBytes": 4294967296,
        "reachedBytes": 2147483648
      }
    }
  }
}
`,
  );
  assert.deepEqual(readLearnedLimits(transit), { ok: true, limits: { schema: 1, memory: { Build: { "rsdlc-builder": { limitBytes: 4294967296, reachedBytes: 2147483648 } } } } });
  // Only the file is left: the temporary file was renamed over it.
  assert.deepEqual(fs.readdirSync(transit), [LEARNED_LIMITS_FILE]);
});

test("a merge keeps every other entry and the larger limit of the same one", () => {
  const transit = dir();
  writeLearnedLimit(transit, "Build", "rsdlc-builder", { limitBytes: 8 * GiB, reachedBytes: 4 * GiB });
  writeLearnedLimit(transit, "Review.api", "rsdlc-reviewer", { limitBytes: 2 * GiB, reachedBytes: GiB });
  // A smaller limit for the same entry is not learned.
  const smaller = writeLearnedLimit(transit, "Build", "rsdlc-builder", { limitBytes: 4 * GiB, reachedBytes: 2 * GiB });
  assert.deepEqual(smaller, { ok: true, file: learnedLimitsFile(transit), kept: { limitBytes: 8 * GiB, reachedBytes: 4 * GiB } });
  writeLearnedLimit(transit, "Build", "rsdlc-planner", { limitBytes: GiB, reachedBytes: 512 * MiB });
  const read = readLearnedLimits(transit);
  assert.ok(read.ok);
  assert.deepEqual(read.limits.memory, {
    Build: { "rsdlc-builder": { limitBytes: 8 * GiB, reachedBytes: 4 * GiB }, "rsdlc-planner": { limitBytes: GiB, reachedBytes: 512 * MiB } },
    "Review.api": { "rsdlc-reviewer": { limitBytes: 2 * GiB, reachedBytes: GiB } },
  });
  // A larger one replaces it.
  writeLearnedLimit(transit, "Build", "rsdlc-builder", { limitBytes: 16 * GiB, reachedBytes: 8 * GiB });
  const again = readLearnedLimits(transit);
  assert.ok(again.ok);
  assert.deepEqual(again.limits.memory.Build!["rsdlc-builder"], { limitBytes: 16 * GiB, reachedBytes: 8 * GiB });
});

test("a malformed file, another schema or a bad value does not read, says why, and is never overwritten", () => {
  const cases: [text: string, why: RegExp][] = [
    ["{ not json", /^it is not JSON \(/],
    ["[]", /^it is not a JSON object$/],
    ['{ "schema": 2, "memory": {} }', /^its schema is 2, and this nexus reads schema 1$/],
    ['{ "memory": {} }', /^its schema is undefined, and this nexus reads schema 1$/],
    ['{ "schema": 1, "memory": [] }', /^its memory is not an object$/],
    ['{ "schema": 1, "memory": { "Build": 3 } }', /^memory\.Build is not an object$/],
    ['{ "schema": 1, "memory": { "Build": { "c": { "limitBytes": -1, "reachedBytes": 1 } } } }', /^memory\.Build\.c\.limitBytes must be a positive whole number of bytes, got -1$/],
    ['{ "schema": 1, "memory": { "Build": { "c": { "limitBytes": 1.5, "reachedBytes": 1 } } } }', /limitBytes must be a positive whole number of bytes, got 1\.5$/],
    ['{ "schema": 1, "memory": { "Build": { "c": { "limitBytes": 1 } } } }', /^memory\.Build\.c\.reachedBytes must be a positive whole number of bytes, got undefined$/],
  ];
  for (const [text, why] of cases) {
    const transit = dir();
    fs.writeFileSync(learnedLimitsFile(transit), text);
    const read = readLearnedLimits(transit);
    assert.equal(read.ok, false, text);
    if (!read.ok) {
      assert.equal(read.file, learnedLimitsFile(transit));
      assert.match(read.why, why, text);
    }
    const write = writeLearnedLimit(transit, "Build", "c", { limitBytes: GiB, reachedBytes: GiB / 2 });
    assert.equal(write.ok, false);
    if (!write.ok) assert.match(write.why, /^it does not read, so it is not overwritten: /);
    assert.equal(fs.readFileSync(learnedLimitsFile(transit), "utf8"), text, "left as it was");
  }
  const transit = dir();
  assert.equal(writeLearnedLimit(transit, "Build", "c", { limitBytes: 0, reachedBytes: 1 }).ok, false, "a limit must be positive");
  assert.equal(fs.existsSync(learnedLimitsFile(transit)), false);
});

// ── The limit a run launches with ──────────────────────────────────────────

const AUTO: LimitParameter = {
  kind: "set",
  auto: true,
  parameter: {
    name: "build_memory_bytes",
    type: "integer",
    question: "?",
    default: 2 * GiB,
    defaultFrom: null,
    exists: null,
    contains: [],
    create: false,
    pattern: null,
    options: null,
    min: null,
    max: null,
    systemPackages: null,
    auto: "memory",
  },
};
const SET: LimitParameter = { ...AUTO, auto: false };
const EDIT: LimitParameter = { kind: "edit", why: "this manifest was changed by hand, and an install keeps it" };
const LEARNED = { schema: 1 as const, memory: { Build: { "mr-builder": { limitBytes: 4 * GiB, reachedBytes: 2 * GiB } } } };

test("launchMemoryOf: learned only for an auto limit with an entry and a known host; capped at the host; else the manifest's, else mur's default", () => {
  const base = { manifest: "/m.yaml", address: "Build", capsule: "mr-builder", declaredBytes: 2 * GiB, learned: LEARNED, hostMostBytes: 31 * GiB };
  const of = (over: Partial<Parameters<typeof launchMemoryOf>[0]>) => {
    const m = launchMemoryOf({ ...base, parameter: AUTO, ...over });
    return [m.bytes, m.source];
  };
  assert.deepEqual(of({}), [4 * GiB, "learned"]);
  assert.deepEqual(of({ hostMostBytes: 3 * GiB }), [3 * GiB, "learned-capped"]);
  assert.deepEqual(of({ hostMostBytes: 4 * GiB }), [4 * GiB, "learned"]);
  assert.deepEqual(of({ hostMostBytes: null }), [2 * GiB, "auto"], "an unknown host leaves the auto value");
  assert.deepEqual(of({ learned: null }), [2 * GiB, "auto"]);
  assert.deepEqual(of({ address: "Build.api" }), [2 * GiB, "auto"], "an entry is per address");
  assert.deepEqual(of({ capsule: "other" }), [2 * GiB, "auto"], "and per capsule");
  assert.deepEqual(of({ capsule: null }), [2 * GiB, "auto"]);
  assert.deepEqual(of({ parameter: SET }), [2 * GiB, "set"], "a --set limit is never replaced");
  assert.deepEqual(of({ parameter: EDIT }), [2 * GiB, "manifest"]);
  assert.deepEqual(of({ declaredBytes: null, parameter: EDIT }), [MUR_DEFAULT_CGROUP_MEMORY_BYTES, "default"]);
  const full = launchMemoryOf({ ...base, parameter: AUTO });
  assert.deepEqual({ manifest: full.manifest, declaredBytes: full.declaredBytes, capsule: full.capsule }, { manifest: "/m.yaml", declaredBytes: 2 * GiB, capsule: "mr-builder" });
});

// ── The manifest copy ──────────────────────────────────────────────────────

const MANIFEST = `# the builder
name: mr-builder
version: "0.1.0"
inference:
  model: claude-sonnet-4-5
capabilities:
  network: true
  resources:
    cgroup_memory_bytes: 2147483648 # auto
    cgroup_cpu_percent: 200
`;

test("applyMemoryLimitOverride sets cgroup_memory_bytes and keeps every other key and comment; refuses what is not a mapping", () => {
  const out = applyMemoryLimitOverride(MANIFEST, 4 * GiB);
  assert.equal(out.changed, true);
  assert.deepEqual(parse(out.text), {
    name: "mr-builder",
    version: "0.1.0",
    inference: { model: "claude-sonnet-4-5" },
    capabilities: { network: true, resources: { cgroup_memory_bytes: 4 * GiB, cgroup_cpu_percent: 200 } },
  });
  assert.match(out.text, /^# the builder$/m);
  assert.deepEqual(applyMemoryLimitOverride(MANIFEST, 2 * GiB), { text: MANIFEST, changed: false });
  assert.deepEqual(parse(applyMemoryLimitOverride("name: x\n", GiB).text), { name: "x", capabilities: { resources: { cgroup_memory_bytes: GiB } } });
  assert.deepEqual(parse(applyMemoryLimitOverride("name: x\ncapabilities:\n", GiB).text), { name: "x", capabilities: { resources: { cgroup_memory_bytes: GiB } } });
  assert.deepEqual(parse(applyMemoryLimitOverride("name: x\ncapabilities:\n  resources:\n", GiB).text), { name: "x", capabilities: { resources: { cgroup_memory_bytes: GiB } } });
  assert.equal(applyMemoryLimitOverride("name: x\ncapabilities: [1]\n", GiB).refused, "manifest's capabilities is not a mapping, so its memory limit cannot be set");
  assert.equal(
    applyMemoryLimitOverride("name: x\ncapabilities:\n  resources: lots\n", GiB).refused,
    "manifest's capabilities.resources is not a mapping, so its memory limit cannot be set",
  );
  assert.match(applyMemoryLimitOverride("name: [x\n", GiB).refused!, /^manifest is not valid YAML/);
});

test("prepareLaunchManifest writes one copy beside the manifest with both the model and the memory limit, and never writes the manifest", () => {
  const d = dir();
  const manifest = path.join(d, "murmur.yaml");
  fs.writeFileSync(manifest, MANIFEST);
  const both = prepareLaunchManifest(manifest, { inference: { model: "claude-haiku-4-5", effort: null, thinking: null }, memoryBytes: 4 * GiB });
  assert.ok(both.ok && both.copy);
  assert.match(path.basename(both.manifestPath), /^murmur\.nexus-model-[0-9a-f]{12}\.yaml$/);
  assert.equal(path.dirname(both.manifestPath), d);
  const copy = parse(fs.readFileSync(both.manifestPath, "utf8")) as { inference: { model: string }; capabilities: { resources: Record<string, unknown> } };
  assert.equal(copy.inference.model, "claude-haiku-4-5");
  assert.equal(copy.capabilities.resources.cgroup_memory_bytes, 4 * GiB);
  assert.equal(fs.readFileSync(manifest, "utf8"), MANIFEST);

  const memoryOnly = prepareLaunchManifest(manifest, { inference: null, memoryBytes: 4 * GiB });
  assert.ok(memoryOnly.ok && memoryOnly.copy);
  assert.notEqual(memoryOnly.manifestPath, both.manifestPath);
  assert.equal((parse(fs.readFileSync(memoryOnly.manifestPath, "utf8")) as typeof copy).inference.model, "claude-sonnet-4-5");
  // The same limit again reuses the same copy; the declared limit needs none.
  assert.deepEqual(prepareLaunchManifest(manifest, { inference: null, memoryBytes: 4 * GiB }), memoryOnly);
  const same = prepareLaunchManifest(manifest, { inference: null, memoryBytes: 2 * GiB });
  assert.ok(same.ok && !same.copy && same.manifestPath === manifest);
  const refused = prepareLaunchManifest(path.join(d, "absent.yaml"), { inference: null, memoryBytes: GiB });
  assert.equal(refused.ok, false);
});

// ── The trace ──────────────────────────────────────────────────────────────

test("countMemoryLimitKills counts every line whose resource_limit is cgroup_memory_bytes, whatever its event_type; null without a file", async () => {
  const d = dir();
  fs.writeFileSync(
    path.join(d, "trace.jsonl"),
    [
      JSON.stringify({ event_type: "session_start" }),
      JSON.stringify({ event_type: "shell", exit_code: 137, resource_limit: "cgroup_memory_bytes" }),
      JSON.stringify({ event_type: "background_command_completed", resource_limit: "cgroup_memory_bytes" }),
      JSON.stringify({ event_type: "shell", exit_code: 137, resource_limit: "cgroup_pids_max" }),
      JSON.stringify({ event_type: "shell", detail: { resource_limit: "cgroup_memory_bytes" } }),
      '{"event_type":"shell","resource_limit":"cgroup_memory_bytes"', // cut short: skipped
    ].join("\n"),
  );
  assert.equal(await countMemoryLimitKills(d), 2);
  const empty = dir();
  fs.writeFileSync(path.join(empty, "trace.jsonl"), "");
  assert.equal(await countMemoryLimitKills(empty), 0);
  assert.equal(await countMemoryLimitKills(path.join(TMP, "no-such-records")), null);
  assert.equal(await countMemoryLimitKills(path.join(empty, "trace.jsonl")), null, "a records dir that is a file");
});
