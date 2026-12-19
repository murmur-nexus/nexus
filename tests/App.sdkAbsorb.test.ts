// Coverage for absorbing the murmur-sdk-ts breaking changes: the liveness-poll fix
// (isAlive() is now async), the "unknown" TaskStatus branch, kind-aware error display
// for A2AError subclasses, and the per-turn AbortController seam.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  runScenario,
  launchApp,
  resetFakeCapsuleScripts,
  scriptIsAlive,
  scriptStreamError,
  scriptRespondError,
  scriptLaunchError,
  getLastStreamOptions,
  getCancelTaskCalls,
} from "./support/streamHarness.js";

// murmur-sdk-ts is a local file: dependency built alongside this package.
import { A2ATransportError, A2ARefusedError } from "murmur-sdk-ts";

// Real setImmediate/setTimeout (never mocked below) used to let pending promise
// continuations (the isAlive().then()/.finally() chain) drain after a fake tick.
function flushAsync(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("liveness poll", () => {
  test("capsule going from alive to not-alive shows the error screen within one poll tick", async (t) => {
    resetFakeCapsuleScripts();
    t.mock.timers.enable({ apis: ["setInterval"] });

    let call = 0;
    scriptIsAlive(() => Promise.resolve(++call === 1));

    const { app } = await launchApp();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    assert.equal(appAny.errorScreen, null);

    t.mock.timers.tick(2000); // first poll: isAlive() -> true
    await flushAsync();
    assert.equal(appAny.errorScreen, null, "must not error while the capsule is still alive");

    t.mock.timers.tick(2000); // second poll: isAlive() -> false
    await flushAsync();
    assert.ok(appAny.errorScreen, "capsule going not-alive must show the error screen within one poll tick");
  });

  test("overlapping probes are guarded — a slow isAlive() is not re-invoked before it settles", async (t) => {
    resetFakeCapsuleScripts();
    t.mock.timers.enable({ apis: ["setInterval"] });

    let resolveFirst: ((v: boolean) => void) | undefined;
    let calls = 0;
    scriptIsAlive(() => {
      calls++;
      if (calls === 1) {
        return new Promise<boolean>((resolve) => { resolveFirst = resolve; });
      }
      return Promise.resolve(true);
    });

    await launchApp();

    t.mock.timers.tick(2000); // first probe starts, stays pending
    await flushAsync();
    assert.equal(calls, 1);

    t.mock.timers.tick(2000); // would start a second probe, but the first hasn't settled
    await flushAsync();
    assert.equal(calls, 1, "a second probe must not start while the first is still in flight");

    resolveFirst?.(true);
    await flushAsync();

    t.mock.timers.tick(2000); // now the guard clears and a new probe can start
    await flushAsync();
    assert.equal(calls, 2);
  });
});

describe("unknown task status", () => {
  test("an unrecognised state commits its turn to scrollback, names the raw value, and returns to idle", async () => {
    resetFakeCapsuleScripts();
    const { messages, commits, app } = await runScenario([
      { type: "TaskTextOutputEvent", taskId: "t1", text: "partial work", final: true },
      { type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "unknown", raw: "tasks/paused" } },
    ]);

    const last = messages[messages.length - 1];
    assert.equal(last.role, "agent");
    if (last.role === "agent") {
      assert.equal(last.finalState, "failed");
      assert.ok(last.reason?.includes("tasks/paused"), `expected reason to name the raw value, got: ${last.reason}`);
      const textItem = last.items.find((i) => i.kind === "text");
      assert.ok(textItem, "the turn's rendered output must still be present");
    }
    assert.ok(commits.length > 0, "the turn must be committed to scrollback");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    assert.deepEqual(appAny.taskState, { status: "idle" });
  });
});

describe("kind-aware error display", () => {
  test("a send that cannot reach the capsule shows the error screen", async () => {
    resetFakeCapsuleScripts();
    scriptStreamError(new A2ATransportError("connection reset"));
    const transportResult = await runScenario([]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const transportReason = (transportResult.app as any).errorScreen?.reason as string;
    assert.ok(transportReason, "expected the error screen to be shown");
    assert.match(transportReason, /could not reach the capsule/i);
  });

  test("a send the capsule declines is a refusal, not a dead session", async () => {
    // A full queue answers `rejected`. The capsule is healthy and the session
    // continues, so this must not land on the terminal error screen the way an
    // unreachable capsule does.
    resetFakeCapsuleScripts();
    scriptStreamError(new A2ARefusedError("task rejected by policy", 403));
    const result = await runScenario([]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const app = result.app as any;

    assert.equal(app.errorScreen, null, "a declined message must not end the session");
    const refusal = result.commits.flat().join("\n");
    assert.ok(refusal.includes("403"), `expected the refusal to surface its code, got: ${refusal}`);
  });

  test("a launch failure (doLaunch()'s catch) surfaces a kind-aware A2AError message", async () => {
    resetFakeCapsuleScripts();
    scriptLaunchError(new A2ATransportError("capsule unreachable at startup"));
    const { app } = await launchApp();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    assert.ok(appAny.errorScreen, "expected doLaunch()'s catch to show the error screen");
    assert.ok(
      appAny.errorScreen.reason.includes("capsule unreachable at startup"),
      `got: ${appAny.errorScreen.reason}`,
    );
  });

  test("a respond() failure (handleRespond()'s catch) surfaces a kind-aware A2AError message", async () => {
    resetFakeCapsuleScripts();
    scriptRespondError(new A2ARefusedError("cannot respond to a finished task", 409));

    const { app } = await runScenario([
      { type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "input-required", prompt: "continue?" } },
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    appAny.handleRespond("yes");
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.ok(appAny.errorScreen, "expected handleRespond()'s catch to show the error screen");
    assert.ok(appAny.errorScreen.reason.includes("409"), `got: ${appAny.errorScreen.reason}`);
  });
});

describe("abort seam", () => {
  test("cancelling an in-flight turn calls the capsule's cancelTask() RPC rather than aborting locally", async () => {
    resetFakeCapsuleScripts();
    const { app } = await runScenario([
      { type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "input-required", prompt: "continue?" } },
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;

    const options = getLastStreamOptions();
    assert.ok(options, "expected sendTask to receive its options");
    assert.equal(options.signal, undefined, "nothing in nexus aborts a send");

    appAny.taskState = { status: "working", taskId: "t1", items: [] };
    appAny.handleCancel();

    assert.deepEqual(getCancelTaskCalls(), ["t1"], "cancel must call cancelTask() with the working task's id");
  });
});
