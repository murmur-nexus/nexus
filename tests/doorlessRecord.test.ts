// A capsule `mur ps --json` lists with `url: null` has no door: nexus never dials it and
// never shows its address as `null`. Every network path here gets a fetch that fails the
// test if it is called, globally too, so a door request anywhere is caught.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";

import {
  hasDoor,
  NO_DOOR_REASON,
  stopCapsuleByMethod,
} from "../src/capsuleRegistry.js";
import type { CapsuleRecord, Formation, FormationMember, MachineCapsules } from "../src/capsuleRegistry.js";
import { resolveUrlDoorToken } from "../src/doorToken.js";
import { createMemberProbe } from "../src/memberStates.js";
import { formatEmptyResume } from "../src/emptyResume.js";
import { formatFormationMembers, memberDetailLines } from "../src/formationView.js";
import { resolveHandoffReach } from "../src/handoffReach.js";
import { resolveCardAttach } from "../src/transit/session/attach.js";
import type { CardRun } from "../src/transit/session/cardRun.js";
import type { Card } from "../src/transit/board/index.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";

const FRM = formationId("d");
const NOW = new Date("2026-11-04T12:00:00Z");
// A pid no process holds: the kernel's pid ceiling is far below it.
const GONE_PID = 0x7fffffff;

const failingFetch: typeof fetch = async (input) => assert.fail(`a doorless record was dialled: ${String(input)}`);

const realFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = failingFetch;
});
after(() => {
  globalThis.fetch = realFetch;
});

function doorless(overrides: Partial<CapsuleRecord> = {}): CapsuleRecord {
  return capsuleRecord({ sessionId: "ses_script", url: null, pid: GONE_PID, ...overrides });
}

function member(record: CapsuleRecord, name = "lead"): FormationMember {
  return { name, status: "running", record };
}

function team(members: FormationMember[]): Formation {
  return { formationId: FRM, members, ended: { members: [], unreadableRoots: 0 }, entryMember: "lead" };
}

describe("hasDoor", () => {
  test("is false for url: null and an empty url, true for a string url", () => {
    assert.equal(hasDoor(doorless()), false);
    assert.equal(hasDoor({ url: "" }), false);
    assert.equal(hasDoor(capsuleRecord({ url: "127.0.0.1:7777" })), true);
    assert.equal(NO_DOOR_REASON, "it has no door");
  });
});

describe("a doorless record is never dialled", () => {
  test("resolveUrlDoorToken skips a doorless record, even one holding a door token", () => {
    const record = doorless({ doorToken: "tok-never-sent" });
    assert.equal(resolveUrlDoorToken("127.0.0.1:7777", {}, [record]), undefined);
  });

  test("stopCapsuleByMethod: no fetch, the door step says it has no door, the process step still runs", async () => {
    let calls = 0;
    const counting: typeof fetch = async (input, init) => {
      calls++;
      return failingFetch(input, init);
    };
    const report = await stopCapsuleByMethod(doorless(), counting, 200, 50);
    assert.equal(calls, 0);
    assert.deepEqual(report.door, { kind: "failed", reason: "it has no door" });
    assert.equal(report.process.kind, "already-gone");
    assert.equal(report.line, "ses_script was already stopped: it has no door; the process had already exited");
  });

  test("createMemberProbe: a running doorless member is not answering because it has no door", async () => {
    const probe = createMemberProbe({ processState: () => ({ kind: "alive" }), timeoutMs: 200 });
    assert.deepEqual(await probe(doorless({ formationId: FRM, formationMember: "lead" })), {
      kind: "not-answering",
      reason: "it has no door",
    });
  });

  test("createMemberProbe: the process check comes first, so an ended doorless member reads ended", async () => {
    const probe = createMemberProbe({ processState: () => ({ kind: "gone", reason: "its process has exited" }) });
    assert.deepEqual(await probe(doorless()), { kind: "ended", reason: "its process has exited" });
  });

  test("a hand-off's doorless sub-capsule is unreachable because it has no door", () => {
    const record = doorless({ sessionId: "ses_child" });
    const machine: MachineCapsules = { capsules: new Map([[record.sessionId, record]]), formations: [], standalone: [record] };
    const found = resolveHandoffReach(
      {
        id: "h1",
        depth: 0,
        kind: "sub-capsule",
        name: "child",
        state: "working",
        startedAt: 0,
        callerTaskId: "task_parent",
        sessionId: "ses_child",
        reach: { kind: "pending" },
        followed: false,
      },
      "ses_parent",
      machine,
    );
    assert.deepEqual(found.reach, { kind: "unreachable", reason: "it has no door" });
    assert.equal(found.target, undefined);
  });
});

describe("nexus transit attach refuses a doorless run before any screen", () => {
  const card: Card = {
    cardId: "crd_x",
    boardId: "brd_x",
    number: 7,
    title: "A script capsule",
    stage: "Build",
    status: "idle",
    position: 0,
    epic: null,
    legacyId: null,
    archivedAt: null,
    createdAt: 0,
    updatedAt: 0,
    dependsOn: [],
    touches: [],
    running: true,
  };
  const base: CardRun = {
    address: "Build",
    live: true,
    id: { kind: "session", sessionId: "ses_script" },
    acquiredAt: 1,
    workspace: null,
    output: null,
    contextId: null,
    timing: { startedAt: null, readyAt: null, endedAt: null },
    model: null,
    modelFrom: null,
    effort: null,
    effortFrom: null,
    thinking: null,
    thinkingFrom: null,
    entrySessionId: null,
  };

  test("a single doorless capsule", async () => {
    const record = doorless();
    const machine: MachineCapsules = { capsules: new Map([[record.sessionId, record]]), formations: [], standalone: [record] };
    const outcome = await resolveCardAttach({ card, runs: [base] }, { readMachine: async () => machine });
    assert.deepEqual(outcome, { kind: "refused", line: "card 7's run ses_script cannot be watched: it has no door" });
  });

  test("a doorless team lead", async () => {
    const lead = member(doorless({ sessionId: "ses_lead", formationId: FRM, formationMember: "lead", formationEntry: true }));
    const formation = team([lead]);
    const machine: MachineCapsules = {
      capsules: new Map([[lead.record.sessionId, lead.record]]),
      formations: [formation],
      standalone: [],
    };
    const outcome = await resolveCardAttach(
      { card, runs: [{ ...base, id: { kind: "formation", formationId: FRM } }] },
      { readMachine: async () => machine },
    );
    assert.equal(outcome.kind, "refused");
    assert.match((outcome as { line: string }).line, /cannot be watched: it has no door$/);
  });
});

describe("a doorless record is shown as having no door, never as null", () => {
  test("the empty-resume listing names it with no door", () => {
    const lines = formatEmptyResume("/tmp/proj", [doorless({ capsuleName: "scripted" }), capsuleRecord({ capsuleName: "served" })]);
    assert.ok(lines.includes("  scripted  no door (nexus cannot reach it)"), lines.join("\n"));
    assert.ok(lines.includes("  served  nexus --url 127.0.0.1:40551"), lines.join("\n"));
    for (const line of lines) assert.ok(!line.includes("null"), line);
  });

  test("the formation member table and the Address detail say no door", () => {
    const lead = member(doorless({ sessionId: "ses_lead", formationId: FRM, formationMember: "lead", formationEntry: true }));
    const formation = team([lead]);
    const table = formatFormationMembers(formation);
    assert.ok(table.some((l) => l.includes("ses_lead") && l.trimEnd().endsWith("no door")), table.join("\n"));
    const detail = memberDetailLines(formation, lead, NOW);
    assert.ok(detail.includes("Address  no door"), detail.join("\n"));
    for (const line of [...table, ...detail]) assert.ok(!line.includes("null"), line);
  });
});
