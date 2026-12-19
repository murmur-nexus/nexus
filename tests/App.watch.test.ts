// A window watching a team member, driven through the stream harness: it renders the
// member's tasks like any session, writes no presentation history, and every path that
// assumes this window owns its capsule is off.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  launchApp,
  resetFakeCapsuleScripts,
  scriptEvents,
  scriptListTasks,
  scriptWatchEvent,
  getCancelTaskCalls,
  getExitCalls,
  getRespondCalls,
  getStreamedPayloads,
  getLastStreamOptions,
  type FakeEvent,
} from "./support/streamHarness.js";
import { attachTarget } from "../src/capsuleRegistry.js";
import type { TaskSnapshot } from "../src/client.js";
import type { WatchOutcome } from "../src/watchMode.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";

const FRM = formationId("a");
const plain = (lines: readonly string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function watchOptions(onDetach: (o: WatchOutcome) => void) {
  return {
    watch: {
      target: attachTarget(capsuleRecord({ sessionId: "ses_worker", url: "127.0.0.1:40999", formationId: FRM, formationMember: "worker" })),
      member: "worker",
      formationId: FRM,
      onDetach,
    },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const history = (tui: any): string[] => plain(tui.history as string[]);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const transcript = (tui: any): string => history(tui).map((r) => r.trim()).join(" ").replace(/\s+/g, " ");
// Every watch App registers a global Ctrl+C binding until it detaches; leave none behind.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let apps: any[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.detach({ kind: "detached" });
});

const status = (taskId: string, state: string, final = false): FakeEvent =>
  ({ type: "TaskStatusUpdateEvent", taskId, status: { state }, final });

const taskA: FakeEvent[] = [
  { type: "TaskThinkingOutputEvent", taskId: "tsk_a", text: "let me look around", final: true },
  { type: "TaskTextOutputEvent", taskId: "tsk_a", text: "reading files", final: false },
  { type: "TaskToolCallStartedEvent", taskId: "tsk_a", toolCallId: "call_1", toolName: "shell" },
  { type: "TaskArtifactUpdateEvent", taskId: "tsk_a", artifact: { tool_name: "shell", content: "$ ls\nsrc", tool_call_id: "call_1" } },
  status("tsk_a", "completed", true),
];

describe("S4: a watched member renders like any session", () => {
  test("arrival, gap, each task named, the settled message, the live task, and the watch line and footer", async () => {
    resetFakeCapsuleScripts();
    scriptListTasks([
      { id: "tsk_b", contextId: "ctx_l", status: { state: "working" }, timestamp: new Date(Date.now() - 120_000).toISOString() },
    ]);
    scriptWatchEvent({ type: "SessionAckEvent", role: "observer", conversationMode: "stateless" });
    scriptWatchEvent({ type: "SessionGapEvent", firstAvailableId: 40 });
    for (const e of taskA) scriptWatchEvent(e);
    scriptWatchEvent(status("tsk_b", "working"));
    scriptWatchEvent({ type: "TaskTextOutputEvent", taskId: "tsk_b", text: "now testing", final: false });

    const detaches: WatchOutcome[] = [];
    const { app, tui, term } = await launchApp(watchOptions((o) => detaches.push(o)));
    apps.push(app);
    await wait(400);

    // System lines wrap at the terminal's width, so the transcript is read as one text.
    const text = transcript(tui);
    const at = (needle: string, from = 0) => {
      const i = text.indexOf(needle, from);
      assert.ok(i >= 0, `${needle} not committed after offset ${from}:\n${history(tui).join("\n")}`);
      return i;
    };
    const header = at("coding-agent@v1.0.0");
    const arrival = at(
      `Watching worker of team ${FRM} — it is working on 1 task: task tsk_b · working · since 2m ago ` +
        "What follows is what worker's door still holds of its recent work, then everything live.",
      header,
    );
    const gap = at(
      "Earlier events are gone: worker's door keeps only its most recent ones, so this starts partway through.",
      arrival,
    );
    const nameA = at("── task tsk_a ──", gap);
    const answer = at("reading files", nameA);
    at("── task tsk_b ──", answer);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const messages = app.messages as any[];
    assert.equal(messages.length, 1, "no user message: nothing was typed");
    const msg = messages[0];
    assert.equal(msg.role, "agent");
    assert.equal(msg.taskId, "tsk_a");
    assert.equal(msg.finalState, "completed");
    assert.ok(msg.items.some((i: { kind: string; content?: string }) => i.kind === "thinking" && i.content === "let me look around"));
    assert.ok(msg.items.some((i: { kind: string; content?: string }) => i.kind === "text" && i.content === "reading files"));
    assert.ok(msg.items.some((i: { kind: string; source?: string }) => i.kind === "tool" && i.source === "shell"));

    const frame = plain(app.sessionScreen.render(term.width));
    assert.ok(frame.some((l) => l.includes("now testing")), frame.join("\n"));
    assert.ok(frame.some((l) => l.includes("watching worker — nothing you type is sent")), frame.join("\n"));
    assert.ok(!frame.some((l) => l.startsWith("  › ")), "the watch line stands where the input was");
    const footer = frame.at(-1)!;
    assert.ok(footer.includes("[ctrl-c] back to the team"), footer);
    assert.ok(!footer.includes("[q] detach") && !footer.includes("[ctrl-c] stop"), footer);
    assert.deepEqual(detaches, []);
  });

  test("a door that cannot say what the member is working on is said so, and its tasks still render", async () => {
    resetFakeCapsuleScripts();
    scriptListTasks(new Error("ListTasks is not served"));
    for (const e of taskA) scriptWatchEvent(e);

    const { app, tui } = await launchApp(watchOptions(() => {}));
    apps.push(app);
    await wait(300);

    const text = transcript(tui);
    assert.ok(
      text.includes(`Watching worker of team ${FRM} — nexus could not ask what it is working on: ListTasks is not served`),
      text,
    );
    assert.ok(text.includes("── task tsk_a ──"));
    assert.ok(text.includes("reading files"));
  });
});

describe("a watched member's working line names its step", () => {
  test("S8: a call in flight on the watched stream reads as its tool's phrase", async () => {
    resetFakeCapsuleScripts();
    scriptListTasks([]);
    scriptWatchEvent(status("tsk_f", "working"));
    scriptWatchEvent({ type: "TaskToolCallStartedEvent", taskId: "tsk_f", toolCallId: "call_f", toolName: "tool-find" });

    const { app, term } = await launchApp(watchOptions(() => {}));
    apps.push(app);
    await wait(300);

    const frame = plain(app.sessionScreen.render(term.width));
    const line = frame.find((l) => /^  [∞ʚϑθ] .+ \(\d+s(?: · [^)]+)?\)$/.test(l));
    assert.ok(line, frame.join("\n"));
    assert.match(line, /Searching… \(\d+s\)$/);
    app.sessionScreen.clearLiveTask();
  });
});

describe("S5: a watch writes no presentation history", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  function tempWorkdir(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-watch-history-"));
    dirs.push(d);
    return d;
  }
  const ownTask: FakeEvent[] = [
    status("tsk_own", "working"),
    { type: "TaskTextOutputEvent", taskId: "tsk_own", text: "done as asked", final: true },
    status("tsk_own", "completed", true),
  ];

  test("an observed task and a steered one both complete, and nothing is written under the workdir", async () => {
    resetFakeCapsuleScripts();
    const workdir = tempWorkdir();
    for (const e of taskA) scriptWatchEvent(e);
    scriptEvents(ownTask);
    // workdir set on purpose: a watch must not write under it even when it is given.
    const { app } = await launchApp({ ...watchOptions(() => {}), workdir });
    apps.push(app);
    await wait(200);

    app.sessionScreen.onSteerRequested();
    app.sessionScreen.onSteerConfirmed();
    app.handleSend("please finish");
    await wait(300);

    assert.equal(getStreamedPayloads().length, 1);
    assert.ok(app.messages.some((m: { role: string; taskId?: string }) => m.role === "agent" && m.taskId === "tsk_own"));
    assert.ok(app.messages.some((m: { role: string; taskId?: string }) => m.role === "agent" && m.taskId === "tsk_a"));
    assert.equal(fs.existsSync(path.join(workdir, ".murmur", "nexus-history")), false);
  });

  test("control: the same frames in a window that owns its capsule do write it", async () => {
    resetFakeCapsuleScripts();
    const workdir = tempWorkdir();
    for (const e of taskA) scriptWatchEvent(e);
    scriptEvents(ownTask);
    const { app } = await launchApp({ workdir });
    await wait(100);
    app.handleSend("please finish");
    await wait(300);
    if (app.aliveTimer) clearInterval(app.aliveTimer);

    assert.equal(fs.existsSync(path.join(workdir, ".murmur", "nexus-history")), true);
  });
});

describe("S6: every path that assumes this window owns the capsule is off", () => {
  test("cancel, stop, detach, send and respond reach nothing, and nothing exits", async (t) => {
    const exits: unknown[] = [];
    t.mock.method(process, "exit", ((code: unknown) => { exits.push(code); }) as never);
    resetFakeCapsuleScripts();
    scriptWatchEvent(status("tsk_q", "working"));
    scriptWatchEvent({ type: "TaskStatusUpdateEvent", taskId: "tsk_q", status: { state: "input-required", prompt: "Proceed?" }, final: false });

    const detaches: WatchOutcome[] = [];
    const { app } = await launchApp(watchOptions((o) => detaches.push(o)));
    await wait(150);
    assert.equal(app.taskState.status, "input-required");

    app.handleSend("hi");
    app.handleRespond("yes");
    app.handleCancel();
    await app.quit("stop");
    await app.quit("detach");
    app.handleSend("hi");
    app.handleRespond("yes");
    await wait(50);

    assert.deepEqual(getCancelTaskCalls(), []);
    assert.deepEqual(getExitCalls(), []);
    assert.deepEqual(getStreamedPayloads(), []);
    assert.deepEqual(getRespondCalls(), []);
    assert.deepEqual(exits, []);
    assert.equal(app.leavesNothingBehind(), false);
    assert.equal(app.aliveTimer, null);
    assert.deepEqual(detaches, [{ kind: "detached" }]);
  });
});

describe("steering follows the member's conversation policy as the watch learns it", () => {
  const tsk = (id: string, contextId: string, state: Exclude<TaskSnapshot["status"]["state"], "unknown">): TaskSnapshot =>
    ({ id, contextId, status: { state } as TaskSnapshot["status"], timestamp: undefined });
  const threadedAck: FakeEvent = { type: "SessionAckEvent", role: "observer", conversationMode: "threaded" };
  // The steer question at a width it fits in whole.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const question = (app: any): string => plain(app.sessionScreen.render(400)).join("\n");
  const sentContext = () => getLastStreamOptions()?.contextId;

  test("S7: the ack arrives while asking: the question is redrawn, still asking, and the send joins the task", async () => {
    resetFakeCapsuleScripts();
    scriptListTasks([tsk("tsk_b", "ctx_team", "working")]);
    const { app } = await launchApp(watchOptions(() => {}));
    apps.push(app);
    await wait(150);

    app.sessionScreen.onSteerRequested();
    assert.match(question(app), /Steer worker\? nexus cannot tell yet whether worker remembers its earlier tasks, so say everything it needs\./);
    scriptWatchEvent(threadedAck);
    await wait(100);
    assert.equal(app.watchPhase, "confirm");
    assert.match(question(app), /Steer worker\? What you send joins the task worker is working on, in its conversation, and can derail its team's work\./);

    app.sessionScreen.onSteerConfirmed();
    app.handleSend("carry on");
    await wait(150);
    assert.equal(sentContext(), "ctx_team");
  });

  test("S7: the ack arrives while steering: the start line is said anew, and the next send joins the task", async () => {
    resetFakeCapsuleScripts();
    scriptListTasks([tsk("tsk_b", "ctx_team", "working")]);
    const { app, tui } = await launchApp(watchOptions(() => {}));
    apps.push(app);
    await wait(150);

    app.sessionScreen.onSteerRequested();
    app.sessionScreen.onSteerConfirmed();
    await wait(50);
    assert.ok(transcript(tui).includes("Steering worker. nexus cannot tell yet whether worker remembers its earlier tasks, so say everything it needs."), transcript(tui));
    scriptWatchEvent(threadedAck);
    await wait(100);
    assert.ok(
      transcript(tui).includes(
        "Steering worker. What you send joins the conversation of task tsk_b, which it is working on for its team: the next task in that conversation reads what you send.",
      ),
      transcript(tui),
    );

    app.handleSend("carry on");
    await wait(150);
    assert.equal(sentContext(), "ctx_team");
    assert.ok(!transcript(tui).includes("This message"), "the target is the one just announced");
  });

  test("S8: a listing that fails before a threaded send is said, and the send goes by what the watch has seen", async () => {
    resetFakeCapsuleScripts();
    scriptListTasks(new Error("ListTasks is not served"));
    scriptWatchEvent(threadedAck);
    const { app, tui } = await launchApp(watchOptions(() => {}));
    apps.push(app);
    await wait(150);

    app.sessionScreen.onSteerRequested();
    app.sessionScreen.onSteerConfirmed();
    app.handleSend("carry on");
    await wait(150);
    assert.ok(
      transcript(tui).includes(
        "nexus could not ask worker what it is working on: ListTasks is not served. This message goes by what the watch has seen.",
      ),
      transcript(tui),
    );
    assert.equal(getStreamedPayloads().length, 1);
    assert.match(sentContext() ?? "", /^ctx_[0-9a-f]{32}$/);
  });

  test("S9: a send whose target changed since the last says where it went", async () => {
    resetFakeCapsuleScripts();
    scriptListTasks([tsk("tsk_b", "ctx_team", "working")]);
    scriptWatchEvent(threadedAck);
    const { app, tui } = await launchApp(watchOptions(() => {}));
    apps.push(app);
    await wait(150);

    app.sessionScreen.onSteerRequested();
    await wait(50);
    app.sessionScreen.onSteerConfirmed();
    app.handleSend("first");
    await wait(150);
    assert.equal(sentContext(), "ctx_team");
    assert.ok(!transcript(tui).includes("This message"), transcript(tui));

    scriptWatchEvent(status("tsk_b", "completed", true));
    scriptListTasks([tsk("tsk_c", "ctx_next", "working"), tsk("tsk_b", "ctx_team", "completed")]);
    await wait(50);
    app.handleSend("second");
    await wait(150);
    assert.equal(sentContext(), "ctx_next");
    assert.ok(transcript(tui).includes("This message joins the conversation of task tsk_c, which worker is working on now."), transcript(tui));
    assert.equal(getStreamedPayloads().length, 2);
  });
});
