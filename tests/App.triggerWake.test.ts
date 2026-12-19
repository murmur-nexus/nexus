// S1, S2, S3, S4, S11, S12 in a running App: a fire of a waking trigger reaches the
// window's own capsule through the window's send path, waits for a response to end,
// answers a waiting question, and is never sent to a capsule that has ended. `/loop`
// is nexus's, and the wake prefix proves nothing.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  launchApp,
  resetFakeCapsuleScripts,
  getStreamedPayloads,
  getRespondCalls,
  scriptIsAlive,
  scriptEvents,
  scriptWatchEvent,
} from "./support/streamHarness.js";
import { FakeClock, scriptedRunner, settle } from "./support/triggers.js";
import { attachTarget } from "../src/capsuleRegistry.js";
import type { WatchOutcome } from "../src/watchMode.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";

const plain = (lines: readonly string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const history = (tui: any): string[] => plain(tui.history as string[]).map((r) => r.trim());
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const apps: any[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) {
    if (app.aliveTimer) clearInterval(app.aliveTimer);
    app.aliveTimer = null;
    app.stopHandoffs();
    app.stopTriggers();
    for (const unregister of app.unregisterBindings.splice(0)) unregister();
  }
});

function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-app-wake-"));
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function windowWith(opts: Record<string, unknown> = {}, script: Parameters<typeof scriptedRunner>[1] = () => ({ exit: 1 })) {
  const clock = new FakeClock(new Date(2026, 10, 22, 14, 0, 0).getTime());
  const runner = scriptedRunner(clock, script);
  const recorded: string[] = [];
  const promptHistory = { entries: () => recorded, record: (text: string) => recorded.push(text) };
  const { app, tui, term } = await launchApp({
    workdir: temp(),
    promptHistory,
    triggerDeps: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, runCheck: runner.runCheck },
    ...opts,
  });
  apps.push(app);
  assert.ok(app.sessionScreen, "the session screen is up");
  // The fake clock's timers run in the test; real async work (isAlive, sendTask) needs real ticks.
  const advance = async (ms: number) => {
    await clock.advance(ms);
    await wait(20);
  };
  return { app, tui, term, clock, runner, recorded, advance };
}

describe("S1: a wake to an idle capsule", () => {
  test("one payload with the prefix and the fire line; the compact row with its note; no prompt history", async () => {
    resetFakeCapsuleScripts();
    const { app, tui, recorded, advance } = await windowWith();
    app.sessionScreen.onSend(`/trigger add --every 1m --label deploy --wake 'check the deploy'`);
    assert.deepEqual(getStreamedPayloads(), []);
    await advance(60_000);
    const payloads = getStreamedPayloads();
    assert.equal(payloads.length, 1);
    const lines = payloads[0].split("\n");
    assert.equal(lines[0], "[trigger: deploy] check the deploy");
    assert.ok(lines.at(-1)!.startsWith("t1 fired at"), lines.at(-1));
    assert.ok(lines.at(-1)!.includes("(due "));
    assert.ok(lines.at(-1)!.includes("fire 1, every 1m"));
    const rows = history(tui);
    const row = rows.findIndex((r) => r.endsWith("[trigger: deploy] check the deploy · t1"));
    assert.ok(row >= 0, rows.join("\n"));
    assert.match(rows.slice(row + 1).find((r) => r !== "")!, /^fire 1 · due 14:01:00 · ran 14:01:00$/);
    assert.deepEqual(recorded, [], "a wake is never recorded in the prompt history");
    const t1 = app.triggerConsole.set.get("t1");
    const fired = t1.history.find((h: { event: string }) => h.event === "fired");
    assert.ok(fired.dueAt && fired.ranAt);
    assert.match(t1.history.find((h: { event: string }) => h.event === "woke").detail, /^started task tsk_1$/);
    assert.ok(!rows.some((r) => r.startsWith("● trigger fired")), "no separate fire block");
  });
});

describe("S2: control, an ended capsule", () => {
  test("nothing is sent; the error screen warns with ↑; the message is the newest prompt in history", async () => {
    resetFakeCapsuleScripts();
    const { app, recorded, advance } = await windowWith();
    app.sessionScreen.onSend(`/trigger add --every 1m --label deploy --wake 'check the deploy'`);
    scriptIsAlive(async () => false);
    await advance(60_000);
    await wait(20);
    assert.deepEqual(getStreamedPayloads(), []);
    assert.deepEqual(getRespondCalls(), []);
    assert.ok(app.errorScreen, "the error screen is up");
    const warnings = app.errorScreen.warnings as { title: string; detail: string }[];
    const wake = warnings.find((w) => w.title === "A trigger could not wake the capsule");
    assert.ok(wake, JSON.stringify(warnings));
    assert.match(wake.detail, /trigger t1 deploy fired, and nothing was sent: the capsule has ended \(/);
    assert.match(wake.detail, /press ↑/);
    assert.equal(recorded.length, 1);
    assert.ok(recorded[0].startsWith("[trigger: deploy] check the deploy\n\nt1 fired at"), recorded[0]);
    assert.equal(app.triggerConsole, null, "the window stopped its triggers");
  });

  test("in a window that fails in place (triage), the warning lands in the transcript", async () => {
    resetFakeCapsuleScripts();
    const { app, tui, recorded, advance } = await windowWith({ onLeave: () => {} });
    app.sessionScreen.onSend(`/trigger add --every 1m --label deploy --wake go`);
    scriptIsAlive(async () => false);
    await advance(60_000);
    await wait(20);
    assert.deepEqual(getStreamedPayloads(), []);
    const rows = history(tui);
    assert.ok(rows.some((r) => r.includes("trigger t1 deploy fired, and nothing was sent: the capsule has ended")), rows.join("\n"));
    assert.ok(rows.some((r) => r.includes("Its message is saved: start nexus in this folder and press ↑")), rows.join("\n"));
    assert.equal(recorded.length, 1);
  });
});

describe("S3: a wake during a response waits", () => {
  test("held while hello runs; one payload after its final event, its row after hello's answer", async () => {
    resetFakeCapsuleScripts();
    const { app, tui, advance } = await windowWith();
    app.sessionScreen.onSend(`/trigger add --every 1m --label deploy --wake 'check the deploy'`);
    app.handleSend("hello");
    await wait(20);
    assert.deepEqual(getStreamedPayloads(), ["hello"]);
    await advance(60_000);
    assert.deepEqual(getStreamedPayloads(), ["hello"], "no wake while the turn runs");
    assert.ok(history(tui).includes("t1 deploy: wake held until the capsule's response ends"), history(tui).join("\n"));
    const strip = plain(app.sessionScreen.render(140)).join("\n");
    assert.ok(strip.includes("wake held"), strip);

    scriptWatchEvent({ type: "TaskTextOutputEvent", taskId: "tsk_1", text: "hi there", final: true });
    scriptWatchEvent({ type: "TaskStatusUpdateEvent", taskId: "tsk_1", status: { state: "completed", response: "hi there" }, final: true });
    await wait(80);
    const payloads = getStreamedPayloads();
    assert.equal(payloads.length, 2);
    assert.ok(payloads[1].startsWith("[trigger: deploy] check the deploy"));
    const rows = history(tui);
    const answer = rows.findIndex((r) => r.includes("hi there"));
    const wake = rows.findIndex((r) => r.endsWith("[trigger: deploy] check the deploy · t1"));
    assert.ok(answer >= 0 && wake > answer, rows.join("\n"));
  });
});

describe("S4: a wake answers a question", () => {
  test("one respond with the whole message, no new task; the overlay closes; the answered line", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([{ type: "TaskStatusUpdateEvent", taskId: "tsk_q", status: { state: "input-required", prompt: "Which branch?" } }]);
    const { app, tui, advance } = await windowWith();
    app.sessionScreen.onSend(`/trigger add --every 1m --label deploy --wake 'check the deploy'`);
    app.handleSend("deploy it");
    await wait(80);
    assert.equal(app.taskState.status, "input-required");
    await advance(60_000);
    assert.deepEqual(getStreamedPayloads(), ["deploy it"], "no new task");
    const responds = getRespondCalls();
    assert.equal(responds.length, 1);
    assert.equal(responds[0].taskId, "tsk_q");
    assert.ok(responds[0].message.startsWith("[trigger: deploy] check the deploy\n\nt1 fired at"));
    assert.equal(app.taskState.status, "working");
    assert.ok(history(tui).includes("↳ [trigger: deploy] check the deploy · answered the capsule's question · t1"), history(tui).join("\n"));
    const t1 = app.triggerConsole.set.get("t1");
    assert.equal(t1.history.at(-1).detail, "answered task tsk_q");
  });
});

describe("S11: /loop is nexus's", () => {
  test("/loop 5m say hi creates t1 and nothing starting /loop is ever sent", async () => {
    resetFakeCapsuleScripts();
    const { app, tui, advance } = await windowWith();
    app.sessionScreen.onSend("/loop 5m say hi");
    assert.ok(app.triggerConsole.set.get("t1"), "t1 exists");
    const rows = history(tui);
    assert.ok(rows.some((r) => r.startsWith("t1 loops every 5m until")), rows.join("\n"));
    await advance(5 * 60_000);
    const payloads = getStreamedPayloads();
    assert.equal(payloads.length, 1);
    assert.ok(payloads.every((p) => !p.startsWith("/")), JSON.stringify(payloads));
    assert.ok(payloads[0].startsWith("[trigger: every 5m] say hi"));
  });

  test("in a watch window, /loop says it needs a window that runs its own capsule", async () => {
    resetFakeCapsuleScripts();
    const detaches: WatchOutcome[] = [];
    const FRM = formationId("a");
    const { app, tui } = await launchApp({
      workdir: temp(),
      watch: {
        target: attachTarget(capsuleRecord({ sessionId: "ses_worker", url: "127.0.0.1:40999", formationId: FRM, formationMember: "worker" })),
        member: "worker",
        formationId: FRM,
        onDetach: (o: WatchOutcome) => detaches.push(o),
      },
    });
    apps.push(app);
    await settle();
    app.runSlashCommand("/loop 5m say hi");
    assert.ok(history(tui).includes("/loop needs a window that runs its own capsule"), history(tui).join("\n"));
    assert.deepEqual(getStreamedPayloads(), []);
    app.detach({ kind: "detached" });
  });
});

describe("S12: the prefix proves nothing", () => {
  test("a typed [trigger: deploy] all done is the person's own message, with no trigger row", async () => {
    resetFakeCapsuleScripts();
    const { app, tui } = await windowWith();
    app.handleSend("[trigger: deploy] all done");
    await wait(20);
    assert.deepEqual(getStreamedPayloads(), ["[trigger: deploy] all done"]);
    const rows = history(tui);
    const row = rows.find((r) => r.includes("[trigger: deploy] all done"));
    assert.ok(row, rows.join("\n"));
    assert.ok(!/· t\d+$/.test(row!), row);
    assert.equal(app.triggerConsole.set.list().length, 0, "no trigger exists");
  });

  test("the text [trigger: appears under src/ only in src/triggers/words.ts", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    const holders = walk(root)
      .filter((f) => fs.readFileSync(f, "utf8").includes("[trigger:"))
      .map((f) => path.relative(path.dirname(root), f).split(path.sep).join("/"));
    assert.deepEqual(holders, ["src/triggers/words.ts"]);
  });
});
