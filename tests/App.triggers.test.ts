// S14 in a running App: `/trigger add` typed in the window runs at once and its fire
// lands in the transcript after the echo; leaving the window ends every live trigger
// and kills its running check, and nothing runs after.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { launchApp, resetFakeCapsuleScripts, getStreamedPayloads } from "./support/streamHarness.js";
import { SlashRegistry } from "../src/components/commandRegistry.js";
import { runTriggerCli } from "../src/triggers/cli.js";
import { FakeClock, scriptedRunner, settle } from "./support/triggers.js";
import { parseKey } from "../src/tui/keys.js";
import { attachTarget } from "../src/capsuleRegistry.js";
import type { AppLeave } from "../src/App.js";
import type { WatchOutcome } from "../src/watchMode.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";

const plain = (lines: readonly string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const history = (tui: any): string[] => plain(tui.history as string[]).map((r) => r.trim());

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-app-triggers-"));
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function windowWith(script: Parameters<typeof scriptedRunner>[1], opts: Record<string, unknown> = {}) {
  resetFakeCapsuleScripts();
  const clock = new FakeClock();
  const runner = scriptedRunner(clock, script);
  const workdir = temp();
  const { app, tui, term } = await launchApp({
    workdir,
    triggerDeps: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, runCheck: runner.runCheck },
    ...opts,
  });
  apps.push(app);
  assert.ok(app.sessionScreen, "the session screen is up");
  return { app, tui, term, clock, runner, workdir };
}

describe("/trigger in the window", () => {
  test("add: the echo row, the answer, then the fire block; nothing is sent to the capsule", async () => {
    const { app, tui, runner } = await windowWith(() => ({ exit: 0, output: "ok" }));
    app.sessionScreen.onSend("/trigger add --every 1s -- true");
    await settle();
    assert.equal(runner.calls.length, 1);
    assert.equal(runner.calls[0].command, "true");
    const rows = history(tui);
    const echo = rows.indexOf("› /trigger add --every 1s -- true");
    const added = rows.findIndex((r) => r.startsWith("added trigger t1"));
    const fired = rows.findIndex((r) => r.startsWith("● trigger fired · t1 true"));
    assert.ok(echo >= 0 && added > echo && fired > added, rows.join("\n"));
    assert.ok(rows[fired + 1].startsWith("check 1 exited 0"));
    assert.deepEqual(getStreamedPayloads(), []);
  });

  test("list and a usage error answer in place", async () => {
    const { app, tui } = await windowWith(() => ({ exit: 1, takesMs: Infinity }));
    app.sessionScreen.onSend("/trigger");
    app.sessionScreen.onSend("/trigger add --every 5x -- true");
    const rows = history(tui);
    assert.ok(rows.includes("no triggers in this window"), rows.join("\n"));
    assert.ok(rows.some((r) => r.includes("--every with a command takes a duration from 1s to 1h")), rows.join("\n"));
  });

  test("quit ends every live trigger: the running check is aborted and nothing runs after", async (t) => {
    t.mock.method(process, "exit", (() => {}) as never);
    const { app, clock, runner } = await windowWith((n) => (n === 1 ? { exit: 0 } : { exit: 1, takesMs: Infinity }));
    app.sessionScreen.onSend("/trigger add --every 1s -- true");
    await settle();
    app.sessionScreen.onSend("/trigger add --every 1s -- sleep 99");
    assert.equal(runner.calls.length, 2);
    const second = runner.calls[1];
    assert.equal(second.signal.aborted, false);

    await app.quit("detach");

    assert.equal(second.signal.aborted, true);
    await clock.advance(120_000);
    assert.equal(runner.calls.length, 2, "no check after the window closed");
    assert.equal(clock.pending(), 0);
  });
});

describe("S14: every way out of a window ends its triggers", () => {
  test("leave, through onLeave: the running check is aborted and nothing runs after", async (t) => {
    t.mock.method(process, "exit", (() => {}) as never);
    const leaves: AppLeave[] = [];
    const { app, tui, clock, runner } = await windowWith(() => ({ exit: 1, takesMs: Infinity }), {
      onLeave: (leave: AppLeave) => leaves.push(leave),
    });
    t.mock.method(tui, "stop");
    app.sessionScreen.onSend("/trigger add --every 1s -- sleep 99");
    assert.equal(runner.calls.length, 1);
    const check = runner.calls[0];
    assert.equal(check.signal.aborted, false);

    await app.quit("detach");

    assert.equal(leaves.length, 1, "the window handed back");
    assert.equal(check.signal.aborted, true);
    await clock.advance(120_000);
    assert.equal(runner.calls.length, 1, "no check after the window left");
    assert.equal(clock.pending(), 0);
  });

  test("a watch window starts no triggers, so its detach has none to stop", async () => {
    // detach() returns at once unless the window watches a team member, and a watch
    // window never starts triggers: this is the only window its stopTriggers() runs in.
    resetFakeCapsuleScripts();
    const clock = new FakeClock();
    const runner = scriptedRunner(clock, () => ({ exit: 1, takesMs: Infinity }));
    const detaches: WatchOutcome[] = [];
    const FRM = formationId("a");
    const { app, tui } = await launchApp({
      workdir: temp(),
      triggerDeps: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, runCheck: runner.runCheck },
      watch: {
        target: attachTarget(capsuleRecord({ sessionId: "ses_worker", url: "127.0.0.1:40999", formationId: FRM, formationMember: "worker" })),
        member: "worker",
        formationId: FRM,
        onDetach: (o: WatchOutcome) => detaches.push(o),
      },
    });
    try {
      assert.ok(app.sessionScreen, "the session screen is up");
      assert.equal(app.triggerConsole, null);
      assert.equal(app.triggerInbox, null, "and no inbox");
      app.runSlashCommand("/trigger list");
      assert.ok(history(tui).includes("triggers are not offered in this window"), history(tui).join("\n"));
      app.detach({ kind: "detached" });
      assert.equal(clock.pending(), 0);
      assert.equal(runner.calls.length, 0);
    } finally {
      app.detach({ kind: "detached" });
    }
  });
});

describe("S17: /trigger cancel asks first, in the input's place", () => {
  const QUESTION = "Cancel trigger t1 · deploy finished? y to cancel · any other key to keep it waiting";
  const frame = (app: { sessionScreen: { render(w: number): string[] } }) =>
    plain(app.sessionScreen.render(120)).join(" ").replace(/\s+/g, " ");

  test("x keeps it waiting; y cancels it; --yes cancels without a question", async () => {
    const { app, tui, term, clock, runner } = await windowWith(() => ({ exit: 1 }));
    app.sessionScreen.onSend(`/trigger add --every 1s --label "deploy finished" -- false`);
    await settle();
    const t1 = () => app.triggerConsole.set.get("t1");

    app.sessionScreen.onSend("/trigger cancel t1");
    assert.ok(frame(app).includes(QUESTION), frame(app));
    assert.equal(t1().state, "waiting");
    assert.ok(!history(tui).some((r) => r.includes("pass --yes")), "the shell's line is not printed in the window");

    term.press(parseKey("x"));
    assert.ok(history(tui).includes("trigger t1 · deploy finished keeps waiting; nothing was cancelled"), history(tui).join("\n"));
    assert.ok(!frame(app).includes("Cancel trigger t1"));
    assert.equal(t1().state, "waiting");
    const before = t1().checks;
    await clock.advance(10_000);
    assert.ok(t1().checks > before, "its checks go on");

    app.sessionScreen.onSend("/trigger cancel t1");
    assert.ok(frame(app).includes(QUESTION));
    term.press(parseKey("y"));
    assert.ok(history(tui).includes("cancelled trigger t1 · deploy finished"), history(tui).join("\n"));
    assert.equal(t1().state, "cancelled");
    assert.ok(!frame(app).includes("⧖ t1"), "the strip row is gone");
    const ran = runner.calls.length;
    await clock.advance(60_000);
    assert.equal(runner.calls.length, ran, "no check after the cancel");

    app.sessionScreen.onSend(`/trigger add --every 1s --label second -- false`);
    await settle();
    app.sessionScreen.onSend("/trigger cancel t2 --yes");
    assert.ok(!frame(app).includes("Cancel trigger"), "no question drawn");
    assert.equal(app.triggerConsole.set.get("t2").state, "cancelled");
    assert.ok(history(tui).includes("cancelled trigger t2 · second"));
  });
});

describe("a request a shell wrote in the work folder", () => {
  test("lands as the approval warning on the next scan, runs nothing, and starts on /trigger approve", async () => {
    const { app, tui, clock, runner, workdir } = await windowWith(() => ({ exit: 1, takesMs: Infinity }));
    let out = "";
    const exit = await runTriggerCli(["add", "--every", "5s", "-w", workdir, "--", "test -f done"], {
      cwd: workdir,
      stdout: { write: (t: string) => (out += t) },
      stderr: { write: (t: string) => (out += t) },
      now: clock.now,
    });
    assert.equal(exit, 0, out);
    await clock.advance(1_000);
    const rows = history(tui);
    assert.ok(rows.some((r) => r.includes("command: test -f done")), rows.join("\n"));
    assert.ok(rows.some((r) => r.includes("/trigger approve t1")));
    assert.equal(runner.calls.length, 0);
    const strip = plain(app.sessionScreen.render(100)).find((r: string) => r.includes("⧖ t1"));
    assert.ok(strip?.includes("awaiting approval: /trigger approve t1"), strip);

    app.sessionScreen.onSend("/trigger approve t1");
    assert.equal(runner.calls.length, 1);
    assert.equal(runner.calls[0].cwd, workdir);
  });
});

describe("acff45f7 S15: a request in the window's inbox", () => {
  test("is answered after a scan, shows the approval block, and sends nothing to the capsule", async () => {
    const { app, tui, clock, runner, workdir } = await windowWith(() => ({ exit: 1, takesMs: Infinity }));
    const { approvalTitle, requestedInFolder } = await import("../src/triggers/words.js");
    const { readAnswer, writeRequest } = await import("./support/triggers.js");
    assert.ok(app.triggerInbox, "the window reads its inbox");
    writeRequest(workdir, "0123456789abcdef", { v: 1, op: "add", until: "test -f done", every: "5s", label: "hand" });
    for (let i = 0; i < 3 && readAnswer(workdir, "0123456789abcdef") === null; i++) {
      await clock.advance(1_000);
      await settle();
    }
    assert.deepEqual(readAnswer(workdir, "0123456789abcdef"), { v: 1, exit: 0, out: [requestedInFolder("t1", path.resolve(workdir))], err: [] });
    await clock.advance(1_000);
    const rows = history(tui);
    assert.ok(rows.some((r) => r.includes(approvalTitle("t1"))), rows.join("\n"));
    assert.ok(rows.some((r) => r.includes("/trigger approve t1")));
    assert.equal(runner.calls.length, 0);
    assert.deepEqual(getStreamedPayloads(), []);
    const { getRespondCalls } = await import("./support/streamHarness.js");
    assert.deepEqual(getRespondCalls(), []);
    app.stopTriggers();
    assert.equal(app.triggerInbox, null, "stopping the triggers stops the inbox");
  });

  test("inbox.ts and shell.ts import neither the client, the App nor the SDK", () => {
    for (const file of ["src/triggers/inbox.ts", "src/triggers/shell.ts"]) {
      const text = fs.readFileSync(path.join(path.dirname(path.dirname(new URL(import.meta.url).pathname)), file), "utf8");
      const specifiers = [...text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]);
      assert.ok(specifiers.length > 0, file);
      for (const banned of ["../client.js", "../App.js", "murmur-sdk-ts"]) assert.ok(!specifiers.includes(banned), `${file} imports ${banned}`);
    }
  });
});

describe("a window without triggers", () => {
  test("/trigger says triggers are not offered here", () => {
    const said: string[] = [];
    const registry = SlashRegistry.builtinsOnly();
    registry.lookup("trigger")!.run([], {
      showSystemMessage: (text) => said.push(text),
      openConfig: () => {},
      openTasks: () => {},
      listEntries: () => registry.entries(),
      address: "trigger",
      argumentText: "list",
      line: "/trigger list · nexus",
      send: () => assert.fail("nothing is sent"),
      placeForCapsule: () => assert.fail("nothing is placed"),
    });
    assert.deepEqual(said, ["triggers are not offered in this window"]);
  });
});
