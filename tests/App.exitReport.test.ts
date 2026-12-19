// Coverage for reporting the capsule's exit code/signal and stderr tail when the
// alive-poll detects a dead local capsule (App.ts's transitionToSession()).
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { launchApp, resetFakeCapsuleScripts, scriptIsAlive, scriptExit, scriptStderrBuffered } from "./support/streamHarness.js";
import { processStartToken } from "../src/capsuleRegistry.js";

// Real setImmediate (never mocked below) used to let pending promise
// continuations (the isAlive().then()/.finally() chain) drain after a fake tick.
function flushAsync(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("capsule exit reporting", () => {
  test("a clean exit (code 0, no signal) is not reported as unexpected", async (t) => {
    resetFakeCapsuleScripts();
    t.mock.timers.enable({ apis: ["setInterval"] });

    scriptExit(0, null);
    let call = 0;
    scriptIsAlive(() => Promise.resolve(++call === 1));

    const { app } = await launchApp();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;

    t.mock.timers.tick(2000);
    await flushAsync();
    t.mock.timers.tick(2000);
    await flushAsync();

    assert.ok(appAny.errorScreen);
    const reason: string = appAny.errorScreen.reason;
    assert.match(reason, /exit code 0/);
    assert.doesNotMatch(reason, /unexpectedly/);
  });

  test("a non-zero exit names the code, says unexpectedly, and shows the last 20 stderr lines", async (t) => {
    resetFakeCapsuleScripts();
    t.mock.timers.enable({ apis: ["setInterval"] });

    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    lines[lines.length - 1] = "[capsule-runtime] no A2A message received within timeout; running with empty task";
    scriptExit(1, null);
    scriptStderrBuffered(lines);
    let call = 0;
    scriptIsAlive(() => Promise.resolve(++call === 1));

    const { app } = await launchApp();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;

    t.mock.timers.tick(2000);
    await flushAsync();
    t.mock.timers.tick(2000);
    await flushAsync();

    assert.ok(appAny.errorScreen);
    const reason: string = appAny.errorScreen.reason;
    assert.match(reason, /1/);
    assert.match(reason, /unexpectedly/);

    const rendered: string[] = appAny.errorScreen.render(80);
    const joined = rendered.join("\n");
    assert.match(joined, /no A2A message received within timeout/);
    // Only the last 20 lines (10..28, plus the sentinel replacing line 29) should
    // appear — the earliest lines must be absent.
    assert.doesNotMatch(joined, /line 0(?!\d)/);
    assert.match(joined, /line 28/);
  });

  test("a signal-killed exit names the signal and says unexpectedly", async (t) => {
    resetFakeCapsuleScripts();
    t.mock.timers.enable({ apis: ["setInterval"] });

    scriptExit(null, "SIGSEGV");
    let call = 0;
    scriptIsAlive(() => Promise.resolve(++call === 1));

    const { app } = await launchApp();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;

    t.mock.timers.tick(2000);
    await flushAsync();
    t.mock.timers.tick(2000);
    await flushAsync();

    assert.ok(appAny.errorScreen);
    const reason: string = appAny.errorScreen.reason;
    assert.match(reason, /SIGSEGV/);
    assert.match(reason, /unexpectedly/);
  });

  // A capsule an earlier window left running is nobody's child here, so the handle
  // reports exit code null however it died. The pid its record named is what these
  // two read instead.
  test("a reattached capsule whose process is gone says so, not \"exit code null\"", async (t) => {
    resetFakeCapsuleScripts();
    t.mock.timers.enable({ apis: ["setInterval"] });

    scriptExit(null, null);
    let call = 0;
    scriptIsAlive(() => Promise.resolve(++call === 1));

    const { app } = await launchApp({
      // Above the highest pid Linux will hand out, so nothing holds it.
      attach: { url: "http://127.0.0.1:40551", sessionId: "ses_abc", pid: 2147483647, processStart: "1" },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;

    t.mock.timers.tick(2000);
    await flushAsync();
    t.mock.timers.tick(2000);
    await flushAsync();

    assert.ok(appAny.errorScreen);
    const reason: string = appAny.errorScreen.reason;
    assert.match(reason, /no longer running/);
    assert.match(reason, /no process holds pid 2147483647/);
    assert.doesNotMatch(reason, /exit code/);
  });

  test("a reattached capsule whose process is still there is reported as not answering", async (t) => {
    resetFakeCapsuleScripts();
    t.mock.timers.enable({ apis: ["setInterval"] });

    scriptExit(null, null);
    let call = 0;
    scriptIsAlive(() => Promise.resolve(++call === 1));

    const { app } = await launchApp({
      attach: {
        url: "http://127.0.0.1:40551",
        sessionId: "ses_abc",
        pid: process.pid,
        processStart: processStartToken(process.pid) ?? "",
      },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;

    t.mock.timers.tick(2000);
    await flushAsync();
    t.mock.timers.tick(2000);
    await flushAsync();

    assert.ok(appAny.errorScreen);
    const reason: string = appAny.errorScreen.reason;
    assert.match(reason, new RegExp(`stopped answering`));
    assert.match(reason, new RegExp(`pid ${process.pid}`));
    assert.doesNotMatch(reason, /exit code/);
  });
});
