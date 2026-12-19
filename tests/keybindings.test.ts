import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { StubTerminal, resetFakeCapsuleScripts, scriptEvents, getCancelTaskCalls } from "./support/streamHarness.js";
import type { KeyEvent } from "../src/tui/keys.js";
import type { InputHandler } from "../src/tui/terminal.js";
import { registerKeybinding, dispatchKeybinding } from "../src/tui/keybindings.js";

class RecordingHandlerTerminal extends StubTerminal {
  handler: InputHandler | undefined;
  addInputHandler(handler: InputHandler): void { this.handler = handler; }
}

function flush(ticks = 1): Promise<void> {
  return (async () => {
    for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve));
  })();
}

describe("ctrl+c and q still work through the registered input handler", () => {
  test("ctrl+c cancels a working task; q at the empty prompt quits, on the second press while the turn is in flight", async () => {
    resetFakeCapsuleScripts();
    // A task is "working" once the capsule says so — it owns the queue, so
    // nexus does not assume a send is running until its first event lands.
    scriptEvents([
      { type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "working" }, final: false },
    ] as never);
    const { App } = await import("../src/App.js");
    const { TUI } = await import("../src/tui/tui.js");

    const term = new RecordingHandlerTerminal();
    const tui = new TUI(term as unknown as import("../src/tui/terminal.js").Terminal);
    tui.start();

    const app = new App(tui, { workdir: "/test/workdir", recordDoorToken: async () => ({ kind: "none" as const }), readHostPaths: async () => ({ kind: "reported" as const, paths: [] }) });
    tui.addChild(app.root);
    await flush(5);

    assert.ok(term.handler, "TUI must register an input handler with Terminal.addInputHandler()");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;

    // Drive a working task so ctrl+c takes the cancel branch, not the quit branch.
    appAny.handleSend("hello");
    await flush(5);
    assert.equal(appAny.taskState.status, "working");

    const ctrlC: KeyEvent = { raw: "\x03", key: "c", ctrl: true, shift: false, alt: false };
    const ctrlCResult = term.handler!(ctrlC);
    assert.deepStrictEqual(ctrlCResult, { consume: true });
    await flush();

    assert.deepEqual(getCancelTaskCalls(), ["t1"], "ctrl+c must route to handleCancel(), which calls cancelTask()");

    // Quit: stub process.exit so the test process survives; App.quit() calls
    // capsule.kill() (a no-op fake) then process.exit(0).
    const originalExit = process.exit;
    let exitCode: number | undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (process as any).exit = (code?: number) => { exitCode = code; };
    try {
      const q: KeyEvent = { raw: "q", key: "q", ctrl: false, shift: false, alt: false };

      // The cancelled turn has not settled, so it is still in flight: the first press at
      // the empty prompt only arms, and the second quits. Neither is typed.
      const armResult = term.handler!(q);
      assert.deepStrictEqual(armResult, { consume: true });
      await flush(2);
      assert.equal(exitCode, undefined, "the first q during a turn does not quit");
      const quitResult = term.handler!(q);
      assert.deepStrictEqual(quitResult, { consume: true });
      await flush(2);
      assert.equal(exitCode, 0, "q must quit via App.quit(), which exits with code 0");
      assert.equal(appAny.sessionScreen.currentInputValue, "", "the letter is not typed");
    } finally {
      process.exit = originalExit;
      if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
      // handleCancel() no longer clears the live task itself (only the stream
      // loop's terminal-state handling does) — this scenario's scripted stream
      // has no events at all, so nothing ever settles the live task's spinner.
      appAny.sessionScreen.clearLiveTask();
      for (const unregister of appAny.unregisterBindings.splice(0)) unregister();
    }
  });
});

describe("a keybinding can be added by a registration call alone", () => {
  test("registerKeybinding + dispatchKeybinding wire up without editing tui.ts or App.ts", () => {
    let flagSet = false;
    registerKeybinding("ctrl+t", () => {
      flagSet = true;
      return { consume: true };
    });

    const event: KeyEvent = { raw: "\x14", key: "t", ctrl: true, shift: false, alt: false };
    const result = dispatchKeybinding(event);

    assert.equal(flagSet, true);
    assert.deepStrictEqual(result, { consume: true });
  });
});

describe("quitting by Ctrl+C takes two presses", () => {
  async function idleApp() {
    resetFakeCapsuleScripts();
    const { App } = await import("../src/App.js");
    const { TUI } = await import("../src/tui/tui.js");
    const term = new RecordingHandlerTerminal();
    const tui = new TUI(term as unknown as import("../src/tui/terminal.js").Terminal);
    tui.start();
    const app = new App(tui, { workdir: "/test/workdir", recordDoorToken: async () => ({ kind: "none" as const }), readHostPaths: async () => ({ kind: "reported" as const, paths: [] }) });
    tui.addChild(app.root);
    await flush(5);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    const quits: number[] = [];
    appAny.quit = async () => { quits.push(1); };
    return { appAny, tui, term, quits };
  }

  const ctrlC: KeyEvent = { raw: "\x03", key: "c", ctrl: true, shift: false, alt: false };

  test("the first press says what the second will do", async () => {
    const { appAny, tui, quits } = await idleApp();
    const { dispatchKeybinding } = await import("../src/tui/keybindings.js");

    dispatchKeybinding(ctrlC);
    assert.equal(quits.length, 0);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    // The notice names the consequence, since the two exits now differ in one.
    assert.match(String((tui as any).notice), /Press Ctrl\+C again to stop the capsule/);

    dispatchKeybinding(ctrlC);
    assert.equal(quits.length, 1);
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
    for (const unregister of appAny.unregisterBindings.splice(0)) unregister();
  });

  test("an arming press lapses, so an old one cannot be completed by an unrelated one", async () => {
    const { appAny, quits } = await idleApp();
    const { dispatchKeybinding } = await import("../src/tui/keybindings.js");

    dispatchKeybinding(ctrlC);
    assert.equal(appAny.armedQuit, "ctrl-c");
    appAny.armedQuit = null; // as the timer would leave it

    dispatchKeybinding(ctrlC);
    assert.equal(quits.length, 0, "the lapsed press does not count towards quitting");
    assert.equal(appAny.armedQuit, "ctrl-c", "it arms afresh instead");
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
    for (const unregister of appAny.unregisterBindings.splice(0)) unregister();
  });

  test("q typed into a message never quits", async () => {
    const { appAny, quits } = await idleApp();
    const { dispatchKeybinding } = await import("../src/tui/keybindings.js");
    const q: KeyEvent = { raw: "q", key: "q", ctrl: false, shift: false, alt: false };

    // "quiz question": with text in the prompt, q types like any letter.
    appAny.inputValue = "qui";
    assert.equal(dispatchKeybinding(q), undefined, "the q goes through to the input");
    appAny.inputValue = "quiz ";
    dispatchKeybinding(q);
    assert.equal(quits.length, 0);
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
    for (const unregister of appAny.unregisterBindings.splice(0)) unregister();
  });
});

describe("S10: registerKeybinding returns the function that removes it", () => {
  // A spec no other binding in this process uses, so nothing older can answer it.
  const spec = "ctrl+y";
  const ctrlY: KeyEvent = { raw: "\x19", key: "y", ctrl: true, shift: false, alt: false };

  test("unregistering the newer of two handlers lets the older run; a second unregister is harmless", () => {
    const calls: string[] = [];
    const offOlder = registerKeybinding(spec, () => { calls.push("older"); return { consume: true }; });
    const offNewer = registerKeybinding(spec, () => { calls.push("newer"); return { consume: true }; });

    dispatchKeybinding(ctrlY);
    assert.deepEqual(calls, ["newer"]);

    offNewer();
    dispatchKeybinding(ctrlY);
    assert.deepEqual(calls, ["newer", "older"]);

    offNewer();
    dispatchKeybinding(ctrlY);
    assert.deepEqual(calls, ["newer", "older", "older"], "the second unregister removed nothing else");

    offOlder();
    assert.equal(dispatchKeybinding(ctrlY), undefined);
    assert.deepEqual(calls, ["newer", "older", "older"]);
  });
});
