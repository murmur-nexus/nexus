// watchMember carries a watch from member to member on Tab, without putting its host back
// in between, and hands the screen back once — naming the member watched last. Over two
// real loopback doors, with no module mock.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";

import { TUI } from "../src/tui/tui.js";
import type { Component } from "../src/tui/tui.js";
import type { Terminal } from "../src/tui/terminal.js";
import { freshProcessState, processStartToken } from "../src/capsuleRegistry.js";
import type { Formation, FormationMember } from "../src/capsuleRegistry.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { watchMember } from "../src/memberWatch.js";
import type { WatchOutcome } from "../src/watchMode.js";
import { startFakeDoor, statusFrame, type FakeDoor } from "./support/fakeDoor.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";
import { KeyTerminal } from "./support/keyTerminal.js";

const T = "mdt_member_switch_token_0123456789";
const FRM = formationId("8");
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

let doors: FakeDoor[] = [];
afterEach(async () => {
  for (const door of doors.splice(0)) await door.close();
});

async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function memberOn(name: string, doorToken = T): Promise<{ door: FakeDoor; member: FormationMember }> {
  const door = await startFakeDoor({
    sessionId: `ses_${name}`,
    token: doorToken,
    capsuleName: `demo-${name}`,
    tasks: [],
    watchFrames: [statusFrame(`tsk_${name}`, "TASK_STATE_WORKING")],
    holdWatch: true,
  });
  doors.push(door);
  const record = capsuleRecord({
    sessionId: `ses_${name}`,
    url: door.url.replace(/^http:\/\//, ""),
    // This test process, which is alive: Tab reads a member's process before it switches.
    pid: process.pid,
    processStart: processStartToken(process.pid)!,
    formationId: FRM,
    formationMember: name,
    doorToken: T,
  });
  return { door, member: { name, status: "running", record } };
}

async function setup(workerDoorToken = T) {
  const lead = await memberOn("lead");
  const worker = await memberOn("worker", workerDoorToken);
  const formation: Formation = { formationId: FRM, members: [lead.member, worker.member], ended: { members: [], unreadableRoots: 0 } };

  const term = new KeyTerminal();
  const tui = new TUI(term as unknown as Terminal);
  tui.start();
  const hostCtrlC: true[] = [];
  const host: Component = { render: () => ["the team's member list"] };
  tui.addInputListener((event) => {
    if (event.ctrl && event.key === "c") {
      hostCtrlC.push(true);
      return { consume: true };
    }
  });
  tui.addChild(host);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tuiAny = tui as any;
  const isChild = () => (tuiAny.children as Component[]).includes(host);
  const hostSeen: boolean[] = [];
  const originalRender = tui.requestRender.bind(tui);
  tui.requestRender = (...args: Parameters<TUI["requestRender"]>) => {
    hostSeen.push(isChild());
    originalRender(...args);
  };

  const asked: FormationMember[] = [];
  const nextMember = (after: FormationMember) => {
    asked.push(after);
    return after === lead.member ? worker.member : lead.member;
  };
  const ownerCalls = (d: FakeDoor) =>
    d.requests.filter((r) => r.rpcMethod === "SendMessage" || r.rpcMethod === "CancelTask" || r.rpcMethod === "murmur.StopSession");
  const watches = (d: FakeDoor) => d.requests.filter((r) => r.rpcMethod === "murmur.WatchSession").length;
  const frame = () => (tuiAny.children as Component[]).flatMap((c) => c.render(100)).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  return { lead, worker, formation, term, tui, tuiAny, host, hostCtrlC, isChild, hostSeen, asked, nextMember, ownerCalls, watches, frame };
}

describe("S9: watchMember carries the watch from member to member and hands the screen back once", () => {
  test("Tab moves lead's watch to worker with the host off screen throughout; Ctrl+C hands back once, naming worker", async () => {
    const s = await setup();
    let settled: WatchOutcome | undefined;
    const outcome = watchMember(s.tui, s.host, s.formation, s.lead.member, { config: DEFAULT_CONFIG, nextMember: s.nextMember });
    void outcome.then((o) => { settled = o; });
    await until(() => s.watches(s.lead.door) === 1, "lead's watch");
    assert.equal(s.isChild(), false);

    s.term.press("tab");
    assert.deepEqual(s.asked, [s.lead.member]);
    assert.equal(s.asked[0], s.lead.member, "nextMember was called with lead itself");
    await until(() => s.watches(s.worker.door) === 1, "worker's watch");
    await until(() => s.lead.door.watchesClosed() === 1, "lead's watch to be aborted");
    assert.equal(s.isChild(), false);
    assert.equal(settled, undefined, "a switch is never resolved");
    for (const r of s.worker.door.requests.filter((r) => r.httpMethod === "POST")) assert.equal(r.authorization, `Bearer ${T}`);

    const rendersBeforeBack = s.hostSeen.length;
    assert.ok(rendersBeforeBack > 0);
    s.term.press("ctrl+c");
    const o = await outcome;
    assert.deepEqual(o, { kind: "detached", member: s.worker.member });
    assert.equal((o as { member: FormationMember }).member, s.worker.member, "the very object");
    assert.ok(!s.hostSeen.slice(0, rendersBeforeBack).includes(true), "the host was off the TUI at every render until the hand-back");
    assert.equal(s.isChild(), true);
    assert.equal(s.tui.historyLength, 0);
    assert.equal(s.tuiAny.focusedComponent, null);
    assert.deepEqual(s.hostCtrlC, [], "both watches' Ctrl+C were the watch's");

    s.term.press("ctrl+c");
    assert.deepEqual(s.hostCtrlC, [true], "the next Ctrl+C reaches the host");
    assert.deepEqual(s.ownerCalls(s.lead.door), []);
    assert.deepEqual(s.ownerCalls(s.worker.door), []);
  });

  test("S8: askSteer asks only in lead's window; n, then Tab, opens worker's window watching", async () => {
    const s = await setup();
    const outcome = watchMember(s.tui, s.host, s.formation, s.lead.member, {
      config: DEFAULT_CONFIG,
      nextMember: s.nextMember,
      askSteer: true,
    });
    await until(() => s.watches(s.lead.door) === 1, "lead's watch");
    assert.match(s.frame(), /Steer lead\?/);

    s.term.press("n");
    assert.match(s.frame(), /watching lead — nothing you type is sent/);
    s.term.press("tab");
    await until(() => s.watches(s.worker.door) === 1, "worker's watch");
    assert.match(s.frame(), /watching worker — nothing you type is sent/);
    assert.doesNotMatch(s.frame(), /Steer worker\?/);

    s.term.press("ctrl+c");
    assert.deepEqual(await outcome, { kind: "detached", member: s.worker.member });
    assert.deepEqual(s.ownerCalls(s.lead.door), []);
    assert.deepEqual(s.ownerCalls(s.worker.door), []);
  });

  test("a worker whose door refuses the token: failed, naming worker, never the token", async () => {
    const s = await setup("other");
    const outcome = watchMember(s.tui, s.host, s.formation, s.lead.member, { config: DEFAULT_CONFIG, nextMember: s.nextMember });
    await until(() => s.watches(s.lead.door) === 1, "lead's watch");
    s.term.press("tab");
    const o = await outcome;
    assert.equal(o.kind, "failed");
    assert.equal((o as { member: FormationMember }).member, s.worker.member);
    const reason = (o as { reason: string }).reason;
    assert.ok(!reason.includes(T), reason);
    assert.equal(s.isChild(), true);
    assert.equal(s.tui.historyLength, 0);
    s.term.press("ctrl+c");
    assert.deepEqual(s.hostCtrlC, [true]);
  });

  test("a worker that shuts down while watched: ended, it shut down, naming worker", async () => {
    const s = await setup();
    const outcome = watchMember(s.tui, s.host, s.formation, s.lead.member, { config: DEFAULT_CONFIG, nextMember: s.nextMember });
    await until(() => s.watches(s.lead.door) === 1, "lead's watch");
    s.term.press("tab");
    await until(() => s.watches(s.worker.door) === 1, "worker's watch");
    s.worker.door.endWatch({ closed: true });
    const o = await outcome;
    assert.deepEqual(o, { kind: "ended", reason: "it shut down", member: s.worker.member });
    assert.equal(s.isChild(), true);
    assert.deepEqual(s.ownerCalls(s.worker.door), []);
  });

  test("Tab twice goes lead → worker → lead", async () => {
    const s = await setup();
    const outcome = watchMember(s.tui, s.host, s.formation, s.lead.member, { config: DEFAULT_CONFIG, nextMember: s.nextMember });
    await until(() => s.watches(s.lead.door) === 1, "lead's watch");
    s.term.press("tab");
    await until(() => s.watches(s.worker.door) === 1, "worker's watch");
    s.term.press("tab");
    await until(() => s.watches(s.lead.door) === 2, "lead's second watch");
    assert.deepEqual(s.asked, [s.lead.member, s.worker.member]);
    s.term.press("ctrl+c");
    assert.deepEqual(await outcome, { kind: "detached", member: s.lead.member });
  });

  test("Tab past a gone reviewer: worker's window opens with the line saying so, before its arrival block", async () => {
    const s = await setup();
    // A member whose process is gone: a pid never allocated.
    const reviewer: FormationMember = {
      name: "reviewer",
      status: "running",
      record: capsuleRecord({ sessionId: "ses_reviewer", formationId: FRM, formationMember: "reviewer", pid: 0x7fffffff, processStart: "irrelevant" }),
    };
    const proc = freshProcessState(reviewer.record);
    assert.equal(proc.kind, "gone");
    const skipLine = `  reviewer has ended (${(proc as { reason: string }).reason}), so Tab skipped it.`;
    const formation: Formation = { ...s.formation, members: [s.lead.member, reviewer, s.worker.member] };
    const nextMember = (after: FormationMember) =>
      after === s.lead.member ? reviewer : after === reviewer ? s.worker.member : s.lead.member;

    s.term.width = 160;
    const commits: string[] = [];
    const originalCommit = s.tui.commit.bind(s.tui);
    s.tui.commit = (lines: string[]) => {
      commits.push(...lines.map(plain));
      originalCommit(lines);
    };

    const outcome = watchMember(s.tui, s.host, formation, s.lead.member, { config: DEFAULT_CONFIG, nextMember });
    await until(() => s.watches(s.lead.door) === 1, "lead's watch");
    await until(() => commits.some((l) => l.startsWith("  Watching lead of team")), "lead's arrival block");
    const beforeSwitch = commits.length;
    s.term.press("tab");
    await until(() => s.watches(s.worker.door) === 1, "worker's watch");
    await until(() => commits.slice(beforeSwitch).some((l) => l.startsWith("  Watching worker of team")), "worker's arrival block");

    assert.ok(!commits.slice(0, beforeSwitch).some((l) => l.includes("so Tab skipped it")), "lead's window said nothing of it");
    const after = commits.slice(beforeSwitch);
    const skip = after.indexOf(skipLine);
    const arrival = after.findIndex((l) => l.startsWith("  Watching worker of team"));
    assert.ok(skip !== -1 && skip < arrival, after.join("\n"));
    assert.equal(s.isChild(), false, "the host stays off screen");

    s.term.press("ctrl+c");
    assert.deepEqual(await outcome, { kind: "detached", member: s.worker.member });
  });
});
