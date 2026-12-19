// Coverage for "Ctrl-C cancels the turn": handleCancel() calls the capsule's real
// cancelTask() RPC instead of aborting locally, the runtime's own terminal
// "canceled" stream event is what settles the transcript, still-running residue
// (detached shells / delegated children) gets named in the scroll buffer, and a
// second Ctrl-C while the cancel RPC is in flight kills the session.
import { test, describe, mock } from "node:test";
import assert from "node:assert/strict";

import { A2ATaskNotCancelableError } from "murmur-sdk-ts";
import {
  launchApp,
  resetFakeCapsuleScripts,
  scriptCancelTask,
  getCancelTaskCalls,
} from "./support/streamHarness.js";
import type { KeyEvent } from "../src/tui/keys.js";
import type { FakeEvent, FakeStreamOptions } from "./support/streamHarness.js";

function flush(ticks = 1): Promise<void> {
  return (async () => {
    for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve));
  })();
}

// Sets up a fresh App with the capsule's watch overridden to a generator that
// yields `firstEvents` immediately, then blocks until `release()` is called
// before yielding `laterEvents` — reproducing a turn that is genuinely in flight
// until the test lets the runtime's own terminal event through, independent of
// the harness's normal (fully drained on first flush) scriptEvents() timing.
async function setupGatedTurn(firstEvents: FakeEvent[], laterEvents: FakeEvent[]) {
  resetFakeCapsuleScripts();

  const { app, tui } = await launchApp();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const appAny = app as any;

  const commits: string[][] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tuiAny = tui as any;
  const originalCommit = tuiAny.commit.bind(tui);
  tuiAny.commit = (lines: string[]) => {
    commits.push(lines);
    originalCommit(lines);
  };

  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  // The capsule emits a task's events only once it has the task; the watch has
  // to wait for the send for the same reason.
  let markSent: (() => void) | undefined;
  const sent = new Promise<void>((resolve) => { markSent = resolve; });
  const extra: FakeEvent[] = [];
  let wakeWatch: (() => void) | null = null;
  const emit = (events: FakeEvent[]) => {
    extra.push(...events);
    const wake = wakeWatch;
    wakeWatch = null;
    wake?.();
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  appAny.capsule.sendTask = async (_payload: string, _options?: FakeStreamOptions) => {
    markSent?.();
    return "t1";
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  appAny.capsule.watchSession = async function* (_options?: FakeStreamOptions) {
    await sent;
    // One more turn of the loop, so startTask() has registered its queue.
    await new Promise((resolve) => setImmediate(resolve));
    for (const event of firstEvents) yield event;
    await gate;
    for (const event of laterEvents) yield event;
    // The observer connection outlives every task on it, so it stays open for
    // whatever `emit()` sends next.
    while (true) {
      while (extra.length > 0) yield extra.shift() as FakeEvent;
      await new Promise<void>((resolve) => { wakeWatch = resolve; });
    }
  };
  // The watch App opened at launch is reading the harness's own feed; restart it
  // against the gated one.
  appAny.watchController?.abort();
  appAny.startWatch(appAny.capsule);

  return { appAny, commits, emit, release: () => release?.() };
}

describe("Ctrl-C cancels the turn", () => {
  test("happy path: handleCancel() calls cancelTask(), and the runtime's own canceled event settles the transcript", async () => {
    const { appAny, emit, release } = await setupGatedTurn(
      [{ type: "TaskTextOutputEvent", taskId: "t1", text: "partial work", final: false }],
      [{ type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "canceled" }, final: true }],
    );

    appAny.handleSend("do something long");
    // Flush enough ticks for the first streamed event to resolve a taskId.
    await flush(3);
    assert.equal(appAny.currentTaskId, "t1", "expected the first streamed event to resolve the taskId");
    assert.equal(appAny.taskState.status, "working", "the turn must still be genuinely in flight");

    appAny.handleCancel();

    assert.deepEqual(getCancelTaskCalls(), ["t1"], "cancelTask must be invoked exactly once with the resolved taskId");
    // Not settled yet — the runtime's own terminal event hasn't landed.
    assert.equal(appAny.taskState.status, "working");

    // Let the scripted "canceled" event finish flowing and the cancelTask()
    // promise resolve.
    release();
    await flush(5);

    assert.equal(appAny.messages.length, 2, "expected the user message plus exactly one new agent message");
    const last = appAny.messages[appAny.messages.length - 1];
    assert.equal(last.role, "agent");
    assert.equal(last.finalState, "cancelled");
    const textItem = last.items.find((i: { kind: string }) => i.kind === "text");
    assert.ok(textItem, "the partial output streamed before cancellation must not be dropped");
    assert.equal(textItem.content, "partial work");

    assert.deepEqual(appAny.taskState, { status: "idle" });
    assert.equal(appAny.sessionScreen.inputArea.mode, "active", "input must be re-enabled only once the canceled event lands");

    // A second send afterward is accepted and appends to the same conversation.
    appAny.capsule.sendTask = async () => "t2";
    appAny.handleSend("continue");
    await flush(3);
    emit([{ type: "TaskStatusUpdateEvent", taskId: "t2", status: { state: "completed" }, final: true }]);
    await flush(3);
    assert.equal(appAny.messages.length, 4, "the conversation continues rather than restarting");
    assert.equal(appAny.messages[2].text, "continue");

    await flush(5);
    appAny.sessionScreen.clearLiveTask();
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
  });

  test("residue from a cancelled turn's detached shell / delegated child is named in the scroll buffer", async () => {
    const { appAny, commits, release } = await setupGatedTurn(
      [{ type: "TaskTextOutputEvent", taskId: "t1", text: "partial work", final: false }],
      [{ type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "canceled" }, final: true }],
    );

    scriptCancelTask(async () => ({
      status: { state: "canceled" as const },
      residue: [
        { kind: "detached_shell" as const, workId: "w1", binary: "npm", command: "npm run dev", startedAtMs: 0 },
        {
          kind: "delegation" as const,
          delegationId: "d1",
          capsule: "reviewer",
          version: "1.0.0",
          childSessionId: "sess-123",
          childWorkdir: "/tmp/x",
        },
      ],
      residueSupported: true,
    }));

    appAny.handleSend("do something long");
    await flush(3);
    appAny.handleCancel();
    release();
    await flush(5);

    const residueCommit = commits.find((lines) =>
      lines.some((l) => l.includes("npm") && l.includes("npm run dev")) &&
      lines.some((l) => l.includes("reviewer") && l.includes("sess-123")),
    );
    assert.ok(residueCommit, "expected a commit naming both the detached shell and the delegation");

    const unsupportedCommit = commits.find((lines) => lines.some((l) => l.includes("could not check")));
    assert.equal(unsupportedCommit, undefined, "supported residue must not also produce the unsupported caveat");

    appAny.sessionScreen.clearLiveTask();
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
  });

  test("supported cancel with no residue produces no new commit", async () => {
    const { appAny, commits, release } = await setupGatedTurn(
      [{ type: "TaskTextOutputEvent", taskId: "t1", text: "partial work", final: false }],
      [{ type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "canceled" }, final: true }],
    );

    scriptCancelTask(async () => ({ status: { state: "canceled" as const }, residue: [], residueSupported: true }));

    appAny.handleSend("do something long");
    await flush(3);
    const commitsBeforeCancel = commits.length;
    appAny.handleCancel();
    release();
    await flush(5);

    const newCommits = commits.slice(commitsBeforeCancel);
    const residueRelated = newCommits.filter((lines) =>
      lines.some((l) => l.includes("still running") || l.includes("could not check")),
    );
    assert.deepEqual(residueRelated, [], "supported+empty residue must add zero new residue-related commits");

    appAny.sessionScreen.clearLiveTask();
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
  });

  test("unsupported cancel produces a visible 'could not check' statement, distinct from 'still running'", async () => {
    const { appAny, commits, release } = await setupGatedTurn(
      [{ type: "TaskTextOutputEvent", taskId: "t1", text: "partial work", final: false }],
      [{ type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "canceled" }, final: true }],
    );

    scriptCancelTask(async () => ({ status: { state: "canceled" as const }, residue: [], residueSupported: false }));

    appAny.handleSend("do something long");
    await flush(3);
    const commitsBeforeCancel = commits.length;
    appAny.handleCancel();
    release();
    await flush(5);

    const newCommits = commits.slice(commitsBeforeCancel);
    const unsupportedCommits = newCommits.filter((lines) => lines.some((l) => l.includes("could not check")));
    assert.equal(unsupportedCommits.length, 1, "expected exactly one new commit stating residue could not be checked");
    assert.ok(
      !unsupportedCommits[0].some((l) => l.includes("still running")),
      "the unsupported caveat must not be confusable with a confirmed-residue line",
    );

    appAny.sessionScreen.clearLiveTask();
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
  });

  test("the 'could not check' caveat fires once per session, not on every cancel", async () => {
    const { appAny, commits, emit, release } = await setupGatedTurn(
      [{ type: "TaskTextOutputEvent", taskId: "t1", text: "partial work", final: false }],
      [{ type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "canceled" }, final: true }],
    );

    scriptCancelTask(async () => ({ status: { state: "canceled" as const }, residue: [], residueSupported: false }));

    appAny.handleSend("first turn");
    await flush(3);
    appAny.handleCancel();
    release();
    await flush(5);
    appAny.sessionScreen.clearLiveTask();

    appAny.capsule.sendTask = async () => "t2";
    const release2 = () =>
      emit([{ type: "TaskStatusUpdateEvent", taskId: "t2", status: { state: "canceled" }, final: true } as FakeEvent]);

    appAny.handleSend("second turn");
    await flush(3);
    emit([{ type: "TaskTextOutputEvent", taskId: "t2", text: "more work", final: false } as FakeEvent]);
    await flush(3);
    appAny.handleCancel();
    release2?.();
    await flush(5);

    const unsupportedCommits = commits.filter((lines) => lines.some((l) => l.includes("could not check")));
    assert.equal(unsupportedCommits.length, 1, "the caveat must appear exactly once across two cancels this session");

    appAny.sessionScreen.clearLiveTask();
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
  });

  test("a second Ctrl-C while the cancel RPC is in flight kills the session", async () => {
    const { appAny, release } = await setupGatedTurn(
      [{ type: "TaskTextOutputEvent", taskId: "t1", text: "partial work", final: false }],
      [{ type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "canceled" }, final: true }],
    );

    let resolveCancel:
      | ((v: { status: { state: "canceled" }; residue: never[]; residueSupported: boolean }) => void)
      | undefined;
    scriptCancelTask(() => new Promise((resolve) => { resolveCancel = resolve; }));

    appAny.handleSend("do something long");
    await flush(3);

    appAny.handleCancel(); // RPC now pending
    assert.equal(getCancelTaskCalls().length, 1);

    const quitMock = mock.fn(async () => {});
    appAny.quit = quitMock;

    appAny.handleCancel(); // second Ctrl-C

    assert.equal(quitMock.mock.calls.length, 1, "the second Ctrl-C must kill the session");
    assert.equal(getCancelTaskCalls().length, 1, "the second Ctrl-C must not re-issue the cancelTask RPC");

    resolveCancel?.({ status: { state: "canceled" }, residue: [], residueSupported: true });
    release();
    await flush(5);
    appAny.sessionScreen.clearLiveTask();
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
  });

  test("a task that finishes naturally right as cancel is requested does not surface a spurious error", async () => {
    const { appAny, emit, release } = await setupGatedTurn(
      [{ type: "TaskTextOutputEvent", taskId: "t1", text: "partial work", final: false }],
      [{ type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "completed" }, final: true }],
    );

    scriptCancelTask(async () => {
      throw new A2ATaskNotCancelableError("task already finished", { state: "completed" });
    });

    appAny.handleSend("do something long");
    await flush(3);
    appAny.handleCancel();
    release();
    await flush(5);

    assert.equal(appAny.errorScreen, null, "no ErrorScreen must be shown for a rejected cancelTask()");
    const last = appAny.messages[appAny.messages.length - 1];
    assert.equal(last.role, "agent");
    assert.equal(last.finalState, "completed", "the completed message the stream loop produces must be unaffected");

    // cancelling must have reset to false — a subsequent handleCancel() on a new
    // turn must behave like the happy path (issue the RPC), not like the
    // second-Ctrl-C-kills-session path (call quit()).
    scriptCancelTask(async () => ({ status: { state: "canceled" as const }, residue: [], residueSupported: true }));
    appAny.capsule.sendTask = async () => "t2";
    const release2 = () =>
      emit([{ type: "TaskStatusUpdateEvent", taskId: "t2", status: { state: "canceled" }, final: true } as FakeEvent]);

    const quitMock = mock.fn(async () => {});
    appAny.quit = quitMock;

    appAny.handleSend("another turn");
    await flush(3);
    // The task is only genuinely in flight once it has produced something.
    emit([{ type: "TaskTextOutputEvent", taskId: "t2", text: "more", final: false } as FakeEvent]);
    await flush(3);
    appAny.handleCancel();

    assert.equal(quitMock.mock.calls.length, 0, "cancelling must have reset to false after the previous turn");
    assert.equal(getCancelTaskCalls().length, 2, "the new turn's cancel must issue a fresh cancelTask() call");

    release2?.();
    await flush(5);
    appAny.sessionScreen.clearLiveTask();
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
  });

  test("Ctrl-C at an idle prompt quits, on the second press", async () => {
    resetFakeCapsuleScripts();
    const { app } = await launchApp();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    assert.equal(appAny.taskState.status, "idle");

    const quitMock = mock.fn(async () => {});
    appAny.quit = quitMock;

    // Dispatch through the same keybinding registry App's constructor registers
    // its ctrl+c handler with.
    const { dispatchKeybinding } = await import("../src/tui/keybindings.js");
    const ctrlC: KeyEvent = { raw: "\x03", key: "c", ctrl: true, shift: false, alt: false };

    // One press only warns. Ctrl-C is a keystroke away from half the shortcuts
    // in a terminal, and a session is not worth losing to a slip.
    dispatchKeybinding(ctrlC);
    assert.equal(quitMock.mock.calls.length, 0, "one press does not quit");

    dispatchKeybinding(ctrlC);

    assert.equal(quitMock.mock.calls.length, 1, "ctrl+c at idle must quit");
    assert.equal(getCancelTaskCalls().length, 0, "handleCancel()/cancelTask must not be invoked while idle");

    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
  });
});
