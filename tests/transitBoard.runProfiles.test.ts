// Content migration 9, run profiles: on a fresh board and on one made before it;
// recorded and listed newest first per (address, capsule); measured values and
// an unmeasured reason exclude each other; a card's deletion keeps its rows.
// Content migration 14, run profile scope: whether a measured run was counted
// as its whole Murmur scope. Content migration 15, run peak cores: the most CPU a
// measured run used between two samples. Content migration 16, run profile left
// out: the processes of a measured run its figures do not count, and their memory.
// Content migration 17, run resources used: what each session of a run reached of its
// limits, as mur recorded it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { boardPaths, openBoard, type NewRunProfile } from "../src/transit/board/index.js";
import { CONTENT_MIGRATIONS } from "../src/transit/board/migrations.js";
import { openDoltliteFile } from "../src/transit/board/doltliteFile.js";
import { initializeContentFile } from "../src/transit/board/doltliteContentStore.js";
import { fakeClock, makeProject, rawExec } from "./support/transitBoard.js";

const T0 = 1_790_000_000_000;

function profile(cardId: string, overrides: Partial<NewRunProfile> = {}): NewRunProfile {
  return {
    cardId,
    stage: "Work",
    address: "Work",
    capsuleKey: "manifest:abc",
    runId: "ses_1",
    fence: 1,
    startedAt: T0,
    endedAt: T0 + 60_000,
    memoryPeakBytes: 1_200_000_000,
    cpuUsec: 30_000_000,
    rampMs: 12_000,
    unmeasured: null,
    ...overrides,
  };
}

test("migration 9 is run profiles", () => {
  const m = CONTENT_MIGRATIONS[8]!;
  assert.deepEqual([m.version, m.name], [9, "run profiles"]);
  assert.match(m.sql, /CREATE INDEX run_profiles_by_address ON run_profiles \(address, capsule_key, ended_at\)/);
});

test("a fresh board has run_profiles; profiles list newest first per address and capsule, with a limit", async () => {
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: makeProject("run-profiles"), clock });
  try {
    const [content] = await board.describeSchema();
    const table = content.tables.find((t) => t.name === "run_profiles");
    assert.ok(table?.strict, "run_profiles is STRICT");
    const cardId = await board.write((tx) => tx.createCard({ title: "c", stage: "Work" }).cardId);
    const recorded = await board.recordRunProfile(profile(cardId));
    assert.match(recorded.profileId, /^prf_[0-9a-f]{32}$/);
    assert.deepEqual({ ...recorded, profileId: "x" }, { ...profile(cardId), profileId: "x", wholeScope: null, peakCoresMilli: null, leftOutProcesses: null, leftOutBytes: null, resourcesUsed: null });
    await board.recordRunProfile(profile(cardId, { endedAt: T0 + 120_000, runId: "ses_2", fence: 2 }));
    await board.recordRunProfile(profile(cardId, { endedAt: T0 + 90_000, runId: "ses_3", fence: 3, memoryPeakBytes: null, cpuUsec: null, rampMs: null, unmeasured: "not sampled" }));
    await board.recordRunProfile(profile(cardId, { endedAt: T0 + 200_000, address: "Review", runId: "ses_4" }));
    await board.recordRunProfile(profile(cardId, { endedAt: T0 + 300_000, capsuleKey: "manifest:other", runId: "ses_5" }));

    const listed = await board.listRunProfiles({ address: "Work", capsuleKey: "manifest:abc" });
    assert.deepEqual(listed.map((p) => p.runId), ["ses_2", "ses_3", "ses_1"]);
    assert.equal(listed[1]!.unmeasured, "not sampled");
    assert.deepEqual((await board.listRunProfiles({ address: "Work", capsuleKey: "manifest:abc", limit: 2 })).map((p) => p.runId), ["ses_2", "ses_3"]);
    assert.deepEqual((await board.listAllRunProfiles()).map((p) => p.runId), ["ses_5", "ses_4", "ses_2", "ses_3", "ses_1"]);
  } finally {
    await board.close();
  }
});

test("measured values and an unmeasured reason exclude each other, in the service and in the table's CHECK", async () => {
  const board = await openBoard({ projectDir: makeProject("run-profiles") });
  const paths = board.paths;
  try {
    const cardId = await board.write((tx) => tx.createCard({ title: "c", stage: "Work" }).cardId);
    await assert.rejects(board.recordRunProfile(profile(cardId, { unmeasured: "both" })), TypeError);
    await assert.rejects(board.recordRunProfile(profile(cardId, { memoryPeakBytes: null })), TypeError);
    await assert.rejects(board.write((tx) => tx.recordRunProfile(profile(cardId, { unmeasured: "both" }))), /CHECK constraint failed/);
    await assert.rejects(board.write((tx) => tx.recordRunProfile(profile(cardId, { memoryPeakBytes: null }))), /CHECK constraint failed/);
    await board.recordRunProfile(profile(cardId));
  } finally {
    await board.close();
  }
  assert.throws(() => rawExec(paths.contentFile, "UPDATE run_profiles SET memory_peak_bytes = -1"), /CHECK constraint failed/);
  assert.throws(() => rawExec(paths.contentFile, "UPDATE run_profiles SET unmeasured = 'x'"), /CHECK constraint failed/);
});

test("a board at content schema v8 gains run_profiles on open", async () => {
  const project = makeProject("run-profiles");
  const paths = boardPaths(project);
  fs.mkdirSync(paths.dir, { recursive: true });
  openDoltliteFile(paths.contentFile, CONTENT_MIGRATIONS.slice(0, 8), { busyTimeoutMs: 1000, initialize: (raw) => initializeContentFile(raw, 1000) }).close();
  const board = await openBoard({ projectDir: project });
  try {
    const [content] = await board.describeSchema();
    assert.equal(content.userVersion, CONTENT_MIGRATIONS.length);
    const { commits } = await board.history();
    // Each later migration commits on its own, newest first.
    assert.match(commits[CONTENT_MIGRATIONS.length - 9]!.message, /content schema v9 \(run profiles\)/);
    const cardId = await board.write((tx) => tx.createCard({ title: "c", stage: "Work" }).cardId);
    await board.recordRunProfile(profile(cardId));
    assert.equal((await board.listRunProfiles({ address: "Work", capsuleKey: "manifest:abc" })).length, 1);
  } finally {
    await board.close();
  }
});

test("deleting a card keeps its run profiles: they are the board's workload record", async () => {
  const board = await openBoard({ projectDir: makeProject("run-profiles") });
  try {
    const cardId = await board.write((tx) => tx.createCard({ title: "c", stage: "Work" }).cardId);
    await board.recordRunProfile(profile(cardId));
    await board.write((tx) => tx.deleteCard(cardId, { actor: "test" }));
    assert.equal(await board.findCard({ cardId }), null);
    const kept = await board.listRunProfiles({ address: "Work", capsuleKey: "manifest:abc" });
    assert.deepEqual(kept.map((p) => p.cardId), [cardId]);
    // A profile can still be recorded for a card that is gone.
    await board.recordRunProfile(profile(cardId, { runId: "ses_late" }));
  } finally {
    await board.close();
  }
});

test("migration 14 is run profile scope", () => {
  const m = CONTENT_MIGRATIONS[13]!;
  assert.deepEqual([m.version, m.name], [14, "run profile scope"]);
  assert.match(m.sql, /ALTER TABLE run_profiles ADD COLUMN whole_scope INTEGER/);
});

test("wholeScope round-trips true, false and absent (null)", async () => {
  const board = await openBoard({ projectDir: makeProject("run-profiles"), clock: fakeClock(T0) });
  try {
    const cardId = await board.write((tx) => tx.createCard({ title: "c", stage: "Work" }).cardId);
    assert.equal((await board.recordRunProfile(profile(cardId, { runId: "ses_t", wholeScope: true }))).wholeScope, true);
    assert.equal((await board.recordRunProfile(profile(cardId, { runId: "ses_f", endedAt: T0 + 61_000, wholeScope: false }))).wholeScope, false);
    assert.equal((await board.recordRunProfile(profile(cardId, { runId: "ses_n", endedAt: T0 + 62_000 }))).wholeScope, null);
    assert.equal(
      (await board.recordRunProfile(profile(cardId, { runId: "ses_u", endedAt: T0 + 63_000, memoryPeakBytes: null, cpuUsec: null, rampMs: null, unmeasured: "not sampled", wholeScope: null }))).wholeScope,
      null,
    );
    const listed = await board.listRunProfiles({ address: "Work", capsuleKey: "manifest:abc" });
    assert.deepEqual(listed.map((p) => [p.runId, p.wholeScope]), [["ses_u", null], ["ses_n", null], ["ses_f", false], ["ses_t", true]]);
    assert.deepEqual((await board.listAllRunProfiles()).map((p) => p.wholeScope), [null, null, false, true]);
  } finally {
    await board.close();
  }
});

test("an unmeasured profile has no wholeScope, in the service and in the table's CHECK; wholeScope is a boolean or null", async () => {
  const board = await openBoard({ projectDir: makeProject("run-profiles") });
  const paths = board.paths;
  const unmeasured = { memoryPeakBytes: null, cpuUsec: null, rampMs: null, unmeasured: "not sampled" } as const;
  try {
    const cardId = await board.write((tx) => tx.createCard({ title: "c", stage: "Work" }).cardId);
    await assert.rejects(board.recordRunProfile(profile(cardId, { ...unmeasured, wholeScope: true })), TypeError);
    await assert.rejects(board.recordRunProfile(profile(cardId, { ...unmeasured, wholeScope: false })), TypeError);
    await assert.rejects(board.recordRunProfile(profile(cardId, { wholeScope: 1 as unknown as boolean })), TypeError);
    await assert.rejects(board.write((tx) => tx.recordRunProfile(profile(cardId, { ...unmeasured, wholeScope: true }))), /CHECK constraint failed/);
    await board.recordRunProfile(profile(cardId, { runId: "ses_m", wholeScope: true }));
    await board.recordRunProfile(profile(cardId, { runId: "ses_u", ...unmeasured }));
  } finally {
    await board.close();
  }
  assert.throws(() => rawExec(paths.contentFile, "UPDATE run_profiles SET whole_scope = 1 WHERE run_id = 'ses_u'"), /CHECK constraint failed/);
  assert.throws(() => rawExec(paths.contentFile, "UPDATE run_profiles SET whole_scope = 2 WHERE run_id = 'ses_m'"), /CHECK constraint failed/);
});

test("a board at content schema v13 gains whole_scope on open; a row written before reads wholeScope null", async () => {
  const project = makeProject("run-profiles");
  const paths = boardPaths(project);
  fs.mkdirSync(paths.dir, { recursive: true });
  const db = openDoltliteFile(paths.contentFile, CONTENT_MIGRATIONS.slice(0, 13), { busyTimeoutMs: 1000, initialize: (raw) => initializeContentFile(raw, 1000) });
  try {
    const before = (db.prepare("PRAGMA table_info(run_profiles)").all() as { name: string }[]).map((c) => c.name);
    assert.ok(!before.includes("whole_scope"), before.join(", "));
    db.exec(
      `INSERT INTO run_profiles (profile_id, card_id, stage, address, capsule_key, run_id, fence, started_at, ended_at, memory_peak_bytes, cpu_usec, ramp_ms, unmeasured)
         VALUES ('prf_old', 'crd_gone', 'Work', 'Work', 'manifest:abc', 'ses_old', 1, ${T0}, ${T0 + 60_000}, 1200000000, 30000000, 12000, NULL);`,
    );
  } finally {
    db.close();
  }
  const board = await openBoard({ projectDir: project });
  try {
    const [content] = await board.describeSchema();
    assert.equal(content.userVersion, CONTENT_MIGRATIONS.length);
    assert.equal(content.tables.find((t) => t.name === "run_profiles")!.columns.map((c) => c.name)[13], "whole_scope");
    const { commits } = await board.history();
    assert.match(commits[CONTENT_MIGRATIONS.length - 14]!.message, /content schema v14 \(run profile scope\)/);
    const [old] = await board.listRunProfiles({ address: "Work", capsuleKey: "manifest:abc" });
    assert.equal(old!.runId, "ses_old");
    assert.equal(old!.wholeScope, null);
  } finally {
    await board.close();
  }
});

test("migration 15 is run peak cores", () => {
  const m = CONTENT_MIGRATIONS[14]!;
  assert.deepEqual([m.version, m.name], [15, "run peak cores"]);
  assert.match(m.sql, /ALTER TABLE run_profiles ADD COLUMN peak_cores_milli INTEGER/);
});

test("peakCoresMilli round-trips a count, 0 and absent (null)", async () => {
  const board = await openBoard({ projectDir: makeProject("run-profiles"), clock: fakeClock(T0) });
  try {
    const cardId = await board.write((tx) => tx.createCard({ title: "c", stage: "Work" }).cardId);
    assert.equal((await board.recordRunProfile(profile(cardId, { runId: "ses_1", peakCoresMilli: 1500 }))).peakCoresMilli, 1500);
    assert.equal((await board.recordRunProfile(profile(cardId, { runId: "ses_2", endedAt: T0 + 61_000, peakCoresMilli: 0 }))).peakCoresMilli, 0);
    assert.equal((await board.recordRunProfile(profile(cardId, { runId: "ses_3", endedAt: T0 + 62_000 }))).peakCoresMilli, null);
    const listed = await board.listRunProfiles({ address: "Work", capsuleKey: "manifest:abc" });
    assert.deepEqual(listed.map((p) => [p.runId, p.peakCoresMilli]), [["ses_3", null], ["ses_2", 0], ["ses_1", 1500]]);
  } finally {
    await board.close();
  }
});

test("an unmeasured profile has no peakCoresMilli, in the service and in the table's CHECK; it is a non-negative number or null", async () => {
  const board = await openBoard({ projectDir: makeProject("run-profiles") });
  const paths = board.paths;
  const unmeasured = { memoryPeakBytes: null, cpuUsec: null, rampMs: null, unmeasured: "not sampled" } as const;
  try {
    const cardId = await board.write((tx) => tx.createCard({ title: "c", stage: "Work" }).cardId);
    await assert.rejects(board.recordRunProfile(profile(cardId, { ...unmeasured, peakCoresMilli: 0 })), TypeError);
    await assert.rejects(board.recordRunProfile(profile(cardId, { peakCoresMilli: -1 })), TypeError);
    await assert.rejects(board.recordRunProfile(profile(cardId, { peakCoresMilli: "1" as unknown as number })), TypeError);
    await assert.rejects(board.write((tx) => tx.recordRunProfile(profile(cardId, { ...unmeasured, peakCoresMilli: 5 }))), /CHECK constraint failed/);
    await board.recordRunProfile(profile(cardId, { runId: "ses_u", ...unmeasured, peakCoresMilli: null }));
  } finally {
    await board.close();
  }
  assert.throws(() => rawExec(paths.contentFile, "UPDATE run_profiles SET peak_cores_milli = 1 WHERE run_id = 'ses_u'"), /CHECK constraint failed/);
});

test("a board at content schema v14 gains peak_cores_milli on open; a row written before reads peakCoresMilli null", async () => {
  const project = makeProject("run-profiles");
  const paths = boardPaths(project);
  fs.mkdirSync(paths.dir, { recursive: true });
  const db = openDoltliteFile(paths.contentFile, CONTENT_MIGRATIONS.slice(0, 14), { busyTimeoutMs: 1000, initialize: (raw) => initializeContentFile(raw, 1000) });
  try {
    db.exec(
      `INSERT INTO run_profiles (profile_id, card_id, stage, address, capsule_key, run_id, fence, started_at, ended_at, memory_peak_bytes, cpu_usec, ramp_ms, unmeasured, whole_scope)
         VALUES ('prf_old', 'crd_gone', 'Work', 'Work', 'manifest:abc', 'ses_old', 1, ${T0}, ${T0 + 60_000}, 1200000000, 30000000, 12000, NULL, 1);`,
    );
  } finally {
    db.close();
  }
  const board = await openBoard({ projectDir: project });
  try {
    const [content] = await board.describeSchema();
    assert.equal(content.userVersion, CONTENT_MIGRATIONS.length);
    assert.equal(content.tables.find((t) => t.name === "run_profiles")!.columns.map((c) => c.name)[14], "peak_cores_milli");
    const { commits } = await board.history();
    assert.match(commits[CONTENT_MIGRATIONS.length - 15]!.message, /content schema v15 \(run peak cores\)/);
    const [old] = await board.listRunProfiles({ address: "Work", capsuleKey: "manifest:abc" });
    assert.deepEqual([old!.runId, old!.wholeScope, old!.peakCoresMilli], ["ses_old", true, null]);
  } finally {
    await board.close();
  }
});

test("migration 16 is run profile left out", () => {
  const m = CONTENT_MIGRATIONS[15]!;
  assert.deepEqual([m.version, m.name], [16, "run profile left out"]);
  assert.match(m.sql, /ALTER TABLE run_profiles ADD COLUMN left_out_processes INTEGER/);
  assert.match(m.sql, /ALTER TABLE run_profiles ADD COLUMN left_out_bytes INTEGER/);
});

test("leftOutProcesses and leftOutBytes round-trip a count, a count with no bytes, 0 bytes and absent (null)", async () => {
  const board = await openBoard({ projectDir: makeProject("run-profiles"), clock: fakeClock(T0) });
  try {
    const cardId = await board.write((tx) => tx.createCard({ title: "c", stage: "Work" }).cardId);
    const both = await board.recordRunProfile(profile(cardId, { runId: "ses_1", leftOutProcesses: 2, leftOutBytes: 45_000_000 }));
    assert.deepEqual([both.leftOutProcesses, both.leftOutBytes], [2, 45_000_000]);
    await board.recordRunProfile(profile(cardId, { runId: "ses_2", endedAt: T0 + 61_000, leftOutProcesses: 1, leftOutBytes: null }));
    await board.recordRunProfile(profile(cardId, { runId: "ses_3", endedAt: T0 + 62_000, leftOutProcesses: 1, leftOutBytes: 0 }));
    await board.recordRunProfile(profile(cardId, { runId: "ses_4", endedAt: T0 + 63_000 }));
    const listed = await board.listRunProfiles({ address: "Work", capsuleKey: "manifest:abc" });
    assert.deepEqual(listed.map((p) => [p.runId, p.leftOutProcesses, p.leftOutBytes]), [["ses_4", null, null], ["ses_3", 1, 0], ["ses_2", 1, null], ["ses_1", 2, 45_000_000]]);
  } finally {
    await board.close();
  }
});

test("an unmeasured profile left nothing out, and leftOutBytes needs leftOutProcesses, in the service and in the table's CHECK", async () => {
  const board = await openBoard({ projectDir: makeProject("run-profiles") });
  const paths = board.paths;
  const unmeasured = { memoryPeakBytes: null, cpuUsec: null, rampMs: null, unmeasured: "not sampled" } as const;
  try {
    const cardId = await board.write((tx) => tx.createCard({ title: "c", stage: "Work" }).cardId);
    for (const refused of [{ ...unmeasured, leftOutProcesses: 1 }, { ...unmeasured, leftOutBytes: 5 }, { leftOutBytes: 5 }, { leftOutProcesses: null, leftOutBytes: 0 }]) {
      await assert.rejects(board.recordRunProfile(profile(cardId, refused)), TypeError, JSON.stringify(refused));
      await assert.rejects(board.write((tx) => tx.recordRunProfile(profile(cardId, refused))), /CHECK constraint failed/, JSON.stringify(refused));
    }
    await assert.rejects(board.recordRunProfile(profile(cardId, { leftOutProcesses: -1 })), TypeError);
    await assert.rejects(board.recordRunProfile(profile(cardId, { leftOutProcesses: 0 })), /CHECK constraint failed/, "a run that left none out has null");
    await board.recordRunProfile(profile(cardId, { runId: "ses_u", ...unmeasured, leftOutProcesses: null, leftOutBytes: null }));
    await board.recordRunProfile(profile(cardId, { runId: "ses_m" }));
  } finally {
    await board.close();
  }
  assert.throws(() => rawExec(paths.contentFile, "UPDATE run_profiles SET left_out_processes = 1 WHERE run_id = 'ses_u'"), /CHECK constraint failed/);
  assert.throws(() => rawExec(paths.contentFile, "UPDATE run_profiles SET left_out_bytes = 1 WHERE run_id = 'ses_m'"), /CHECK constraint failed/);
});

test("a board at content schema v15 gains left_out_processes and left_out_bytes on open; a row written before reads both null", async () => {
  const project = makeProject("run-profiles");
  const paths = boardPaths(project);
  fs.mkdirSync(paths.dir, { recursive: true });
  const db = openDoltliteFile(paths.contentFile, CONTENT_MIGRATIONS.slice(0, 15), { busyTimeoutMs: 1000, initialize: (raw) => initializeContentFile(raw, 1000) });
  try {
    db.exec(
      `INSERT INTO run_profiles (profile_id, card_id, stage, address, capsule_key, run_id, fence, started_at, ended_at, memory_peak_bytes, cpu_usec, ramp_ms, unmeasured, whole_scope, peak_cores_milli)
         VALUES ('prf_old', 'crd_gone', 'Work', 'Work', 'manifest:abc', 'ses_old', 1, ${T0}, ${T0 + 60_000}, 1200000000, 30000000, 12000, NULL, 1, 1500);`,
    );
  } finally {
    db.close();
  }
  const board = await openBoard({ projectDir: project });
  try {
    const [content] = await board.describeSchema();
    assert.equal(content.userVersion, CONTENT_MIGRATIONS.length);
    assert.deepEqual(content.tables.find((t) => t.name === "run_profiles")!.columns.map((c) => c.name).slice(15, 17), ["left_out_processes", "left_out_bytes"]);
    const { commits } = await board.history();
    assert.match(commits[CONTENT_MIGRATIONS.length - 16]!.message, /content schema v16 \(run profile left out\)/);
    const [old] = await board.listRunProfiles({ address: "Work", capsuleKey: "manifest:abc" });
    assert.deepEqual([old!.runId, old!.peakCoresMilli, old!.leftOutProcesses, old!.leftOutBytes], ["ses_old", 1500, null, null]);
  } finally {
    await board.close();
  }
});

const USED: NonNullable<NewRunProfile["resourcesUsed"]> = [
  { member: "lead", used: { workdir_max_bytes: { peak: 0, limit: 2 ** 60 }, cgroup_cpu_percent: { peak: 90, limit: null } } },
  { member: null, used: { cgroup_pids_max: { peak: 5, limit: 1024 } } },
];

test("migration 17 is run resources used", () => {
  const m = CONTENT_MIGRATIONS[16]!;
  assert.deepEqual([m.version, m.name], [17, "run resources used"]);
  assert.match(m.sql, /ALTER TABLE run_profiles ADD COLUMN resources_used TEXT/);
});

test("resourcesUsed round-trips its members, absent and null, also beside an unmeasured reason", async () => {
  const board = await openBoard({ projectDir: makeProject("run-profiles"), clock: fakeClock(T0) });
  try {
    const cardId = await board.write((tx) => tx.createCard({ title: "c", stage: "Work" }).cardId);
    assert.deepEqual((await board.recordRunProfile(profile(cardId, { runId: "ses_1", resourcesUsed: USED }))).resourcesUsed, USED);
    const unmeasured = { memoryPeakBytes: null, cpuUsec: null, rampMs: null, unmeasured: "not sampled" } as const;
    await board.recordRunProfile(profile(cardId, { runId: "ses_2", endedAt: T0 + 61_000, ...unmeasured, resourcesUsed: USED }));
    await board.recordRunProfile(profile(cardId, { runId: "ses_3", endedAt: T0 + 62_000, resourcesUsed: null }));
    await board.recordRunProfile(profile(cardId, { runId: "ses_4", endedAt: T0 + 63_000 }));
    const listed = await board.listRunProfiles({ address: "Work", capsuleKey: "manifest:abc" });
    assert.deepEqual(listed.map((p) => [p.runId, p.resourcesUsed]), [["ses_4", null], ["ses_3", null], ["ses_2", USED], ["ses_1", USED]]);
  } finally {
    await board.close();
  }
});

test("resourcesUsed is null or a non-empty list of members with figures, in the service; the table's CHECK holds it to a non-empty JSON array", async () => {
  const board = await openBoard({ projectDir: makeProject("run-profiles") });
  const paths = board.paths;
  const used = { cgroup_pids_max: { peak: 5, limit: null } };
  try {
    const cardId = await board.write((tx) => tx.createCard({ title: "c", stage: "Work" }).cardId);
    const refused: unknown[] = [[], {}, "x", [null], [{ used }], [{ member: 1, used }], [{ member: "lead" }], [{ member: "lead", used: {} }], [{ member: "lead", used: { cgroup_pids_max: { peak: -1, limit: null } } }]];
    for (const value of refused) {
      await assert.rejects(board.recordRunProfile(profile(cardId, { resourcesUsed: value as NewRunProfile["resourcesUsed"] })), TypeError, JSON.stringify(value));
    }
    await assert.rejects(board.write((tx) => tx.recordRunProfile(profile(cardId, { resourcesUsed: [] }))), /CHECK constraint failed/);
    assert.equal((await board.listAllRunProfiles()).length, 0);
    await board.recordRunProfile(profile(cardId));
  } finally {
    await board.close();
  }
  for (const text of ["[]", "{}", "not json"]) {
    assert.throws(() => rawExec(paths.contentFile, `UPDATE run_profiles SET resources_used = '${text}'`), /CHECK constraint failed/, text);
  }
});

test("a board at content schema v16 gains resources_used on open; a row written before reads resourcesUsed null", async () => {
  const project = makeProject("run-profiles");
  const paths = boardPaths(project);
  fs.mkdirSync(paths.dir, { recursive: true });
  const db = openDoltliteFile(paths.contentFile, CONTENT_MIGRATIONS.slice(0, 16), { busyTimeoutMs: 1000, initialize: (raw) => initializeContentFile(raw, 1000) });
  try {
    db.exec(
      `INSERT INTO run_profiles (profile_id, card_id, stage, address, capsule_key, run_id, fence, started_at, ended_at, memory_peak_bytes, cpu_usec, ramp_ms, unmeasured, whole_scope, peak_cores_milli, left_out_processes, left_out_bytes)
         VALUES ('prf_old', 'crd_gone', 'Work', 'Work', 'manifest:abc', 'ses_old', 1, ${T0}, ${T0 + 60_000}, 1200000000, 30000000, 12000, NULL, 1, 1500, 1, 45000000);`,
    );
  } finally {
    db.close();
  }
  const board = await openBoard({ projectDir: project });
  try {
    const [content] = await board.describeSchema();
    assert.equal(content.userVersion, CONTENT_MIGRATIONS.length);
    assert.equal(content.tables.find((t) => t.name === "run_profiles")!.columns.map((c) => c.name)[17], "resources_used");
    const { commits } = await board.history();
    assert.match(commits[CONTENT_MIGRATIONS.length - 17]!.message, /content schema v17 \(run resources used\)/);
    const [old] = await board.listRunProfiles({ address: "Work", capsuleKey: "manifest:abc" });
    assert.deepEqual([old!.runId, old!.leftOutBytes, old!.resourcesUsed], ["ses_old", 45_000_000, null]);
  } finally {
    await board.close();
  }
});
