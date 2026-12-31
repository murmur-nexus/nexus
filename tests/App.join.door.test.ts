// A window that joined a capsule already running: a real App over a loopback door through
// the real murmur-sdk-ts, with a throwaway child process standing for the capsule's.
// This file must never import the stream harness, which mocks the SDK away.
import { test, describe, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { processStartToken } from "murmur-sdk-ts";

import { App } from "../src/App.js";
import { TUI } from "../src/tui/tui.js";
import type { Terminal } from "../src/tui/terminal.js";
import { attachTarget } from "../src/capsuleRegistry.js";
import { planJoin } from "../src/capsuleConversation.js";
import { presentationHistoryMessages, savePresentationHistory } from "../src/presentationHistory.js";
import { loadOpenTurns, saveOpenTurns } from "../src/openTurns.js";
import type { Message } from "../src/state.js";
import { capsuleRecord } from "./support/capsuleRecord.js";
import {
  gapFrame,
  startFakeDoor,
  statusFrame,
  textFrame,
  type FakeDoor,
  type FakeDoorOptions,
  type FakeDoorTask,
} from "./support/fakeDoor.js";
import { KeyTerminal } from "./support/keyTerminal.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";

const T = "mdt_join_token_0123456789abcdef";
const CTX = "ctx_join";
const GAP = "The capsule keeps only its last 512 stream events, so earlier steps are missing here.";
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

let mur: InstalledMurStub;
let root: string;
let elsewhere: string;
const cwdBefore = process.cwd();
const homeBefore = process.env.HOME;
before(() => {
  mur = installMurStub();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-attached-")));
  process.env.HOME = root;
  elsewhere = path.join(root, "elsewhere");
  fs.mkdirSync(elsewhere);
  process.chdir(elsewhere);
});
after(() => {
  process.chdir(cwdBefore);
  process.env.HOME = homeBefore;
  mur.restore();
  fs.rmSync(root, { recursive: true, force: true });
});

let doors: FakeDoor[] = [];
let children: ChildProcess[] = [];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let windows: { app: any; tui: TUI }[] = [];
afterEach(async () => {
  for (const { app, tui } of windows.splice(0)) {
    app.stopTriggers();
    app.releaseScreens();
    if (app.aliveTimer) clearInterval(app.aliveTimer);
    if (app.adoptCheckTimer) clearTimeout(app.adoptCheckTimer);
    tui.stop();
  }
  for (const door of doors.splice(0)) await door.close();
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

const done = (taskId: string) => statusFrame(taskId, "TASK_STATE_COMPLETED");
const working = (taskId: string) => statusFrame(taskId, "TASK_STATE_WORKING");
const task = (id: string, state = "TASK_STATE_COMPLETED", contextId = CTX): FakeDoorTask => ({ id, contextId, state });
const count = (text: string, part: string) => text.split(part).length - 1;

function turn(taskId: string, prompt: string, answer: string): Message[] {
  return [
    { id: `u-${taskId}`, role: "user", text: prompt },
    { id: `a-${taskId}`, role: "agent", taskId, finalState: "completed", items: [{ kind: "text", content: answer, complete: true }], response: answer },
  ];
}

interface Setup {
  tasks?: readonly FakeDoorTask[];
  door?: Partial<FakeDoorOptions>;
  /** Writes what is in the capsule's folder before the window opens. */
  history?: (workdir: string) => void;
  /** False: a window `--resume` opened, which may stop the capsule. */
  leaveOnly?: boolean;
}

let folders = 0;
async function joined(setup: Setup = {}) {
  const workdir = path.join(root, `capsule-${++folders}`);
  fs.mkdirSync(workdir);
  setup.history?.(workdir);
  const door = await startFakeDoor({
    sessionId: "ses_join",
    token: T,
    tasks: setup.tasks ?? [],
    holdWatch: true,
    distinctTaskIds: true,
    ...setup.door,
  });
  doors.push(door);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  children.push(child);
  const record = capsuleRecord({
    sessionId: "ses_join",
    url: door.url.replace(/^http:\/\//, ""),
    pid: child.pid!,
    processStart: processStartToken(child.pid!)!,
    workdir,
    doorToken: T,
  });
  const join = await planJoin({ ...record, url: record.url, doorToken: T });

  const term = new KeyTerminal();
  term.width = 200;
  const tui = new TUI(term as unknown as Terminal);
  const commits: string[] = [];
  const originalCommit = tui.commit.bind(tui);
  tui.commit = (lines: string[]) => {
    commits.push(...lines.map(plain));
    originalCommit(lines);
  };
  tui.start();
  const app = new App(tui, {
    attach: attachTarget(record),
    leaveOnly: setup.leaveOnly ?? true,
    join,
    resume: join.resume,
    workdir,
    attachmentsDir: path.join(root, "attachments"),
    triggerDeps: { keyFile: path.join(root, "approval.key") },
  });
  tui.addChild(app.root);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const appAny = app as any;
  windows.push({ app: appAny, tui });
  await until(() => door.requests.some((r) => r.rpcMethod === "murmur.WatchSession"), "the watch");

  const said = () => commits.join("\n");
  const frame = () => plain((appAny.sessionScreen?.render(term.width) ?? []).join("\n"));
  const notice = () => plain(String((tui as unknown as { notice?: unknown }).notice ?? ""));
  const sent = (method: string) => door.requests.filter((r) => r.rpcMethod === method);
  const send = (text: string) => {
    term.type(text);
    term.press("enter");
  };
  const agents = () => (appAny.messages as Message[]).filter((m) => m.role === "agent");
  return { door, term, tui, app: appAny, child, workdir, said, frame, notice, sent, send, agents };
}

describe("S1: from an unrelated folder", () => {
  test("S1: earlier turns show, another client's reply arrives live, and a message goes out at once", async () => {
    const w = await joined({
      tasks: [task("tsk_old")],
      history: (dir) => savePresentationHistory(dir, CTX, turn("tsk_old", "the earlier question", "the earlier answer")),
    });
    await until(() => w.said().includes("the earlier answer"), "the history");
    assert.ok(w.said().includes("the earlier question"));
    assert.match(w.said(), /scope: set when the capsule was launched/);
    assert.match(w.said(), /attached to session ses_join · 2 messages/);
    assert.ok(w.said().includes(w.workdir), "the capsule's own folder");

    w.door.pushWatch(working("tsk_cli"));
    w.door.pushWatch(textFrame("tsk_cli", "answering the other client"));
    await until(() => w.frame().includes("answering the other client"), "the live reply");
    w.door.pushWatch(done("tsk_cli"));
    await until(() => w.agents().length === 2, "it to settle");
    assert.ok(w.said().includes("── task tsk_cli · from another client ──"));
    assert.deepEqual(w.agents().map((m) => m.role === "agent" && m.observed), [undefined, true]);

    w.send("and now mine");
    await until(() => w.sent("SendMessage").length === 1, "the send");
    const message = w.sent("SendMessage")[0].params!.message as { contextId?: string };
    assert.equal(message.contextId, CTX);
    assert.doesNotMatch(w.frame(), /Steer/);
    assert.ok(presentationHistoryMessages(w.workdir, CTX)!.every((m) => m.role !== "agent" || m.taskId !== "tsk_cli"), "never saved");
    assert.deepEqual(fs.readdirSync(elsewhere), [], "nothing written where nexus runs");
    assert.ok(!w.said().includes(T) && !w.term.writes.some((s) => s.includes(T)), "no token on screen");
  });
});

describe("S7: the window says what is missing, once", () => {
  test("S7: the plan's notice after the history, and the gap line once", async () => {
    const w = await joined({ tasks: [task("tsk_lost")] });
    const none = `No history of this conversation is saved in ${w.workdir}.`;
    await until(() => w.said().includes(none), "the notice");
    w.door.pushWatch(gapFrame());
    w.door.pushWatch(gapFrame());
    await until(() => w.said().includes(GAP), "the gap line");
    await settle();
    assert.equal(count(w.said(), GAP), 1);
    assert.equal(count(w.said(), none), 1);
    assert.doesNotMatch(w.said(), /run no task|is not saved in/);
  });

  test("S7: with nothing missing and nothing running, a gap says nothing", async () => {
    const w = await joined({
      tasks: [task("tsk_old")],
      history: (dir) => savePresentationHistory(dir, CTX, turn("tsk_old", "q", "a")),
    });
    w.door.pushWatch(gapFrame());
    w.door.pushWatch(working("tsk_later"));
    await until(() => w.app.observedInFlight === 1, "the later event");
    assert.doesNotMatch(w.said(), /512 stream events|is saved in|is not saved/);
  });

  test("S7: a capsule that has run no task", async () => {
    const w = await joined();
    await until(() => w.said().includes("This capsule has run no task yet"), "the notice");
    assert.equal(count(w.said(), "This capsule has run no task yet"), 1);
    w.send("first words");
    await until(() => w.sent("SendMessage").length === 1, "the send");
    assert.match((w.sent("SendMessage")[0].params!.message as { contextId: string }).contextId, /^ctx_[0-9a-f]{32}$/);
  });
});

describe("S8: no turn is drawn twice", () => {
  test("S8: the replay of a saved turn and of another conversation's ended turn draws nothing", async () => {
    const replay = [
      working("tsk_saved"), textFrame("tsk_saved", "saved answer"), done("tsk_saved"),
      working("tsk_other"), textFrame("tsk_other", "other conversation"), done("tsk_other"),
      working("tsk_lost"), textFrame("tsk_lost", "unsaved answer"), done("tsk_lost"),
    ];
    const w = await joined({
      tasks: [task("tsk_saved"), task("tsk_lost"), task("tsk_other", "TASK_STATE_COMPLETED", "ctx_elsewhere")],
      door: { watchFrames: replay },
      history: (dir) => savePresentationHistory(dir, CTX, turn("tsk_saved", "saved question", "saved answer")),
    });
    await until(() => w.said().includes("unsaved answer"), "the unsaved turn");
    // A replayed event after a turn settled draws nothing either.
    w.door.pushWatch(working("tsk_lost"));
    await settle();
    assert.equal(count(w.said(), "saved answer") - count(w.said(), "unsaved answer"), 1);
    assert.equal(count(w.said(), "unsaved answer"), 1);
    assert.equal(count(w.said(), "── task tsk_lost · from another client ──"), 1);
    assert.doesNotMatch(w.said(), /other conversation|tsk_saved|tsk_other/);
    assert.equal(w.app.observedInFlight, 0);
  });

  test("S8: an open turn of this capsule is shown under its prompt, not taken over, and saved once it settles", async () => {
    const open = {
      taskId: "tsk_open",
      sessionId: "ses_join",
      userText: "sent from the other window",
      state: "running" as const,
      items: [{ kind: "text" as const, content: "half an", complete: false }],
      savedAt: Date.now(),
    };
    const w = await joined({
      tasks: [task("tsk_open", "TASK_STATE_WORKING")],
      history: (dir) => saveOpenTurns(dir, CTX, [open]),
    });
    await until(() => w.said().includes("sent from the other window"), "the prompt");
    assert.equal(w.app.observedInFlight, 1);
    assert.equal(w.app.sendsInFlight, 0);
    assert.equal(w.app.openTurns.size, 0);
    assert.equal(w.app.queuedSends.length, 0);
    assert.equal(loadOpenTurns(w.workdir, CTX, []).length, 1, "the other window's file is left alone");

    w.door.pushWatch(textFrame("tsk_open", "half an answer"));
    w.door.pushWatch(done("tsk_open"));
    await until(() => w.agents().length === 1, "it to settle");
    assert.equal(count(w.said(), "sent from the other window"), 1);
    assert.equal(count(w.said(), "half an answer"), 1);
    assert.doesNotMatch(w.said(), /── task/);
    const saved = presentationHistoryMessages(w.workdir, CTX)!;
    assert.deepEqual(saved.map((m) => (m.role === "user" ? m.text : m.taskId)), ["sent from the other window", "tsk_open"]);
  });

  test("S8: an open turn the replay says nothing of is settled by asking the door", async () => {
    const w = await joined({
      tasks: [task("tsk_gone", "TASK_STATE_WORKING")],
      history: (dir) =>
        saveOpenTurns(dir, CTX, [
          { taskId: "tsk_gone", sessionId: "ses_join", userText: "asked long ago", state: "running", items: [], savedAt: 1 },
        ]),
    });
    await until(() => w.sent("GetTask").length === 1, "the door check", 8000);
    await until(() => w.agents().length === 1, "it to settle");
    assert.equal(w.app.observedInFlight, 0);
  });
});

describe("another client's question", () => {
  test("opens, can be answered, and closes when a later status of the task arrives", async () => {
    const w = await joined();
    w.door.pushWatch(working("tsk_q"));
    w.door.pushWatch(statusFrame("tsk_q", "TASK_STATE_INPUT_REQUIRED", "Which colour?"));
    await until(() => w.frame().includes("Which colour?"), "the question");
    w.send("blue");
    await until(() => w.sent("SendMessage").length === 1, "the answer");
    assert.equal((w.sent("SendMessage")[0].params!.message as { taskId?: string }).taskId, "tsk_q");

    w.door.pushWatch(statusFrame("tsk_q", "TASK_STATE_INPUT_REQUIRED", "And which size?"));
    await until(() => w.frame().includes("And which size?"), "the second question");
    w.door.pushWatch(working("tsk_q"));
    await until(() => !w.frame().includes("And which size?"), "it to close");
    assert.equal(w.app.taskState.status, "working");
  });
});

describe("S9: leaving an attached window", () => {
  for (const key of ["q", "ctrl+c"]) {
    test(`S9: ${key} twice exits 0 and leaves the capsule running`, async (t) => {
      const exits: unknown[] = [];
      t.mock.method(process, "exit", ((code: unknown) => { exits.push(code); }) as never);
      const w = await joined({ tasks: [task("tsk_busy", "TASK_STATE_WORKING")] });
      w.door.pushWatch(working("tsk_busy"));
      await until(() => w.app.taskState.status === "working", "the other client's task");

      w.term.press(key);
      assert.match(w.notice(), key === "q" ? /Press q again to leave/ : /Press Ctrl\+C again to leave — the capsule keeps running/);
      assert.match(w.frame(), /\[ctrl-c\] leave/);
      w.term.press(key);
      await until(() => exits.length === 1, "the exit");
      await settle();
      assert.deepEqual(exits, [0]);
      assert.deepEqual(w.sent("CancelTask"), []);
      assert.deepEqual(w.sent("murmur.StopSession"), []);
      assert.equal(w.child.exitCode, null);
      assert.equal(w.child.signalCode, null);
    });
  }

  test("S9: a second press while a cancel is pending leaves, and stops nothing", async (t) => {
    const exits: unknown[] = [];
    t.mock.method(process, "exit", ((code: unknown) => { exits.push(code); }) as never);
    const w = await joined();
    w.app.cancelling = true;
    w.app.handleCancel();
    await until(() => exits.length === 1, "the exit");
    assert.deepEqual(w.sent("murmur.StopSession"), []);
    assert.equal(w.child.signalCode, null);
  });
});

describe("S10: Ctrl+C cancels this window's own turn only", () => {
  test("S10: a message typed behind another client's work is queued, and discarding it leaves that task alone", async () => {
    const w = await joined();
    w.door.pushWatch(working("tsk_theirs"));
    await until(() => w.app.taskState.status === "working", "the other client's task");
    const release = w.door.holdSend();
    w.send("queued behind them");
    assert.equal(w.app.queuedSends.length, 1);
    assert.ok(!w.said().includes("queued behind them"));
    await until(() => w.sent("SendMessage").length === 1, "the send, made at once");
    w.term.press("ctrl+c");
    assert.equal(w.app.queuedSends.length, 0);
    release();
    await until(() => w.sent("CancelTask").length === 1, "the cancel");
    await settle();
    assert.deepEqual(w.sent("CancelTask").map((r) => r.params!.id), ["tsk_1"]);
  });

  test("S10: with its own turn running, only that one is cancelled", async () => {
    const w = await joined();
    w.send("my own turn");
    await until(() => w.app.openTurns.size === 1, "the send to be accepted");
    w.door.pushWatch(working("tsk_1"));
    await until(() => w.app.taskState.status === "working", "it to run");
    w.door.pushWatch(working("tsk_theirs"));
    await until(() => w.app.observedInFlight === 1, "another client's task");
    w.term.press("ctrl+c");
    await until(() => w.sent("CancelTask").length === 1, "the cancel");
    assert.equal(w.sent("CancelTask")[0].params!.id, "tsk_1");
  });

  test("S10: with only another client's work, Ctrl+C arms and leaves as if idle", async () => {
    const w = await joined();
    w.door.pushWatch(working("tsk_theirs"));
    await until(() => w.app.taskState.status === "working", "the other client's task");
    w.term.press("ctrl+c");
    assert.match(w.notice(), /again to leave/);
    assert.deepEqual(w.sent("CancelTask"), []);
  });

  test("S10: a --resume window arms to stop instead, and cancels nothing of theirs", async () => {
    const w = await joined({ leaveOnly: false });
    w.door.pushWatch(working("tsk_theirs"));
    await until(() => w.app.taskState.status === "working", "the other client's task");
    w.term.press("ctrl+c");
    assert.match(w.notice(), /Press Ctrl\+C again to stop the capsule/);
    assert.deepEqual(w.sent("CancelTask"), []);
  });
});

describe("S13: a task's events that arrive before its SendMessage answer", () => {
  test("S13: they are drawn once, as this window's own", async () => {
    const w = await joined();
    const release = w.door.holdSend();
    w.send("mine, answered late");
    await until(() => w.sent("SendMessage").length === 1, "the send");
    w.door.pushWatch(working("tsk_1"));
    w.door.pushWatch(textFrame("tsk_1", "the early answer"));
    w.door.pushWatch(done("tsk_1"));
    await settle();
    assert.equal(w.agents().length, 0, "held while the send is unanswered");
    release();
    await until(() => w.agents().length === 1, "the turn");
    await settle();
    assert.equal(w.agents().length, 1);
    assert.equal(count(w.said(), "the early answer"), 1);
    assert.doesNotMatch(w.said(), /from another client/);
    assert.equal(w.app.sendsInFlight, 0);
    assert.equal(w.app.observedInFlight, 0);
  });

  test("S13: another client's task held meanwhile is drawn once the send is answered", async () => {
    const w = await joined();
    const release = w.door.holdSend();
    w.send("mine");
    await until(() => w.sent("SendMessage").length === 1, "the send");
    w.door.pushWatch(working("tsk_theirs"));
    w.door.pushWatch(textFrame("tsk_theirs", "their answer"));
    w.door.pushWatch(done("tsk_theirs"));
    await settle();
    release();
    await until(() => w.said().includes("their answer"), "their turn");
    assert.equal(count(w.said(), "── task tsk_theirs · from another client ──"), 1);
  });
});
