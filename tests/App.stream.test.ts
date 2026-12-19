// Regression coverage for porting App.ts's stream handling onto the full-screen
// renderer. The only intended source change is relocating the ~40ms render throttle
// from a local closure in App.ts into TUI.requestRenderThrottled() — everything else
// about how a stream of capsule events becomes a transcript must stay pixel-for-pixel
// identical. See tests/support/streamHarness.ts for the fake CapsuleHandle/TUI wiring.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { runScenario, serializeTranscript, resetFakeCapsuleScripts, getStreamedPayloads } from "./support/streamHarness.js";
import { buildPrimaryScenarioEvents } from "./support/primaryScenario.js";
import type { DisplayItem } from "../src/state.js";
import { stripAnsi as stripAnsiLine } from "../src/tui/utils.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("stream transcript stays byte-for-byte identical", () => {
  test("primary scenario matches the pre-port baseline fixture", async () => {
    const result = await runScenario(buildPrimaryScenarioEvents());
    const actual = serializeTranscript(result);
    const baseline = readFileSync(
      path.join(__dirname, "fixtures", "stream-transcript-baseline.txt"),
      "utf8",
    );
    assert.equal(actual, baseline);
  });
});

describe("stream handling behavioral invariants", () => {
  test("coalesces 3 consecutive thinking chunks into one thinking item", async () => {
    const { messages } = await runScenario([
      { type: "TaskThinkingOutputEvent", taskId: "t1", text: "a", final: false },
      { type: "TaskThinkingOutputEvent", taskId: "t1", text: "b", final: false },
      { type: "TaskThinkingOutputEvent", taskId: "t1", text: "c", final: true },
      { type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "completed" }, final: true },
    ]);
    const items = messages[messages.length - 1].role === "agent"
      ? (messages[messages.length - 1] as Extract<typeof messages[number], { role: "agent" }>).items
      : [];
    const thinkingItems = items.filter((i): i is Extract<DisplayItem, { kind: "thinking" }> => i.kind === "thinking");
    assert.equal(thinkingItems.length, 1);
    assert.equal(thinkingItems[0].content, "abc");
  });

  test("coalesces 3 consecutive text chunks into one text item", async () => {
    const { messages } = await runScenario([
      { type: "TaskTextOutputEvent", taskId: "t1", text: "x", final: false },
      { type: "TaskTextOutputEvent", taskId: "t1", text: "y", final: false },
      { type: "TaskTextOutputEvent", taskId: "t1", text: "z", final: true },
      { type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "completed" }, final: true },
    ]);
    const items = messages[messages.length - 1].role === "agent"
      ? (messages[messages.length - 1] as Extract<typeof messages[number], { role: "agent" }>).items
      : [];
    const textItems = items.filter((i): i is Extract<DisplayItem, { kind: "text" }> => i.kind === "text");
    assert.equal(textItems.length, 1);
    assert.equal(textItems[0].content, "xyz");
  });

  test("finalizes an open thinking item the moment text starts flowing", async () => {
    const { liveTaskSnapshots } = await runScenario([
      { type: "TaskThinkingOutputEvent", taskId: "t1", text: "pondering", final: false },
      { type: "TaskTextOutputEvent", taskId: "t1", text: "here's the answer", final: false },
    ], "hello", 200);

    // Find the snapshot taken right when the text event was processed: the first
    // snapshot whose items contain a "text" item.
    const snapshotAtTextStart = liveTaskSnapshots.find((items) => items.some((i) => i.kind === "text"));
    assert.ok(snapshotAtTextStart, "expected a snapshot once text starts flowing");
    const thinkingItem = snapshotAtTextStart!.find((i): i is Extract<DisplayItem, { kind: "thinking" }> => i.kind === "thinking");
    assert.ok(thinkingItem, "thinking item should still be present");
    assert.equal(thinkingItem!.complete, true, "thinking item must be finalized as soon as text starts, not left open");
  });

  test("dedupes a re-emitted thinking chunk that exactly repeats the previous one", async () => {
    const { messages } = await runScenario([
      { type: "TaskThinkingOutputEvent", taskId: "t1", text: "same thought", final: true },
      // Re-emitted with identical content — guards against the capsule replaying
      // a thinking chunk it already sent.
      { type: "TaskThinkingOutputEvent", taskId: "t1", text: "same thought", final: true },
      { type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "completed" }, final: true },
    ]);
    const items = messages[messages.length - 1].role === "agent"
      ? (messages[messages.length - 1] as Extract<typeof messages[number], { role: "agent" }>).items
      : [];
    const thinkingItems = items.filter((i): i is Extract<DisplayItem, { kind: "thinking" }> => i.kind === "thinking");
    assert.equal(thinkingItems.length, 1, "the re-emitted duplicate thinking item must be deduped away");
  });

  test("splices a diff-summary artifact in before the closing narrative text", async () => {
    const diff = readFileSync(path.join(__dirname, "fixtures", "modified.diff"), "utf8");
    const diffSummaryContent = JSON.stringify({
      session_id: "s1",
      files: [{ path: "src/example.ts", language: "typescript", diff }],
    });
    const { messages } = await runScenario([
      { type: "TaskTextOutputEvent", taskId: "t1", text: "Here's what I changed.", final: true },
      { type: "TaskArtifactUpdateEvent", taskId: "t1", artifact: { tool_name: "hook-diff-summary", content: diffSummaryContent } },
      { type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "completed" }, final: true },
    ]);
    const items = messages[messages.length - 1].role === "agent"
      ? (messages[messages.length - 1] as Extract<typeof messages[number], { role: "agent" }>).items
      : [];
    const lastTextIdx = items.findIndex((i) => i.kind === "text");
    const diffIdx = items.findIndex((i) => i.kind === "tool" && i.source === "hook-diff-summary");
    assert.ok(diffIdx >= 0, "expected a diff-summary tool item");
    assert.ok(lastTextIdx >= 0, "expected the closing narrative text item");
    assert.ok(diffIdx < lastTextIdx, "the diff item must come before the closing narrative text item");
  });

  test("a task with no terminal status event stays live, since the watch has not ended it", async () => {
    // Events arrive on one long-lived stream/watch connection, so a task is over
    // when it says so — a lull in its events is just the capsule thinking.
    const result = await runScenario([
      { type: "TaskTextOutputEvent", taskId: "t1", text: "partial output", final: true },
    ]);
    assert.ok(
      // Found by its shape, and stripped: the glimmer splits the phrase with
      // escapes, so it is not one substring of the styled line.
      result.finalLiveFrame.map(stripAnsiLine).some((line) => /^  [∞ʚϑθ] .+ \(\d+s(?: · [^)]+)?\)$/.test(line)),
      "the task is still running, so its line belongs on screen",
    );
    assert.equal(result.app.taskState.status, "working");
    result.app.sessionScreen.clearLiveTask();
  });
});

describe("outgoing payload is the turn's own text plus the reminder, never a conversation transcript", () => {
  test("sendTask receives exactly each turn's own text and the reminder, across sequential sends", async () => {
    resetFakeCapsuleScripts();

    const { app } = await runScenario(
      [{ type: "TaskStatusUpdateEvent", status: { state: "completed" }, final: true }],
      "what is 2+2?",
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (app as any).handleSend("and what about 3+3?");
    await new Promise((resolve) => setTimeout(resolve, 300));

    const payloads = getStreamedPayloads();
    assert.deepEqual(payloads, ["what is 2+2?", "and what about 3+3?"]);
    for (const payload of payloads) {
      assert.ok(!payload.includes("[Conversation history]"), "payload must never carry the old history header");
      assert.ok(!payload.includes("[Current task]"), "payload must never carry the old current-task header");
    }
  });
});

describe("footer fits the terminal", () => {
  test("never exceeds the width, and sheds the least useful part first", async () => {
    const { app } = await runScenario([
      { type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "completed" }, final: true },
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const screen = (app as any).sessionScreen;
    const { visibleWidth, stripAnsi } = await import("../src/tui/utils.js");
    const footerAt = (w: number) => stripAnsi(screen.render(w).at(-1) as string);

    for (const width of [200, 120, 100, 80, 60, 40, 20]) {
      assert.equal(visibleWidth(footerAt(width)), width, `footer must fill exactly ${width} columns`);
      assert.ok(footerAt(width).includes("[ctrl-c] stop"), `stop hint kept at ${width}`);
    }

    // Wide enough for everything: nothing has been shed.
    const wide = footerAt(200);
    assert.ok(wide.includes("[wheel/PgUp/PgDn] scroll") && wide.includes("[q] detach"));
    assert.ok(wide.includes("coding-agent@v1.0.0") && wide.includes("pid:4821") && wide.includes("session:"));
    assert.ok(wide.includes("murmur"), "the label is there when there is room for it");
  });

  test("the capsule's identity outlives the decoration and the scroll hint", async () => {
    const { app } = await runScenario([
      { type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "completed" }, final: true },
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const screen = (app as any).sessionScreen;
    const { stripAnsi } = await import("../src/tui/utils.js");
    const footerAt = (w: number) => stripAnsi(screen.render(w).at(-1) as string);

    // A terminal too narrow for everything: what goes is the word "murmur" and
    // the scroll hint, not the details that say which capsule this is.
    const narrow = footerAt(64);
    assert.ok(narrow.includes("coding-agent@v1.0.0"), "the capsule is still named");
    assert.ok(narrow.includes("pid:4821"), "and still identified");
    assert.ok(!narrow.includes("murmur  "), "the decorative label went first");
    assert.ok(!narrow.includes("scroll"), "so did the hint for keys that are still bound anyway");
  });
});

