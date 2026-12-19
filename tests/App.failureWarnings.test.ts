// Launch warnings computed before a launch fails are shown on whichever failure
// screen the failure ends on, once each and in order; a runtime error after the
// session started does not repeat them.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ErrorScreen } from "../src/screens/ErrorScreen.js";
import {
  launchApp,
  resetFakeCapsuleScripts,
  scriptExit,
  scriptIsAlive,
  scriptLaunchError,
  scriptStderrBuffered,
} from "./support/streamHarness.js";

const E_RUN_004 = "spawnCapsule: `mur run` failed\nerror[E-RUN-004]: capsule failed to start";
const E_RUN_008 =
  "spawnCapsule: `mur run` exited before emitting the JSON readiness line (code 1, signal null)\n" +
  "Captured stderr:\n" +
  "error[E-RUN-008]: missing artifacts: murmur/tool-editor@0.2.0\n" +
  "  hint: run `mur install` to install all manifest dependencies";

// Wide enough that no warning detail wraps, so substrings stay contiguous.
const WIDE = 300;

function writeManifest(text: string): { manifestPath: string; workdir: string } {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-failure-warn-"));
  const manifestPath = path.join(workdir, "murmur.yaml");
  fs.writeFileSync(manifestPath, text);
  return { manifestPath, workdir };
}

// threaded + queue_depth 1 and no task_acceptance: exactly one warning.
const ONE_WARNING = 'name: m\nlifecycle:\n  conversation: threaded\n  queue_depth: 1\n';
// nothing to warn about.
const NO_WARNING = 'name: m\nlifecycle:\n  conversation: threaded\n  task_acceptance: queue\n';
// neither key: two warnings (memory, then follow-ups).
const TWO_WARNINGS = "name: m\n";

function withStdinTTY<T>(value: boolean, fn: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
  return fn().finally(() => {
    if (descriptor) Object.defineProperty(process.stdin, "isTTY", descriptor);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  });
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("failure screens carry launch warnings", () => {
  test("S1: error screen shows the failure, then the task_acceptance warning", async () => {
    resetFakeCapsuleScripts();
    scriptLaunchError(new Error(E_RUN_004));
    const { app } = await launchApp(writeManifest(ONE_WARNING));
    assert.ok(app.errorScreen);
    const text = app.errorScreen.render(WIDE).join("\n");
    assert.ok(text.includes("E-RUN-004"));
    assert.ok(text.includes("task_acceptance"));
    assert.ok(text.indexOf("task_acceptance") > text.indexOf("E-RUN-004"));
  });

  test("S2: artifacts-missing screen shows artifacts, instruction and warning", async () => {
    resetFakeCapsuleScripts();
    scriptLaunchError(new Error(E_RUN_008));
    await withStdinTTY(false, async () => {
      const { app } = await launchApp(writeManifest(ONE_WARNING));
      assert.ok(app.artifactsMissingScreen);
      const text = app.artifactsMissingScreen.render(WIDE).join("\n");
      assert.ok(text.includes("murmur/tool-editor@0.2.0"));
      assert.ok(text.includes("mur install"));
      assert.ok(text.includes("task_acceptance"));
    });
  });

  test("S3: install prompt shows the warning in the prompt, running and failed phases", async () => {
    resetFakeCapsuleScripts();
    scriptLaunchError(new Error(E_RUN_008));
    await withStdinTTY(true, async () => {
      const { app } = await launchApp(writeManifest(ONE_WARNING));
      const screen = app.installPromptScreen;
      assert.ok(screen);
      assert.ok(screen.render(WIDE).join("\n").includes("task_acceptance"));

      let finish!: (r: { code: number | null; signal: NodeJS.Signals | null }) => void;
      screen.runInstall = () => new Promise((resolve) => { finish = resolve as typeof finish; });
      screen.selection = "install";
      screen.startInstall();
      assert.equal(screen.phase, "running");
      assert.ok(screen.render(WIDE).join("\n").includes("task_acceptance"));

      finish({ code: 1, signal: null });
      await new Promise((r) => setImmediate(r));
      assert.equal(screen.phase, "failed");
      assert.ok(screen.render(WIDE).join("\n").includes("task_acceptance"));
    });
  });

  test("S4: a non-loopback --url that fails to connect shows the address warning", async () => {
    resetFakeCapsuleScripts();
    scriptLaunchError(new Error("connection refused"));
    const { app } = await launchApp({ url: "http://192.168.1.20:8080" });
    const text = app.errorScreen.render(WIDE).join("\n");
    assert.ok(text.includes("connection refused"));
    assert.ok(text.includes("Connecting to a non-loopback address"));
  });

  test("S5: a loopback --url failure has no address warning", async () => {
    resetFakeCapsuleScripts();
    scriptLaunchError(new Error("connection refused"));
    const { app } = await launchApp({ url: "http://127.0.0.1:8080" });
    const text = app.errorScreen.render(WIDE).join("\n");
    assert.ok(text.includes("connection refused"));
    assert.doesNotMatch(text, /non-loopback/);
  });

  test("S6: with no warnings the error screen renders exactly as it did before", async () => {
    resetFakeCapsuleScripts();
    scriptLaunchError(new Error(E_RUN_004));
    const opts = writeManifest(NO_WARNING);
    const { app, tui } = await launchApp(opts);
    const baseline = new ErrorScreen(tui, E_RUN_004, undefined, opts.manifestPath);
    assert.deepEqual(app.errorScreen.render(80), baseline.render(80));
  });

  test("S7: warnings appear once each, in order, across an install retry", async () => {
    resetFakeCapsuleScripts();
    scriptLaunchError(new Error(E_RUN_008));
    await withStdinTTY(true, async () => {
      const { app } = await launchApp(writeManifest(TWO_WARNINGS));
      assert.ok(app.installPromptScreen);

      app.continueAfterInstall();
      await new Promise((r) => setTimeout(r, 50));

      const text = app.installPromptScreen.render(WIDE).join("\n");
      assert.equal(count(text, "Manifest is missing memory across turns"), 1);
      assert.equal(count(text, "Manifest is missing mid-turn follow-ups"), 1);
      assert.ok(
        text.indexOf("missing memory across turns") < text.indexOf("missing mid-turn follow-ups"),
      );
    });
  });

  test("S9: a runtime death after the session started does not repeat the warnings", async (t) => {
    resetFakeCapsuleScripts();
    t.mock.timers.enable({ apis: ["setInterval"] });
    scriptExit(1, null);
    scriptStderrBuffered(["boom"]);
    let call = 0;
    scriptIsAlive(() => Promise.resolve(++call === 1));

    const { app } = await launchApp(writeManifest(ONE_WARNING));
    t.mock.timers.tick(2000);
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(2000);
    await new Promise((r) => setImmediate(r));

    assert.ok(app.errorScreen);
    const text = app.errorScreen.render(WIDE).join("\n");
    assert.ok(text.includes("boom"));
    assert.doesNotMatch(text, /task_acceptance/);
  });

  test("S11: the alive-poll error screen counts dropped stderr lines", async (t) => {
    for (const [n, expected] of [[25, /5 earlier lines not shown/], [20, null]] as const) {
      resetFakeCapsuleScripts();
      t.mock.timers.enable({ apis: ["setInterval"] });
      scriptExit(1, null);
      scriptStderrBuffered(Array.from({ length: n }, (_, i) => `line ${i}`));
      let call = 0;
      scriptIsAlive(() => Promise.resolve(++call === 1));

      const { app } = await launchApp();
      t.mock.timers.tick(2000);
      await new Promise((r) => setImmediate(r));
      t.mock.timers.tick(2000);
      await new Promise((r) => setImmediate(r));

      const text = app.errorScreen.render(80).join("\n");
      if (expected) assert.match(text, expected);
      else assert.doesNotMatch(text, /earlier line/);
      t.mock.timers.reset();
    }
  });
});
