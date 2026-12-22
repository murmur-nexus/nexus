// f3316fa8: the memory limits a board learns. The raise formula, the file's read and write
// (its exact text, the merge that keeps the larger limit, a malformed file, another schema),
// the host's ceiling, the limit a run launches with, the memory override and the launch copy of the roster, and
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
import { LAUNCH_ROSTER_PREFIX, prepareLaunchRoster } from "../src/transit/run/launchRoster.js";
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

test("prepareLaunchRoster: a private copy under the temp folder with the lead's limit, links to the rest, reused by content; the project is never written", () => {
  const d = dir();
  const tmp = dir();
  const lead = path.join(d, "capsules", "builder");
  const helper = path.join(d, "capsules", "helper");
  for (const folder of [lead, helper]) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "murmur.yaml"), MANIFEST);
    fs.writeFileSync(path.join(folder, "murmur.lock"), "lock_version: 3\nartifacts:\n");
  }
  fs.writeFileSync(path.join(lead, "instructions.md"), "Build it.\n");
  const rosterDir = path.join(d, "rosters", "build");
  fs.mkdirSync(rosterDir, { recursive: true });
  const rosterFile = path.join(rosterDir, "roster.yaml");
  const rosterText =
    "# the team\nroster_version: 1\nmembers:\n  - name: builder\n    source: ../../capsules/builder\n    entry: true\n" +
    "  - name: helper\n    source: ../../capsules/helper\n";
  fs.writeFileSync(rosterFile, rosterText);
  const unchanged = () => {
    assert.equal(fs.readFileSync(rosterFile, "utf8"), rosterText);
    for (const folder of [lead, helper]) assert.equal(fs.readFileSync(path.join(folder, "murmur.yaml"), "utf8"), MANIFEST);
  };

  const copy = prepareLaunchRoster(rosterFile, { leadMemoryBytes: 4 * GiB }, { tmpDir: tmp });
  assert.ok(copy.ok, JSON.stringify(copy));
  assert.equal(copy.reused, false);
  assert.match(path.basename(copy.dir), new RegExp(`^${LAUNCH_ROSTER_PREFIX}[0-9a-f]{24}$`));
  assert.equal(path.dirname(copy.dir), tmp);
  assert.equal(fs.statSync(copy.dir).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(tmp), [path.basename(copy.dir)], "no temporary folder is left");
  assert.equal(copy.rosterDir, path.join(copy.dir, "roster"));
  assert.equal(copy.rosterFile, path.join(copy.dir, "roster", "roster.yaml"));

  // The roster points each member at its copy; the lead's manifest carries the limit, the helper's is as written.
  const members = (parse(fs.readFileSync(copy.rosterFile, "utf8")) as { members: { name: string; source: string }[] }).members;
  assert.deepEqual(members.map((m) => [m.name, m.source]), [["builder", "../members/builder"], ["helper", "../members/helper"]]);
  const leadCopy = parse(fs.readFileSync(path.join(copy.dir, "members", "builder", "murmur.yaml"), "utf8")) as { capabilities: { resources: Record<string, unknown> } };
  assert.equal(leadCopy.capabilities.resources.cgroup_memory_bytes, 4 * GiB);
  assert.equal(fs.readFileSync(path.join(copy.dir, "members", "helper", "murmur.yaml"), "utf8"), MANIFEST);
  // Every other entry of a member's folder is a link to the original.
  for (const name of ["murmur.lock", "instructions.md"]) {
    const link = path.join(copy.dir, "members", "builder", name);
    assert.ok(fs.lstatSync(link).isSymbolicLink(), name);
    assert.equal(fs.readlinkSync(link), path.join(lead, name));
  }
  unchanged();

  // The same limit again reuses the copy; another limit is another copy.
  assert.deepEqual(prepareLaunchRoster(rosterFile, { leadMemoryBytes: 4 * GiB }, { tmpDir: tmp }), { ...copy, reused: true });
  const other = prepareLaunchRoster(rosterFile, { leadMemoryBytes: 8 * GiB }, { tmpDir: tmp });
  assert.ok(other.ok && other.dir !== copy.dir);

  // A copy folder that is not this user's private folder is not reused.
  fs.chmodSync(copy.dir, 0o755);
  const loose = prepareLaunchRoster(rosterFile, { leadMemoryBytes: 4 * GiB }, { tmpDir: tmp });
  assert.deepEqual(loose, { ok: false, reason: `${copy.dir} is there and is not a launch copy this user made (a folder of its own, mode 0700)` });
});

test("prepareLaunchRoster refuses an installed member and a member folder with no murmur.lock, saying why", () => {
  const d = dir();
  fs.mkdirSync(path.join(d, "capsule"));
  fs.writeFileSync(path.join(d, "capsule", "murmur.yaml"), MANIFEST);
  const roster = (text: string) => {
    fs.writeFileSync(path.join(d, "roster.yaml"), `roster_version: 1\nmembers:\n${text}`);
    return path.join(d, "roster.yaml");
  };
  const unlocked = roster("  - name: builder\n    source: capsule\n    entry: true\n");
  assert.deepEqual(prepareLaunchRoster(unlocked, { leadMemoryBytes: GiB }, { tmpDir: dir() }), {
    ok: false,
    reason: `${unlocked}: member builder: ${path.join(d, "capsule")} holds no murmur.lock, which the launch copy links; run mur install in ${path.join(d, "capsule")}`,
  });
  const installed = roster("  - name: judge\n    capsule: local/judge\n    version: 0.1.0\n    entry: true\n");
  assert.deepEqual(prepareLaunchRoster(installed, { leadMemoryBytes: GiB }, { tmpDir: dir() }), {
    ok: false,
    reason: `${installed}: member judge: is the installed capsule local/judge@0.1.0, and a launch copy carries source: members only`,
  });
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

test("raisableLeadManifest: the lead's manifest when every member is a source: member; null with an installed member or a roster that does not read", async () => {
  const { raisableLeadManifest } = await import("../src/transit/run/launchMemory.js");
  const root = dir();
  for (const name of ["lead", "helper"]) {
    fs.mkdirSync(path.join(root, name));
    fs.writeFileSync(path.join(root, name, "murmur.yaml"), `name: local/${name}\nversion: 0.1.0\n`);
  }
  const roster = (name: string, members: string) => {
    const folder = path.join(root, "rosters", name);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "roster.yaml"), `roster_version: 1\nmembers:\n${members}`);
    return { kind: "roster" as const, dir: folder, file: path.join(folder, "roster.yaml") };
  };
  const sources = roster("sources", "  - name: helper\n    source: ../../helper\n  - name: lead\n    source: ../../lead\n    entry: true\n");
  assert.equal(raisableLeadManifest(sources), path.join(root, "lead", "murmur.yaml"), "the entry member's, not the first's");
  const mixed = roster("mixed", "  - name: lead\n    source: ../../lead\n    entry: true\n  - name: other\n    capsule: local/other\n    version: 1.0.0\n");
  assert.equal(raisableLeadManifest(mixed), null, "a roster with an installed member gets no raise");
  const installedLead = roster("installed", "  - name: lead\n    capsule: local/lead\n    version: 1.0.0\n    entry: true\n");
  assert.equal(raisableLeadManifest(installedLead), null);
  assert.equal(raisableLeadManifest({ kind: "roster", dir: root, file: path.join(root, "nope.yaml") }), null);
});
