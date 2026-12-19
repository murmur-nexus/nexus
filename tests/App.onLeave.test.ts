// A window with `onLeave` hands back to its host instead of exiting: leaving,
// and a launch that fails, end in `onLeave` exactly once, with the TUI still
// running and the window's screens and keybindings gone. Without it, nothing changes.
import { test, afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AppLeave } from "../src/App.js";
import { dispatchKeybinding } from "../src/tui/keybindings.js";
import { parseKey } from "../src/tui/keys.js";
import { launchApp, resetFakeCapsuleScripts, getExitCalls, scriptLaunchError } from "./support/streamHarness.js";
import { installMurStub, listedSession, servedWithout, type InstalledMurStub } from "./support/murStub.js";

const CTRL_C = parseKey("\x03");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function said(app: any): void {
  app.messages.push({ id: "u-1", role: "user", text: "hello" });
}

function guard(t: TestContext) {
  const exit = t.mock.method(process, "exit", (() => {}) as never);
  const written: string[] = [];
  t.mock.method(process.stderr, "write", ((chunk: unknown) => {
    // Node's own one-time notice that module mocking is experimental is not the App's.
    if (!/ExperimentalWarning|--trace-warnings/.test(String(chunk))) written.push(String(chunk));
    return true;
  }) as never);
  return { exit, written };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function launchWithLeave(t: TestContext, opts: Record<string, unknown> = {}): Promise<{ app: any; tui: any; leaves: AppLeave[] }> {
  const leaves: AppLeave[] = [];
  const { app, tui } = await launchApp({ workdir: "/test/workdir", onLeave: (leave: AppLeave) => leaves.push(leave), ...opts });
  t.mock.method(tui, "stop");
  return { app, tui, leaves };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function assertHandedBack(app: any, tui: any): void {
  assert.equal(tui.stop.mock.callCount(), 0, "the TUI is the host's");
  assert.equal(tui.running, true);
  assert.deepEqual(tui.children, [], "no screen of the window is left");
  assert.deepEqual(tui.history, []);
  assert.equal(tui.focusedComponent, null);
  assert.equal(tui.onRowClick, null);
  assert.equal(app.aliveTimer, null);
  assert.equal(dispatchKeybinding(CTRL_C), undefined, "no keybinding of the window is left");
}

test("quit('detach') hands back once, leaving the capsule running; nothing exits or is written", async (t) => {
  const { exit, written } = guard(t);
  resetFakeCapsuleScripts();
  const { app, tui, leaves } = await launchWithLeave(t);
  assert.ok(app.sessionScreen, "the session view is up");
  said(app);

  await app.quit("detach");
  await app.quit("detach");

  assert.deepEqual(leaves, [{ kind: "quit", lines: [] }]);
  assert.deepEqual(getExitCalls(), ["detach"]);
  assert.equal(exit.mock.callCount(), 0);
  assert.deepEqual(written, []);
  assertHandedBack(app, tui);
});

test("quit('stop') kills the capsule and hands back once", async (t) => {
  const { exit } = guard(t);
  resetFakeCapsuleScripts();
  const { app, tui, leaves } = await launchWithLeave(t);
  said(app);

  await app.quit("stop");

  assert.deepEqual(leaves, [{ kind: "quit", lines: [] }]);
  assert.deepEqual(getExitCalls(), ["kill"]);
  assert.equal(exit.mock.callCount(), 0);
  assertHandedBack(app, tui);
});

let mur: InstalledMurStub | undefined;
let prevHome: string | undefined;
const scratch: string[] = [];
afterEach(() => {
  mur?.restore();
  mur = undefined;
  if (prevHome !== undefined) process.env.HOME = prevHome;
  prevHome = undefined;
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test("what the way out would have written to stderr comes back as lines instead", async (t) => {
  const { exit, written } = guard(t);
  resetFakeCapsuleScripts();
  prevHome = process.env.HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-leave-home-"));
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-leave-work-"));
  scratch.push(home, workdir);
  process.env.HOME = home;
  mur = installMurStub({ servedCommands: servedWithout("mur trace rm --json") });
  const { app, tui, leaves } = await launchWithLeave(t, { workdir });
  app.capsule.sessionId = "ses_leave1";
  mur.setListing(workdir, [listedSession("ses_leave1", path.join(home, "listed", "ses_leave1"), 1000, undefined)]);

  // Nothing was said: the launch is undone, and mur could not remove the session.
  await app.quit("detach");

  assert.equal(leaves.length, 1);
  const leave = leaves[0];
  assert.equal(leave.kind, "quit");
  const lines = (leave as { lines: string[] }).lines;
  assert.equal(lines[0], "Left session ses_leave1 in place: mur did not remove it.");
  assert.deepEqual(written, []);
  assert.equal(exit.mock.callCount(), 0);
  assertHandedBack(app, tui);
});

test("a launch that fails hands back its reason, and no error screen is mounted", async (t) => {
  const { exit } = guard(t);
  resetFakeCapsuleScripts();
  scriptLaunchError(new Error("the capsule could not start: boom"));
  const { app, tui, leaves } = await launchWithLeave(t);

  assert.equal(leaves.length, 1);
  assert.equal(leaves[0].kind, "failed");
  assert.match((leaves[0] as { reason: string }).reason, /boom/);
  assert.equal(app.errorScreen, null);
  assert.equal(exit.mock.callCount(), 0);
  assertHandedBack(app, tui);
});

test("a failure once the session is up is said in place, and one Ctrl+C goes back", async (t) => {
  const { exit } = guard(t);
  resetFakeCapsuleScripts();
  const { app, tui, leaves } = await launchWithLeave(t);
  said(app);

  app.showError("Capsule process exited unexpectedly (exit code 1)");
  assert.deepEqual(leaves, []);
  assert.equal(app.errorScreen, null);
  assert.ok(app.sessionScreen);
  const shown = app.sessionScreen.render(100).join("\n") + JSON.stringify(tui.history);
  assert.ok(shown.includes("Ctrl+C to go back to triage."), shown);

  dispatchKeybinding(CTRL_C);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(leaves, [{ kind: "quit", lines: [] }]);
  assert.deepEqual(getExitCalls(), ["kill"]);
  assert.equal(exit.mock.callCount(), 0);
  assertHandedBack(app, tui);
});

// Last: this window keeps its keybindings, as every window without onLeave does until it exits.
test("without onLeave, quitting exits as before", async (t) => {
  const { exit } = guard(t);
  resetFakeCapsuleScripts();
  const { app } = await launchApp({ workdir: "/test/workdir" });
  said(app);

  await app.quit("detach");

  assert.deepEqual(getExitCalls(), ["detach"]);
  assert.equal(exit.mock.callCount(), 1);
  if (app.aliveTimer) clearInterval(app.aliveTimer);
});
