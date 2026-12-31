// Other clients' messages in windows on one running capsule: real Apps over a loopback door
// that sends prompts, through the real murmur-sdk-ts. Two Apps share the process's key
// registry, so they are driven by their send and answer handlers rather than by keys.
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
import { presentationHistoryMessages } from "../src/presentationHistory.js";
import { saveOpenTurns } from "../src/openTurns.js";
import type { Message } from "../src/state.js";
import { capsuleRecord } from "./support/capsuleRecord.js";
import {
  promptFrame,
  startFakeDoor,
  statusFrame,
  textFrame,
  toolCallStartedFrame,
  type FakeDoor,
  type FakeDoorOptions,
} from "./support/fakeDoor.js";
import { KeyTerminal } from "./support/keyTerminal.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";

const T = "mdt_prompt_token_0123456789abcdef";
const CTX = "ctx_join";
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

let mur: InstalledMurStub;
let root: string;
const cwdBefore = process.cwd();
const homeBefore = process.env.HOME;
before(() => {
  mur = installMurStub();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-prompts-")));
  process.env.HOME = root;
  process.chdir(root);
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
    if (app.opts.watch) {
      app.detach({ kind: "detached" });
    } else {
      app.stopTriggers();
      app.releaseScreens();
      if (app.aliveTimer) clearInterval(app.aliveTimer);
      if (app.adoptCheckTimer) clearTimeout(app.adoptCheckTimer);
    }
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

const working = (taskId: string) => statusFrame(taskId, "TASK_STATE_WORKING");
const submitted = (taskId: string) => statusFrame(taskId, "TASK_STATE_SUBMITTED");
const done = (taskId: string) => statusFrame(taskId, "TASK_STATE_COMPLETED");
const canceled = (taskId: string) => statusFrame(taskId, "TASK_STATE_CANCELED");
const said_ = (taskId: string, text: string, contextId = CTX) => promptFrame(taskId, text, { contextId });
const count = (text: string, part: string) => text.split(part).length - 1;

let folders = 0;
async function capsule(doorOpts: Partial<FakeDoorOptions> = {}) {
  const workdir = path.join(root, `capsule-${++folders}`);
  fs.mkdirSync(workdir);
  const door = await startFakeDoor({
    sessionId: "ses_join",
    token: T,
    // The task that gives a joining window its conversation.
    tasks: [{ id: "tsk_prior", contextId: CTX, state: "TASK_STATE_COMPLETED" }],
    holdWatch: true,
    distinctTaskIds: true,
    prompts: true,
    ...doorOpts,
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
  const push = (...frames: string[]) => {
    for (const frame of frames) door.pushWatch(frame);
  };
  const sends = () => door.requests.filter((r) => r.rpcMethod === "SendMessage");

  const open = (app: App, tui: TUI, term: KeyTerminal, commits: string[]) => {
    tui.addChild(app.root);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    windows.push({ app: appAny, tui });
    const messages = () => appAny.messages as Message[];
    return {
      app: appAny,
      said: () => commits.join("\n"),
      history: () => (tui as unknown as { history: string[] }).history.map(plain),
      frame: () => plain((appAny.sessionScreen?.render(term.width) ?? []).join("\n")),
      send: (text: string) => appAny.handleSend(text),
      respond: (text: string) => appAny.handleRespond(text),
      users: () => messages().flatMap((m) => (m.role === "user" ? [m.text] : [])),
      agents: () => messages().filter((m) => m.role === "agent"),
      /** The user and agent turns in the order shown. */
      turns: () =>
        messages().map((m) =>
          m.role === "user"
            ? `user: ${m.text}`
            : `agent: ${m.finalState} ${m.items.flatMap((i) => (i.kind === "text" ? [i.content] : [])).join("")}`,
        ),
    };
  };
  const terminal = () => {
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
    return { term, tui, commits };
  };
  const watches = () => door.requests.filter((r) => r.rpcMethod === "murmur.WatchSession").length;

  /** A window that joined the capsule, as `nexus attach` opens one; `--resume` may stop it. */
  const join = async ({ leaveOnly = true } = {}) => {
    const plan = await planJoin({ ...record, url: record.url, doorToken: T });
    const { term, tui, commits } = terminal();
    const before = watches();
    const app = new App(tui, {
      attach: attachTarget(record),
      leaveOnly,
      join: plan,
      resume: plan.resume,
      workdir,
      attachmentsDir: path.join(root, "attachments"),
      triggerDeps: { keyFile: path.join(root, "approval.key") },
    });
    const w = open(app, tui, term, commits);
    await until(() => watches() === before + 1, "the watch");
    // The door holds the response open once the request is in: give the stream a moment.
    await settle();
    return w;
  };
  /** A window watching the capsule as a team's member, already steering. */
  const steering = async () => {
    const { term, tui, commits } = terminal();
    const app = new App(tui, {
      watch: { target: attachTarget(record), member: "worker", formationId: null, onDetach: () => {} },
    });
    const w = open(app, tui, term, commits);
    await until(() => watches() === 1, "the watch");
    await until(() => w.app.memberConversation === "stateless", "the ack");
    w.app.setWatchPhase("steering");
    return w;
  };
  return { door, workdir, push, sends, join, steering };
}

/** Has both windows see one finished task of another client's, so both know prompts come. */
async function seed(c: Awaited<ReturnType<typeof capsule>>, ...ws: Array<{ agents: () => unknown[] }>): Promise<void> {
  c.push(said_("tsk_seed", "seeded"), working("tsk_seed"), textFrame("tsk_seed", "seed answer"), done("tsk_seed"));
  await until(() => ws.every((w) => w.agents().length === 1), "the seed turn");
}
const SEED = ["user: seeded", "agent: completed seed answer"];

describe("S1: two joined windows", () => {
  test("S1: both show each message above its reply, in the order the capsule ran them", async () => {
    const c = await capsule();
    const a = await c.join();
    const b = await c.join();
    a.send("first");
    await until(() => a.app.openTurns.size === 1, "A's send");
    c.push(working("tsk_1"), textFrame("tsk_1", "one"));
    await until(() => b.app.observedInFlight === 1 && b.frame().includes("one"), "B to see it run");
    b.send("second");
    await until(() => b.app.openTurns.size === 1, "B's send");
    c.push(submitted("tsk_2"));
    await until(() => a.app.observedInFlight === 1, "A to hear of it");
    assert.ok(!a.said().includes("second"), "a queued task's prompt is not drawn yet");
    assert.ok(!b.users().includes("second"));
    c.push(done("tsk_1"), working("tsk_2"), textFrame("tsk_2", "two"), done("tsk_2"));
    await until(() => a.agents().length === 2 && b.agents().length === 2, "both turns");
    await settle();

    assert.deepEqual(a.turns(), b.turns());
    assert.deepEqual(a.turns(), ["user: first", "agent: completed one", "user: second", "agent: completed two"]);
    for (const w of [a, b]) {
      assert.equal(count(w.said(), "› first"), 1);
      assert.equal(count(w.said(), "› second"), 1);
      assert.doesNotMatch(w.said(), /── task/);
    }
  });
});

describe("S2: two idle windows that send at once", () => {
  test("S2: both show the messages in execution order; B's waits in the strip", async () => {
    const c = await capsule();
    const a = await c.join();
    const b = await c.join();
    await seed(c, a, b);
    const release = c.door.holdSend();
    a.send("from A");
    await until(() => c.sends().length === 1, "A's send");
    b.send("from B");
    await until(() => c.sends().length === 2, "B's send");
    assert.match(a.frame(), /queued {2}from A/);
    assert.match(b.frame(), /queued {2}from B/);
    assert.deepEqual([...a.users(), ...b.users()], ["seeded", "seeded"]);

    release();
    await until(() => a.app.openTurns.size === 1 && b.app.openTurns.size === 1, "both accepted");
    c.push(working("tsk_1"), textFrame("tsk_1", "to A"));
    await until(() => b.frame().includes("to A"), "A's running in B");
    assert.match(b.frame(), /queued {2}from B/);
    c.push(done("tsk_1"), working("tsk_2"), textFrame("tsk_2", "to B"), done("tsk_2"));
    await until(() => a.agents().length === 3 && b.agents().length === 3, "both turns");

    const expected = [...SEED, "user: from A", "agent: completed to A", "user: from B", "agent: completed to B"];
    assert.deepEqual(a.turns(), b.turns());
    assert.deepEqual(a.turns(), expected);
    assert.doesNotMatch(b.frame(), /queued/);
  });

  test("S2: events that all arrive before the answers keep the capsule's order", async () => {
    const c = await capsule();
    const a = await c.join();
    const b = await c.join();
    await seed(c, a, b);
    const release = c.door.holdSend();
    a.send("from A");
    await until(() => c.sends().length === 1, "A's send");
    b.send("from B");
    await until(() => c.sends().length === 2, "B's send");
    c.push(working("tsk_1"), textFrame("tsk_1", "to A"));
    for (let i = 0; i < 20; i++) c.push(toolCallStartedFrame("tsk_1", `call_${i}`, "shell"));
    c.push(done("tsk_1"), working("tsk_2"), textFrame("tsk_2", "to B"), done("tsk_2"));
    await settle();
    release();
    await until(() => a.agents().length === 3 && b.agents().length === 3, "both turns");
    assert.deepEqual(a.turns(), b.turns());
    assert.deepEqual(a.turns(), [...SEED, "user: from A", "agent: completed to A", "user: from B", "agent: completed to B"]);
  });

  test("S2: a replay of two unsaved turns, the first far longer, keeps their order", async () => {
    const replay = [said_("tsk_x", "long one"), working("tsk_x")];
    for (let i = 0; i < 100; i++) replay.push(toolCallStartedFrame("tsk_x", `call_${i}`, "shell"));
    replay.push(textFrame("tsk_x", "long"), done("tsk_x"));
    replay.push(said_("tsk_y", "short one"), working("tsk_y"), textFrame("tsk_y", "short"), done("tsk_y"));
    const c = await capsule({ watchFrames: replay });
    const a = await c.join();
    await until(() => a.agents().length === 2, "both turns");
    assert.deepEqual(a.turns(), ["user: long one", "agent: completed long", "user: short one", "agent: completed short"]);
  });
});

describe("S3: the own prompt frame and the SendMessage answer, in either order", () => {
  const check = (w: { said: () => string; app: { sendsInFlight: number; observedInFlight: number } }) => {
    assert.equal(count(w.said(), "› mine"), 1);
    assert.doesNotMatch(w.said(), /── task/);
    assert.equal(w.app.sendsInFlight, 0);
    assert.equal(w.app.observedInFlight, 0);
  };

  for (const order of ["before", "after"]) {
    const doorOpts = order === "before" ? {} : { prompts: false };

    test(`S3: joined, the prompt ${order} the answer`, async () => {
      const c = await capsule(doorOpts);
      const a = await c.join();
      const release = c.door.holdSend();
      a.send("mine");
      await until(() => c.sends().length === 1, "the send");
      release();
      await until(() => a.app.openTurns.size === 1, "the answer");
      if (order === "after") c.push(said_("tsk_1", "mine"));
      c.push(working("tsk_1"), textFrame("tsk_1", "ok"), done("tsk_1"));
      await until(() => a.agents().length === 1, "the turn");
      await settle();
      check(a);
    });

    // The first prompt the capsule sends: the steering message was committed at once.
    test(`S3: steering, the prompt ${order} the answer`, async () => {
      const c = await capsule(doorOpts);
      const w = await c.steering();
      const release = c.door.holdSend();
      w.send("mine");
      await until(() => c.sends().length === 1, "the send");
      await settle();
      release();
      await until(() => w.app.ownTaskIds.has("tsk_1"), "the answer");
      if (order === "after") c.push(said_("tsk_1", "mine"));
      c.push(working("tsk_1"), textFrame("tsk_1", "ok"), done("tsk_1"));
      await until(() => w.agents().length === 1, "the turn");
      await settle();
      check(w);
      assert.equal(w.app.pendingSends, 0);
    });
  }
});

describe("S4: a joined window saves other clients' turns where each ran", () => {
  test("S4: each under its own conversation with its own prompt, shown once by a later window", async () => {
    const c = await capsule();
    const a = await c.join();
    c.push(said_("tsk_here", "asked here"), working("tsk_here"), textFrame("tsk_here", "here"), done("tsk_here"));
    c.push(said_("tsk_there", "asked there", "ctx_other"), working("tsk_there"), textFrame("tsk_there", "there"), done("tsk_there"));
    await until(() => a.agents().length === 2, "both turns");
    assert.deepEqual(a.agents().map((m) => m.role === "agent" && m.observed), [undefined, true]);
    const saved = (contextId: string) =>
      presentationHistoryMessages(c.workdir, contextId)!.map((m) => (m.role === "user" ? m.text : m.taskId));
    assert.deepEqual(saved(CTX), ["asked here", "tsk_here"]);
    assert.deepEqual(saved("ctx_other"), ["asked there", "tsk_there"]);

    c.door.setTasks([
      { id: "tsk_prior", contextId: CTX, state: "TASK_STATE_COMPLETED" },
      { id: "tsk_here", contextId: CTX, state: "TASK_STATE_COMPLETED" },
      { id: "tsk_there", contextId: "ctx_other", state: "TASK_STATE_COMPLETED" },
    ]);
    const b = await c.join();
    await until(() => b.said().includes("asked here"), "the history");
    await settle();
    assert.equal(count(b.said(), "› asked here"), 1);
    assert.doesNotMatch(b.said(), /asked there/);
  });
});

describe("S6: an answer to a task's question", () => {
  test("S6: both windows show it once; the saved prompt is the task's", async () => {
    const c = await capsule();
    const a = await c.join();
    const b = await c.join();
    c.push(said_("tsk_q", "push it"), working("tsk_q"), statusFrame("tsk_q", "TASK_STATE_INPUT_REQUIRED", "Which branch?"));
    await until(() => a.frame().includes("Which branch?") && b.frame().includes("Which branch?"), "the question");
    a.respond("main");
    await until(() => a.users().includes("main") && b.users().includes("main"), "the answer");
    c.push(working("tsk_q"), textFrame("tsk_q", "pushed"), done("tsk_q"));
    await until(() => a.agents().length === 1 && b.agents().length === 1, "the turn");
    await settle();
    for (const w of [a, b]) {
      assert.deepEqual(w.turns(), ["user: push it", "user: main", "agent: completed pushed"]);
      assert.equal(count(w.said(), "› main"), 1);
    }
    assert.deepEqual(
      presentationHistoryMessages(c.workdir, CTX)!.map((m) => (m.role === "user" ? m.text : m.taskId)),
      ["push it", "tsk_q"],
    );
  });
});

describe("S10: a task with no prompt to show", () => {
  test("S10: none, or a blank one, keeps the naming line unsaved; images alone are shown", async () => {
    const c = await capsule();
    const a = await c.join();
    c.push(working("tsk_none"), done("tsk_none"));
    c.push(said_("tsk_blank", "  \n"), working("tsk_blank"), done("tsk_blank"));
    c.push(promptFrame("tsk_img", "", { contextId: CTX, images: 2 }), working("tsk_img"), done("tsk_img"));
    await until(() => a.agents().length === 3, "the turns");
    assert.ok(a.said().includes("── task tsk_none · from another client ──"));
    assert.ok(a.said().includes("── task tsk_blank · from another client ──"));
    assert.doesNotMatch(a.said(), /── task tsk_img/);
    assert.deepEqual(a.users(), ["[2 images]"]);
    assert.deepEqual(
      presentationHistoryMessages(c.workdir, CTX)!.map((m) => (m.role === "user" ? m.text : m.taskId)),
      ["[2 images]", "tsk_img"],
    );
  });
});

describe("S11: another client's message that was cancelled", () => {
  test("S11: before it started, nothing is drawn or saved", async () => {
    const c = await capsule();
    const a = await c.join();
    c.push(said_("tsk_gone", "never mind"), submitted("tsk_gone"), canceled("tsk_gone"));
    await settle();
    assert.deepEqual(a.turns(), []);
    assert.doesNotMatch(a.said(), /never mind|── task|cancel/i);
    assert.equal(a.app.observedInFlight, 0);
    assert.equal(presentationHistoryMessages(c.workdir, CTX), null);
  });

  test("S11: after it started, its message and the cancelled turn are shown", async () => {
    const c = await capsule();
    const a = await c.join();
    c.push(said_("tsk_run", "stop me"), working("tsk_run"), canceled("tsk_run"));
    await until(() => a.agents().length === 1, "the turn");
    assert.deepEqual(a.turns(), ["user: stop me", "agent: cancelled "]);
  });
});

describe("S13: a refused message, once prompts are known", () => {
  const refusal = { code: -32603, message: "the session could not take it" };

  function check(history: string[], text: string): void {
    const at = history.findIndex((l) => l.includes(`› ${text}`));
    const mark = history.findIndex((l) => l.includes("✗ refused: not delivered"));
    const line = history.findIndex((l) => l.includes("Capsule would not accept the message"));
    assert.equal(history.filter((l) => l.includes(`› ${text}`)).length, 1, history.join("\n"));
    assert.ok(at >= 0 && mark === at + 1 && line > mark, history.join("\n"));
  }

  test("S13: in a joined window", async () => {
    const c = await capsule({ sendMessageError: refusal });
    const a = await c.join();
    await seed(c, a);
    const release = c.door.holdSend();
    a.send("no room");
    await until(() => c.sends().length === 1, "the send");
    c.push(working("tsk_theirs"), textFrame("tsk_theirs", "theirs"), done("tsk_theirs"));
    await settle();
    assert.equal(a.agents().length, 1, "held while the send is unanswered");
    release();
    await until(() => a.agents().length === 2, "the held events");
    await until(() => a.said().includes("Capsule would not accept"), "the refusal");
    check(a.history(), "no room");
    assert.doesNotMatch(a.frame(), /queued/);
    assert.equal(a.app.pendingSends, 0);
    assert.equal(a.app.sendsInFlight, 0);

    a.send("still no room");
    await until(() => count(a.said(), "Capsule would not accept") === 2, "the second refusal");
    assert.ok(a.users().includes("still no room"));
  });

  test("S13: while steering", async () => {
    const c = await capsule({ sendMessageError: refusal });
    const w = await c.steering();
    await seed(c, w);
    const release = c.door.holdSend();
    w.send("no room");
    await until(() => c.sends().length === 1, "the send");
    assert.match(w.frame(), /queued {2}no room/);
    c.push(working("tsk_theirs"), textFrame("tsk_theirs", "theirs"), done("tsk_theirs"));
    await settle();
    assert.equal(w.agents().length, 1, "held while the send is unanswered");
    release();
    await until(() => w.agents().length === 2, "the held events");
    await until(() => w.said().includes("Capsule would not accept"), "the refusal");
    check(w.history(), "no room");
    assert.doesNotMatch(w.frame(), /queued/);
    assert.equal(w.app.pendingSends, 0);
  });
});

describe("a send that fails in transport, once prompts are known", () => {
  /** Replaces the window's send with one that stays unanswered until the returned call fails it. */
  function failingSend(w: { app: any }): () => Promise<void> {
    let fail: ((err: Error) => void) | undefined;
    w.app.capsule.sendTask = () => new Promise((_resolve, reject) => (fail = reject));
    return async () => {
      await until(() => fail !== undefined, "the send");
      fail!(new Error("socket hang up"));
      await settle();
    };
  }

  for (const kind of ["join", "steering"] as const) {
    async function sending() {
      const c = await capsule();
      const w = await c[kind]();
      await seed(c, w);
      const fail = failingSend(w);
      w.send("lost words");
      assert.match(w.frame(), /queued {2}lost words/);
      return { c, w, fail };
    }
    const check = (w: Awaited<ReturnType<typeof sending>>["w"]) => {
      assert.equal(count(w.said(), "› lost words"), 1);
      assert.doesNotMatch(w.said(), /refused: not delivered/);
      assert.deepEqual(w.users(), ["seeded", "lost words"]);
      assert.equal(w.app.queuedSends.length, 0);
      assert.equal(w.app.pendingSends, 0);
      assert.equal(w.app.sendsInFlight, 0);
    };

    test(`${kind}: the message stays in the transcript`, async () => {
      const { w, fail } = await sending();
      await fail();
      check(w);
    });

    test(`${kind}: a held prompt of it does not draw it a second time`, async () => {
      const { c, w, fail } = await sending();
      c.push(said_("tsk_lost", "lost words"));
      await until(() => w.app.heldEvents.length === 1, "the prompt to be held");
      await fail();
      check(w);
      c.push(working("tsk_lost"), textFrame("tsk_lost", "got them"), done("tsk_lost"));
      await until(() => w.app.messages.length === 4, "the turn");
      await settle();
      assert.deepEqual(w.turns(), [...SEED, "user: lost words", "agent: completed got them"]);
      assert.doesNotMatch(w.said(), /── task/);
    });
  }
});

describe("a window reattached to a running capsule", () => {
  for (const [name, leaveOnly] of [["--resume", false], ["attach", true]] as const) {
    test(`${name}: its own open turn and another client's are each shown once`, async () => {
      const c = await capsule({
        tasks: [{ id: "tsk_mine", contextId: CTX, state: "TASK_STATE_WORKING" }],
        watchFrames: [
          said_("tsk_mine", "asked before leaving"),
          working("tsk_mine"),
          said_("tsk_theirs", "asked by another"),
          submitted("tsk_theirs"),
          textFrame("tsk_mine", "mine done"),
          done("tsk_mine"),
          working("tsk_theirs"),
          textFrame("tsk_theirs", "theirs done"),
          done("tsk_theirs"),
        ],
      });
      saveOpenTurns(c.workdir, CTX, [
        { taskId: "tsk_mine", sessionId: "ses_join", userText: "asked before leaving", state: "running", items: [], savedAt: Date.now() },
      ]);
      const a = await c.join({ leaveOnly });
      await until(() => a.agents().length === 2, "both turns");
      await settle();
      assert.deepEqual(a.turns(), [
        "user: asked before leaving",
        "agent: completed mine done",
        "user: asked by another",
        "agent: completed theirs done",
      ]);
      assert.equal(count(a.said(), "› asked before leaving"), 1);
      assert.equal(count(a.said(), "› asked by another"), 1);
      assert.doesNotMatch(a.said(), /── task/);
    });
  }
});
