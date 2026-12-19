// Coverage for routeWatchEvent's SessionLaggedEvent branch: the connection's
// live queue overflowed, and the user should be told, with the missed count,
// rather than the frame being silently discarded.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { StubTerminal, resetFakeCapsuleScripts, scriptWatchEvent } from "./support/streamHarness.js";

function flush(ticks = 1): Promise<void> {
  return (async () => {
    for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve));
  })();
}

describe("routeWatchEvent surfaces a lagged watch connection", () => {
  test("SessionLaggedEvent shows a notice naming the missed count", async () => {
    resetFakeCapsuleScripts();
    const { App } = await import("../src/App.js");
    const { TUI } = await import("../src/tui/tui.js");

    const term = new StubTerminal();
    const tui = new TUI(term as unknown as import("../src/tui/terminal.js").Terminal);
    tui.start();

    const app = new App(tui, { workdir: "/test/workdir", recordDoorToken: async () => ({ kind: "none" as const }), readHostPaths: async () => ({ kind: "reported" as const, paths: [] }) });
    tui.addChild(app.root);
    await flush(5);

    scriptWatchEvent({ type: "SessionLaggedEvent", missed: 7 });
    await flush(5);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    try {
      const notice = String((tui as any).notice);
      assert.match(notice, /7/, "notice must carry the missed-frame count");
      assert.doesNotMatch(notice.toLowerCase(), /error|failed/);
    } finally {
      if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
    }
  });
});
