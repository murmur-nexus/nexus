// A watched team member, over a real loopback door through the real murmur-sdk-ts: what
// reaches the door is exactly what a POST in `door.requests` says. Watch-only sends
// nothing, Ctrl+C sends no cancel and no stop, and steering sends only after `s` then `y`.
// This file must never import the stream harness, which mocks the SDK away.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { App } from "../src/App.js";
import { TUI } from "../src/tui/tui.js";
import type { Terminal } from "../src/tui/terminal.js";
import { attachTarget } from "../src/capsuleRegistry.js";
import type { MemberWatch, WatchOutcome } from "../src/watchMode.js";
import type { Message } from "../src/state.js";
import { promptFrame, startFakeDoor, statusFrame, textFrame, toolCallStartedFrame, type FakeDoor, type FakeDoorOptions } from "./support/fakeDoor.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";
import { KeyTerminal } from "./support/keyTerminal.js";

const T = "mdt_watch_token_0123456789abcdef";
const FRM = formationId("a");
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

let doors: FakeDoor[] = [];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let apps: any[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) app.detach({ kind: "detached" });
  for (const door of doors.splice(0)) await door.close();
});

async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function watchedWorker(doorOpts: Partial<FakeDoorOptions> = {}, watchOpts: Pick<MemberWatch, "askSteer"> = {}) {
  const door = await startFakeDoor({
    sessionId: "ses_worker",
    token: T,
    capsuleName: "demo-worker",
    tasks: [{ id: "tsk_lead1", state: "TASK_STATE_WORKING", timestamp: new Date(Date.now() - 60_000).toISOString() }],
    watchFrames: [
      statusFrame("tsk_lead1", "TASK_STATE_WORKING"),
      textFrame("tsk_lead1", "Running the command now."),
      toolCallStartedFrame("tsk_lead1", "call_1", "shell"),
    ],
    holdWatch: true,
    ...doorOpts,
  });
  doors.push(door);

  const term = new KeyTerminal();
  const tui = new TUI(term as unknown as Terminal);
  const commits: string[] = [];
  const originalCommit = tui.commit.bind(tui);
  tui.commit = (lines: string[]) => {
    commits.push(...lines.map(plain));
    originalCommit(lines);
  };
  tui.start();

  const detaches: WatchOutcome[] = [];
  const record = capsuleRecord({
    sessionId: "ses_worker",
    url: door.url.replace(/^http:\/\//, ""),
    pid: 0x7fffffff,
    formationId: FRM,
    formationMember: "worker",
    doorToken: T,
  });
  const app = new App(tui, {
    watch: { target: attachTarget(record), member: "worker", formationId: FRM, onDetach: (o) => detaches.push(o), ...watchOpts },
  });
  tui.addChild(app.root);
  apps.push(app);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const appAny = app as any;

  await until(() => door.requests.some((r) => r.rpcMethod === "murmur.WatchSession"), "the watch");
  const posts = () => door.requests.filter((r) => r.httpMethod === "POST");
  const sent = (method: string) => posts().filter((r) => r.rpcMethod === method);
  const frame = () => plain((appAny.sessionScreen?.render(term.width) ?? []).join("\n"));
  // Committed lines wrap at the terminal's width, so what was said is read as one text.
  const said = () => commits.map((l) => l.trim()).join(" ").replace(/\s+/g, " ");
  return { door, term, tui, app: appAny, commits, detaches, posts, sent, frame, said };
}

describe("S1: watch-only sends nothing, and Ctrl+C sends no cancel and no stop", () => {
  test("typing, q, a declined steer and a slash command reach nothing; Ctrl+C goes back once", async (t) => {
    const exits: unknown[] = [];
    t.mock.method(process, "exit", ((code: unknown) => { exits.push(code); }) as never);
    const w = await watchedWorker();
    await until(() => w.app.taskState.status === "working", "the watched task to be working");

    w.term.type("hello");
    w.term.press("enter");
    w.term.press("q");
    w.term.press("q");
    w.term.press("s");
    w.term.press("n");
    w.term.press("x");
    w.term.press("/");
    w.term.press("enter");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(w.detaches, [], "no key so far leaves the watch");

    assert.equal(w.app.taskState.status, "working");
    assert.deepEqual(w.term.press("ctrl+c"), { consume: true });
    assert.deepEqual(w.detaches, [{ kind: "detached" }]);
    assert.equal(w.term.press("ctrl+c"), undefined, "after the watch, the App has no handler left");
    assert.deepEqual(w.detaches, [{ kind: "detached" }]);
    await new Promise((resolve) => setTimeout(resolve, 100));

    const methods = new Set(w.posts().map((r) => r.rpcMethod));
    for (const m of methods) assert.ok(["GetExtendedAgentCard", "ListTasks", "murmur.WatchSession"].includes(m!), `sent ${m}`);
    assert.ok(methods.has("ListTasks") && methods.has("murmur.WatchSession"));
    for (const r of w.posts()) assert.equal(r.authorization, `Bearer ${T}`, r.rpcMethod);
    assert.deepEqual(exits, []);
    assert.ok(!w.commits.some((l) => l.includes(T)), "no commit carries the token");
    assert.ok(!w.term.writes.some((s) => s.includes(T)), "no frame carries the token");
    assert.ok(w.commits.some((l) => l.includes("── task tsk_lead1 ──")));
  });
});

describe("S2: opting in to steer, then one message is sent", () => {
  test("S6: s asks, y steers, and one SendMessage goes out with the token and the window's conversation", async () => {
    const w = await watchedWorker();
    // The whole question fits on one row.
    w.term.width = 240;
    await until(() => w.app.memberConversation === "stateless", "the ack");
    w.term.press("s");
    assert.match(w.frame(), /Steer worker\? worker starts every message from nothing: it will not see the work above\. Say everything it needs\./);
    assert.doesNotMatch(w.frame(), /joins/);
    w.term.press("y");
    const atY = w.door.requests.length;
    assert.match(w.frame(), /steering/);
    w.term.type("please stop after this step");
    w.term.press("enter");
    await until(() => w.sent("SendMessage").length > 0, "the SendMessage");
    w.term.press("ctrl+c");
    await new Promise((resolve) => setTimeout(resolve, 100));

    const sends = w.sent("SendMessage");
    assert.equal(sends.length, 1);
    assert.equal(sends[0].authorization, `Bearer ${T}`);
    const message = sends[0].params!.message as { contextId?: string; parts: { text: string }[] };
    assert.ok(message.parts[0].text.startsWith("please stop after this step"), message.parts[0].text);
    assert.match(message.contextId ?? "", /^ctx_[0-9a-f]{32}$/);
    assert.notEqual(message.contextId, "ctx_team");
    assert.ok(!w.door.requests.slice(atY).some((r) => r.rpcMethod === "ListTasks"), "a stateless member's steer lists nothing");
    assert.ok(w.said().includes("Steering worker. worker starts every message from nothing: it will not see the work above. Say everything it needs."), w.said());
    assert.deepEqual(w.sent("CancelTask"), []);
    assert.deepEqual(w.sent("murmur.StopSession"), []);
    assert.deepEqual(w.detaches, [{ kind: "detached" }]);
  });

  test("s then any other key keeps watching, and what is typed after is not sent", async () => {
    const w = await watchedWorker();
    w.term.press("s");
    w.term.press("enter");
    assert.match(w.frame(), /watching worker — nothing you type is sent/);
    w.term.press("a");
    w.term.press("enter");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(w.sent("SendMessage"), []);
  });
});

describe("S7: a watch opened with askSteer starts on the steer question", () => {
  test("(a) the question is up before any key; y steers, and one SendMessage goes out", async () => {
    const w = await watchedWorker({}, { askSteer: true });
    assert.match(w.frame(), /Steer worker\?/);
    await until(() => /Steer worker\? worker starts every message from nothing/.test(w.frame()), "the question redrawn by the ack");
    assert.deepEqual(w.sent("SendMessage"), [], "nothing is sent before y");
    w.term.press("y");
    assert.match(w.frame(), /steering/);
    w.term.type("please stop after this step");
    w.term.press("enter");
    await until(() => w.sent("SendMessage").length > 0, "the SendMessage");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const sends = w.sent("SendMessage");
    assert.equal(sends.length, 1);
    assert.equal(sends[0].authorization, `Bearer ${T}`);
    const message = sends[0].params!.message as { parts: { text: string }[] };
    assert.ok(message.parts[0].text.startsWith("please stop after this step"), message.parts[0].text);
  });

  test("(b) any other key leaves it watching, and what is typed after is not sent", async () => {
    const w = await watchedWorker({}, { askSteer: true });
    w.term.press("n");
    assert.match(w.frame(), /watching worker — nothing you type is sent/);
    w.term.type("hello");
    w.term.press("enter");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(w.sent("SendMessage"), []);
  });

  test("(c) without askSteer it opens watching", async () => {
    const w = await watchedWorker();
    assert.match(w.frame(), /watching worker — nothing you type is sent/);
    assert.doesNotMatch(w.frame(), /Steer worker\?/);
  });
});

describe("a steering message the capsule refuses is marked refused where it sits", () => {
  async function steer(w: Awaited<ReturnType<typeof watchedWorker>>, text: string): Promise<void> {
    w.term.press("s");
    w.term.press("y");
    w.term.type(text);
    w.term.press("enter");
    await until(() => w.sent("SendMessage").length > 0, "the SendMessage");
  }
  const history = (w: Awaited<ReturnType<typeof watchedWorker>>): string[] => (w.tui as any).history.map(plain);

  test("the door refuses: the user block holds the mark, and the refusal line follows it", async () => {
    // -32603: "A request the door accepted and could not hand to the session" (agent-card.md#errors).
    const w = await watchedWorker({ sendMessageError: { code: -32603, message: "the session could not take it" } });
    await steer(w, "please stop after this step");
    await until(() => history(w).some((l) => l.includes("Capsule would not accept the message")), "the refusal line");

    const rows = history(w);
    const text = rows.findIndex((l) => l.includes("› please stop after this step"));
    const mark = rows.findIndex((l) => l.includes("✗ refused: not delivered"));
    const refusal = rows.findIndex((l) => l.includes("Capsule would not accept the message: "));
    assert.ok(text >= 0, rows.join("\n"));
    assert.equal(mark, text + 1, "the mark is inside the block, right under the text");
    assert.ok(refusal > mark, "the refusal line comes after the marked message");
    assert.ok(rows[mark + 1].trim() === "", "the block's bottom padding follows the mark");
    assert.ok(!rows.some((l) => l.includes(T)));
  });

  test("an accepted steering message has no mark", async () => {
    const w = await watchedWorker();
    await steer(w, "carry on");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const rows = history(w);
    assert.ok(rows.some((l) => l.includes("› carry on")), rows.join("\n"));
    assert.ok(!rows.some((l) => l.includes("refused")), rows.join("\n"));
  });
});

describe("S3: a question the watched member asks", () => {
  test("is shown, not answerable until steering; then the answer names its task", async () => {
    const w = await watchedWorker({
      tasks: [{ id: "tsk_lead1", state: "TASK_STATE_INPUT_REQUIRED", prompt: "Which branch?" }],
      watchFrames: [statusFrame("tsk_lead1", "TASK_STATE_WORKING"), statusFrame("tsk_lead1", "TASK_STATE_INPUT_REQUIRED", "Which branch?")],
    });
    await until(() => w.commits.some((l) => l.includes("press s")), "the question");
    const text = w.commits.join("\n");
    assert.ok(text.includes("task tsk_lead1 · waiting for an answer"), text);
    assert.ok(text.includes("worker is waiting for an answer:"), text);
    assert.ok(text.includes("Which branch?"), text);
    assert.match(w.frame(), /it is waiting for an answer · s to steer and answer it/);

    w.term.type("main");
    w.term.press("enter");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(w.sent("SendMessage"), []);

    w.term.press("s");
    w.term.press("y");
    w.term.type("main");
    w.term.press("enter");
    await until(() => w.sent("SendMessage").length > 0, "the answer");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const sends = w.sent("SendMessage");
    assert.equal(sends.length, 1);
    const message = sends[0].params!.message as { taskId?: string; parts: { text: string }[] };
    assert.equal(message.taskId, "tsk_lead1");
    assert.equal(message.parts[0].text, "main");
    assert.equal(sends[0].authorization, `Bearer ${T}`);
  });
});

describe("a threaded member's steer goes to its team's conversation", () => {
  const listings = (w: Awaited<ReturnType<typeof watchedWorker>>) => w.sent("ListTasks").length;
  const contextOf = (r: { params?: Record<string, unknown> }) => (r.params!.message as { contextId?: string }).contextId;

  test("S3: a task in flight: the steer joins its conversation, listed afresh before the send", async () => {
    const w = await watchedWorker({
      conversationMode: "threaded",
      tasks: [{ id: "tsk_lead1", state: "TASK_STATE_WORKING", contextId: "ctx_team" }],
    });
    w.term.width = 240;
    await until(() => w.app.memberConversation === "threaded", "the ack");
    w.term.press("s");
    assert.match(w.frame(), /Steer worker\? What you send joins the task worker is working on, in its conversation, and can derail its team's work\./);
    // The question lists afresh; let that settle so the listing below is the send's own.
    await until(() => listings(w) === 2, "the question's listing");
    w.term.press("y");
    const atY = w.door.requests.length;
    assert.ok(
      w.said().includes(
        "Steering worker. What you send joins the conversation of task tsk_lead1, which it is working on for its team: the next task in that conversation reads what you send.",
      ),
      w.said(),
    );
    w.term.type("please stop after this step");
    w.term.press("enter");
    await until(() => w.sent("SendMessage").length > 0, "the SendMessage");
    await new Promise((resolve) => setTimeout(resolve, 100));

    const sends = w.sent("SendMessage");
    assert.equal(sends.length, 1);
    assert.equal(contextOf(sends[0]), "ctx_team");
    assert.equal(sends[0].authorization, `Bearer ${T}`);
    const after = w.door.requests.slice(atY).map((r) => r.rpcMethod);
    const listed = after.indexOf("ListTasks");
    assert.ok(listed >= 0 && listed < after.indexOf("SendMessage"), after.join(", "));
    assert.ok(!w.said().includes("This message"), "the target is the one announced: no changed line");
    assert.deepEqual(w.sent("CancelTask"), []);
    assert.deepEqual(w.sent("murmur.StopSession"), []);
    assert.ok(!w.commits.some((l) => l.includes(T)) && !w.term.writes.some((x) => x.includes(T)));
  });

  test("S4: nothing in flight: the steer continues the last task's conversation", async () => {
    const w = await watchedWorker({
      conversationMode: "threaded",
      tasks: [
        { id: "tsk_lead2", state: "TASK_STATE_COMPLETED", contextId: "ctx_team", timestamp: new Date(Date.now() - 60_000).toISOString() },
        { id: "tsk_old", state: "TASK_STATE_COMPLETED", contextId: "ctx_old", timestamp: new Date(Date.now() - 300_000).toISOString() },
      ],
      watchFrames: [statusFrame("tsk_old", "TASK_STATE_COMPLETED"), statusFrame("tsk_lead2", "TASK_STATE_COMPLETED")],
    });
    w.term.width = 240;
    await until(() => w.app.memberConversation === "threaded", "the ack");
    w.term.press("s");
    await until(() => listings(w) === 2, "the question's listing");
    assert.match(w.frame(), /What you send continues worker's last task, in its conversation, and can derail its team's work\./);
    w.term.press("y");
    assert.ok(
      w.said().includes("Steering worker. What you send continues the conversation of its last task, tsk_lead2: the next task in that conversation reads what you send."),
      w.said(),
    );
    w.term.type("what did you find?");
    w.term.press("enter");
    await until(() => w.sent("SendMessage").length > 0, "the SendMessage");
    assert.equal(contextOf(w.sent("SendMessage")[0]), "ctx_team");
  });

  test("S5: no task seen: the steer starts the window's own conversation, and keeps it", async () => {
    const w = await watchedWorker({ conversationMode: "threaded", tasks: [], watchFrames: [] });
    w.term.width = 240;
    await until(() => w.app.memberConversation === "threaded", "the ack");
    w.term.press("s");
    await until(() => listings(w) === 2, "the question's listing");
    assert.match(w.frame(), /worker remembers, but nexus has seen no task of its: what you send starts a new conversation, apart from its team's work\./);
    w.term.press("y");
    assert.ok(w.said().includes("Steering worker. nexus has seen no task of worker's, so what you send starts a new conversation with it"), w.said());
    w.term.type("first");
    w.term.press("enter");
    await until(() => w.sent("SendMessage").length === 1, "the first SendMessage");
    w.term.type("second");
    w.term.press("enter");
    await until(() => w.sent("SendMessage").length === 2, "the second SendMessage");
    const [first, second] = w.sent("SendMessage").map(contextOf);
    assert.match(first ?? "", /^ctx_[0-9a-f]{32}$/);
    assert.equal(second, first);
  });
});

describe("S10: answering a threaded member's question", () => {
  test("goes to the waiting task by respond, with no listing first", async () => {
    const w = await watchedWorker({
      conversationMode: "threaded",
      tasks: [{ id: "tsk_lead1", state: "TASK_STATE_INPUT_REQUIRED", prompt: "Which branch?" }],
      watchFrames: [statusFrame("tsk_lead1", "TASK_STATE_WORKING"), statusFrame("tsk_lead1", "TASK_STATE_INPUT_REQUIRED", "Which branch?")],
    });
    await until(() => w.commits.some((l) => l.includes("press s")), "the question");
    await until(() => w.app.memberConversation === "threaded", "the ack");
    w.term.press("s");
    await until(() => w.sent("ListTasks").length === 2, "the question's listing");
    w.term.press("y");
    const atY = w.door.requests.length;
    w.term.type("main");
    w.term.press("enter");
    await until(() => w.sent("SendMessage").length > 0, "the answer");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const sends = w.sent("SendMessage");
    assert.equal(sends.length, 1);
    assert.equal((sends[0].params!.message as { taskId?: string }).taskId, "tsk_lead1");
    assert.deepEqual(w.door.requests.slice(atY).map((r) => r.rpcMethod), ["SendMessage"]);
  });
});

describe("an answer given to a member's question", () => {
  test("shows as a user turn once in a watch", async () => {
    const w = await watchedWorker({
      prompts: true,
      conversationMode: "threaded",
      tasks: [{ id: "tsk_lead1", state: "TASK_STATE_INPUT_REQUIRED", prompt: "Which branch?" }],
      watchFrames: [
        promptFrame("tsk_lead1", "Push it."),
        statusFrame("tsk_lead1", "TASK_STATE_WORKING"),
        statusFrame("tsk_lead1", "TASK_STATE_INPUT_REQUIRED", "Which branch?"),
      ],
    });
    await until(() => w.commits.some((l) => l.includes("press s")), "the question");
    await until(() => w.app.memberConversation === "threaded", "the ack");
    w.term.press("s");
    await until(() => w.sent("ListTasks").length === 2, "the question's listing");
    w.term.press("y");
    w.term.type("main");
    w.term.press("enter");
    await until(() => (w.app.messages as Message[]).some((m) => m.role === "user" && m.answer === true), "the answer");
    w.door.pushWatch(statusFrame("tsk_lead1", "TASK_STATE_WORKING"));
    w.door.pushWatch(textFrame("tsk_lead1", "Pushed."));
    w.door.pushWatch(statusFrame("tsk_lead1", "TASK_STATE_COMPLETED"));
    await until(() => (w.app.messages as Message[]).some((m) => m.role === "agent"), "the turn");

    assert.deepEqual(
      (w.app.messages as Message[]).map((m) => (m.role === "user" ? m.text : m.taskId)),
      ["Push it.", "main", "tsk_lead1"],
    );
    assert.equal(w.commits.join("\n").split("› main").length - 1, 1);
  });
});

describe("a watch shows the messages the member is sent", () => {
  const replay = [
    promptFrame("tsk_lead1", "Run the command."),
    statusFrame("tsk_lead1", "TASK_STATE_WORKING"),
    textFrame("tsk_lead1", "Running the command now."),
  ];

  async function steering() {
    const w = await watchedWorker({ watchFrames: replay, prompts: true, distinctTaskIds: true });
    await until(() => w.app.taskState.status === "working", "the lead's task");
    w.term.press("s");
    w.term.press("y");
    w.term.type("and then stop");
    w.term.press("enter");
    await until(() => w.app.ownTaskIds.has("tsk_1"), "the send to be accepted");
    return w;
  }

  test("S7: a steering message waits in the strip, then stands above its reply; nothing is saved", async (t) => {
    const writes = t.mock.method(fs, "writeFileSync");
    const w = await steering();
    assert.match(w.frame(), /queued {2}and then stop/);
    assert.doesNotMatch(w.frame(), /Ctrl\+C discards|Ctrl\+S sends/);
    assert.ok(!w.said().includes("› and then stop"));
    w.door.pushWatch(statusFrame("tsk_1", "TASK_STATE_SUBMITTED"));
    w.door.pushWatch(statusFrame("tsk_lead1", "TASK_STATE_COMPLETED"));
    w.door.pushWatch(statusFrame("tsk_1", "TASK_STATE_WORKING"));
    w.door.pushWatch(textFrame("tsk_1", "Stopping."));
    w.door.pushWatch(statusFrame("tsk_1", "TASK_STATE_COMPLETED"));
    await until(() => (w.app.messages as Message[]).length === 4, "both turns");

    assert.deepEqual(
      (w.app.messages as Message[]).map((m) => (m.role === "user" ? m.text : m.taskId)),
      ["Run the command.", "tsk_lead1", "and then stop", "tsk_1"],
    );
    for (const part of ["› Run the command.", "› and then stop", "Stopping."]) {
      assert.equal(w.commits.join("\n").split(part).length - 1, 1, part);
    }
    assert.doesNotMatch(w.said(), /── task/);
    assert.doesNotMatch(w.frame(), /queued/);
    assert.equal(w.app.pendingSends, 0);
    assert.equal(writes.mock.callCount(), 0, "a watch writes no file");
  });

  test("a watch that ends puts a delivered steering message in the transcript", async () => {
    const w = await steering();
    // The fixture's process is gone, so a closed stream would leave the watch instead.
    w.app.endWatch("its door closed the watch");
    assert.equal(w.commits.join("\n").split("› and then stop").length - 1, 1);
    assert.doesNotMatch(w.frame(), /queued/);
  });
});
