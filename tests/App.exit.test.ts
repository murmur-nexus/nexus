// The two ways out differ in exactly one thing: what becomes of the capsule.
// `q` leaves it serving for a later window to reattach to; Ctrl-C stops it. The
// exception is a window that said nothing, which has no workspace to leave and
// whose launch is undone instead.
import { test, describe, afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { launchApp, resetFakeCapsuleScripts, getExitCalls } from "./support/streamHarness.js";
import { resumeOptionsFor } from "../src/resumeResolution.js";
import type { ResumableSession } from "../src/sessionCatalog.js";
import { installMurStub, listedSession, servedWithout, type InstalledMurStub, type MurStubOptions } from "./support/murStub.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stopAliveTimer(app: any): void {
  if (app.aliveTimer) clearInterval(app.aliveTimer);
}

// Something was said, so there is a conversation to come back to. What was said
// does not matter here — only that the window is not empty.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function said(app: any): void {
  app.messages.push({ id: "u-1", role: "user", text: "hello" });
}

describe("leaving a session that holds something", () => {
  test("q detaches: the capsule is let go of, never killed", async (t) => {
    t.mock.method(process, "exit", (() => {}) as never);
    resetFakeCapsuleScripts();
    const { app } = await launchApp({ workdir: "/test/workdir" });
    said(app);

    await app.quit("detach");

    assert.deepEqual(getExitCalls(), ["detach"]);
    stopAliveTimer(app);
  });

});

// A capsule nothing was ever said to serves a conversation that does not exist.
// Detaching one leaves a process and a port that no resume list
// will ever account for, one per window opened and closed again.
describe("leaving a session that holds nothing", () => {
  test("q stops the capsule rather than leaving it running", async (t) => {
    t.mock.method(process, "exit", (() => {}) as never);
    resetFakeCapsuleScripts();
    const { app } = await launchApp({ workdir: "/test/workdir" });

    await app.quit("detach");

    assert.deepEqual(getExitCalls(), ["kill"]);
    stopAliveTimer(app);
  });

  test("a capsule this window only attached to is left alone", async (t) => {
    t.mock.method(process, "exit", (() => {}) as never);
    resetFakeCapsuleScripts();
    const { app } = await launchApp({ workdir: "/test/workdir" });
    // Somebody else launched it; an empty window is no reason to end it.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (app as any).opts.attach = { url: "http://127.0.0.1:1", sessionId: "ses_x", pid: 1, processStart: "1" };

    await app.quit("detach");

    assert.deepEqual(getExitCalls(), ["detach"]);
    stopAliveTimer(app);
  });
});

describe("Ctrl-C", () => {
  test("Ctrl-C stops it: the capsule is killed, not left behind", async (t) => {
    t.mock.method(process, "exit", (() => {}) as never);
    resetFakeCapsuleScripts();
    const { app } = await launchApp({ workdir: "/test/workdir" });
    said(app);

    await app.quit("stop");

    assert.deepEqual(getExitCalls(), ["kill"]);
    stopAliveTimer(app);
  });

  test("stopping is the default, so any caller that does not choose ends the capsule", async (t) => {
    t.mock.method(process, "exit", (() => {}) as never);
    resetFakeCapsuleScripts();
    const { app } = await launchApp({ workdir: "/test/workdir" });
    said(app);

    await app.quit();

    assert.deepEqual(getExitCalls(), ["kill"]);
    stopAliveTimer(app);
  });
});

// What the stub `mur` keeps for a session — its records directory and its session
// directory in the work folder — under a scratch HOME and workdir, so the developer's
// real `~/.murmur` and real `mur` are never reached.
describe("a session's records directory on the way out", () => {
  let prevHome: string | undefined;
  let mur: InstalledMurStub | undefined;
  const scratch: string[] = [];

  afterEach(() => {
    mur?.restore();
    mur = undefined;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function launchWithRecords(opts: MurStubOptions = {}): Promise<{ app: any; workdir: string; records: string; sessionDir: string }> {
    prevHome = process.env.HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-exit-home-"));
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-exit-work-"));
    scratch.push(home, workdir);
    process.env.HOME = home;
    mur = installMurStub(opts);

    const { app } = await launchApp({ workdir });
    app.capsule.sessionId = "ses_exit1";
    const records = path.join(home, "listed", "ses_exit1");
    fs.mkdirSync(records, { recursive: true });
    mur.setListing(workdir, [listedSession("ses_exit1", records, 1000, undefined)]);
    fs.writeFileSync(
      path.join(records, "trace.jsonl"),
      JSON.stringify({ event_type: "session_start", session_id: "ses_exit1", timestamp: 1000 }) + "\n",
    );
    const sessionDir = path.join(workdir, ".murmur", "ses_exit1");
    fs.mkdirSync(path.join(sessionDir, "out"), { recursive: true });
    fs.writeFileSync(path.join(sessionDir, "out", "result.txt"), "made\n");
    mur.setSessionDir(workdir, "ses_exit1", sessionDir);
    return { app, workdir, records, sessionDir };
  }

  function captureStderr(t: TestContext): string[] {
    const written: string[] = [];
    t.mock.method(process.stderr, "write", ((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as never);
    return written;
  }

  function trashRuns(): string[][] {
    return mur!.calls().filter((argv) => argv[0] === "trace" && argv[1] === "rm");
  }

  function assertSaysWhy(text: string, needles: string[], absent: string[] = []): void {
    for (const needle of ["ses_exit1", ...needles]) {
      assert.ok(text.includes(needle), `missing ${JSON.stringify(needle)} in:\n${text}`);
    }
    for (const needle of ["murBinary", "failed (binary:", ...absent]) {
      assert.ok(!text.includes(needle), `unexpected ${JSON.stringify(needle)} in:\n${text}`);
    }
    for (const line of text.split("\n")) assert.ok(!/^\s+at /.test(line), line);
  }

  function assertExitedZero(exit: { mock: { callCount(): number; calls: Array<{ arguments: unknown[] }> } }): void {
    assert.equal(exit.mock.callCount(), 1);
    const code = exit.mock.calls[0].arguments[0] as number | undefined;
    assert.ok(code === undefined || code === 0, `exit code ${code}`);
  }

  test("S4: an empty window's quit asks mur to remove the session, and everything mur kept for it goes", async (t) => {
    t.mock.method(process, "exit", (() => {}) as never);
    resetFakeCapsuleScripts();
    const { app, workdir, records, sessionDir } = await launchWithRecords();
    try {
      const stderr = captureStderr(t);

      await app.quit("detach");

      assert.deepEqual(getExitCalls(), ["kill"]);
      assert.deepEqual(trashRuns(), [["trace", "rm", "ses_exit1", `--workdir=${workdir}`, "--json"]]);
      assert.equal(fs.existsSync(records), false);
      assert.equal(fs.existsSync(sessionDir), false);
      assert.deepEqual(stderr, [], "a quit mur cleaned up after has nothing to say");
    } finally {
      stopAliveTimer(app);
    }
  });

  test("S9: an empty resumed window of a row filed under <dir>/workdir asks mur to remove the session under <dir>", async (t) => {
    t.mock.method(process, "exit", (() => {}) as never);
    resetFakeCapsuleScripts();
    prevHome = process.env.HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-exit-home-"));
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-exit-work-"));
    scratch.push(home, workdir);
    process.env.HOME = home;
    mur = installMurStub();
    const nested = path.join(workdir, "workdir");

    // Harness-held with no saved turns: the resume replays nothing, so the window is empty.
    const row: ResumableSession = {
      sessionId: "ses_w",
      sessionIds: ["ses_w"],
      contextId: "ctx_w",
      createdAt: new Date(4000),
      firstPrompt: undefined,
      messageCount: 0,
      heldBy: "harness",
      workdir: nested,
    };
    const { app } = await launchApp({ workdir, resume: resumeOptionsFor({ session: row }) });
    try {
      app.capsule.sessionId = "ses_exit1";
      assert.equal(app.messages.length, 0);
      const { dispatchKeybinding } = await import("../src/tui/keybindings.js");
      const ctrlC = { raw: "\x03", key: "c", ctrl: true, shift: false, alt: false };
      dispatchKeybinding(ctrlC);
      dispatchKeybinding(ctrlC);
      await new Promise((resolve) => setTimeout(resolve, 50));

      // The relaunch ran in the project folder, so that is where mur filed its session.
      assert.deepEqual(trashRuns(), [["trace", "rm", "ses_exit1", `--workdir=${workdir}`, "--json"]]);
      assert.ok(!trashRuns().some((run) => run.includes(`--workdir=${nested}`)));
    } finally {
      stopAliveTimer(app);
    }
  });

  test("S7: an empty window's quit on a mur without `trace rm` leaves the session and says why", async (t) => {
    const exit = t.mock.method(process, "exit", (() => {}) as never);
    resetFakeCapsuleScripts();
    const { app, records, sessionDir } = await launchWithRecords();
    try {
      mur!.restore();
      mur = installMurStub({ servedCommands: servedWithout("mur trace rm --json") });
      const stderr = captureStderr(t);

      await app.quit("detach");

      assert.deepEqual(getExitCalls(), ["kill"]);
      assertExitedZero(exit);
      assertSaysWhy(stderr.join(""), [
        `The mur on $PATH, ${mur.bin} (mur_version nexus-stub), does not serve \`mur trace rm --json\`: its \`mur version --json\` does not list it.`,
        "Nexus needs a mur that serves `mur trace rm --json` at schema 1.",
        "  PATH=<directory holding that mur>:$PATH nexus",
      ]);
      assert.deepEqual(trashRuns(), [], "a mur that does not list `trace rm --json` is never asked to run it");
      assert.ok(fs.existsSync(records), "the records stay where they are");
      assert.ok(fs.existsSync(sessionDir), "so does the session directory");
    } finally {
      stopAliveTimer(app);
    }
  });

  test("S7: an empty window's quit with no mur on $PATH leaves the session and says why", async (t) => {
    const exit = t.mock.method(process, "exit", (() => {}) as never);
    resetFakeCapsuleScripts();
    const { app, records, sessionDir } = await launchWithRecords();
    try {
      const empty = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-no-mur-"));
      scratch.push(empty);
      // The file's afterEach restores the stub, which puts $PATH back.
      process.env.PATH = empty;
      const stderr = captureStderr(t);

      await app.quit("detach");

      assert.deepEqual(getExitCalls(), ["kill"]);
      assertExitedZero(exit);
      assertSaysWhy(stderr.join(""), [
        "There is no mur on $PATH.",
        "Nexus needs a mur whose `mur version --json` lists the commands nexus runs.",
      ]);
      assert.ok(fs.existsSync(records), "the records stay where they are");
      assert.ok(fs.existsSync(sessionDir), "so does the session directory");
    } finally {
      stopAliveTimer(app);
    }
  });

  test("S7: an empty window's quit on a mur that refuses says mur's code and first line, and exits 0", async (t) => {
    const exit = t.mock.method(process, "exit", (() => {}) as never);
    resetFakeCapsuleScripts();
    const { app, records, sessionDir } = await launchWithRecords({
      commands: {
        "trace rm": {
          exit: 1,
          stderr: "error[E-RUN-024]: session ses_exit1 is still running (pid 1); nothing was removed\n  hint: stop it first\n",
        },
      },
    });
    try {
      const stderr = captureStderr(t);

      await app.quit("detach");

      assert.deepEqual(getExitCalls(), ["kill"]);
      assertExitedZero(exit);
      assertSaysWhy(
        stderr.join(""),
        ["E-RUN-024", "error[E-RUN-024]: session ses_exit1 is still running (pid 1); nothing was removed"],
        ["hint: stop it first"],
      );
      assert.ok(fs.existsSync(records), "the records stay where they are");
      assert.ok(fs.existsSync(sessionDir), "so does the session directory");
    } finally {
      stopAliveTimer(app);
    }
  });

  test("S4: a window something was said in keeps its session, and mur is not asked to remove it", async (t) => {
    t.mock.method(process, "exit", (() => {}) as never);
    resetFakeCapsuleScripts();
    const { app, records, sessionDir } = await launchWithRecords();
    try {
      said(app);

      await app.quit("detach");

      assert.deepEqual(getExitCalls(), ["detach"]);
      assert.deepEqual(trashRuns(), []);
      assert.ok(fs.existsSync(records));
      assert.ok(fs.existsSync(sessionDir));
    } finally {
      stopAliveTimer(app);
    }
  });
});
