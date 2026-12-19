// `q` at an empty prompt leaves, as the footer's `[q] detach` says, but like Ctrl+C
// it takes two presses: the first shows a "Press q again" notice and leaves nothing,
// the second leaves, and the letter is never typed. Anywhere else — text in the
// prompt, an overlay open, the input disabled — it is not a quit key.
import { test, after, afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { dispatchKeybinding } from "../src/tui/keybindings.js";
import { parseKey } from "../src/tui/keys.js";
import { launchApp, resetFakeCapsuleScripts, getExitCalls, scriptEvents, getCancelTaskCalls } from "./support/streamHarness.js";

const Q = parseKey("q");
const CTRL_C = parseKey("\x03");

const scratch: string[] = [];
after(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// Keybindings are process-wide: a window that exits through a mocked process.exit
// keeps its own, and would answer the next test's keys.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const apps: any[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) {
    if (app.aliveTimer) clearInterval(app.aliveTimer);
    app.aliveTimer = null;
    for (const unregister of app.unregisterBindings.splice(0)) unregister();
  }
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

const PLAIN = `name: local/quit-key-test
version: 0.1.0
lifecycle:
  conversation: threaded
  task_acceptance: queue
  after_task: sleep
inference:
  model: m
`;

function guard(t: TestContext) {
  const exit = t.mock.method(process, "exit", (() => {}) as never);
  t.mock.method(process.stderr, "write", (() => true) as never);
  return { exit };
}

async function launch(opts: Record<string, unknown> = {}, events?: Array<Record<string, unknown> & { type: string }>) {
  resetFakeCapsuleScripts();
  if (events) scriptEvents(events);
  const dir = tempDir("nexus-quit-key-");
  const manifestPath = path.join(dir, "murmur.yaml");
  fs.writeFileSync(manifestPath, PLAIN);
  const launched = await launchApp({ workdir: tempDir("nexus-quit-key-work-"), manifestPath, ...opts });
  apps.push(launched.app);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const notices: string[] = [];
  const show = launched.tui.showNotice.bind(launched.tui);
  launched.tui.showNotice = (text: string, ms?: number) => {
    notices.push(text);
    show(text, ms);
  };
  return { ...launched, notices };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function said(app: any): void {
  app.messages.push({ id: "u-1", role: "user", text: "hello" });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const plainNotices = (notices: string[]) =>
  notices.filter((n) => n.includes("Press q again")).map((n) => n.replace(/\x1b\[[0-9;]*m/g, "").trim());

/** The first of two q presses: consumed, and nothing leaves. */
async function armQ(): Promise<void> {
  assert.deepEqual(dispatchKeybinding(Q), { consume: true });
  await settle();
  assert.deepEqual(getExitCalls(), [], "the first q does not leave");
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function footer(app: any): string {
  return app.sessionScreen.render(200).at(-1);
}

test("at an empty prompt the first q arms and says so; the second detaches, with nothing typed, and exit 0", async (t) => {
  const { exit } = guard(t);
  const { app, notices } = await launch();
  said(app);
  assert.match(footer(app), /\[q\] detach/);
  await armQ();
  assert.equal(exit.mock.callCount(), 0);
  assert.equal(app.armedQuit, "q");
  assert.deepEqual(plainNotices(notices), ["⚠ Press q again to detach — the capsule keeps running"]);
  const result = dispatchKeybinding(Q);
  await settle();
  assert.deepEqual(result, { consume: true });
  assert.deepEqual(getExitCalls(), ["detach"]);
  assert.equal(app.inputValue, "");
  assert.deepEqual(exit.mock.calls.map((c) => c.arguments[0]), [0]);
  assert.match(footer(app), /\[q\] detach/);
});

test("in a Transit chat, two q's after a message stop the capsule and hand back once", async (t) => {
  guard(t);
  const leaves: unknown[] = [];
  const { app, notices } = await launch({ conversationOnly: true, onLeave: (l: unknown) => leaves.push(l) });
  said(app);
  assert.match(footer(app), /\[q\] leave/);
  await armQ();
  assert.deepEqual(leaves, []);
  assert.deepEqual(plainNotices(notices), ["⚠ Press q again to leave — this stops the capsule"]);
  dispatchKeybinding(Q);
  await settle();
  assert.deepEqual(getExitCalls(), ["kill"]);
  assert.deepEqual(leaves, [{ kind: "quit", lines: [] }]);
});

test("two q's with nothing said undo the launch", async (t) => {
  guard(t);
  const leaves: unknown[] = [];
  const { notices } = await launch({ onLeave: (l: unknown) => leaves.push(l) });
  await armQ();
  assert.deepEqual(leaves, []);
  assert.deepEqual(plainNotices(notices), ["⚠ Press q again to leave — nothing was said, so nothing is left running"]);
  dispatchKeybinding(Q);
  await settle();
  assert.deepEqual(getExitCalls(), ["kill"]);
  assert.equal(leaves.length, 1);
});

test("at an idle prompt, an armed q lapses after 3 s and the next q arms again", async (t) => {
  const { exit } = guard(t);
  const { app, notices } = await launch();
  said(app);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  dispatchKeybinding(Q);
  t.mock.timers.tick(2_999);
  assert.equal(app.armedQuit, "q");
  t.mock.timers.tick(1);
  assert.equal(app.armedQuit, null);
  dispatchKeybinding(Q);
  t.mock.timers.reset();
  await settle();
  assert.deepEqual(getExitCalls(), []);
  assert.equal(exit.mock.callCount(), 0);
  assert.equal(plainNotices(notices).length, 2);
});

test("an armed Ctrl+C does not count as the first q", async (t) => {
  guard(t);
  const { app, notices } = await launch();
  said(app);
  dispatchKeybinding(CTRL_C);
  assert.equal(app.armedQuit, "ctrl-c");
  await armQ();
  assert.equal(app.armedQuit, "q");
  assert.equal(plainNotices(notices).length, 1);
});

test("in a reattached Transit chat, two q's stop by method, never kill or detach", async (t) => {
  guard(t);
  const leaves: Array<{ kind: string; lines?: string[] }> = [];
  await launch({
    conversationOnly: true,
    // A closed port and a pid above Linux's highest: nothing is there to stop.
    attach: { url: "http://127.0.0.1:1", sessionId: "ses_quitkey", pid: 2147483647, processStart: "1" },
    onLeave: (l: { kind: string; lines?: string[] }) => leaves.push(l),
  });
  await armQ();
  assert.equal(leaves.length, 0);
  dispatchKeybinding(Q);
  for (let i = 0; i < 100 && leaves.length === 0; i++) await settle();
  assert.deepEqual(getExitCalls(), []);
  assert.equal(leaves.length, 1);
  assert.equal(leaves[0]!.kind, "quit");
  assert.match((leaves[0]!.lines ?? []).join("\n"), /ses_quitkey/);
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function assertQIgnored(t: TestContext, arrange: (app: any) => void): Promise<void> {
  const { exit } = guard(t);
  const { app } = await launch();
  said(app);
  arrange(app);
  const result = dispatchKeybinding(Q);
  await settle();
  assert.notDeepEqual(result, { consume: true }, "the q goes through");
  assert.deepEqual(getExitCalls(), []);
  assert.equal(exit.mock.callCount(), 0);
}

test("with text in the prompt, q is typed like any letter", async (t) => {
  await assertQIgnored(t, (app) => { app.inputValue = "hello"; });
});

test("with the config overlay open, q does not quit", async (t) => {
  await assertQIgnored(t, (app) => app.sessionScreen.showConfigOverlay(app.config, () => {}));
});

test("with an input-required prompt open, q does not quit", async (t) => {
  await assertQIgnored(t, (app) => app.sessionScreen.showInputRequired("Name?"));
});

test("with the input disabled, q does not quit", async (t) => {
  await assertQIgnored(t, (app) => app.sessionScreen.setInputMode("disabled"));
});

// ── While a turn is in flight ─────────────────────────────────────────────────

// A turn the fake capsule has started and not finished.
const RUNNING = [
  { type: "TaskStatusUpdateEvent", taskId: "tsk_q", status: { state: "working" }, final: false },
  { type: "TaskTextOutputEvent", taskId: "tsk_q", text: "working on it", final: false },
];
const realSetTimeout = globalThis.setTimeout;
const realSettle = () => new Promise((resolve) => realSetTimeout(resolve, 20));

function openTurnsFile(workdir: string, contextId: string): string {
  return path.join(workdir, ".murmur", "nexus-history", `${contextId}-open-turns.json`);
}

test("during a turn, the first q arms and says so; the second detaches", async (t) => {
  const { exit } = guard(t);
  const workdir = tempDir("nexus-quit-key-turn-");
  const { app, notices } = await launch({ workdir }, RUNNING);
  app.handleSend("hello");
  await settle();
  assert.equal(app.sendsInFlight, 1);
  const file = openTurnsFile(workdir, app.conversationId);
  let fileAtDetach: string | null = null;
  const detach = app.capsule.detach;
  app.capsule.detach = () => {
    fileAtDetach = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    detach();
  };

  assert.deepEqual(dispatchKeybinding(Q), { consume: true });
  await settle();
  assert.deepEqual(getExitCalls(), []);
  assert.equal(exit.mock.callCount(), 0);
  assert.ok(
    notices.some((n) => n.includes("Press q again to leave — the capsule keeps working on this turn")),
    JSON.stringify(notices),
  );
  assert.equal(app.inputValue, "");

  assert.deepEqual(dispatchKeybinding(Q), { consume: true });
  await settle();
  assert.deepEqual(getExitCalls(), ["detach"]);
  assert.deepEqual(exit.mock.calls.map((c) => c.arguments[0]), [0]);
  assert.ok(fileAtDetach !== null, "the open file is written before the capsule is detached");
  const body = JSON.parse(fileAtDetach!);
  assert.equal(body.turns[0].taskId, "tsk_q");
  assert.equal(body.turns[0].state, "running");
  assert.equal(body.turns[0].userText, "hello");
  assert.deepEqual(body.turns[0].items, [{ kind: "text", content: "working on it", complete: false }]);
  app.closeOpenTurns();
});

test("in a Transit chat during a turn, the first q says the turn stops; the second stops", async (t) => {
  guard(t);
  const leaves: unknown[] = [];
  const { app, notices } = await launch({ conversationOnly: true, onLeave: (l: unknown) => leaves.push(l) }, RUNNING);
  app.handleSend("hello");
  await settle();
  dispatchKeybinding(Q);
  await settle();
  assert.deepEqual(getExitCalls(), []);
  assert.deepEqual(leaves, []);
  assert.deepEqual(
    notices.filter((n) => n.includes("Press q again")).map((n) => n.replace(/\x1b\[[0-9;]*m/g, "").trim()),
    ["⚠ Press q again to leave — this stops the turn in progress"],
  );
  dispatchKeybinding(Q);
  await settle();
  assert.deepEqual(getExitCalls(), ["kill"]);
  assert.equal(leaves.length, 1);
});

test("an armed q lapses after 3 s", async (t) => {
  const { exit } = guard(t);
  const { app, notices } = await launch({}, RUNNING);
  app.handleSend("hello");
  await settle();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  dispatchKeybinding(Q);
  t.mock.timers.tick(2_999);
  assert.equal(app.armedQuit, "q");
  t.mock.timers.tick(1);
  assert.equal(app.armedQuit, null);
  // The next q arms again rather than leaving.
  dispatchKeybinding(Q);
  await realSettle();
  assert.deepEqual(getExitCalls(), []);
  assert.equal(exit.mock.callCount(), 0);
  assert.equal(notices.filter((n) => n.includes("Press q again")).length, 2);
  t.mock.timers.reset();
  app.closeOpenTurns();
});

test("during a turn, an armed q is not confirmed by Ctrl+C, which still cancels the turn", async (t) => {
  const { exit } = guard(t);
  const { app } = await launch({}, RUNNING);
  app.handleSend("hello");
  await settle();
  dispatchKeybinding(Q);
  assert.equal(app.armedQuit, "q");
  dispatchKeybinding(CTRL_C);
  await settle();
  assert.deepEqual(getCancelTaskCalls(), ["tsk_q"]);
  assert.deepEqual(getExitCalls(), []);
  assert.equal(exit.mock.callCount(), 0);
  app.closeOpenTurns();
});
