// Coverage for the "say when a manifest loses features" slice: a hand-written
// murmur.yaml missing nexus's two lifecycle keys is warned about at session
// start, without the manifest file itself ever being touched; and a mid-turn
// send refused because queue_depth is 1 names the manifest as the reason.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { A2ARefusedError } from "murmur-sdk-ts";

import { SessionScreen } from "../src/screens/SessionScreen.js";
import {
  launchApp,
  resetFakeCapsuleScripts,
  scriptEvents,
  scriptStreamError,
} from "./support/streamHarness.js";

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexus-lifecycle-test-"));
}

// showWarning() is called during doLaunch()'s transitionToSession(), before a
// test can reach the instance to spy on it — so this patches the prototype
// for the duration of one launchApp() call instead.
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

describe("lifecycle-feature warnings at session start", () => {
  test("a manifest missing both keys shows both warnings and is left untouched on disk", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([]);

    const dir = makeTmpDir();
    const manifestPath = path.join(dir, "murmur.yaml");
    const original = "name: hand-written\nversion: \"1.0.0\"\n";
    fs.writeFileSync(manifestPath, original);

    const { app, warnings } = await launchAppCapturingWarnings({ manifestPath, workdir: dir });

    assert.equal(warnings.length, 2);
    assert.ok(warnings.some((w) => /memory across turns/i.test(w.title) || /memory across turns/i.test(w.detail)));
    assert.ok(warnings.some((w) => /mid-turn follow-up/i.test(w.title) || /mid-turn follow-up/i.test(w.detail)));
    assert.equal(fs.readFileSync(manifestPath, "utf8"), original, "the original manifest is never modified");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((app as any).aliveTimer) clearInterval((app as any).aliveTimer);
  });

  test("a manifest with both keys already set (manifestTemplate.ts's own shape) produces no lifecycle warning", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([]);

    const dir = makeTmpDir();
    const manifestPath = path.join(dir, "murmur.yaml");
    fs.writeFileSync(
      manifestPath,
      "name: full\nversion: \"1.0.0\"\n\nlifecycle:\n  task_acceptance: queue\n  queue_depth: 8\n  after_task: sleep\n  shell_grace_secs: 600\n  conversation: threaded\n",
    );

    const { app, warnings } = await launchAppCapturingWarnings({ manifestPath, workdir: dir });

    assert.deepEqual(warnings, [], "nexus must not warn about a manifest that already grants both features");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((app as any).aliveTimer) clearInterval((app as any).aliveTimer);
  });
});

describe("mid-turn refusal names the manifest as the cause", () => {
  test("queue_depth: 1 produces a showRefusal string naming the manifest", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([{ type: "TaskStatusUpdateEvent", taskId: "tsk_running", status: { state: "working" }, final: false }]);

    const dir = makeTmpDir();
    const manifestPath = path.join(dir, "murmur.yaml");
    fs.writeFileSync(manifestPath, "name: single-slot\nversion: \"1.0.0\"\n\nlifecycle:\n  queue_depth: 1\n  conversation: threaded\n");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { app } = (await launchApp({ manifestPath, workdir: dir })) as any;
    const sessionScreen = app.sessionScreen;

    const refusals: string[] = [];
    const originalShowRefusal = sessionScreen.showRefusal.bind(sessionScreen);
    sessionScreen.showRefusal = (reason: string) => {
      refusals.push(reason);
      originalShowRefusal(reason);
    };

    app.handleSend("first");
    await new Promise((resolve) => setTimeout(resolve, 0));

    scriptStreamError(new A2ARefusedError("queue is full", 429));
    app.handleSend("second");
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(refusals.length, 1);
    assert.match(refusals[0], /lifecycle\.task_acceptance is "single"/);

    if (app.aliveTimer) clearInterval(app.aliveTimer);
    sessionScreen.clearLiveTask();
  });
});
