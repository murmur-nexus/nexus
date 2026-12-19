// Not a test file (no `.test.ts` suffix, so `tests/*.test.ts` discovery skips it).
// tests/runTests.test.ts hands it to the runner: it passes its only test and then
// never exits, because the App's ref'd liveness interval is left running. It builds
// the App itself rather than through launchApp(), which would clear the timer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { StubTerminal, resetFakeCapsuleScripts } from "../support/streamHarness.js";

test("passes, then leaks the App liveness timer", async () => {
  resetFakeCapsuleScripts();
  const { App } = await import("../../src/App.js");
  const { TUI } = await import("../../src/tui/tui.js");
  const tui = new TUI(new StubTerminal() as unknown as import("../../src/tui/terminal.js").Terminal);
  tui.start();
  const app = new App(tui, { workdir: "/test/workdir", recordDoorToken: async () => ({ kind: "none" as const }) });
  tui.addChild(app.root);
  await new Promise((resolve) => setTimeout(resolve, 100));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  assert.ok((app as any).aliveTimer, "local launch should have started the liveness timer");
});
