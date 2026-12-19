// What each member of an open team is doing: the probe over a real loopback door through
// the real murmur-sdk-ts, the poller's rounds on mocked timers, and the words. This file
// must never import the stream harness, which mocks the SDK away.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";

import {
  MEMBER_STATE_INTERVAL_MS,
  MemberStatePoller,
  createMemberProbe,
  isWatchable,
  liveSummary,
  memberStateWords,
} from "../src/memberStates.js";
import type { MemberState } from "../src/memberStates.js";
import { nothingToStopNotice, stopConfirmLine, stoppingLine } from "../src/formationStop.js";
import { endedNotice, noOneToSwitchToLine, watchLine, CLOSED_REASON, WATCH_SWITCH_FOOTER_HINT } from "../src/watchMode.js";
import { memberDetailLines } from "../src/formationView.js";
import { NOT_ANSWERING_REASON } from "../src/capsuleRegistry.js";
import type { CapsuleRecord, Formation, FormationMember, ProcessState } from "../src/capsuleRegistry.js";
import { startFakeDoor, type FakeDoor, type FakeDoorTask } from "./support/fakeDoor.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";

const T = "mdt_member_states_token_0123456789";
const FRM = formationId("f");
const alive = (): ProcessState => ({ kind: "alive" });
const flush = () => new Promise((resolve) => setImmediate(resolve));

let doors: FakeDoor[] = [];
afterEach(async () => {
  for (const door of doors.splice(0)) await door.close();
});

async function door(tasks: readonly FakeDoorTask[], sessionId = "ses_worker"): Promise<FakeDoor> {
  const d = await startFakeDoor({ sessionId, token: T, tasks });
  doors.push(d);
  return d;
}

const listTasks = (d: FakeDoor) => d.requests.filter((r) => r.rpcMethod === "ListTasks");
const statuses = (d: FakeDoor) => listTasks(d).map((r) => r.params?.status);

function member(name: string, record: Partial<CapsuleRecord> = {}, status: FormationMember["status"] = "running"): FormationMember {
  const r = capsuleRecord({ sessionId: `ses_${name}`, formationId: FRM, formationMember: name, capsuleName: `demo-${name}`, ...record });
  return status === "running" ? { name, status, record: r } : { name, status, reason: NOT_ANSWERING_REASON, record: r };
}

describe("S1: member states come from the door", () => {
  async function probeOnce(d: FakeDoor, processState: () => ProcessState = alive): Promise<MemberState> {
    return createMemberProbe({ processState })(capsuleRecord({ sessionId: "ses_worker", url: d.url, doorToken: T }));
  }

  test("an input-required task wins over a working one, after exactly one ListTasks", async () => {
    const d = await door([
      { id: "tsk_a", state: "TASK_STATE_INPUT_REQUIRED" },
      { id: "tsk_b", state: "TASK_STATE_WORKING" },
    ]);
    assert.deepEqual(await probeOnce(d), { kind: "waiting", tasks: 1 });
    assert.deepEqual(statuses(d), ["TASK_STATE_INPUT_REQUIRED"]);
  });

  test("a working task is working, after two", async () => {
    const d = await door([{ id: "tsk_a", state: "TASK_STATE_WORKING" }]);
    assert.deepEqual(await probeOnce(d), { kind: "working", tasks: 1 });
    assert.deepEqual(statuses(d), ["TASK_STATE_INPUT_REQUIRED", "TASK_STATE_WORKING"]);
  });

  test("130 working tasks count as 130: the SDK walks both pages the door gives", async () => {
    // No timestamps, so the SDK runs no catch-up walk after a walk of more than one page.
    const d = await door(Array.from({ length: 130 }, (_, i) => ({ id: `tsk_${i}`, state: "TASK_STATE_WORKING" })));
    assert.deepEqual(await probeOnce(d), { kind: "working", tasks: 130 });
    const working = listTasks(d).filter((r) => r.params?.status === "TASK_STATE_WORKING");
    assert.equal(working.length, 2);
    for (const r of working) assert.equal(r.params?.pageSize, 100);
  });

  test("two submitted tasks are working on 2, after three", async () => {
    const d = await door([
      { id: "tsk_a", state: "TASK_STATE_SUBMITTED" },
      { id: "tsk_b", state: "TASK_STATE_SUBMITTED" },
    ]);
    assert.deepEqual(await probeOnce(d), { kind: "working", tasks: 2 });
    assert.deepEqual(statuses(d), ["TASK_STATE_INPUT_REQUIRED", "TASK_STATE_WORKING", "TASK_STATE_SUBMITTED"]);
  });

  test("no live task is idle, the third request asking for submitted ones", async () => {
    const d = await door([{ id: "tsk_a", state: "TASK_STATE_COMPLETED" }]);
    assert.deepEqual(await probeOnce(d), { kind: "idle" });
    assert.deepEqual(statuses(d), ["TASK_STATE_INPUT_REQUIRED", "TASK_STATE_WORKING", "TASK_STATE_SUBMITTED"]);
    for (const r of d.requests.filter((r) => r.httpMethod === "POST")) assert.equal(r.authorization, `Bearer ${T}`, r.rpcMethod);
  });

  test("a closed door with a live process is not answering", async () => {
    const d = await door([]);
    await d.close();
    doors = doors.filter((x) => x !== d);
    const state = await probeOnce(d);
    assert.deepEqual(state, { kind: "not-answering", reason: "its door did not answer" });
  });

  test("a gone process is ended, and its door sees nothing at all", async () => {
    const d = await door([{ id: "tsk_a", state: "TASK_STATE_WORKING" }]);
    const state = await probeOnce(d, () => ({ kind: "gone", reason: "no process holds pid 9" }));
    assert.deepEqual(state, { kind: "ended", reason: "no process holds pid 9" });
    assert.deepEqual(d.requests, []);
  });

  test("a door that refuses the token is not answering, and no reason carries the token", async () => {
    const d = await startFakeDoor({ sessionId: "ses_worker", token: "other", tasks: [] });
    doors.push(d);
    const state = await probeOnce(d);
    assert.equal(state.kind, "not-answering");
    assert.ok(!JSON.stringify(state).includes(T));
  });
});

describe("S2: keeping them current — rounds, pauses and the cost", () => {
  const lead = member("lead");
  const worker = member("worker");
  const team: Formation = { formationId: FRM, members: [lead, worker], ended: { members: [], unreadableRoots: 0 } };

  test("one round at a time, the next an interval after the last finished; pause, resume and markEnded", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const calls: string[] = [];
    const answers = new Map<string, MemberState>([
      ["ses_lead", { kind: "working", tasks: 1 }],
      ["ses_worker", { kind: "idle" }],
    ]);
    let release: (() => void) | undefined;
    let holdNext = true;
    const probe = (record: CapsuleRecord): Promise<MemberState> => {
      calls.push(record.sessionId);
      const answer = answers.get(record.sessionId)!;
      if (record.sessionId === "ses_worker" && holdNext) {
        holdNext = false;
        return new Promise((resolve) => { release = () => resolve(answer); });
      }
      return Promise.resolve(answer);
    };
    let changes = 0;
    const poller = new MemberStatePoller(team, { probe });

    poller.resume(() => changes++);
    assert.deepEqual(calls, ["ses_lead", "ses_worker"], "the first round at once, both members in parallel");

    t.mock.timers.tick(7000);
    await flush();
    assert.equal(calls.length, 2, "no second round while the held probe is pending");

    release!();
    await flush();
    assert.equal(changes, 1, "the first round changed something");
    assert.deepEqual(poller.get("ses_lead"), { kind: "working", tasks: 1 });
    t.mock.timers.tick(MEMBER_STATE_INTERVAL_MS - 1);
    await flush();
    assert.equal(calls.length, 2);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(calls.length, 4, "the next round 5000 ms after the last finished");
    assert.equal(changes, 1, "a round that changed nothing calls nothing");

    answers.set("ses_lead", { kind: "waiting", tasks: 1 });
    t.mock.timers.tick(MEMBER_STATE_INTERVAL_MS);
    await flush();
    assert.equal(calls.length, 6);
    assert.equal(changes, 2);
    t.mock.timers.tick(MEMBER_STATE_INTERVAL_MS);
    await flush();
    assert.equal(calls.length, 8);
    assert.equal(changes, 2);

    poller.pause();
    t.mock.timers.tick(20_000);
    await flush();
    assert.equal(calls.length, 8, "nothing is probed while paused");

    poller.resume(() => changes++);
    assert.equal(calls.length, 10, "resume runs a round at once");
    await flush();

    poller.markEnded("ses_worker", CLOSED_REASON);
    t.mock.timers.tick(MEMBER_STATE_INTERVAL_MS);
    await flush();
    assert.deepEqual(calls.slice(10), ["ses_lead"], "an ended member is never probed again");
    assert.deepEqual(poller.get("ses_worker"), { kind: "ended", reason: "it shut down" });
    poller.pause();
  });

  test("a gone member found by a round stays ended, and is not asked again", async () => {
    const calls: string[] = [];
    const probe = async (record: CapsuleRecord): Promise<MemberState> => {
      calls.push(record.sessionId);
      return record.sessionId === "ses_worker" ? { kind: "ended", reason: "no process holds pid 7" } : { kind: "idle" };
    };
    const poller = new MemberStatePoller(team, { probe, intervalMs: 5 });
    poller.resume(() => {});
    await new Promise((resolve) => setTimeout(resolve, 60));
    poller.pause();
    assert.equal(calls.filter((c) => c === "ses_worker").length, 1);
    assert.ok(calls.filter((c) => c === "ses_lead").length > 1);
  });

  test("over two real doors: one agent-card GET each across three rounds, at most three ListTasks per round, and an unref()'d timer", async (t) => {
    const leadDoor = await door([], "ses_lead");
    const workerDoor = await door([{ id: "tsk_w", state: "TASK_STATE_WORKING" }], "ses_worker");
    const f: Formation = {
      formationId: FRM,
      members: [member("lead", { url: leadDoor.url, doorToken: T }), member("worker", { url: workerDoor.url, doorToken: T })],
      ended: { members: [], unreadableRoots: 0 },
    };

    const intervalMs = 40;
    const timers: Array<{ unrefed: boolean }> = [];
    const realSetTimeout = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", ((fn: () => void, ms?: number, ...rest: unknown[]) => {
      const handle = realSetTimeout(fn, ms, ...rest) as unknown as NodeJS.Timeout;
      if (ms === intervalMs) {
        const seen = { unrefed: false };
        timers.push(seen);
        const unref = handle.unref.bind(handle);
        handle.unref = () => { seen.unrefed = true; return unref(); };
      }
      return handle;
    }) as typeof setTimeout);

    const inner = createMemberProbe({ processState: alive });
    const probed = new Map<string, number>();
    const finished = new Map<string, number>();
    const probe = async (record: CapsuleRecord) => {
      probed.set(record.sessionId, (probed.get(record.sessionId) ?? 0) + 1);
      const state = await inner(record);
      finished.set(record.sessionId, (finished.get(record.sessionId) ?? 0) + 1);
      return state;
    };
    const poller = new MemberStatePoller(f, { intervalMs, probe });
    poller.resume(() => {});
    const deadline = Date.now() + 5000;
    while ((finished.get("ses_lead") ?? 0) < 3 || (finished.get("ses_worker") ?? 0) < 3) {
      if (Date.now() > deadline) throw new Error("three rounds did not finish");
      await new Promise((resolve) => realSetTimeout(resolve, 5));
    }
    poller.pause();
    await new Promise((resolve) => realSetTimeout(resolve, intervalMs * 2));

    assert.deepEqual(poller.get("ses_lead"), { kind: "idle" });
    assert.deepEqual(poller.get("ses_worker"), { kind: "working", tasks: 1 });
    const rounds = probed.get("ses_lead")!;
    assert.equal(rounds, 3, "pausing stopped the rounds");
    for (const d of [leadDoor, workerDoor]) {
      const gets = d.requests.filter((r) => r.httpMethod === "GET" && r.path === "/.well-known/agent-card.json");
      assert.equal(gets.length, 1, "one agent-card GET across the rounds");
      assert.ok(listTasks(d).length <= 3 * rounds);
      for (const r of d.requests.filter((r) => r.httpMethod === "POST")) {
        assert.equal(r.authorization, `Bearer ${T}`);
        assert.ok(["GetExtendedAgentCard", "ListTasks"].includes(r.rpcMethod!), `sent ${r.rpcMethod}`);
      }
    }
    assert.equal(listTasks(leadDoor).length, 9, "an idle member costs three ListTasks a round");
    assert.equal(listTasks(workerDoor).length, 6, "a working member costs two");
    assert.ok(timers.length >= 2, "the poller scheduled its rounds with setTimeout");
    assert.ok(timers.every((x) => x.unrefed), "every round timer was unref()'d");
  });
});

describe("S11: the words", () => {
  const coder = member("coder");
  const lead = member("lead");
  const reviewer = member("reviewer");
  const worker = member("worker");
  const crew: Formation = { formationId: FRM, members: [coder, lead, reviewer, worker], ended: { members: [], unreadableRoots: 0 } };

  test("row words, pluralised", () => {
    assert.equal(memberStateWords(undefined), "checking…");
    assert.equal(memberStateWords({ kind: "working", tasks: 1 }), "working");
    assert.equal(memberStateWords({ kind: "working", tasks: 2 }), "working on 2 tasks");
    assert.equal(memberStateWords({ kind: "waiting", tasks: 1 }), "waiting for input");
    assert.equal(memberStateWords({ kind: "waiting", tasks: 3 }), "waiting for input on 3 tasks");
    assert.equal(memberStateWords({ kind: "idle" }), "idle");
    assert.equal(memberStateWords({ kind: "not-answering", reason: "r" }), "not answering");
    assert.equal(memberStateWords({ kind: "ended", reason: "r" }), "ended");
  });

  test("the live summary: non-zero counts in order, a mur-unreachable member not answering", () => {
    const states = new Map<string, MemberState>([
      ["ses_coder", { kind: "idle" }],
      ["ses_lead", { kind: "working", tasks: 1 }],
      ["ses_worker", { kind: "waiting", tasks: 1 }],
    ]);
    assert.equal(liveSummary(crew, (id) => states.get(id)), "1 working · 1 waiting for input · 1 idle · 1 checking");
    states.set("ses_reviewer", { kind: "ended", reason: "no process holds pid 7" });
    const half: Formation = {
      formationId: FRM,
      members: [member("coder", {}, "not-answering"), lead, reviewer, worker],
      ended: { members: [{ name: "old", sessionId: "ses_old", reason: "r" }], unreadableRoots: 0 },
    };
    assert.equal(liveSummary(half, (id) => states.get(id)), "1 working · 1 waiting for input · 1 not answering · 2 ended");
  });

  test("which members can be watched", () => {
    assert.equal(isWatchable(lead, undefined), true);
    assert.equal(isWatchable(lead, { kind: "idle" }), true);
    assert.equal(isWatchable(lead, { kind: "ended", reason: "r" }), false);
    assert.equal(isWatchable(lead, { kind: "not-answering", reason: "r" }), false);
    assert.equal(isWatchable(member("coder", {}, "not-answering"), { kind: "idle" }), false);
  });

  test("the stop's question, notice and stopping line name the full id and count as written", () => {
    assert.equal(
      stopConfirmLine(crew, [lead, worker]),
      `Stop team ${FRM}? mur stop will end its 2 members: lead, worker. y to stop · any other key to keep it running`,
    );
    assert.equal(
      stopConfirmLine(crew, [lead]),
      `Stop team ${FRM}? mur stop will end its 1 member: lead. y to stop · any other key to keep it running`,
    );
    assert.equal(nothingToStopNotice(FRM), `Every member of team ${FRM} listed here has ended, so there is nothing to stop.`);
    assert.equal(
      stoppingLine(FRM),
      `Stopping team ${FRM} with mur stop. Members its launcher started wind down within 40 seconds; ` +
        "a member started by hand is stopped on its own after that, which can take longer.",
    );
  });

  test("moving a watch, and a watched member that ended", () => {
    assert.equal(noOneToSwitchToLine(FRM), `No other member of team ${FRM} is running, so there is no one to switch to.`);
    assert.equal(endedNotice("worker", "no process holds pid 1234"), "worker ended while you were watching it: no process holds pid 1234.");
    assert.equal(endedNotice("worker", CLOSED_REASON), "worker ended while you were watching it: it shut down.");
    assert.equal(
      watchLine("watching", "worker", false, true),
      "  watching worker — nothing you type is sent · s to steer · Tab for the next member · Ctrl+C to go back to the team",
    );
    assert.equal(
      watchLine("watching", "worker", true, true),
      "  watching worker — it is waiting for an answer · s to steer and answer it · Tab for the next member · Ctrl+C to go back to the team",
    );
    assert.equal(
      watchLine("watching", "worker", false),
      "  watching worker — nothing you type is sent · s to steer · Ctrl+C to go back to the team",
      "without a next member, 1c3711cc's line byte for byte",
    );
    assert.equal(watchLine("confirm", "worker", false, true), watchLine("confirm", "worker", false));
    assert.equal(WATCH_SWITCH_FOOTER_HINT, "[tab] next member");
  });

  test("the details' Status line takes the state", () => {
    const now = new Date("2026-10-22T12:00:00Z");
    const status = (s: Parameters<typeof memberDetailLines>[3]) => memberDetailLines(crew, worker, now, s).find((l) => l.startsWith("Status"));
    assert.equal(status({ kind: "waiting", tasks: 1 }), "Status   waiting for input");
    assert.equal(status({ kind: "working", tasks: 2 }), "Status   working on 2 tasks");
    assert.equal(status({ kind: "idle" }), "Status   idle");
    assert.equal(status("checking"), "Status   checking…");
    assert.equal(status({ kind: "not-answering", reason: "its door did not answer" }), "Status   not answering: its door did not answer");
    assert.equal(status({ kind: "ended", reason: "no process holds pid 7" }), "Status   ended: no process holds pid 7");
    assert.equal(status(undefined), "Status   running", "without a state, as before");
  });

  test("no word says formation", () => {
    const all = [
      memberStateWords(undefined),
      liveSummary(crew, () => ({ kind: "idle" })),
      stopConfirmLine(crew, [lead]),
      nothingToStopNotice(FRM),
      stoppingLine(FRM),
      noOneToSwitchToLine(FRM),
      endedNotice("worker", "r"),
      watchLine("watching", "worker", false, true),
    ];
    for (const s of all) assert.doesNotMatch(s.replace(FRM, ""), /formation/i, s);
  });
});
