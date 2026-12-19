// A capsule reached by address is not this window's to stop, so a `--url` window's
// Ctrl+C says it leaves. Its own file: tests/keybindings.test.ts leaves earlier Apps'
// bindings registered, and one of them can end that file's process.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { StubTerminal, resetFakeCapsuleScripts, scriptEvents, getExitCalls } from "./support/streamHarness.js";
import type { KeyEvent } from "../src/tui/keys.js";
import type { InputHandler } from "../src/tui/terminal.js";

class RecordingHandlerTerminal extends StubTerminal {
  handler: InputHandler | undefined;
  addInputHandler(handler: InputHandler): void { this.handler = handler; }
}

function flush(ticks = 1): Promise<void> {
  return (async () => {
    for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve));
  })();
}

// The SDK's `kill()` is a no-op for a capsule reached by address, so the second press
// only ever left it.
describe("Ctrl+C on a --url window leaves", () => {
  const ctrlC: KeyEvent = { raw: "\x03", key: "c", ctrl: true, shift: false, alt: false };

  async function app(opts: { url?: string; workdir?: string; attach?: import("../src/capsuleRegistry.js").AttachTarget }) {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    const { App } = await import("../src/App.js");
    const { TUI } = await import("../src/tui/tui.js");
    const term = new RecordingHandlerTerminal();
    const tui = new TUI(term as unknown as import("../src/tui/terminal.js").Terminal);
    tui.start();
    const app = new App(tui, { ...opts, recordDoorToken: async () => ({ kind: "none" as const }), readHostPaths: async () => ({ kind: "reported" as const, paths: [] }) });
    tui.addChild(app.root);
    await flush(5);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    const { stripAnsi } = await import("../src/tui/utils.js");
    const footer = () => stripAnsi(appAny.sessionScreen.render(160).at(-1) as string);
    return { appAny, tui, footer };
  }

  test("S10: the first press says the capsule keeps running, the footer says leave, the second leaves", async (t) => {
    const { appAny, tui, footer } = await app({ url: "http://127.0.0.1:9", workdir: "/test/workdir" });
    const { dispatchKeybinding } = await import("../src/tui/keybindings.js");
    const exit = t.mock.method(process, "exit", (() => {}) as never);
    const stderr: string[] = [];
    t.mock.method(process.stderr, "write", ((chunk: unknown) => { stderr.push(String(chunk)); return true; }) as never);

    assert.ok(footer().includes("[ctrl-c] leave"), footer());
    assert.ok(!footer().includes("[ctrl-c] stop"), footer());

    dispatchKeybinding(ctrlC);
    assert.equal(appAny.armedQuit, "ctrl-c");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const notice = String((tui as any).notice);
    assert.ok(notice.includes("Press Ctrl+C again to leave — the capsule keeps running"), notice);
    assert.equal(exit.mock.callCount(), 0);

    dispatchKeybinding(ctrlC);
    await flush(5);
    assert.equal(exit.mock.callCount(), 1);
    assert.ok([undefined, 0].includes(exit.mock.calls[0].arguments[0] as number | undefined));
    assert.deepEqual(stderr, [], "leaving writes no stop line");
  });

  test("S10: a --url window the catalog found running still only leaves: nothing is stopped by pid", async (t) => {
    // What index.ts passes when `--url` names a session this project lists as running.
    const attach = { url: "http://127.0.0.1:9", sessionId: "ses_url", pid: 2147483647, processStart: "1" };
    const { footer } = await app({ url: "http://127.0.0.1:9", workdir: "/test/workdir", attach });
    const { dispatchKeybinding } = await import("../src/tui/keybindings.js");
    const exit = t.mock.method(process, "exit", (() => {}) as never);
    const stderr: string[] = [];
    t.mock.method(process.stderr, "write", ((chunk: unknown) => { stderr.push(String(chunk)); return true; }) as never);

    assert.ok(footer().includes("[ctrl-c] leave"), footer());
    dispatchKeybinding(ctrlC);
    dispatchKeybinding(ctrlC);
    await flush(5);
    assert.equal(exit.mock.callCount(), 1);
    assert.deepEqual(getExitCalls(), ["kill"], "only the remote handle's kill, a no-op for a capsule reached by address");
    assert.deepEqual(stderr, [], "no stop report: the capsule was not stopped");
  });

  test("S10: a local window still says the second press stops the capsule", async () => {
    const { appAny, tui, footer } = await app({ workdir: "/test/workdir" });
    const { dispatchKeybinding } = await import("../src/tui/keybindings.js");
    appAny.quit = async () => {};

    assert.ok(footer().includes("[ctrl-c] stop"), footer());
    assert.ok(!footer().includes("[ctrl-c] leave"), footer());
    dispatchKeybinding(ctrlC);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    assert.match(String((tui as any).notice), /Press Ctrl\+C again to stop the capsule/);
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
  });
});
