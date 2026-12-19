// A quota report from the harness updates the line above the input from any
// task, never enters a task's items, the transcript or a settled message, and an
// HTTP session never shows the line.
import { test, describe, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { launchApp, resetFakeCapsuleScripts, runScenario, scriptWatchEvent, type FakeEvent } from "./support/streamHarness.js";
import { stripAnsi } from "../src/tui/index.js";
import type { DisplayItem } from "../src/state.js";

const QUOTA_ROW = /resets|exhausted|\d+%/;

// The window lengths the claude-code driver sends, per murmur's streaming-protocol reference.
const FIVE_HOUR_MINUTES = 300;
const SEVEN_DAY_MINUTES = 10080;
const five = (used: number) => ({ name: "five-hour", used, windowMinutes: FIVE_HOUR_MINUTES });
const seven = (used: number) => ({ name: "seven-day", used, windowMinutes: SEVEN_DAY_MINUTES });

const quota = (windows: object[], taskId = "t1"): FakeEvent => ({ type: "TaskQuotaEvent", taskId, windows });
const status = (state: string, final = true): FakeEvent =>
  ({ type: "TaskStatusUpdateEvent", taskId: "t1", status: { state }, final });

const itemText = (item: DisplayItem) => JSON.stringify(item);

function flush(ticks = 5): Promise<void> {
  return (async () => {
    for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve));
  })();
}

const scratch: string[] = [];
after(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// Keybindings are process-wide, and a launched App's alive timer keeps the file running.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const apps: any[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) {
    if (app.aliveTimer) clearInterval(app.aliveTimer);
    for (const unregister of app.unregisterBindings.splice(0)) unregister();
  }
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

const HTTP = `name: local/chat-test
version: 0.1.0
lifecycle:
  conversation: threaded
inference:
  model: m
  transport: http
`;

describe("quota reports in a session", () => {
  test("S2/S6: a later report replaces only its window, and none reaches a task", async () => {
    resetFakeCapsuleScripts();
    const result = await runScenario([
      { type: "TaskTextOutputEvent", taskId: "t1", text: "hi", final: true },
      quota([five(0.28), seven(0.02)]),
      quota([five(0.31)]),
      status("completed"),
    ]);
    apps.push(result.app);
    const frame = result.finalLiveFrame.map(stripAnsi);
    assert.ok(frame.some((r) => r.includes("5h 31%") && r.includes("7d 2%")), frame.join("\n"));

    const last = result.messages[result.messages.length - 1];
    assert.equal(last.role, "agent");
    const items = [...result.liveTaskSnapshots.flat(), ...(last as { items: DisplayItem[] }).items];
    assert.ok(items.length > 0);
    assert.ok(items.every((i) => !itemText(i).includes("resets") && !itemText(i).includes("5h")));
    assert.ok(result.commits.flat().every((r) => !stripAnsi(r).includes("resets") && !/5h \d+%/.test(stripAnsi(r))));
    assert.equal(result.app.transport, "process");
  });

  test("S3/S6: nothing before a report; a report from another client's task shows", async () => {
    resetFakeCapsuleScripts();
    const { app, term } = await launchApp();
    apps.push(app);
    const before = app.sessionScreen.render(term.width).map(stripAnsi) as string[];
    assert.equal(before.filter((r) => QUOTA_ROW.test(r)).length, 0);

    scriptWatchEvent(quota([five(0.28)], "other-client-task"));
    await flush();
    const frame = app.sessionScreen.render(term.width).map(stripAnsi) as string[];
    assert.ok(frame.some((r) => r.includes("5h 28%")), frame.join("\n"));
    assert.equal(app.taskQueues.has("other-client-task"), false);
  });

  test("S5: an HTTP session runs a whole turn and shows no line", async () => {
    resetFakeCapsuleScripts();
    const manifestDir = tempDir("nexus-quota-manifest-");
    const manifestPath = path.join(manifestDir, "murmur.yaml");
    fs.writeFileSync(manifestPath, HTTP);
    const workdir = tempDir("nexus-quota-workdir-");
    const result = await runScenario([
      { type: "TaskThinkingOutputEvent", taskId: "t1", text: "Thinking.", final: true },
      { type: "TaskTextOutputEvent", taskId: "t1", text: "Listing.", final: true },
      { type: "TaskToolCallStartedEvent", taskId: "t1", toolCallId: "c1", toolName: "tool-bash" },
      { type: "TaskArtifactUpdateEvent", taskId: "t1", artifact: { tool_name: "tool-bash", content: "ran: ls", tool_call_id: "c1" } },
      status("completed"),
    ], "hello", 300, { manifestPath, workdir });
    apps.push(result.app);
    assert.equal(result.app.transport, "http");
    assert.equal(result.finalLiveFrame.map(stripAnsi).filter((r) => QUOTA_ROW.test(r)).length, 0);
    assert.deepEqual(result.app.sessionScreen.quota, []);
    const last = result.messages[result.messages.length - 1];
    assert.equal(last.role, "agent");
  });
});
