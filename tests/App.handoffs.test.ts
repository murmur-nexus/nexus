// The hand-off panel in a running App: what `/tasks` does, that a session handing
// nothing on draws no panel, and a watch window's member hand-off from its row through
// Enter to its watch and back.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  launchApp,
  resetFakeCapsuleScripts,
  scriptEvents,
  scriptWatchEvent,
  getStreamedPayloads,
  type FakeEvent,
} from "./support/streamHarness.js";
import { attachTarget } from "../src/capsuleRegistry.js";
import type { CapsuleRecord, Formation, MachineCapsules } from "../src/capsuleRegistry.js";
import type { HandoffDeps } from "../src/App.js";
import type { HandoffTarget } from "../src/handoffReach.js";
import type { Component } from "../src/tui/index.js";
import type { A2AEvent } from "../src/client.js";
import type { WatchOutcome } from "../src/watchMode.js";
import { HandoffPanel } from "../src/components/HandoffPanel.js";
import { NOTHING_HANDED_ON } from "../src/handoffs.js";
import { dispatchKeybinding } from "../src/tui/keybindings.js";
import { parseKey } from "../src/tui/keys.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";

const F = formationId("a");
const plain = (lines: readonly string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const history = (tui: any): string[] => plain(tui.history as string[]);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const transcript = (tui: any): string => history(tui).map((r) => r.trim()).join(" ").replace(/\s+/g, " ");

const status = (taskId: string, state: string, final = false): FakeEvent =>
  ({ type: "TaskStatusUpdateEvent", taskId, status: { state }, final });
const memberCall = (taskId: string): FakeEvent[] => [
  { type: "TaskToolCallStartedEvent", taskId, toolCallId: "call_1", toolName: "call-member" },
  {
    type: "TaskArtifactUpdateEvent",
    taskId,
    artifact: {
      tool_name: "call-member",
      content: { call_id: "mcl_1", member: "worker", status: "started", task_id: "tsk_w" },
      fence_source: "tool:call-member",
      tool_call_id: "call_1",
      is_error: false,
    },
  },
];

const lead = capsuleRecord({ sessionId: "ses_lead", url: "127.0.0.1:40998", formationId: F, formationMember: "lead", capsuleName: "tm-team-lead", capsuleVersion: "0.1.0" });
const worker = capsuleRecord({ sessionId: "ses_worker", url: "127.0.0.1:40999", formationId: F, formationMember: "worker", capsuleName: "tm-team-worker", capsuleVersion: "0.1.0" });
const team: Formation = {
  formationId: F,
  members: [
    { name: "lead", status: "running", record: lead },
    { name: "worker", status: "running", record: worker },
  ],
  ended: undefined,
};
const machine: MachineCapsules = { capsules: new Map([[lead.sessionId, lead], [worker.sessionId, worker]]), formations: [team], standalone: [] };

/** Deps that read the listing above, follow nothing, and record each open. */
function deps(outcome: () => Promise<WatchOutcome> = async () => ({ kind: "detached" })) {
  const opens: { target: HandoffTarget; host: Component }[] = [];
  const follows: CapsuleRecord[] = [];
  const handoffs: HandoffDeps = {
    readMachine: async () => machine,
    // eslint-disable-next-line require-yield
    follow: async function* (record: CapsuleRecord): AsyncIterable<A2AEvent> {
      follows.push(record);
    },
    open: (target, host) => {
      opens.push({ target, host });
      return outcome();
    },
  };
  return { handoffs, opens, follows };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function press(tui: any, raw: string): void {
  const event = parseKey(raw);
  if (dispatchKeybinding(event)?.consume) return;
  tui.focusedComponent?.handleInput(event);
}

// Every watch App registers a global Ctrl+C binding until it detaches, and a local launch
// runs an alive timer: leave neither behind.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let watchApps: any[] = [];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let ownedApps: any[] = [];
afterEach(() => {
  for (const app of watchApps.splice(0)) app.detach({ kind: "detached" });
  for (const app of ownedApps.splice(0)) {
    if (app.aliveTimer) clearInterval(app.aliveTimer);
    app.aliveTimer = null;
    app.stopHandoffs();
    app.sessionScreen?.clearLiveTask();
    for (const unregister of app.unregisterBindings.splice(0)) unregister();
  }
});

function temp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function ownedSession(events: FakeEvent[], handoffs: HandoffDeps) {
  resetFakeCapsuleScripts();
  scriptEvents(events);
  const { app, tui, term } = await launchApp({ workdir: temp("nexus-handoffs-work-"), handoffs });
  ownedApps.push(app);
  assert.ok(app.sessionScreen, "the session screen is up");
  return { app, tui, term };
}

describe("/tasks", () => {
  test("with nothing handed on: echoed, then the line saying so, and nothing sent", async () => {
    const { handoffs } = deps();
    const { app, tui } = await ownedSession([], handoffs);
    app.sessionScreen.onSend("/tasks");
    await wait(30);
    const rows = history(tui).map((r) => r.trim());
    const echo = rows.indexOf("› /tasks");
    const said = rows.indexOf(NOTHING_HANDED_ON);
    assert.ok(echo >= 0 && echo < said, rows.join("\n"));
    assert.deepEqual(getStreamedPayloads(), []);
  });

  test("with a row: the panel takes the focus, and nothing is sent", async () => {
    const { handoffs } = deps();
    const { app, tui } = await ownedSession([status("tsk_l", "working"), ...memberCall("tsk_l")], handoffs);
    app.handleSend("ask the worker");
    await wait(100);
    assert.equal(getStreamedPayloads().length, 1);
    app.sessionScreen.onSend("/tasks");
    await wait(30);
    assert.ok(tui.focusedComponent instanceof HandoffPanel, "the panel has the focus");
    assert.ok(history(tui).some((r) => r.trim() === "› /tasks"));
    assert.ok(!history(tui).some((r) => r.includes(NOTHING_HANDED_ON)));
    assert.equal(getStreamedPayloads().length, 1, "/tasks sent nothing");
  });
});

describe("control: a session that hands nothing on", () => {
  test("a task running only a shell call draws no panel line and no hint in any live frame", async () => {
    const { handoffs } = deps();
    const events: FakeEvent[] = [
      status("tsk_s", "working"),
      { type: "TaskToolCallStartedEvent", taskId: "tsk_s", toolCallId: "call_1", toolName: "shell" },
      { type: "TaskArtifactUpdateEvent", taskId: "tsk_s", artifact: { tool_name: "shell", content: "$ ls\nsrc", tool_call_id: "call_1" } },
      { type: "TaskTextOutputEvent", taskId: "tsk_s", text: "listed", final: true },
      status("tsk_s", "completed", true),
    ];
    const { app, term } = await ownedSession(events, handoffs);
    const screen = app.sessionScreen;
    const frames: string[][] = [];
    const render = screen.render.bind(screen);
    screen.render = (width: number) => {
      const frame = render(width);
      frames.push(plain(frame));
      return frame;
    };
    app.handleSend("list the files");
    await wait(200);
    frames.push(plain(screen.render(term.width)));
    assert.ok(frames.length > 1, "frames were drawn");
    for (const frame of frames) {
      assert.ok(!frame.some((l) => /hand-off|↓ to choose|member |sub-capsule/.test(l)), frame.join("\n"));
    }
    assert.ok(app.handoffs.isEmpty());
    assert.equal(app.handoffTimer, null, "no tick runs");
  });
});

describe("a watch window's member hand-off", () => {
  function watchOn(handoffs: HandoffDeps, detaches: WatchOutcome[] = []) {
    return {
      handoffs,
      watch: {
        target: attachTarget(lead),
        member: "lead",
        formationId: F,
        onDetach: (o: WatchOutcome) => detaches.push(o),
      },
    };
  }

  test("the row, then Down and Enter open the worker's watch on the session screen, and the screen comes back whole", async () => {
    resetFakeCapsuleScripts();
    let resolveOpen!: (o: WatchOutcome) => void;
    const { handoffs, opens, follows } = deps(() => new Promise((resolve) => { resolveOpen = resolve; }));
    scriptWatchEvent(status("tsk_l", "working"));
    for (const e of memberCall("tsk_l")) scriptWatchEvent(e);
    const { app, tui, term } = await launchApp(watchOn(handoffs));
    watchApps.push(app);
    await wait(300);

    const frame = plain(app.sessionScreen.render(term.width));
    assert.ok(frame.some((l) => l.includes("member worker · tm-team-worker@0.1.0 · working")), frame.join("\n"));
    assert.equal(follows.length, 1, "the worker's door is followed");
    assert.equal(follows[0], worker, "with the listing's own record");

    const before = [...tui.history];
    assert.ok(before.length > 0);
    press(tui, "\x1b[B");
    assert.ok(tui.focusedComponent instanceof HandoffPanel, "Down on the watch line chose the panel");
    press(tui, "\r");
    await wait(10);
    assert.equal(opens.length, 1);
    assert.equal(opens[0].host, app.sessionScreen, "opened in place of the session screen");
    const target = opens[0].target;
    assert.ok(target.kind === "member");
    assert.equal(target.member.record.sessionId, "ses_worker");
    assert.equal(target.member.record, worker, "the record is the listing's own object");
    assert.deepEqual(tui.history, [], "the watch gets an empty history");

    // While it is open, Ctrl+C is the watch's, not this window's.
    press(tui, "\x03");
    assert.equal(app.detached, false, "this window did not detach");

    // Something committed meanwhile is kept, and drawn once the watch is left.
    app.sessionScreen.showSystemMessage("said while away");
    assert.deepEqual(tui.history, []);

    resolveOpen({ kind: "detached" });
    await wait(10);
    // Compared as drawn: `commit` closes each row with a reset that a rebuild does not repeat.
    const after = history(tui);
    for (const row of plain(before)) assert.ok(after.includes(row), `lost: ${row}\n${after.join("\n")}`);
    assert.match(transcript(tui), /said while away/);
    assert.equal(tui.focusedComponent?.constructor.name, "WatchLine", "the focus is back on the watch line");
    assert.equal(app.handoffOpen, false);
    assert.equal(typeof tui.onRowClick, "function");
  });

  test("a watch that could not start says so on the session", async () => {
    resetFakeCapsuleScripts();
    const { handoffs, opens } = deps(async () => ({ kind: "failed", reason: "r" }));
    for (const e of memberCall("tsk_l")) scriptWatchEvent(e);
    const { app, tui } = await launchApp(watchOn(handoffs));
    watchApps.push(app);
    await wait(300);
    press(tui, "\x1b[B");
    press(tui, "\r");
    await wait(20);
    assert.equal(opens.length, 1);
    assert.match(transcript(tui), /nexus could not watch worker: r/);
  });

  test("a member mur does not list: the row says why, and Enter opens nothing", async () => {
    resetFakeCapsuleScripts();
    const { handoffs, opens } = deps();
    handoffs.readMachine = async () => ({ ...machine, formations: [{ ...team, members: [team.members[0]] }] });
    for (const e of memberCall("tsk_l")) scriptWatchEvent(e);
    const { app, tui, term } = await launchApp(watchOn(handoffs));
    watchApps.push(app);
    await wait(300);
    const frame = plain(app.sessionScreen.render(term.width + 60));
    assert.ok(frame.some((l) => l.includes(`member worker · working`) && l.includes(`nexus cannot reach it: mur does not list worker in team ${F}`)), frame.join("\n"));
    press(tui, "\x1b[B");
    press(tui, "\r");
    await wait(10);
    assert.equal(opens.length, 0);
  });

  test("the calling task's end settles the row, and a child's own events nest under it", async () => {
    resetFakeCapsuleScripts();
    const { handoffs } = deps();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    handoffs.follow = async function* (): AsyncIterable<A2AEvent> {
      yield { type: "TaskStatusUpdateEvent", taskId: "tsk_other", status: { state: "working" }, final: false } as A2AEvent;
      yield { type: "TaskToolCallStartedEvent", taskId: "tsk_w", toolCallId: "c_9", toolName: "delegate-task" } as A2AEvent;
      yield {
        type: "TaskArtifactUpdateEvent",
        taskId: "tsk_w",
        artifact: { tool_name: "delegate-task", content: { delegation_id: "dlg_1", session_id: "ses_child", capsule: "reviewer", version: "1.0.0", status: "started" }, fence_source: null, tool_call_id: "c_9", is_error: false, duration_ms: null, exit_code: null, truncated: undefined, raw: {} },
        final: false,
      } as A2AEvent;
      yield { type: "TaskStatusUpdateEvent", taskId: "tsk_w", status: { state: "input-required", prompt: "?" }, final: false } as A2AEvent;
      await gate;
    };
    for (const e of memberCall("tsk_l")) scriptWatchEvent(e);
    const { app, term } = await launchApp(watchOn(handoffs));
    watchApps.push(app);
    await wait(300);
    let frame = plain(app.sessionScreen.render(term.width + 60));
    assert.ok(frame.some((l) => l.includes("member worker · tm-team-worker@0.1.0 · waiting")), frame.join("\n"));
    assert.ok(frame.some((l) => /^ {4}└ sub-capsule reviewer@1\.0\.0 · working/.test(l)), frame.join("\n"));

    scriptWatchEvent(status("tsk_l", "completed", true));
    await wait(100);
    frame = plain(app.sessionScreen.render(term.width + 60));
    assert.ok(frame.some((l) => l.includes("member worker · tm-team-worker@0.1.0 · done")), frame.join("\n"));
    assert.equal(app.handoffFollows.size, 0, "the follow ended with the row");
    release();
  });
});
