// Where a hand-off's capsule is found in one `mur ps --json`: every branch.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { resolveHandoffReach } from "../src/handoffReach.js";
import type { HandoffRow } from "../src/handoffs.js";
import type { Formation, MachineCapsules } from "../src/capsuleRegistry.js";
import type { CapsuleRecord } from "../src/capsuleRegistry.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";

const F = formationId("a");

function row(overrides: Partial<HandoffRow>): HandoffRow {
  return {
    id: "call_1",
    depth: 0,
    kind: "member",
    state: "working",
    startedAt: 0,
    callerTaskId: "tsk_l",
    reach: { kind: "pending" },
    followed: false,
    ...overrides,
  };
}

function machine(records: CapsuleRecord[], formations: Formation[]): MachineCapsules {
  return { capsules: new Map(records.map((r) => [r.sessionId, r])), formations, standalone: [] };
}

const lead = capsuleRecord({ sessionId: "ses_lead", formationId: F, formationMember: "lead", capsuleName: "tm-team-lead" });
const worker = capsuleRecord({
  sessionId: "ses_worker",
  formationId: F,
  formationMember: "worker",
  capsuleName: "tm-team-worker",
  capsuleVersion: "0.1.0",
  doorToken: "secret-token",
});
const team: Formation = {
  formationId: F,
  members: [
    { name: "lead", status: "running", record: lead },
    { name: "worker", status: "running", record: worker },
  ],
  ended: undefined,
};

describe("a member row", () => {
  test("found in the team that lists the caller: reachable, the listing's own objects, and its capsule", () => {
    const m = machine([lead, worker], [team]);
    const found = resolveHandoffReach(row({ name: "worker" }), "ses_lead", m);
    assert.deepEqual(found.reach, { kind: "reachable" });
    assert.equal(found.capsule, "tm-team-worker@0.1.0");
    assert.ok(found.target && found.target.kind === "member");
    assert.equal(found.target.formation, team);
    assert.equal(found.target.member, team.members[1]);
    assert.equal(found.target.member.record, worker, "the record is the listing's own object");
    assert.equal(found.target.member.record.doorToken, "secret-token", "its door token is still on it");
  });

  test("a caller no team lists", () => {
    const found = resolveHandoffReach(row({ name: "worker" }), "ses_alone", machine([lead, worker], [team]));
    assert.deepEqual(found.reach, { kind: "unreachable", reason: "mur lists this session in no team" });
    assert.equal(found.target, undefined);
  });

  test("a member the team does not list", () => {
    const found = resolveHandoffReach(row({ name: "reviewer" }), "ses_lead", machine([lead, worker], [team]));
    assert.deepEqual(found.reach, { kind: "unreachable", reason: `mur does not list reviewer in team ${F}` });
  });
});

describe("a sub-capsule row", () => {
  const child = capsuleRecord({ sessionId: "ses_child", capsuleName: "reviewer", capsuleVersion: "1.0.0", workdir: "/tmp/child" });

  test("listed with a door: reachable, the listing's own record, labelled by its name", () => {
    const found = resolveHandoffReach(row({ kind: "sub-capsule", name: "reviewer", sessionId: "ses_child" }), "ses_lead", machine([child], []));
    assert.deepEqual(found.reach, { kind: "reachable" });
    assert.ok(found.target && found.target.kind === "sub-capsule");
    assert.equal(found.target.record, child);
    assert.equal(found.target.label, "reviewer");
  });

  test("no name: labelled sub-capsule", () => {
    const found = resolveHandoffReach(row({ kind: "sub-capsule", sessionId: "ses_child" }), "ses_lead", machine([child], []));
    assert.ok(found.target && found.target.kind === "sub-capsule");
    assert.equal(found.target.label, "sub-capsule");
  });

  test("a session mur does not list", () => {
    const found = resolveHandoffReach(row({ kind: "sub-capsule", sessionId: "ses_gone" }), "ses_lead", machine([child], []));
    assert.deepEqual(found.reach, { kind: "unreachable", reason: "mur does not list session ses_gone" });
  });

  test("a record without a door", () => {
    const doorless = capsuleRecord({ sessionId: "ses_child", url: "" });
    const found = resolveHandoffReach(row({ kind: "sub-capsule", sessionId: "ses_child" }), "ses_lead", machine([doorless], []));
    assert.deepEqual(found.reach, { kind: "unreachable", reason: "it has no door" });
    assert.equal(found.target, undefined);
  });
});

test("a harness row keeps its reach", () => {
  const found = resolveHandoffReach(row({ kind: "subagent", reach: { kind: "inside-harness" } }), "ses_lead", machine([], []));
  assert.deepEqual(found.reach, { kind: "inside-harness" });
  assert.equal(found.target, undefined);
});
