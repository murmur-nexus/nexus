// Open turns through a real App: a turn in flight is saved as it goes, leaves the open
// file once it settles, and a later window on the same conversation adopts it (same
// capsule) or shows it as interrupted (the capsule has ended). Windows with a
// conversation record, and watch windows, never touch the file.
import { test, describe, after, afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  launchApp,
  resetFakeCapsuleScripts,
  scriptEvents,
  scriptWatchEvent,
  scriptGetTask,
  getGetTaskCalls,
  type FakeEvent,
} from "./support/streamHarness.js";
import { saveOpenTurns } from "../src/openTurns.js";
import type { OpenTurn } from "../src/openTurns.js";
import { presentationHistoryMessages, savePresentationHistory } from "../src/presentationHistory.js";
import type { DisplayItem, Message } from "../src/state.js";
import type { Conversation } from "../src/client.js";
import { attachTarget } from "../src/capsuleRegistry.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";

const SESSION = "session-abcdef0123456789";
const GAP_LINE = (taskId: string) =>
  `Some of what task ${taskId} did while no window was open is no longer held by the capsule, so steps may be missing here.`;

const PLAIN = `name: local/open-turns-test
version: 0.1.0
lifecycle:
  conversation: threaded
  task_acceptance: queue
  after_task: sleep
inference:
  model: m
`;

const scratch: string[] = [];
after(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const apps: any[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) {
    if (app.aliveTimer) clearInterval(app.aliveTimer);
    app.aliveTimer = null;
    if (app.opts.watch) {
      app.detach({ kind: "detached" });
      continue;
    }
    // What leave() does to the open turns, without leaving: no timer or exit flush outlives the test.
    app.openTurnsClosed = true;
    if (app.openTurnSaveTimer) clearTimeout(app.openTurnSaveTimer);
    if (app.adoptCheckTimer) clearTimeout(app.adoptCheckTimer);
    app.unregisterExitFlush?.();
    for (const queue of app.taskQueues.values()) queue.close();
    app.taskQueues.clear();
    app.sessionScreen?.stopTimers();
    for (const unregister of app.unregisterBindings.splice(0)) unregister();
  }
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

function newWorkdir(): string {
  return tempDir("nexus-open-turns-work-");
}

async function open(workdir: string, opts: Record<string, unknown> = {}) {
  const dir = tempDir("nexus-open-turns-");
  const manifestPath = path.join(dir, "murmur.yaml");
  fs.writeFileSync(manifestPath, PLAIN);
  const launched = await launchApp({ workdir, manifestPath, ...opts });
  apps.push(launched.app);
  return launched;
}

// Captured before any test mocks timers, so waiting still takes real time under t.mock.timers.
const realSetTimeout = globalThis.setTimeout;
const wait = (ms: number) => new Promise((resolve) => realSetTimeout(resolve, ms));
const plain = (lines: readonly string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const transcript = (tui: any): string => plain(tui.history as string[]).map((r) => r.trim()).join(" ").replace(/\s+/g, " ");

function openFile(workdir: string, contextId: string): string {
  return path.join(workdir, ".murmur", "nexus-history", `${contextId.replace(/[^a-zA-Z0-9_-]/g, "_")}-open-turns.json`);
}
function historyFile(workdir: string, contextId: string): string {
  return path.join(workdir, ".murmur", "nexus-history", `${contextId.replace(/[^a-zA-Z0-9_-]/g, "_")}-presentation-history.json`);
}
function readOpen(workdir: string, contextId: string): { version: number; contextId: string; turns: OpenTurn[] } | null {
  try {
    return JSON.parse(fs.readFileSync(openFile(workdir, contextId), "utf8"));
  } catch {
    return null;
  }
}

async function until(check: () => boolean, ms: number, step = 10): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await wait(step);
  }
  return check();
}

const text = (content: string, complete = true): DisplayItem => ({ kind: "text", content, complete });
const tool = (summary: string): DisplayItem => ({ kind: "tool", source: "shell", summary, fenceSource: undefined, outcome: undefined });
const status = (taskId: string, state: string, final = false, extra: Record<string, unknown> = {}): FakeEvent =>
  ({ type: "TaskStatusUpdateEvent", taskId, status: { state, ...extra }, final });
const textEvent = (taskId: string, t: string, final = true): FakeEvent => ({ type: "TaskTextOutputEvent", taskId, text: t, final });
const shell = (taskId: string, summary: string, id: string): FakeEvent =>
  ({ type: "TaskArtifactUpdateEvent", taskId, artifact: { tool_name: "shell", content: summary, tool_call_id: id } });

function openTurn(overrides: Partial<OpenTurn> = {}): OpenTurn {
  return {
    taskId: "tsk_live",
    sessionId: SESSION,
    userText: "build it",
    state: "running",
    items: [text("Planning"), tool("$ ls")],
    startedAt: Date.now() - 5_000,
    savedAt: Date.now() - 1_000,
    ...overrides,
  };
}

/** What each message shows, in order: `user:<text>` or `agent:<taskId>:<state>:<item contents>`. */
function shape(messages: readonly Message[]): string[] {
  return messages.map((m) =>
    m.role === "user"
      ? `user:${m.text}`
      : `agent:${m.taskId}:${m.interrupted ? "interrupted" : m.finalState}:${m.items.map((i) => (i.kind === "tool" ? i.summary : i.kind === "pending" ? "pending" : i.content)).join("|")}`,
  );
}

function savedHello(workdir: string, contextId: string): void {
  savePresentationHistory(workdir, contextId, [
    { id: "u-1", role: "user", text: "hello" },
    { id: "a-t0", role: "agent", taskId: "t0", finalState: "completed", items: [text("hi there")] },
  ]);
}

describe("saving open turns as they go", () => {
  test("an open turn is written within a second of an item settling, before the window leaves", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([
      { type: "TaskStatusUpdateEvent", taskId: "tsk_s1", status: { state: "working" }, final: false },
      { type: "TaskTextOutputEvent", taskId: "tsk_s1", text: "Looking at it", final: true },
      { type: "TaskArtifactUpdateEvent", taskId: "tsk_s1", artifact: { tool_name: "shell", content: "$ ls\nsrc", tool_call_id: "c1" } },
      { type: "TaskToolCallStartedEvent", taskId: "tsk_s1", toolCallId: "c2", toolName: "shell" },
    ]);
    const workdir = newWorkdir();
    const { app } = await open(workdir);
    const contextId: string = app.conversationId;
    const sentAt = Date.now();
    app.handleSend("do it");
    const written = await until(() => {
      const body = readOpen(workdir, contextId);
      return body?.turns[0]?.state === "running" && body.turns[0].items.length === 2;
    }, 1500);
    assert.ok(written, `open file after ${Date.now() - sentAt} ms: ${JSON.stringify(readOpen(workdir, contextId))}`);
    const body = readOpen(workdir, contextId)!;
    assert.equal(body.version, 1);
    assert.equal(body.contextId, contextId);
    assert.equal(body.turns.length, 1);
    const [turn] = body.turns;
    assert.equal(turn!.taskId, "tsk_s1");
    assert.equal(turn!.sessionId, SESSION);
    assert.equal(turn!.userText, "do it");
    assert.equal(turn!.state, "running");
    assert.ok(!turn!.items.some((i) => i.kind === "pending"), "no pending item is saved");
    assert.deepEqual(turn!.items.map((i) => (i.kind === "tool" ? i.summary : i.kind === "pending" ? "" : i.content)), ["Looking at it", "$ ls\nsrc"]);
    assert.equal(typeof turn!.startedAt, "number");
    assert.ok(!fs.existsSync(historyFile(workdir, contextId)), "nothing settled, so no history is written");
    assert.equal(fs.statSync(openFile(workdir, contextId)).mode & 0o777, 0o600);
  });

  test("open turns are written at most once per second, and a settled turn leaves the open file", async (t: TestContext) => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    const workdir = newWorkdir();
    const { app } = await open(workdir);
    const contextId: string = app.conversationId;
    const writes: number[] = [];
    const rename = fs.renameSync;
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to).endsWith("-open-turns.json")) writes.push(Date.now());
      return rename(from, to);
    });
    const started = Date.now();
    app.handleSend("stream a lot");
    await wait(5);
    for (let i = 0; i < 50; i++) {
      scriptWatchEvent(textEvent("tsk_1", `chunk ${i} `, false));
      await wait(50);
    }
    // The last request is written within a second of being made.
    await wait(1100);
    const elapsed = Date.now() - started;
    assert.ok(writes.length >= 3, `writes: ${writes.length}`);
    assert.ok(writes.length <= Math.ceil(elapsed / 1000) + 1, `${writes.length} writes in ${elapsed} ms`);
    for (let i = 1; i < writes.length; i++) {
      assert.ok(writes[i]! - writes[i - 1]! >= 990, `writes ${i - 1} and ${i} were ${writes[i]! - writes[i - 1]!} ms apart`);
    }
    const body = readOpen(workdir, contextId)!;
    assert.match(String((body.turns[0]!.items[0] as { content: string }).content), /^chunk 0 chunk 1 .*chunk 49 $/);

    scriptWatchEvent(status("tsk_1", "completed", true));
    assert.ok(await until(() => !fs.existsSync(openFile(workdir, contextId)), 200), "the settled turn leaves the open file");
    const history = presentationHistoryMessages(workdir, contextId);
    const settled = shape(history ?? []);
    assert.equal(settled.length, 2, JSON.stringify(settled));
    assert.equal(settled[0], "user:stream a lot");
    assert.match(settled[1]!, /^agent:tsk_1:completed:chunk 0 chunk 1 .*chunk 49 $/);
  });
});

describe("adopting open turns on reattach", () => {
  test("reattach adopts a running turn: the replay renders it and settles it", async () => {
    resetFakeCapsuleScripts();
    const workdir = newWorkdir();
    savedHello(workdir, "ctx_adopt");
    saveOpenTurns(workdir, "ctx_adopt", [openTurn()]);
    // The door's buffer still holds the whole turn: it replays from its start.
    scriptWatchEvent(status("tsk_live", "working"));
    scriptWatchEvent(textEvent("tsk_live", "Planning"));
    scriptWatchEvent(shell("tsk_live", "$ ls", "c1"));
    scriptWatchEvent(shell("tsk_live", "$ make", "c2"));
    scriptWatchEvent(textEvent("tsk_live", "Done"));
    scriptWatchEvent(status("tsk_live", "completed", true, { response: "Done" }));

    const { app, tui } = await open(workdir, { resume: { sessionId: "ses_prev", contextId: "ctx_adopt" } });
    assert.ok(await until(() => app.messages.length === 4, 1000), JSON.stringify(shape(app.messages)));
    assert.deepEqual(shape(app.messages), [
      "user:hello",
      "agent:t0:completed:hi there",
      "user:build it",
      "agent:tsk_live:completed:Planning|$ ls|$ make|Done",
    ]);
    assert.equal(app.messages[2].id, "history-open-u-tsk_live");
    const shown = transcript(tui);
    assert.ok(!shown.includes("── task"), shown);
    assert.ok(!shown.includes("steps may be missing"), shown);
    // The steps fold behind one summary line once the turn settles; the answer follows the prompt.
    assert.ok(shown.indexOf("build it") < shown.indexOf("Done"), shown);
    // Settled: saved to the history, gone from the open file, and the door never asked.
    assert.ok(!fs.existsSync(openFile(workdir, "ctx_adopt")));
    assert.deepEqual(shape(presentationHistoryMessages(workdir, "ctx_adopt") ?? []).slice(2), [
      "user:build it",
      "agent:tsk_live:completed:Planning|$ ls|$ make|Done",
    ]);
    app.checkAdoptedTasks();
    assert.deepEqual(getGetTaskCalls(), []);
    assert.equal(app.sendsInFlight, 0);
  });

  test("an adopted running turn shows its saved steps before any event arrives", async () => {
    resetFakeCapsuleScripts();
    const workdir = newWorkdir();
    saveOpenTurns(workdir, "ctx_seed", [openTurn()]);
    const { app } = await open(workdir, { resume: { sessionId: "ses_prev", contextId: "ctx_seed" } });
    assert.equal(app.taskState.status, "working");
    assert.equal(app.currentTaskId, "tsk_live");
    assert.deepEqual(shape(app.messages), ["user:build it"]);
    const live = app.sessionScreen.render(120).join("\n");
    assert.match(live, /Planning/);
    // The file is rewritten as this window's, holding the adopted turn.
    assert.deepEqual(readOpen(workdir, "ctx_seed")!.turns.map((turn) => [turn.taskId, turn.state]), [["tsk_live", "running"]]);
  });

  test("reattach adopts queued turns: they run in order after the running one", async () => {
    resetFakeCapsuleScripts();
    const workdir = newWorkdir();
    saveOpenTurns(workdir, "ctx_queue", [
      openTurn({ taskId: "tsk_a", userText: "first", items: [text("A is work", false)] }),
      openTurn({ taskId: "tsk_b", userText: "second", state: "queued", items: [], startedAt: undefined }),
      openTurn({ taskId: "tsk_c", userText: "third", state: "queued", items: [], startedAt: undefined }),
    ]);
    scriptWatchEvent(textEvent("tsk_a", "A is work", false));
    scriptWatchEvent(textEvent("tsk_a", "ing", true));
    scriptWatchEvent(status("tsk_a", "completed", true));
    scriptWatchEvent(status("tsk_b", "working"));
    scriptWatchEvent(textEvent("tsk_b", "B done"));
    scriptWatchEvent(status("tsk_b", "completed", true));

    const { app } = await open(workdir, { resume: { sessionId: "ses_prev", contextId: "ctx_queue" } });
    assert.ok(await until(() => app.messages.length === 4, 1000), JSON.stringify(shape(app.messages)));
    assert.deepEqual(shape(app.messages), [
      "user:first",
      "agent:tsk_a:completed:A is working",
      "user:second",
      "agent:tsk_b:completed:B done",
    ]);
    // The third is still queued on the capsule, and waits in the strip until it starts.
    assert.deepEqual(app.queuedSends.map((q: { text: string }) => q.text), ["third"]);
    assert.deepEqual(readOpen(workdir, "ctx_queue")!.turns.map((turn) => [turn.taskId, turn.state]), [["tsk_c", "queued"]]);

    scriptWatchEvent(status("tsk_c", "working"));
    scriptWatchEvent(textEvent("tsk_c", "C done"));
    scriptWatchEvent(status("tsk_c", "completed", true));
    assert.ok(await until(() => app.messages.length === 6, 1000), JSON.stringify(shape(app.messages)));
    assert.deepEqual(shape(app.messages).slice(4), ["user:third", "agent:tsk_c:completed:C done"]);
    assert.deepEqual(app.queuedSends, []);
    assert.ok(!fs.existsSync(openFile(workdir, "ctx_queue")));
    assert.equal(app.sendsInFlight, 0);
  });

  test("an adopted turn whose replay does not overlap says some steps may be missing", async () => {
    resetFakeCapsuleScripts();
    const workdir = newWorkdir();
    saveOpenTurns(workdir, "ctx_gap", [openTurn({ taskId: "tsk_g", items: [text("early")] })]);
    // The door dropped everything the window saw: its replay starts later.
    scriptWatchEvent(shell("tsk_g", "$ late", "c9"));
    scriptWatchEvent(textEvent("tsk_g", "finished"));
    scriptWatchEvent(status("tsk_g", "completed", true));

    const { app, tui } = await open(workdir, { resume: { sessionId: "ses_prev", contextId: "ctx_gap" } });
    assert.ok(await until(() => app.messages.length === 2, 1000), JSON.stringify(shape(app.messages)));
    assert.deepEqual(shape(app.messages), ["user:build it", "agent:tsk_g:completed:early|$ late|finished"]);
    const shown = transcript(tui);
    assert.equal(shown.split(GAP_LINE("tsk_g")).length - 1, 1, shown);
  });
});

describe("asking the door about an adopted turn with no replay", () => {
  async function adoptSilent(t: TestContext, contextId: string, opts: Record<string, unknown> = {}) {
    resetFakeCapsuleScripts();
    const workdir = newWorkdir();
    saveOpenTurns(workdir, contextId, [openTurn({ taskId: "tsk_q", items: [text("Planning"), tool("$ ls")] })]);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const launched = await open(workdir, { resume: { sessionId: "ses_prev", contextId }, ...opts });
    return { ...launched, workdir };
  }

  test("with no replay, the door is asked once after 3 s", async (t) => {
    // completed: the turn settles with the door's answer, and says steps may be missing.
    {
      const { app, tui, workdir } = await adoptSilent(t, "ctx_door_done");
      scriptGetTask(async () => ({ state: "completed", response: "All built." }));
      t.mock.timers.tick(2_999);
      await wait(0);
      assert.deepEqual(getGetTaskCalls(), [], "not before 3 s");
      t.mock.timers.tick(1);
      assert.ok(await until(() => app.messages.length === 2, 500), JSON.stringify(shape(app.messages)));
      assert.deepEqual(getGetTaskCalls().map((c) => c.taskId), ["tsk_q"]);
      assert.deepEqual(shape(app.messages), ["user:build it", "agent:tsk_q:completed:Planning|$ ls|All built."]);
      assert.equal(app.messages[1].response, "All built.");
      const shown = transcript(tui);
      assert.equal(shown.split(GAP_LINE("tsk_q")).length - 1, 1, shown);
      assert.match(shown, /All built\./);
      assert.ok(!fs.existsSync(openFile(workdir, "ctx_door_done")));
      t.mock.timers.tick(10_000);
      await wait(0);
      assert.equal(getGetTaskCalls().length, 1, "asked once");
      t.mock.timers.reset();
    }
    // working: nothing changes; live events will come.
    {
      const { app, workdir } = await adoptSilent(t, "ctx_door_working");
      scriptGetTask(async () => ({ state: "working" }));
      t.mock.timers.tick(3_000);
      await wait(20);
      assert.equal(getGetTaskCalls().length, 1);
      assert.deepEqual(shape(app.messages), ["user:build it"]);
      assert.equal(app.taskState.status, "working");
      assert.deepEqual(readOpen(workdir, "ctx_door_working")!.turns.map((turn) => turn.taskId), ["tsk_q"]);
      // It settles from live events as any turn does.
      scriptWatchEvent(status("tsk_q", "completed", true));
      assert.ok(await until(() => app.messages.length === 2, 500));
      t.mock.timers.reset();
    }
    // rejected (the door does not know the task): the turn settles as interrupted.
    {
      const { app, tui, workdir } = await adoptSilent(t, "ctx_door_unknown");
      scriptGetTask(async () => {
        throw new Error("Task not found");
      });
      t.mock.timers.tick(3_000);
      assert.ok(await until(() => app.messages.length === 2, 500), JSON.stringify(shape(app.messages)));
      assert.deepEqual(shape(app.messages), ["user:build it", "agent:tsk_q:interrupted:Planning|$ ls"]);
      const shown = transcript(tui);
      assert.match(shown, /interrupted: this turn had not finished/);
      assert.ok(shown.includes(`mur trace show ${SESSION} --workdir=${workdir}`), shown);
      assert.ok(!shown.includes("failed:"), shown);
      assert.ok(!fs.existsSync(openFile(workdir, "ctx_door_unknown")));
      assert.equal(presentationHistoryMessages(workdir, "ctx_door_unknown")?.at(-1)?.role, "agent");
      t.mock.timers.reset();
    }
  });

  test("the door check is cleared when the window leaves", async (t) => {
    const leaves: unknown[] = [];
    t.mock.method(process.stderr, "write", (() => true) as never);
    const { app, workdir } = await adoptSilent(t, "ctx_door_leave", { onLeave: (l: unknown) => leaves.push(l) });
    scriptGetTask(async () => ({ state: "completed" }));
    await app.quit("detach");
    assert.equal(leaves.length, 1);
    assert.equal(app.adoptCheckTimer, null);
    assert.equal(app.openTurnSaveTimer, null);
    t.mock.timers.tick(5_000);
    await wait(0);
    assert.deepEqual(getGetTaskCalls(), []);
    // The turn is still open on the capsule, and the file says so.
    assert.deepEqual(readOpen(workdir, "ctx_door_leave")!.turns.map((turn) => turn.taskId), ["tsk_q"]);
    t.mock.timers.reset();
  });
});

describe("open turns whose capsule has ended", () => {
  test("resume onto a new capsule shows an open turn as interrupted and names its trace", async () => {
    resetFakeCapsuleScripts();
    const workdir = newWorkdir();
    savedHello(workdir, "ctx_gone");
    saveOpenTurns(workdir, "ctx_gone", [openTurn({ taskId: "tsk_gone", sessionId: "ses_gone", items: [text("half", false)] })]);

    const { app, tui } = await open(workdir, { resume: { sessionId: "ses_gone", contextId: "ctx_gone" } });
    assert.deepEqual(shape(app.messages), [
      "user:hello",
      "agent:t0:completed:hi there",
      "user:build it",
      "agent:tsk_gone:interrupted:half",
    ]);
    const shown = transcript(tui);
    assert.match(shown, /◌ interrupted: this turn had not finished when the window that sent it closed/);
    assert.ok(shown.includes(`mur trace show ses_gone --workdir=${workdir}`), shown);
    assert.ok(!shown.includes("failed:"), shown);
    // Written to the history file at once; the open file held nothing to adopt.
    assert.deepEqual(shape(presentationHistoryMessages(workdir, "ctx_gone") ?? []), [
      "user:hello",
      "agent:t0:completed:hi there",
      "user:build it",
      "agent:tsk_gone:interrupted:half",
    ]);
    assert.ok(!fs.existsSync(openFile(workdir, "ctx_gone")));
    assert.deepEqual(getGetTaskCalls(), []);

    // A second resume shows it once.
    resetFakeCapsuleScripts();
    const again = await open(workdir, { resume: { sessionId: "ses_gone", contextId: "ctx_gone" } });
    assert.equal(again.app.messages.filter((m: Message) => m.role === "agent" && m.taskId === "tsk_gone").length, 1);
    assert.equal(again.app.messages.length, 4);
  });
});

// The other window is played by calling the save functions: two live Apps would share one event queue.
describe("two windows on one conversation", () => {
  test("a window keeps the turns another window saved and has open", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([status("tsk_mine", "working")]);
    const workdir = newWorkdir();
    const { app } = await open(workdir);
    const contextId: string = app.conversationId;
    app.handleSend("do it");
    assert.ok(await until(() => readOpen(workdir, contextId)?.turns[0]?.taskId === "tsk_mine", 1500));

    savedHello(workdir, contextId);
    saveOpenTurns(workdir, contextId, [openTurn({ taskId: "tsk_other", sessionId: "ses_other" })], new Set(["tsk_other"]));

    scriptWatchEvent(textEvent("tsk_mine", "did it"));
    scriptWatchEvent(status("tsk_mine", "completed", true));
    const openIds = () => readOpen(workdir, contextId)?.turns.map((t) => t.taskId);
    assert.ok(await until(() => openIds()?.join() === "tsk_other", 1500), JSON.stringify(openIds()));
    await wait(1200);
    assert.deepEqual(openIds(), ["tsk_other"]);
    assert.deepEqual(shape(presentationHistoryMessages(workdir, contextId) ?? []), [
      "user:hello",
      "agent:t0:completed:hi there",
      "user:do it",
      "agent:tsk_mine:completed:did it",
    ]);
  });

  test("a turn two windows follow is saved once", async () => {
    resetFakeCapsuleScripts();
    const workdir = newWorkdir();
    savedHello(workdir, "ctx_two");
    saveOpenTurns(workdir, "ctx_two", [openTurn()]);
    const { app } = await open(workdir, { resume: { sessionId: SESSION, contextId: "ctx_two" } });

    const finished: Message = { id: "a-other", role: "agent", taskId: "tsk_live", finalState: "completed", items: [text("built")] };
    savePresentationHistory(workdir, "ctx_two", [{ id: "u-other", role: "user", text: "build it" }, finished]);
    scriptWatchEvent(status("tsk_live", "working"));
    scriptWatchEvent(textEvent("tsk_live", "built"));
    scriptWatchEvent(status("tsk_live", "completed", true, { response: "built" }));

    assert.ok(await until(() => app.messages.length === 4 && !fs.existsSync(openFile(workdir, "ctx_two")), 1500), JSON.stringify(shape(app.messages)));
    const saved = presentationHistoryMessages(workdir, "ctx_two") ?? [];
    assert.deepEqual(shape(saved), ["user:hello", "agent:t0:completed:hi there", "user:build it", "agent:tsk_live:completed:built"]);
    assert.deepStrictEqual(saved[3], finished);
    assert.ok(!fs.existsSync(openFile(workdir, "ctx_two")));
  });
});

describe("windows that never touch open turns", () => {
  test("a resume with a conversation record ignores open turns", async () => {
    resetFakeCapsuleScripts();
    const workdir = newWorkdir();
    saveOpenTurns(workdir, "ctx_rec", [openTurn()]);
    const before = fs.readFileSync(openFile(workdir, "ctx_rec"), "utf8");
    const conversation: Conversation = {
      sessionId: "ctx_rec",
      createdAt: new Date(),
      messages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi there" },
      ],
    };
    scriptEvents([status("tsk_r", "working"), textEvent("tsk_r", "streaming", false)]);
    const { app } = await open(workdir, { resume: { sessionId: "ses_rec", contextId: "ctx_rec", conversation } });
    assert.equal(app.messages.length, 2);
    assert.ok(!app.messages.some((m: Message) => m.role === "user" && m.text === "build it"));
    app.handleSend("more");
    await wait(1200);
    assert.equal(fs.readFileSync(openFile(workdir, "ctx_rec"), "utf8"), before, "the file is neither read into scrollback nor written");
    app.checkAdoptedTasks();
    assert.deepEqual(getGetTaskCalls(), []);
  });

  test("a watch window writes no open turns", async () => {
    resetFakeCapsuleScripts();
    const workdir = newWorkdir();
    scriptWatchEvent({ type: "SessionAckEvent", role: "observer", conversationMode: "stateless" });
    scriptWatchEvent(status("tsk_w", "working"));
    scriptWatchEvent(textEvent("tsk_w", "watching this", false));
    const { app } = await launchApp({
      workdir,
      watch: {
        target: attachTarget(capsuleRecord({ sessionId: "ses_worker", url: "127.0.0.1:40999", formationId: formationId("a"), formationMember: "worker" })),
        member: "worker",
        formationId: formationId("a"),
        onDetach: () => {},
      },
    });
    apps.push(app);
    await wait(1200);
    assert.equal(app.observedInFlight, 1);
    assert.ok(!fs.existsSync(path.join(workdir, ".murmur")), "nothing written under the work folder");
    assert.equal(app.openTurns.size, 0);
  });
});
