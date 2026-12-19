// Coverage for concurrent sends: a capsule with lifecycle.task_acceptance: queue
// takes a task while one is running, so App.handleSend() hands a mid-turn message
// straight over and lets the capsule queue it, rather than refusing it. Driven by
// calling App.handleSend()/handleCancel() directly, bypassing InputArea.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { A2ARefusedError } from "murmur-sdk-ts";


import {
  launchApp,
  resetFakeCapsuleScripts,
  scriptEvents,
  getStreamedPayloads,
  getCancelTaskCalls,
  scriptStreamError,
} from "./support/streamHarness.js";

function flush(ticks = 1): Promise<void> {
  return (async () => {
    for (let i = 0; i < ticks; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  })();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
// A scripted list with no terminal status leaves its task working, which is how
// a task is held open long enough to send a second message at it.
async function setup(events: unknown[]) {
  resetFakeCapsuleScripts();
  scriptEvents(events as never);

  const { app, tui, term } = await launchApp();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const appAny = app as any;
  const sessionScreen = appAny.sessionScreen;

  const refusals: string[] = [];
  const originalShowRefusal = sessionScreen.showRefusal.bind(sessionScreen);
  sessionScreen.showRefusal = (reason: string) => {
    refusals.push(reason);
    originalShowRefusal(reason);
  };

  return { appAny, tui, term, refusals, sessionScreen };
}

function teardown(appAny: Record<string, unknown>): void {
  (appAny.sessionScreen as { clearLiveTask(): void }).clearLiveTask();
  if (appAny.aliveTimer) clearInterval(appAny.aliveTimer as NodeJS.Timeout);
}

describe("sends while a task is running", () => {
  test("a second send is accepted, not refused", async () => {
    const { appAny, refusals } = await setup([{ type: "TaskStatusUpdateEvent", taskId: "tsk_running", status: { state: "working" }, final: false }]);

    appAny.handleSend("first");
    await flush(2);
    appAny.handleSend("second");
    await flush(2);

    assert.equal(refusals.length, 0, "nothing is refused");
    assert.deepEqual(appAny.queuedSends.map((q: { text: string }) => q.text), ["second"]);

    teardown(appAny);
  });

  test("both sends reach the capsule immediately, for it to queue", async () => {
    // The capsule holds the queue: message/send hands each task over at once and
    // it works through them in order. One stream/watch connection carries every
    // task's events, so nothing here needs a stream per task.
    const { appAny } = await setup([{ type: "TaskStatusUpdateEvent", taskId: "tsk_running", status: { state: "working" }, final: false }]);

    appAny.handleSend("first");
    await flush(2);
    appAny.handleSend("second");
    await flush(3);

    assert.deepEqual(
      getStreamedPayloads(),
      ["first", "second"],
      "both were handed to the capsule",
    );

    teardown(appAny);
  });

  test("the second send shows as queued while the first owns the live frame", async () => {
    const { appAny } = await setup([{ type: "TaskStatusUpdateEvent", taskId: "tsk_running", status: { state: "working" }, final: false }]);

    appAny.handleSend("first");
    await flush(2);
    appAny.handleSend("second");

    assert.deepEqual(appAny.queuedSends.map((q: { text: string }) => q.text), ["second"]);
    assert.equal(appAny.sessionScreen.render(80).some((l: string) => l.includes("queued")), true);

    await flush(3);
    teardown(appAny);
  });

  test("input stays usable while a task runs", async () => {
    const { appAny, sessionScreen } = await setup([{ type: "TaskStatusUpdateEvent", taskId: "tsk_running", status: { state: "working" }, final: false }]);

    appAny.handleSend("first");
    await flush(2);

    // setInputMode("working") is what used to lock the input area out of
    // handling keystrokes for the duration of the turn.
    assert.notEqual(sessionScreen.inputArea.mode, "working");

    await flush(2);
    teardown(appAny);
  });

  test("a send that settles releases the live frame for the next one", async () => {
    const { appAny } = await setup([
      { type: "TaskStatusUpdateEvent", status: { state: "completed" }, final: true },
    ]);

    appAny.handleSend("first");
    appAny.handleSend("second");
    await flush(6);

    // Both streams replay the same scripted completion, so both settle.
    assert.equal(appAny.messages.length, 4, "two user messages and two agent replies");
    assert.equal(appAny.queuedSends.length, 0, "nothing is left queued");
    assert.equal(appAny.liveTaskToken, null, "the live frame is handed back");
    assert.equal(appAny.taskState.status, "idle");

    teardown(appAny);
  });

  test("a queued send does not disturb the running task's live frame", async () => {
    // Committing a user message used to null the live task and stop its spinner,
    // so the running task re-rendered from scratch under the new message — which
    // read as the first task having been resent.
    const { appAny, sessionScreen } = await setup([{ type: "TaskStatusUpdateEvent", taskId: "tsk_running", status: { state: "working" }, final: false }]);

    appAny.handleSend("first");
    await flush(3);
    const liveBefore = sessionScreen.liveTask;
    assert.ok(liveBefore, "the first task owns the live frame");

    appAny.handleSend("second");

    assert.equal(sessionScreen.liveTask, liveBefore, "the live frame survives the queued send");
    assert.ok(sessionScreen.spinnerTimer, "the running task's spinner keeps going");

    await flush(3);
    teardown(appAny);
  });

  test("a queued send stays out of the transcript until its task starts", async () => {
    const { appAny } = await setup([{ type: "TaskStatusUpdateEvent", taskId: "tsk_running", status: { state: "working" }, final: false }]);

    appAny.handleSend("first");
    await flush(3);
    appAny.handleSend("second");

    // Only "first" is in the transcript; "second" is visible in the queued strip
    // instead, so the transcript stays in execution order rather than typing order.
    assert.deepEqual(appAny.messages.map((m: { text: string }) => m.text), ["first"]);
    assert.deepEqual(appAny.queuedSends.map((q: { text: string }) => q.text), ["second"]);

    await flush(3);
    teardown(appAny);
  });

  test("both messages reach the transcript in execution order once tasks run", async () => {
    const { appAny } = await setup([
      { type: "TaskStatusUpdateEvent", status: { state: "completed" }, final: true },
    ]);

    appAny.handleSend("first");
    appAny.handleSend("second");
    await flush(8);

    assert.deepEqual(
      appAny.messages.map((m: { role: string; text?: string }) => (m.role === "user" ? m.text : "<agent>")),
      ["first", "<agent>", "second", "<agent>"],
    );

    teardown(appAny);
  });

  test("Ctrl-C cancels the running task, not a queued one", async () => {
    const { appAny } = await setup([{ type: "TaskStatusUpdateEvent", taskId: "tsk_running", status: { state: "working" }, final: false }]);

    appAny.handleSend("first");
    await flush(2);
    appAny.handleSend("second");
    await flush(1);

    appAny.handleCancel();

    assert.deepEqual(getCancelTaskCalls(), ["tsk_running"], "the live task's id is the one cancelled");

    await flush(3);
    teardown(appAny);
  });
});

describe("what appears first when you press enter", () => {
  test("the message is in the transcript before anything reports on it", async () => {
    const { appAny, tui } = await setup([
      { type: "TaskTextOutputEvent", taskId: "t1", text: "an answer", final: false },
    ]);
    const committed: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tuiAny = tui as any;
    const original = tuiAny.commit.bind(tui);
    tuiAny.commit = (lines: string[]) => {
      committed.push(lines.join("\n"));
      original(lines);
    };

    // No await: this is the state of the screen the instant enter is pressed.
    appAny.handleSend("hello there");

    assert.equal(committed.length, 1, "exactly one thing has been written");
    assert.match(committed[0], /hello there/, "and it is what was just typed");

    await flush(4);
    teardown(appAny);
  });

  test("a send with nothing ahead of it is not shown as queued", async () => {
    // It is not waiting behind anything, and saying so put it in the strip for
    // the moment before the first event, then moved it into the transcript.
    const { appAny } = await setup([
      { type: "TaskTextOutputEvent", taskId: "t1", text: "an answer", final: false },
    ]);
    appAny.handleSend("hello there");
    assert.deepEqual(appAny.queuedSends, [], "nothing is queued");
    assert.deepEqual(appAny.messages.map((m: { text: string }) => m.text), ["hello there"]);

    await flush(4);
    teardown(appAny);
  });

  test("two sends in the same tick still read in the order they ran", async () => {
    // The second must not be treated as the first: the count of sends in flight
    // is taken when handleSend is called, not when the capsule accepts, or both
    // would see zero and both would go straight into the transcript.
    const { appAny } = await setup([
      { type: "TaskStatusUpdateEvent", status: { state: "completed" }, final: true },
    ]);

    appAny.handleSend("first");
    appAny.handleSend("second");
    assert.deepEqual(appAny.messages.map((m: { text: string }) => m.text), ["first"], "only the first is in yet");
    assert.deepEqual(appAny.queuedSends.map((q: { text: string }) => q.text), ["second"]);

    await flush(8);
    teardown(appAny);
  });

  test("a send made while one is running is still held back", async () => {
    const { appAny } = await setup([
      { type: "TaskStatusUpdateEvent", taskId: "tsk_running", status: { state: "working" }, final: false },
    ]);

    appAny.handleSend("first");
    await flush(3);
    appAny.handleSend("second");

    assert.deepEqual(appAny.queuedSends.map((q: { text: string }) => q.text), ["second"]);
    assert.deepEqual(appAny.messages.map((m: { text: string }) => m.text), ["first"]);

    teardown(appAny);
  });
});

describe("a send the capsule refuses", () => {
  const plain = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "");

  test("with nothing in flight, the committed message is marked refused where it sits", async () => {
    const { appAny, tui, refusals } = await setup([]);
    try {
      scriptStreamError(new A2ARefusedError("queue is full", 429));
      appAny.handleSend("hello there");
      await flush(4);

      assert.equal(refusals.length, 1);
      assert.deepEqual(
        appAny.messages.map((m: { text: string; refused?: true }) => [m.text, m.refused]),
        [["hello there", true]],
      );
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rows: string[] = (tui as any).history.map(plain);
      const text = rows.findIndex((l) => l.includes("› hello there"));
      assert.ok(text >= 0, rows.join("\n"));
      assert.ok(rows[text + 1].includes("✗ refused: not delivered"), rows.join("\n"));
      assert.ok(rows.findIndex((l) => l.includes("Capsule would not accept the message")) > text + 1);
    } finally {
      teardown(appAny);
    }
  });

  test("a queued send it refuses is never committed, and marks nothing", async () => {
    const { appAny, tui, refusals } = await setup([
      { type: "TaskStatusUpdateEvent", taskId: "tsk_running", status: { state: "working" }, final: false },
    ]);
    try {
      appAny.handleSend("first");
      await flush(3);
      scriptStreamError(new A2ARefusedError("queue is full", 429));
      appAny.handleSend("second");
      await flush(4);

      assert.equal(refusals.length, 1);
      assert.deepEqual(appAny.messages.map((m: { text: string; refused?: true }) => [m.text, m.refused]), [["first", undefined]]);
      assert.deepEqual(appAny.queuedSends, []);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rows: string[] = (tui as any).history.map(plain);
      assert.ok(!rows.some((l) => l.includes("second")), rows.join("\n"));
      assert.ok(!rows.some((l) => l.includes("✗ refused")), rows.join("\n"));
    } finally {
      teardown(appAny);
    }
  });
});
