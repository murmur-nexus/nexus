// watchHandoff opens the watch-only member watch on a capsule the session handed work
// to, in place of the session screen, and puts that screen back when the watch is over.
// Over a real loopback door, with no module mock.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";

import { TUI } from "../src/tui/tui.js";
import type { Component } from "../src/tui/tui.js";
import type { Terminal } from "../src/tui/terminal.js";
import type { Formation, FormationMember } from "../src/capsuleRegistry.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { watchHandoff } from "../src/memberWatch.js";
import type { HandoffTarget } from "../src/handoffReach.js";
import { WATCH_SESSION_FOOTER_HINT, WATCH_SWITCH_FOOTER_HINT } from "../src/watchMode.js";
import { startFakeDoor, statusFrame, type FakeDoor } from "./support/fakeDoor.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";
import { KeyTerminal } from "./support/keyTerminal.js";

const T = "mdt_handoff_watch_token_0123456789";
const FRM = formationId("c");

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

async function setup(sessionId: string, member?: string) {
  const door = await startFakeDoor({
    sessionId,
    token: T,
    tasks: [],
    watchFrames: [statusFrame("tsk_child1", "TASK_STATE_WORKING")],
    holdWatch: true,
  });
  doors.push(door);
  const term = new KeyTerminal();
  const tui = new TUI(term as unknown as Terminal);
  tui.start();

  const hostCtrlC: true[] = [];
  const host: Component = { render: () => ["the session that handed it on"] };
  tui.addInputListener((event) => {
    if (event.ctrl && event.key === "c") {
      hostCtrlC.push(true);
      return { consume: true };
    }
  });
  tui.addChild(host);

  const record = capsuleRecord({
    sessionId,
    url: door.url.replace(/^http:\/\//, ""),
    doorToken: T,
    ...(member !== undefined ? { formationId: FRM, formationMember: member } : {}),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tuiAny = tui as any;
  const isChild = () => (tuiAny.children as Component[]).includes(host);
  const frame = () => (tuiAny.children as Component[]).flatMap((c) => c.render(100)).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  const ownerCalls = () =>
    door.requests.filter((r) => r.rpcMethod === "SendMessage" || r.rpcMethod === "CancelTask" || r.rpcMethod === "murmur.StopSession");
  return { door, term, tui, tuiAny, host, hostCtrlC, record, isChild, frame, ownerCalls };
}

describe("watchHandoff", () => {
  test("a sub-capsule: the host leaves, the watch goes back to the session, and Ctrl+C returns it", async () => {
    const s = await setup("ses_child");
    const target: HandoffTarget = { kind: "sub-capsule", record: s.record, label: "reviewer" };
    const outcome = watchHandoff(s.tui, s.host, target, { config: DEFAULT_CONFIG });
    await until(() => s.door.requests.some((r) => r.rpcMethod === "murmur.WatchSession"), "the watch");
    assert.equal(s.isChild(), false, "the host is off the TUI while watching");
    await until(() => s.frame().includes(WATCH_SESSION_FOOTER_HINT), "the session footer");
    assert.ok(!s.frame().includes("the session that handed it on"));

    s.term.press("x");
    s.term.press("enter");
    assert.deepEqual(s.ownerCalls(), [], "typing sends nothing while watching");

    s.term.press("ctrl+c");
    assert.deepEqual(await outcome, { kind: "detached" });
    assert.equal(s.isChild(), true);
    assert.equal(s.tui.historyLength, 0);
    assert.equal(s.tuiAny.focusedComponent, null);
    assert.equal(s.tui.onRowClick, null);
    assert.deepEqual(s.hostCtrlC, [], "the watch's Ctrl+C was the watch's");

    s.term.press("ctrl+c");
    assert.deepEqual(s.hostCtrlC, [true], "the next Ctrl+C reaches the host");
    assert.deepEqual(s.ownerCalls(), []);
  });

  test("a sub-capsule: Esc goes back too", async () => {
    const s = await setup("ses_child");
    const target: HandoffTarget = { kind: "sub-capsule", record: s.record, label: "reviewer" };
    const outcome = watchHandoff(s.tui, s.host, target, { config: DEFAULT_CONFIG });
    await until(() => s.frame().includes(WATCH_SESSION_FOOTER_HINT), "the session footer");

    s.term.press("escape");
    assert.deepEqual(await outcome, { kind: "detached" });
    assert.equal(s.isChild(), true);
    assert.deepEqual(s.ownerCalls(), []);
  });

  test("a member: the team's watch, going back to the session, with no Tab", async () => {
    const s = await setup("ses_worker", "worker");
    const member: FormationMember = { name: "worker", status: "running", record: s.record };
    const formation: Formation = { formationId: FRM, members: [member], ended: { members: [], unreadableRoots: 0 } };
    const outcome = watchHandoff(s.tui, s.host, { kind: "member", formation, member }, { config: DEFAULT_CONFIG });
    await until(() => s.frame().includes(WATCH_SESSION_FOOTER_HINT), "the session footer");
    assert.equal(s.isChild(), false);
    assert.ok(!s.frame().includes(WATCH_SWITCH_FOOTER_HINT), "Tab is not offered");

    s.term.press("ctrl+c");
    assert.deepEqual(await outcome, { kind: "detached", member });
    assert.equal(s.isChild(), true);
    assert.deepEqual(s.ownerCalls(), []);
  });
});
