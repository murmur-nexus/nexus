// Coverage for App.ts's --continue/--resume wiring: the resolved context id must
// reach the mocked launch(), the recorded conversation must replay into scrollback
// in order before the input area opens, and the header must carry a resumed marker
// that a fresh launch never shows.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  launchApp,
  resetFakeCapsuleScripts,
  getLastLaunchOptions,
  getLastLaunchFilesystemAllow,
  getLaunchCallCount,
  getLastStreamOptions,
  scriptEvents,
  scriptLaunchError,
  getConnectCallCount,
  getLastConnectUrl,
} from "./support/streamHarness.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { savePresentationHistory } from "../src/presentationHistory.js";
import type { Message } from "../src/state.js";
import type { Conversation } from "../src/client.js";
import { renderCapsuleHeader } from "../src/screens/SessionScreen.js";
import { resumeOptionsFor } from "../src/resumeResolution.js";
import type { ResumableSession } from "../src/sessionCatalog.js";
import { DEFAULT_CONFIG } from "../src/config.js";

// launchApp() starts a real 2000ms liveness-poll interval for local (non-url) capsules
// that otherwise outlives the test and keeps later test files' timer-mocking (e.g.
// App.sdkAbsorb.test.ts's `t.mock.timers`) fighting a real background interval.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stopAliveTimer(app: any): void {
  if (app.aliveTimer) clearInterval(app.aliveTimer);
}

function fixtureConversation(): Conversation {
  return {
    sessionId: "ctx_resumed123",
    createdAt: new Date(),
    messages: [
      { role: "user", content: "remember that the codeword is banana" },
      { role: "assistant", content: "got it, the codeword is banana" },
    ],
  };
}

describe("App --continue/--resume wiring", () => {
  test("a resumed launch passes no conversation flag — both reach only the task.md task", async () => {
    resetFakeCapsuleScripts();
    const { app } = await launchApp({
      workdir: "/test/workdir",
      resume: { sessionId: "ses_resumed123", contextId: "ctx_resumed123", conversation: fixtureConversation() },
    });

    // `mur run --context` and `--resume` both feed the task a capsule reads from
    // task.md, never a task arriving over A2A — which is every message nexus sends.
    // The conversation is carried on the messages instead; see the sends below.
    const options = getLastLaunchOptions();
    assert.equal(options?.context, undefined);
    assert.equal(options?.resume, undefined);
    stopAliveTimer(app);
  });

  // Each send is scripted to complete, so `handleSend` settles and no pending turn
  // is left holding the process open.
  async function sendAndReadContextId(appAny: { handleSend(text: string): Promise<void> }, text: string): Promise<string | undefined> {
    scriptEvents([
      { type: "TaskStatusUpdateEvent", status: { state: "completed" }, final: true } as never,
    ]);
    await appAny.handleSend(text);
    return getLastStreamOptions()?.contextId;
  }

  test("every message carries the resumed conversation id, so the record grows instead of forking", async () => {
    resetFakeCapsuleScripts();
    const { app } = await launchApp({
      workdir: "/test/workdir",
      resume: { sessionId: "ses_resumed123", contextId: "ctx_resumed123", conversation: fixtureConversation() },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    const first = await sendAndReadContextId(appAny, "first after resuming");
    const second = await sendAndReadContextId(appAny, "second after resuming");

    assert.equal(first, "ctx_resumed123");
    assert.equal(second, "ctx_resumed123");
    appAny.sessionScreen?.clearLiveTask();
    stopAliveTimer(app);
  });

  test("a fresh launch mints one conversation id and sends it with every message", async () => {
    resetFakeCapsuleScripts();
    const { app } = await launchApp({ workdir: "/test/workdir" });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    const first = await sendAndReadContextId(appAny, "first");
    const second = await sendAndReadContextId(appAny, "second");

    // Without an id on the message the capsule mints a fresh one per task, which
    // would make every message its own conversation.
    assert.match(String(first), /^ctx_[0-9a-f]{32}$/);
    assert.equal(second, first);
    appAny.sessionScreen?.clearLiveTask();
    stopAliveTimer(app);
  });

  test("a fresh (non-resumed) launch never passes a context or a resume ordinal", async () => {
    resetFakeCapsuleScripts();
    const { app } = await launchApp({ workdir: "/test/workdir" });

    const options = getLastLaunchOptions();
    assert.equal(options?.context, undefined);
    assert.equal(options?.resume, undefined);
    stopAliveTimer(app);
  });

  test("replays the recorded conversation into scrollback, in order, before input opens", async () => {
    resetFakeCapsuleScripts();
    const { app } = await launchApp({
      workdir: "/test/workdir",
      resume: { sessionId: "ses_resumed123", contextId: "ctx_resumed123", conversation: fixtureConversation() },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    const messages = appAny.messages;
    assert.equal(messages.length, 2);
    assert.equal(messages[0].role, "user");
    assert.equal(messages[0].text, "remember that the codeword is banana");
    assert.equal(messages[1].role, "agent");
    assert.equal(messages[1].items[0].content, "got it, the codeword is banana");
    stopAliveTimer(app);
  });

  test("--url combined with a resolved --resume connects to the address and still replays history", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    const { app } = await launchApp({
      url: "http://127.0.0.1:9",
      resume: { sessionId: "ses_resumed123", contextId: "ctx_resumed123", conversation: fixtureConversation() },
    });

    assert.equal(getConnectCallCount(), 1);
    assert.equal(getLastConnectUrl(), "http://127.0.0.1:9");
    assert.equal(getLaunchCallCount(), 0);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    const messages = appAny.messages;
    assert.equal(messages.length, 2);
    assert.equal(messages[0].role, "user");
    assert.equal(messages[0].text, "remember that the codeword is banana");
    assert.equal(messages[1].role, "agent");
    assert.equal(messages[1].items[0].content, "got it, the codeword is banana");
  });

  test("resumes rich structure but renders it with the current thinking-layout setting", async () => {
    resetFakeCapsuleScripts();
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-resume-layout-"));
    const rich: Message = {
      id: "a-rich",
      role: "agent",
      taskId: "t-rich",
      finalState: "completed",
      durationMs: 2000,
      items: [
        { kind: "thinking", content: "reasoning", complete: true },
        { kind: "tool", source: "shell", summary: "$ pwd", fenceSource: undefined, outcome: undefined },
        { kind: "text", content: "got it, the codeword is banana", complete: true },
      ],
    };
    savePresentationHistory(workdir, "ctx_resumed123", [
      { id: "u-rich", role: "user", text: "remember that the codeword is banana" },
      rich,
    ]);

    const { app, tui } = await launchApp({
      workdir,
      config: { ...DEFAULT_CONFIG, thinkingLayout: "linear", helperRemarks: "off" },
      resume: { sessionId: "ses_resumed123", contextId: "ctx_resumed123", conversation: fixtureConversation() },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rows = () => ((tui as any).history as string[]).join("\n");

    assert.equal(appAny.messages.length, 2);
    assert.equal(appAny.messages[1].items.length, 3, "the sidecar enriches the authoritative assistant turn");
    assert.match(rows(), /Ran 1 shell command/);
    assert.doesNotMatch(rows(), /Worked for/);

    appAny.sessionScreen.setConfig({ thinkingLayout: "wrap", helperRemarks: "off" });
    assert.match(rows(), /Worked for/);
    assert.doesNotMatch(rows(), /Ran 1 shell command/);

    stopAliveTimer(app);
    fs.rmSync(workdir, { recursive: true, force: true });
  });

  test("the header shows a resumed marker for a --continue/--resume launch", async () => {
    resetFakeCapsuleScripts();
    const { app, tui } = await launchApp({
      workdir: "/test/workdir",
      resume: { sessionId: "ses_resumed123", contextId: "ctx_resumed123", conversation: fixtureConversation() },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    const rows = renderCapsuleHeader(appAny.capsule, "/test/workdir", appAny.scope, tui.width, {
      sessionId: "ses_resumed123",
      messageCount: 2,
    });
    const joined = rows.join("\n");
    assert.match(joined, /resumed/i);
    // The session id is what the user picked and what `mur trace show` takes; the
    // context id it resolves to is an implementation detail of the wire.
    assert.match(joined, /ses_resumed123/);
    stopAliveTimer(app);
  });

  test("a fresh launch's header contains no resumed marker", async () => {
    resetFakeCapsuleScripts();
    const { app, tui } = await launchApp({ workdir: "/test/workdir" });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    const rows = renderCapsuleHeader(appAny.capsule, "/test/workdir", appAny.scope, tui.width);
    const joined = rows.join("\n");
    assert.doesNotMatch(joined, /resumed/i);
    stopAliveTimer(app);
  });

  test("a rejected context id surfaces a readable error, never a silent fresh capsule", async () => {
    resetFakeCapsuleScripts();
    // What `mur run` refusing a context id actually reaches the app as: the SDK's
    // launch-failure rejection carrying the captured stderr. MurResumeError belongs
    // to the --resume path, which the launch no longer takes.
    scriptLaunchError(
      new Error(
        "spawnCapsule: `mur run` exited before emitting the JSON readiness line (code 1, signal null)\n" +
          "Captured stderr:\nerror[E-CAP-011]: --context: 'ctx_resumed123' is not a single path segment",
      ),
    );
    const { app } = await launchApp({
      workdir: "/test/workdir",
      resume: { sessionId: "ses_resumed123", contextId: "ctx_resumed123", conversation: fixtureConversation() },
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    assert.equal(appAny.errorScreen !== null, true);
    assert.match(appAny.errorScreen.reason, /E-CAP-011/);
    assert.equal(appAny.sessionScreen, null);
    assert.equal(getLaunchCallCount(), 1);
    assert.equal(appAny.messages.length, 0);
    assert.equal(appAny.capsule, null);
    stopAliveTimer(app);
  });
});

// A conversation a bare `mur run` started is filed under `<dir>/workdir`. Where its
// records are is not where it continues: every resume runs in the project folder,
// and presentation history is nexus's and stays there too.
describe("App resume of a conversation filed under <dir>/workdir", () => {
  function savedHello(workdir: string, contextId: string): void {
    savePresentationHistory(workdir, contextId, [
      { id: "u-1", role: "user", text: "hello" },
      {
        id: "a-1",
        role: "agent",
        taskId: "t-1",
        finalState: "completed",
        items: [{ kind: "text", content: "hi there", complete: true }],
      },
    ]);
  }

  test("S5: --url with a resolved harness-held resume replays the project folder's turns, with no History unavailable", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-resume-nested-"));
    try {
      savedHello(dir, "ctx_w");
      const { app } = await launchApp({
        url: "http://127.0.0.1:9",
        workdir: dir,
        resume: { sessionId: "ses_01b0000000000000000000000000000a", contextId: "ctx_w" },
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const appAny = app as any;
      assert.equal(getLaunchCallCount(), 0);
      assert.equal(appAny.messages[0]?.text, "hello");
      assert.equal(appAny.messages[1]?.items[0]?.content, "hi there");
      assert.ok(!appAny.launchWarnings.some((w: { title: string }) => w.title === "History unavailable"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("S7: a row filed under <dir>/workdir relaunches in the project folder, enriched from the turns saved there", async () => {
    resetFakeCapsuleScripts();
    // A real folder, since the saved turns are written to it; it stands for /test/proj.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-resume-root-"));
    const nested = path.join(dir, "workdir");
    try {
      savePresentationHistory(dir, "ctx_x", [
        { id: "u-1", role: "user", text: "remember that the codeword is banana" },
        {
          id: "a-1",
          role: "agent",
          taskId: "t-1",
          finalState: "completed",
          items: [
            { kind: "tool", source: "shell", summary: "$ pwd", fenceSource: undefined, outcome: undefined },
            { kind: "text", content: "got it, the codeword is banana", complete: true },
          ],
        },
      ]);
      const row: ResumableSession = {
        sessionId: "ses_x",
        sessionIds: ["ses_x"],
        contextId: "ctx_x",
        createdAt: new Date(4000),
        firstPrompt: "remember that the codeword is banana",
        messageCount: 2,
        heldBy: "record",
        workdir: nested,
      };
      const { app } = await launchApp({
        workdir: dir,
        resume: resumeOptionsFor({ session: row, conversation: { ...fixtureConversation(), sessionId: "ctx_x" } }),
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const appAny = app as any;
      assert.equal(getLastLaunchOptions()?.workdir, dir);
      assert.equal(appAny.scope.profile.workdir, dir);
      const allow = getLastLaunchFilesystemAllow()?.split(":") ?? [];
      assert.ok(allow.includes(dir), getLastLaunchFilesystemAllow());
      assert.ok(!allow.includes(nested), getLastLaunchFilesystemAllow());
      assert.equal(appAny.messages[0]?.text, "remember that the codeword is banana");
      assert.equal(appAny.messages[1].items.length, 2, "the saved turn enriches the record's assistant turn");
      stopAliveTimer(app);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
