// A conversation-only window (a stopped transit card's chat): the capsule launches
// from murmur.nexus-chat.yaml with lifecycle queue/sleep, in this window's process
// group, and every way out stops it. Without the option nothing changes.
import { test, after, afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parse } from "yaml";

import type { AppLeave } from "../src/App.js";
import { SessionScreen } from "../src/screens/SessionScreen.js";
import { dispatchKeybinding } from "../src/tui/keybindings.js";
import { parseKey } from "../src/tui/keys.js";
import {
  launchApp,
  resetFakeCapsuleScripts,
  getExitCalls,
  getLastLaunchManifestPath,
  getLastLaunchOptions,
  getLaunchCallCount,
} from "./support/streamHarness.js";

const CTRL_C = parseKey("\x03");
const Q = parseKey("q");
const MISSING_FOLLOW_UPS = "Manifest is missing mid-turn follow-ups";
const ENDS_AFTER_ONE = "Conversation ends after one reply";

const scratch: string[] = [];
after(() => {
  for (const dir of scratch.splice(0)) {
    fs.chmodSync(dir, 0o755);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Keybindings are process-wide: a window that exits through a mocked process.exit
// keeps its own, and would answer the next test's keys.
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

/** A manifest in a fresh temp dir, never the repo's own murmur.yaml. */
function manifest(text: string): { dir: string; manifestPath: string } {
  const dir = tempDir("nexus-chat-manifest-");
  const manifestPath = path.join(dir, "murmur.yaml");
  fs.writeFileSync(manifestPath, text);
  return { dir, manifestPath };
}

const PLAIN = `name: local/chat-test
version: 0.1.0
# no task_acceptance or after_task: mur's single/exit defaults
lifecycle:
  conversation: threaded
inference:
  model: m
  instruction_files: [AGENTS.md, CLAUDE.md]
`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function said(app: any): void {
  app.messages.push({ id: "u-1", role: "user", text: "hello" });
}

function guard(t: TestContext) {
  const exit = t.mock.method(process, "exit", (() => {}) as never);
  t.mock.method(process.stderr, "write", (() => true) as never);
  return { exit };
}

async function launchCapturing(opts: Record<string, unknown>) {
  resetFakeCapsuleScripts();
  const warnings: Array<{ title: string; detail: string }> = [];
  const original = SessionScreen.prototype.showWarning;
  SessionScreen.prototype.showWarning = function (title: string, detail: string) {
    warnings.push({ title, detail });
    return original.call(this, title, detail);
  };
  try {
    const launched = await launchApp({ workdir: tempDir("nexus-chat-work-"), ...opts });
    apps.push(launched.app);
    return { ...launched, warnings };
  } finally {
    SessionScreen.prototype.showWarning = original;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function footer(app: any): string {
  return app.sessionScreen.render(200).at(-1);
}

/**
 * Two `q`s at the empty prompt: the first only arms (nothing leaves), the second
 * leaves. Returns every notice shown meanwhile, without its colour codes.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function pressQTwice(tui: any): Promise<string[]> {
  const notices: string[] = [];
  const show = tui.showNotice.bind(tui);
  tui.showNotice = (text: string, ms?: number) => {
    notices.push(text);
    show(text, ms);
  };
  assert.deepEqual(dispatchKeybinding(Q), { consume: true }, "the first q is not typed into the prompt");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(getExitCalls(), [], "the first q does not leave");
  assert.deepEqual(dispatchKeybinding(Q), { consume: true }, "the second q is not typed into the prompt");
  await new Promise((resolve) => setTimeout(resolve, 20));
  return notices.map((n) => n.replace(/\x1b\[[0-9;]*m/g, "").trim());
}

const STOPS = "⚠ Press q again to leave — this stops the capsule";
const NOTHING_SAID = "⚠ Press q again to leave — nothing was said, so nothing is left running";
const DETACHES = "⚠ Press q again to detach — the capsule keeps running";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stopTimers(app: any): void {
  if (app.aliveTimer) clearInterval(app.aliveTimer);
}

test("S4: launches murmur.nexus-chat.yaml with lifecycle queue/sleep, not detached, without the follow-ups warning", async (t) => {
  guard(t);
  const { dir, manifestPath } = manifest(PLAIN);
  const { app, warnings } = await launchCapturing({ manifestPath, conversationOnly: true });
  stopTimers(app);
  const launched = getLastLaunchManifestPath();
  assert.equal(launched, path.join(dir, "murmur.nexus-chat.yaml"));
  const parsed = parse(fs.readFileSync(launched!, "utf8"));
  assert.deepEqual(parsed.lifecycle, { conversation: "threaded", task_acceptance: "queue", after_task: "sleep" });
  assert.equal(getLastLaunchOptions()?.detached, false);
  assert.ok(!warnings.some((w) => w.title === MISSING_FOLLOW_UPS), JSON.stringify(warnings));
  assert.ok(!warnings.some((w) => w.title === ENDS_AFTER_ONE));
  assert.equal(fs.existsSync(path.join(dir, "murmur.nexus-launch.yaml")), false);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), PLAIN, "the manifest itself is never modified");
});

test("S4: a manifest the profile overlay narrows carries both the narrowing and the lifecycle; no launch overlay is written", async (t) => {
  guard(t);
  const { dir, manifestPath } = manifest(`name: local/chat-test
version: 0.1.0
capabilities:
  filesystem:
    allow:
      - /definitely/outside/the/workdir
`);
  const { app, warnings } = await launchCapturing({ manifestPath, conversationOnly: true });
  stopTimers(app);
  const launched = getLastLaunchManifestPath();
  assert.equal(launched, path.join(dir, "murmur.nexus-chat.yaml"));
  const parsed = parse(fs.readFileSync(launched!, "utf8"));
  assert.ok(!parsed.capabilities.filesystem.allow.includes("/definitely/outside/the/workdir"));
  assert.ok(parsed.capabilities.filesystem.allow.length > 0);
  assert.deepEqual(parsed.lifecycle, { task_acceptance: "queue", after_task: "sleep" });
  assert.ok(warnings.some((w) => w.title === "Filesystem scope narrowed"));
  assert.equal(fs.existsSync(path.join(dir, "murmur.nexus-launch.yaml")), false);
});

test("S5: after a message, two q's stop the capsule and hand back once, from the leave footer", async (t) => {
  const { exit } = guard(t);
  const { manifestPath } = manifest(PLAIN);
  const leaves: AppLeave[] = [];
  const { app, tui } = await launchCapturing({ manifestPath, conversationOnly: true, onLeave: (l: AppLeave) => leaves.push(l) });
  said(app);
  const f = footer(app);
  assert.match(f, /\[q\] leave/);
  assert.doesNotMatch(f, /\[q\] detach/);
  assert.deepEqual(await pressQTwice(tui), [STOPS]);
  assert.deepEqual(getExitCalls(), ["kill"]);
  assert.deepEqual(leaves, [{ kind: "quit", lines: [] }]);
  assert.equal(exit.mock.callCount(), 0);
});

test("S5: with nothing said, two q's undo the launch", async (t) => {
  guard(t);
  const { manifestPath } = manifest(PLAIN);
  const leaves: AppLeave[] = [];
  const { tui } = await launchCapturing({ manifestPath, conversationOnly: true, onLeave: (l: AppLeave) => leaves.push(l) });
  assert.deepEqual(await pressQTwice(tui), [NOTHING_SAID]);
  assert.deepEqual(getExitCalls(), ["kill"]);
  assert.equal(leaves.length, 1);
});

test("S5: Ctrl+C twice stops the capsule", async (t) => {
  guard(t);
  const { manifestPath } = manifest(PLAIN);
  const leaves: AppLeave[] = [];
  const { app } = await launchCapturing({ manifestPath, conversationOnly: true, onLeave: (l: AppLeave) => leaves.push(l) });
  said(app);
  dispatchKeybinding(CTRL_C);
  dispatchKeybinding(CTRL_C);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(getExitCalls(), ["kill"]);
  assert.equal(leaves.length, 1);
});

test("S5: without onLeave, two q's kill and exit 0", async (t) => {
  const { exit } = guard(t);
  const { manifestPath } = manifest(PLAIN);
  const { app, tui } = await launchCapturing({ manifestPath, conversationOnly: true });
  said(app);
  assert.deepEqual(await pressQTwice(tui), [STOPS]);
  stopTimers(app);
  assert.deepEqual(getExitCalls(), ["kill"]);
  assert.deepEqual(exit.mock.calls.map((c) => c.arguments[0]), [0]);
});

test("S5: with attach, two q's stop by method and never detaches", async (t) => {
  guard(t);
  const { manifestPath } = manifest(PLAIN);
  const leaves: AppLeave[] = [];
  const { tui } = await launchCapturing({
    manifestPath,
    conversationOnly: true,
    // A closed port and a pid above Linux's highest: nothing is there to stop.
    attach: { url: "http://127.0.0.1:1", sessionId: "ses_chat", pid: 2147483647, processStart: "1" },
    onLeave: (l: AppLeave) => leaves.push(l),
  });
  assert.equal(getLaunchCallCount(), 0, "a reattach launches nothing");
  assert.deepEqual(await pressQTwice(tui), [STOPS]);
  for (let i = 0; i < 100 && leaves.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(getExitCalls(), [], "neither the handle's kill nor its detach");
  assert.equal(leaves.length, 1);
  assert.equal(leaves[0].kind, "quit");
  assert.match((leaves[0] as { lines: string[] }).lines.join("\n"), /ses_chat/, "the stop-by-method report");
});

test("S6: without conversationOnly the launch and footer are as before, and two q's detach", async (t) => {
  guard(t);
  const { dir, manifestPath } = manifest(PLAIN);
  const leaves: AppLeave[] = [];
  const { app, tui, warnings } = await launchCapturing({ manifestPath, onLeave: (l: AppLeave) => leaves.push(l) });
  assert.equal(getLastLaunchManifestPath(), manifestPath);
  assert.equal(getLastLaunchOptions()?.detached, true);
  assert.equal(fs.existsSync(path.join(dir, "murmur.nexus-chat.yaml")), false);
  assert.ok(warnings.some((w) => w.title === MISSING_FOLLOW_UPS));
  said(app);
  assert.match(footer(app), /\[q\] detach/);
  assert.deepEqual(await pressQTwice(tui), [DETACHES]);
  assert.deepEqual(getExitCalls(), ["detach"]);
});

test("S7a: a lifecycle that is not a mapping warns that the conversation ends after one reply, and still launches", async (t) => {
  guard(t);
  const { manifestPath } = manifest("name: local/chat-test\nversion: 0.1.0\nlifecycle: 3\n");
  const { app, warnings } = await launchCapturing({ manifestPath, conversationOnly: true });
  stopTimers(app);
  const warning = warnings.find((w) => w.title === ENDS_AFTER_ONE);
  assert.ok(warning, JSON.stringify(warnings));
  assert.match(warning.detail, /lifecycle is not a mapping/);
  assert.match(warning.detail, /may exit after its first reply/);
  assert.equal(getLaunchCallCount(), 1);
  assert.equal(getLastLaunchManifestPath(), manifestPath);
});

test("S7b: a chat manifest that cannot be written warns with the write error and launches the original", { skip: process.getuid?.() === 0 }, async (t) => {
  guard(t);
  const { dir, manifestPath } = manifest(PLAIN);
  fs.chmodSync(dir, 0o555);
  try {
    const { app, warnings } = await launchCapturing({ manifestPath, conversationOnly: true });
    stopTimers(app);
    const warning = warnings.find((w) => w.title === ENDS_AFTER_ONE);
    assert.ok(warning, JSON.stringify(warnings));
    assert.match(warning.detail, /EACCES/);
    assert.match(warning.detail, /murmur\.nexus-chat\.yaml/);
    assert.equal(getLaunchCallCount(), 1);
    assert.equal(getLastLaunchManifestPath(), manifestPath);
    assert.ok(warnings.some((w) => w.title === MISSING_FOLLOW_UPS), "the manifest's own lifecycle is what runs");
  } finally {
    fs.chmodSync(dir, 0o755);
  }
});
