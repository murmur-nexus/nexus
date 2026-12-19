// S8: a computer-use safety check is rendered as its own panel and answered with y or n,
// which go back to the capsule as the reply to the waiting task.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRespondCalls, launchApp, resetFakeCapsuleScripts, scriptCapsuleUrl, scriptEvents } from "./support/streamHarness.js";
import type { FakeEvent } from "./support/streamHarness.js";
import { attachmentEntry, startFakeDoor } from "./support/fakeDoor.js";
import type { FakeDoor, FakeDoorAttachment } from "./support/fakeDoor.js";
import { pngBytes } from "./support/images.js";
import { keyEvent } from "./support/keyTerminal.js";
import type { ImageSupport } from "../src/tui/imageSupport.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-appsc-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const NONE: ImageSupport = { protocol: "none", tmux: false, why: "this terminal did not answer the capability query" };
const ITERM: ImageSupport = { protocol: "iterm", tmux: false, why: "this terminal answered as iTerm2 3.5.4" };

function safetyPrompt(message = "The page is not the one the task named."): string {
  return [
    "safety check on tool call 'computer' (call_1):",
    `irrelevant_domain: ${message}`,
    "reply yes to acknowledge and run the action; any other reply declines it",
  ].join("\n");
}

let doors: FakeDoor[] = [];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let apps: any[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) {
    if (app.aliveTimer) clearInterval(app.aliveTimer);
    app.aliveTimer = null;
    app.sessionScreen?.stopTimers();
    app.sessionScreen?.clearLiveTask();
    await app.attachments.idle();
  }
  for (const door of doors.splice(0)) await door.close();
});

async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waiting(prompt: string, support: ImageSupport = NONE) {
  resetFakeCapsuleScripts();
  const attachment: FakeDoorAttachment = { taskId: "tsk_sc", bytes: pngBytes(1280, 800, 200), mediaType: "image/png" };
  const door = await startFakeDoor({ sessionId: "ses_sc", attachments: [attachment] });
  doors.push(door);
  scriptCapsuleUrl(door.url);
  const events: FakeEvent[] = [
    { type: "TaskStatusUpdateEvent", taskId: "tsk_sc", status: { state: "working" } },
    {
      type: "TaskArtifactUpdateEvent",
      taskId: "tsk_sc",
      artifact: {
        tool_name: "computer", content: "screenshot taken", fence_source: null, tool_call_id: "call_0",
        is_error: false, duration_ms: 3, exit_code: null, truncated: false,
        raw: { attachments: [attachmentEntry(attachment)] },
      },
    },
    { type: "TaskStatusUpdateEvent", taskId: "tsk_sc", status: { state: "input-required", prompt } },
  ];
  scriptEvents(events);
  const dir = fs.mkdtempSync(path.join(tmp, "case-"));
  const opened: string[] = [];
  const { app, tui, term } = await launchApp({
    workdir: dir,
    attachmentsDir: path.join(dir, "attachments"),
    images: { detect: async () => support, openSystemViewer: (file) => { opened.push(file); return { opened: true }; } },
  });
  apps.push(app);
  app.handleSend("open the page");
  await until(() => app.taskState.status === "input-required", "the task to wait");
  await app.attachments.idle();
  const frame = (width = 120) => app.sessionScreen.render(width).map(plain);
  await until(() => frame().some((l: string) => l.includes("image · 1280x800")), "the screenshot line to name the fetched file");
  return { app, tui, term, frame, opened, door };
}

test("the panel shows the heading, the action, the check, the screenshot and the keys", async () => {
  const w = await waiting(safetyPrompt());
  const lines = w.frame().map((l: string) => l.trim());
  assert.ok(lines.includes("safety check — the capsule waits for you before it runs this action"), lines.join("\n"));
  assert.ok(lines.includes("action: computer (call_1)"));
  assert.ok(lines.includes("irrelevant_domain: The page is not the one the task named."));
  assert.ok(lines.some((l: string) => /^image · 1280x800 · \d+ B · .*\.png$/.test(l)), lines.join("\n"));
  assert.ok(lines.includes("[y] allow  [n] refuse  [v] view screenshot"));
  assert.ok(!lines.some((l: string) => l.includes("agent is waiting for your input")));
});

test("y sends yes to the waiting task", async () => {
  const w = await waiting(safetyPrompt());
  w.term.press(keyEvent("y"));
  assert.deepEqual(getRespondCalls().map(({ taskId, message }) => ({ taskId, message })), [{ taskId: "tsk_sc", message: "yes" }]);
  assert.ok(!w.frame().some((l: string) => l.includes("safety check —")), "the panel is gone");
});

test("n sends no; other letters, Enter and Esc send nothing", async () => {
  const w = await waiting(safetyPrompt());
  for (const k of ["a", "x", "q", "enter", "escape", "Y"]) w.term.press(keyEvent(k));
  assert.deepEqual(getRespondCalls(), []);
  assert.ok(w.frame().some((l: string) => l.includes("safety check —")), "no dismiss");
  w.term.press(keyEvent("n"));
  assert.deepEqual(getRespondCalls().map(({ taskId, message }) => ({ taskId, message })), [{ taskId: "tsk_sc", message: "no" }]);
});

test("a control sequence in the message is never drawn", async () => {
  const w = await waiting(safetyPrompt("\x1b[2JThe page is wrong."));
  const raw = w.app.sessionScreen.render(120).join("\n");
  assert.ok(!raw.includes("\x1b[2J"));
  assert.ok(w.frame().some((l: string) => l.includes("irrelevant_domain: [2JThe page is wrong.")));
});

test("v opens the screenshot in the viewer, and y there sends yes", async () => {
  const w = await waiting(safetyPrompt(), ITERM);
  w.term.press(keyEvent("v"));
  await until(() => w.app.sessionScreen.modalOpen && w.frame()[0].includes("1/1"), "the viewer");
  const viewer = w.frame();
  assert.ok(viewer.some((l: string) => l.includes("safety check  [y] allow  [n] refuse")), viewer.join("\n"));
  await until(() => w.term.writes.some((s: string) => s.includes("\x1b]1337;File=inline=1;")), "the iTerm2 image");
  w.term.press(keyEvent("y"));
  assert.deepEqual(getRespondCalls().map(({ message }) => message), ["yes"]);
  assert.equal(w.app.sessionScreen.modalOpen, false, "the viewer and the panel are gone");
  assert.equal(w.tui.imageShown, false);
});

test("v on a terminal that draws nothing opens the system viewer; the panel stays", async () => {
  const w = await waiting(safetyPrompt());
  w.term.press(keyEvent("v"));
  await until(() => w.opened.length === 1, "the system viewer");
  assert.match(w.opened[0], /\.png$/);
  assert.ok(w.frame().some((l: string) => l.includes("safety check —")));
  assert.ok(!w.term.writes.some((s: string) => s.includes("\x1b_G") || s.includes("]1337;File=")));
});

test("an ordinary question still opens the text overlay", async () => {
  const w = await waiting("Which branch should I push to?");
  const lines = w.frame();
  assert.ok(lines.some((l: string) => l.includes("agent is waiting for your input:")));
  assert.ok(!lines.some((l: string) => l.includes("safety check")));
  w.term.press(keyEvent("y"));
  assert.deepEqual(getRespondCalls(), [], "y is typed, not sent");
});
