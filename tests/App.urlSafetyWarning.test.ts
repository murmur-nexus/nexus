// Coverage for the "tell the truth about the registry and the --url" slice:
// transitionToSession() shows the non-loopback --url warning exactly once,
// independent of the local-launch-only warnings (overlay/lifecycle), and
// stays silent for a loopback --url or no --url at all.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionScreen } from "../src/screens/SessionScreen.js";
import { launchApp, resetFakeCapsuleScripts, scriptEvents } from "./support/streamHarness.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function launchAppCapturingWarnings(
  appOptions: Parameters<typeof launchApp>[0],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<{ app: any; warnings: Array<{ title: string; detail: string }> }> {
  const warnings: Array<{ title: string; detail: string }> = [];
  const original = SessionScreen.prototype.showWarning;
  SessionScreen.prototype.showWarning = function (title: string, detail: string) {
    warnings.push({ title, detail });
    return original.call(this, title, detail);
  };
  try {
    const { app } = await launchApp(appOptions);
    return { app, warnings };
  } finally {
    SessionScreen.prototype.showWarning = original;
  }
}

describe("--url loopback warning at session start", () => {
  test("a non-loopback --url shows exactly one warning", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([]);

    const { app, warnings } = await launchAppCapturingWarnings({ url: "http://192.168.1.5:8080" });

    assert.equal(warnings.length, 1);
    assert.match(warnings[0].detail, /not loopback/i);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((app as any).aliveTimer) clearInterval((app as any).aliveTimer);
  });

  test("a loopback --url shows no warning", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([]);

    const { app, warnings } = await launchAppCapturingWarnings({ url: "http://127.0.0.1:8080" });

    assert.deepEqual(warnings, []);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((app as any).aliveTimer) clearInterval((app as any).aliveTimer);
  });

  test("no --url shows no warning", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([]);

    // A real directory: a local launch places the harness's conversation store
    // under its workdir, and warns when it cannot.
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-urlsafety-test-"));
    const { app, warnings } = await launchAppCapturingWarnings({ workdir });
    fs.rmSync(workdir, { recursive: true, force: true });

    assert.deepEqual(warnings, []);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((app as any).aliveTimer) clearInterval((app as any).aliveTimer);
  });
});
