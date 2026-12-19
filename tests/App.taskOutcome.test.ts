// Coverage for how a task's final frame settles it: failed/rejected with a reason
// (max turns, spend ceiling), the accepted answer of a reopened task, and blank
// input never reaching the capsule. Driven through App.handleSend/handleRespond.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  launchApp,
  resetFakeCapsuleScripts,
  scriptEvents,
  getStreamedPayloads,
} from "./support/streamHarness.js";

function flush(ticks = 1): Promise<void> {
  return (async () => {
    for (let i = 0; i < ticks; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  })();
}

async function setup(events: unknown[]) {
  resetFakeCapsuleScripts();
  scriptEvents(events as never);
  const { app } = await launchApp();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return app as any;
}

function teardown(appAny: Record<string, unknown>): void {
  (appAny.sessionScreen as { clearLiveTask(): void }).clearLiveTask();
  if (appAny.aliveTimer) clearInterval(appAny.aliveTimer as NodeJS.Timeout);
}

const text = (t: string) => ({ type: "TaskTextOutputEvent", text: t });
const status = (state: string, extra: Record<string, unknown> = {}, final = true) => ({
  type: "TaskStatusUpdateEvent",
  taskId: "tsk_o",
  status: { state, ...extra },
  final,
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const agentMessages = (appAny: any) => appAny.messages.filter((m: { role: string }) => m.role === "agent");

describe("a task that ends without succeeding", () => {
  const cases: Array<[string, string, string]> = [
    ["failed", "max_turns_reached", "failed"],
    ["rejected", "max_turns_reached", "failed"],
    ["failed", "spend_ceiling_reached", "failed"],
    ["canceled", "", "cancelled"],
  ];
  for (const [state, reason, finalState] of cases) {
    test(`${state} (${reason || "no reason"}) settles as ${finalState}, keeping streamed text`, async () => {
      const appAny = await setup([text("partial work"), status(state, reason ? { reason } : {})]);
      appAny.handleSend("go");
      await flush(4);

      const msgs = agentMessages(appAny);
      assert.equal(msgs.length, 1);
      assert.equal(msgs[0].finalState, finalState);
      if (reason) assert.ok(String(msgs[0].reason).includes(reason), msgs[0].reason);
      assert.ok(
        msgs[0].items.some((i: { kind: string; content?: string }) => i.kind === "text" && i.content?.includes("partial work")),
        "streamed text is kept",
      );

      appAny.handleSend("next");
      await flush(4);
      assert.equal(getStreamedPayloads().length, 2, "the next send is accepted");
      teardown(appAny);
    });
  }
});

describe("a task reopened by an on-task-end hook", () => {
  test("shows only the accepted answer", async () => {
    const appAny = await setup([
      text("rejected answer"),
      status("working", { reopen: { attempt: 1 } }, false),
      text("accepted answer"),
      status("completed", { response: "accepted answer" }),
    ]);
    appAny.handleSend("go");
    await flush(4);

    const msgs = agentMessages(appAny);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].finalState, "completed");
    const texts = msgs[0].items.filter((i: { kind: string }) => i.kind === "text");
    assert.equal(texts[texts.length - 1].content, "accepted answer");
    // The reopen frame closes the rejected attempt's item; the answer is the last text item.
    assert.equal(texts.filter((i: { content: string }) => i.content.includes("accepted answer")).length, 1);
    teardown(appAny);
  });

  test("a non-final working frame alone does not settle the task", async () => {
    const appAny = await setup([status("working", {}, false)]);
    appAny.handleSend("go");
    await flush(4);
    assert.equal(agentMessages(appAny).length, 0);
    assert.equal(appAny.sendsInFlight, 1);
    teardown(appAny);
  });
});

describe("blank input", () => {
  test("never reaches the capsule, and a real send is still wrapped", async () => {
    const appAny = await setup([status("completed", { response: "ok" })]);
    const before = appAny.sendsInFlight;
    const counter = appAny.msgCounter;

    appAny.handleSend("");
    appAny.handleSend("  \n");
    appAny.handleRespond("  ");
    await flush(2);

    assert.deepEqual(getStreamedPayloads(), []);
    assert.equal(appAny.messages.filter((m: { role: string }) => m.role === "user").length, 0);
    assert.equal(appAny.sendsInFlight, before);
    assert.equal(appAny.msgCounter, counter);

    appAny.handleSend("hello");
    await flush(4);
    assert.deepEqual(getStreamedPayloads(), ["hello"]);
    teardown(appAny);
  });
});
