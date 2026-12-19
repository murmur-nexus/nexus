// watchMember takes its host off the TUI for the watch and puts it back afterwards,
// with the TUI left as the host found it: no history, no focus, no row-click handler and
// no keybinding of the watch's. Over a real loopback door, with no module mock.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";

import { TUI } from "../src/tui/tui.js";
import type { Component } from "../src/tui/tui.js";
import type { Terminal } from "../src/tui/terminal.js";
import type { Formation, FormationMember } from "../src/capsuleRegistry.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { watchMember } from "../src/memberWatch.js";
import { startFakeDoor, statusFrame, type FakeDoor } from "./support/fakeDoor.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";
import { KeyTerminal } from "./support/keyTerminal.js";

const T = "mdt_member_watch_token_0123456789";
const FRM = formationId("b");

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

async function setup(doorToken: string) {
  const door = await startFakeDoor({
    sessionId: "ses_worker",
    token: doorToken,
    tasks: [],
    watchFrames: [statusFrame("tsk_lead1", "TASK_STATE_WORKING")],
    holdWatch: true,
  });
  doors.push(door);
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

  const record = capsuleRecord({
    sessionId: "ses_worker",
    url: door.url.replace(/^http:\/\//, ""),
    formationId: FRM,
    formationMember: "worker",
    doorToken: T,
  });
  const member: FormationMember = { name: "worker", status: "running", record };
  const formation: Formation = { formationId: FRM, members: [member], ended: { members: [], unreadableRoots: 0 } };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tuiAny = tui as any;
  const isChild = () => (tuiAny.children as Component[]).includes(host);
  const frame = () => (tuiAny.children as Component[]).flatMap((c) => c.render(100)).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  const ownerCalls = () =>
    door.requests.filter((r) => r.rpcMethod === "SendMessage" || r.rpcMethod === "CancelTask" || r.rpcMethod === "murmur.StopSession");
  return { door, term, tui, tuiAny, host, hostCtrlC, member, formation, isChild, frame, ownerCalls };
}

describe("S9: watchMember", () => {
  test("the host leaves for the watch and is back after Ctrl+C, with the TUI as it found it", async () => {
    const s = await setup(T);
    const outcome = watchMember(s.tui, s.host, s.formation, s.member, { config: DEFAULT_CONFIG });
    await until(() => s.door.requests.some((r) => r.rpcMethod === "murmur.WatchSession"), "the watch");
    assert.equal(s.isChild(), false, "the host is off the TUI while watching");
    assert.ok(s.tui.historyLength > 0);

    s.term.press("ctrl+c");
    assert.deepEqual(await outcome, { kind: "detached", member: s.member });
    assert.equal(s.isChild(), true);
    assert.equal(s.tui.historyLength, 0);
    assert.equal(s.tuiAny.focusedComponent, null);
    assert.equal(s.tui.onRowClick, null);
    assert.deepEqual(s.hostCtrlC, [], "the watch's Ctrl+C was the watch's");

    s.term.press("ctrl+c");
    assert.deepEqual(s.hostCtrlC, [true], "the next Ctrl+C reaches the host");
    assert.deepEqual(s.ownerCalls(), []);
  });

  test("S8: with askSteer the watch opens on the steer question; Ctrl+C still goes back, sending nothing", async () => {
    const s = await setup(T);
    const outcome = watchMember(s.tui, s.host, s.formation, s.member, { config: DEFAULT_CONFIG, askSteer: true });
    await until(() => s.door.requests.some((r) => r.rpcMethod === "murmur.WatchSession"), "the watch");
    await until(() => /Steer worker\? worker starts every message from nothing/.test(s.frame()), "the steer question, as the ack words it");

    s.term.press("ctrl+c");
    assert.deepEqual(await outcome, { kind: "detached", member: s.member });
    assert.equal(s.isChild(), true);
    assert.deepEqual(s.ownerCalls(), []);
  });

  test("a door that refuses the token fails the watch, naming mur ps and never the token", async () => {
    const s = await setup("other");
    const outcome = await watchMember(s.tui, s.host, s.formation, s.member, { config: DEFAULT_CONFIG });
    assert.equal(outcome.kind, "failed");
    const reason = (outcome as { reason: string }).reason;
    assert.match(reason, /mur ps/);
    assert.ok(!reason.includes(T), reason);
    assert.equal(s.isChild(), true);
    assert.equal(s.tui.historyLength, 0);
    assert.equal(s.tuiAny.focusedComponent, null);

    s.term.press("ctrl+c");
    assert.deepEqual(s.hostCtrlC, [true]);
    assert.deepEqual(s.ownerCalls(), []);
  });
});
