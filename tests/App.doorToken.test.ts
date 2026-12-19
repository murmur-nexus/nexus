// A window whose capsule's door requires a token presents it on every door call —
// whether the token came from MURMUR_DOOR_TOKEN (--url), an attach target, or what
// `mur token` gave after a launch — and never shows it anywhere.
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import util from "node:util";
import { spawn } from "node:child_process";

import {
  launchApp,
  resetFakeCapsuleScripts,
  scriptEvents,
  scriptWatchEvent,
  scriptWatchError,
  getLastConnectOptions,
  getLastWatchOptions,
  getLastStreamOptions,
  getLastRespondOptions,
  getLastCancelOptions,
  getConnectCallCount,
} from "./support/streamHarness.js";
import { A2AUnauthorizedError, pidAlive, processStartToken } from "murmur-sdk-ts";
import { attachTarget, hasDoor, listRunningCapsules } from "../src/capsuleRegistry.js";
import type { CapsuleRecord } from "../src/capsuleRegistry.js";
import { resolveUrlDoorToken, doorRefusalMessage } from "../src/doorToken.js";
import { WATCH_SCOPE, startFakeDoor, type FakeDoor } from "./support/fakeDoor.js";
import { capsuleRecord } from "./support/capsuleRecord.js";
import { installMurStub, runningCapsule, type InstalledMurStub } from "./support/murStub.js";

const T = "mdt_app_token_0123456789abcdef";

function flush(ticks = 5): Promise<void> {
  return (async () => {
    for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve));
  })();
}

let dirs: string[] = [];
let doors: FakeDoor[] = [];
let mur: InstalledMurStub | undefined;
let prevHome: string | undefined;
let prevPath: string | undefined;
beforeEach(() => {
  prevHome = process.env.HOME;
  prevPath = process.env.PATH;
});
afterEach(async () => {
  mur?.restore();
  mur = undefined;
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  process.env.PATH = prevPath;
  for (const d of doors.splice(0)) await d.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempWorkdir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-door-work-"));
  dirs.push(dir);
  return dir;
}

function record(url: string, doorToken?: string): CapsuleRecord & { readonly url: string } {
  return capsuleRecord({
    sessionId: "ses_auth",
    url,
    pid: 0x7fffffff,
    processStart: "irrelevant",
    startedAt: "2026-10-22T00:00:00Z",
    doorToken,
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stopAliveTimer(app: any): void {
  if (app.aliveTimer) clearInterval(app.aliveTimer);
}

type Path = "url" | "attach" | "launch";

function windowOptions(kind: Path, token: string | undefined, workdir: string) {
  switch (kind) {
    case "url":
      return {
        workdir,
        url: "127.0.0.1:40999",
        urlDoorToken: token ? resolveUrlDoorToken("127.0.0.1:40999", { MURMUR_DOOR_TOKEN: token }, []) : undefined,
      };
    case "attach":
      return { workdir, attach: attachTarget(record("127.0.0.1:40999", token)) };
    case "launch":
      return {
        workdir,
        recordDoorToken: async () => (token ? { kind: "found" as const, token } : { kind: "none" as const }),
      };
  }
}

/**
 * Opens a window on `kind`'s path, sends a message whose task asks for input, answers
 * it, presses Ctrl+C while the answered turn works, and lets the turn complete.
 * Returns what each door call was given.
 */
async function runWindow(kind: Path, token: string | undefined) {
  resetFakeCapsuleScripts();
  const workdir = tempWorkdir();
  scriptEvents([{ type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "input-required", prompt: "continue?" } }]);
  const { app, term } = await launchApp(windowOptions(kind, token, workdir));
  assert.equal(app.errorScreen, null, "the window opened");

  app.handleSend("hello");
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(app.taskState.status, "input-required", "the task asked for input");
  app.handleRespond("yes");
  await flush();
  assert.equal(app.taskState.status, "working");
  app.handleCancel();
  await flush();
  scriptWatchEvent({ type: "TaskTextOutputEvent", taskId: "t1", text: "done", final: true });
  scriptWatchEvent({ type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "completed" }, final: true });
  await new Promise((resolve) => setTimeout(resolve, 120));

  const calls = {
    connect: getLastConnectOptions(),
    watch: getLastWatchOptions(),
    send: getLastStreamOptions(),
    respond: getLastRespondOptions(),
    cancel: getLastCancelOptions(),
  };
  return { app, term, workdir, calls };
}

describe("every door call presents the window's token", () => {
  for (const kind of ["url", "attach", "launch"] as const) {
    test(`${kind}: watch, send, respond and cancel${kind === "launch" ? "" : ", and connect,"} carry the token`, async () => {
      const { app, calls } = await runWindow(kind, T);
      if (kind === "launch") {
        assert.equal(getConnectCallCount(), 0, "a launch connects nothing");
      } else {
        assert.equal(calls.connect?.token, T, "connect");
      }
      assert.equal(calls.watch?.token, T, "watchSession");
      assert.equal(calls.send?.token, T, "sendTask");
      assert.equal(calls.respond?.token, T, "respond");
      assert.equal(calls.cancel?.token, T, "cancelTask");
      stopAliveTimer(app);
    });

    test(`${kind}: with no token, no options object has a token key`, async () => {
      const { app, calls } = await runWindow(kind, undefined);
      if (kind !== "launch") {
        assert.ok(calls.connect, "connect was given options");
        assert.equal("token" in calls.connect, false, "connect");
      }
      for (const [name, options] of Object.entries(calls)) {
        if (name === "connect") continue;
        assert.ok(options, `${name} was given options`);
        assert.equal("token" in options, false, name);
      }
      stopAliveTimer(app);
    });
  }

  test("after a token-holding window has run, the token is nowhere to be seen", async () => {
    for (const kind of ["url", "attach", "launch"] as const) {
      const { app, term, workdir } = await runWindow(kind, T);
      assert.ok(!util.inspect(app, { depth: 8 }).includes(T), `${kind}: util.inspect(app)`);
      assert.ok(term.writes.every((w: string) => !w.includes(T)), `${kind}: the terminal`);
      const historyDir = path.join(workdir, ".murmur", "nexus-history");
      const files = fs.existsSync(historyDir) ? fs.readdirSync(historyDir) : [];
      assert.ok(files.length > 0, `${kind}: the presentation history was written`);
      for (const file of files) {
        assert.ok(!fs.readFileSync(path.join(historyDir, file), "utf8").includes(T), `${kind}: ${file}`);
      }
      stopAliveTimer(app);
    }
  });
});

describe("a door that refuses ends on the error screen in plain words", () => {
  test("--url: a 403 on the watch names MURMUR_DOOR_TOKEN and the scope, and no wire name", async () => {
    resetFakeCapsuleScripts();
    const err = new A2AUnauthorizedError("murmur.WatchSession", 403, "insufficient_scope", WATCH_SCOPE, true);
    scriptWatchError(err);
    const { app, term } = await launchApp(windowOptions("url", T, tempWorkdir()));
    await flush();
    assert.ok(app.errorScreen, "the error screen is up");
    const reason: string = app.errorScreen.reason;
    assert.equal(
      reason,
      doorRefusalMessage(err, { url: "http://127.0.0.1:40999", via: "url", origin: "env" }),
    );
    assert.match(reason, /MURMUR_DOOR_TOKEN/);
    // The scope is named once, as the scope: murmur names scopes after the method they reach.
    assert.ok(reason.includes(`the scope ${WATCH_SCOPE}.`));
    assert.equal(reason.split(WATCH_SCOPE).length - 1, 1);
    assert.ok(!reason.includes("Bearer"));
    assert.ok(!reason.includes(T));
    assert.ok(term.writes.every((w: string) => !w.includes(T)));
    stopAliveTimer(app);
  });

  test("attached: a 401 on the watch does not name MURMUR_DOOR_TOKEN", async () => {
    resetFakeCapsuleScripts();
    scriptWatchError(new A2AUnauthorizedError("murmur.WatchSession", 401, "invalid_token", undefined, true));
    const { app, term } = await launchApp(windowOptions("attach", T, tempWorkdir()));
    await flush();
    assert.ok(app.errorScreen, "the error screen is up");
    const reason: string = app.errorScreen.reason;
    assert.match(reason, /HTTP 401/);
    assert.match(reason, /running record/);
    assert.match(reason, /`mur ps`/);
    assert.ok(!reason.includes("MURMUR_DOOR_TOKEN"));
    assert.ok(!reason.includes("murmur.WatchSession"));
    assert.ok(!reason.includes(T));
    assert.ok(term.writes.every((w: string) => !w.includes(T)));
    stopAliveTimer(app);
  });
});

describe("a --url token goes only over https, or over http to a loopback address", () => {
  test("http to a remote address with a token: connect is never called, and the refusal is on the error screen", async () => {
    resetFakeCapsuleScripts();
    const url = "http://203.0.113.7:9";
    const { app, term } = await launchApp({
      workdir: tempWorkdir(),
      url,
      urlDoorToken: resolveUrlDoorToken(url, { MURMUR_DOOR_TOKEN: T }, []),
    });
    await flush();
    assert.equal(getConnectCallCount(), 0, "the door is never reached");
    assert.ok(app.errorScreen, "the error screen is up");
    const reason: string = app.errorScreen.reason;
    assert.ok(reason.includes(url), reason);
    assert.ok(reason.includes("MURMUR_DOOR_TOKEN"), reason);
    assert.ok(reason.includes("unencrypted"), reason);
    assert.ok(!reason.includes(T));
    assert.ok(term.writes.every((w: string) => !w.includes(T)));
    stopAliveTimer(app);
  });

  test("https to a remote address with a token: one connect, carrying the token", async () => {
    resetFakeCapsuleScripts();
    const url = "https://door.example.com";
    const { app } = await launchApp({
      workdir: tempWorkdir(),
      url,
      urlDoorToken: resolveUrlDoorToken(url, { MURMUR_DOOR_TOKEN: T }, []),
    });
    await flush();
    assert.equal(getConnectCallCount(), 1);
    assert.equal(getLastConnectOptions()?.token, T);
    assert.equal(app.errorScreen, null);
    stopAliveTimer(app);
  });

  test("http to a remote address with no token is not refused by this check", async () => {
    resetFakeCapsuleScripts();
    const { app } = await launchApp({ workdir: tempWorkdir(), url: "http://203.0.113.7:9" });
    await flush();
    assert.equal(getConnectCallCount(), 1);
    assert.equal(app.errorScreen, null);
    stopAliveTimer(app);
  });
});

describe("a launch whose mur could not list, then a tokenless 401", () => {
  test("the error screen names the mur that could not list, not an empty record", async () => {
    resetFakeCapsuleScripts();
    const lines = ["The mur on $PATH, /m, could not answer `mur ps --json` (exit 2).", "  error: unexpected argument '--json' found"];
    scriptWatchError(new A2AUnauthorizedError("murmur.WatchSession", 401, "unauthenticated", undefined, false));
    const { app } = await launchApp({
      workdir: tempWorkdir(),
      recordDoorToken: async () => ({ kind: "cannot-list" as const, lines }),
    });
    await flush();
    assert.ok(app.errorScreen, "the error screen is up");
    const reason: string = app.errorScreen.reason;
    assert.ok(reason.includes("requires a door token, and nexus could not read it: mur could not list"), reason);
    assert.ok(reason.includes("(HTTP 401)"), reason);
    for (const line of lines) assert.ok(reason.split("\n").includes(line), reason);
    assert.ok(!reason.includes("holds none"), reason);
    stopAliveTimer(app);
  });
});

describe("Ctrl+C twice on an attached window stops the capsule through its door, with the token", () => {
  test("the door sees murmur.StopSession with Bearer T, and the process ends", async (t) => {
    t.mock.method(process, "exit", (() => {}) as never);
    resetFakeCapsuleScripts();
    const door = await startFakeDoor({ sessionId: "ses_auth", token: T });
    doors.push(door);
    const child = spawn(process.execPath, ["-e", "process.stdout.write('ready\\n'); setTimeout(() => {}, 60000)"], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    await new Promise<void>((resolve) => child.stdout!.on("data", () => resolve()));
    child.stdout!.destroy();
    child.unref();
    const pid = child.pid!;
    let processStart = processStartToken(pid);
    for (let i = 0; processStart === undefined && i < 100; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      processStart = processStartToken(pid);
    }
    assert.ok(processStart);

    const errors: string[] = [];
    t.mock.method(console, "error", (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });
    // What reaches the terminal, in order: the screen's stop, then each stderr write.
    const order: string[] = [];
    try {
      process.env.HOME = tempWorkdir();
      mur = installMurStub();
      mur.setRunning([
        runningCapsule({ session_id: "ses_auth", url: door.url.replace(/^http:\/\//, ""), pid, process_start: processStart }),
      ]);
      mur.setToken("ses_auth", T);
      const listed = (await listRunningCapsules()).get("ses_auth");
      assert.ok(listed && hasDoor(listed), "mur lists the capsule, with its door");
      const target = attachTarget(listed);
      const { app, tui } = await launchApp({ workdir: tempWorkdir(), attach: target });
      const realStop = tui.stop.bind(tui);
      t.mock.method(tui, "stop", () => {
        order.push("tui.stop");
        realStop();
      });
      t.mock.method(process.stderr, "write", ((chunk: unknown) => {
        order.push(String(chunk));
        return true;
      }) as never);
      await app.quit("stop");

      const stop = door.requests.find((r) => r.rpcMethod === "murmur.StopSession");
      assert.ok(stop, "the door was asked to stop the session");
      assert.equal(stop.authorization, `Bearer ${T}`);
      const deadline = Date.now() + 15_000;
      while (pidAlive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(pidAlive(pid), false, "the capsule process ended");
      const lineAt = order.findIndex((w) => /^stopped ses_auth: its door canceled no task; the process ended on SIGTERM\n$/.test(w));
      assert.ok(lineAt > 0, JSON.stringify(order));
      assert.ok(order.indexOf("tui.stop") >= 0 && order.indexOf("tui.stop") < lineAt, "written after the screen is gone");
      assert.ok(order.every((w) => !w.includes(T)), "the stop line never shows the token");
      assert.deepEqual(errors, [], "nothing goes through console.error");
      stopAliveTimer(app);
    } finally {
      if (processStartToken(pid) === processStart) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });
});
