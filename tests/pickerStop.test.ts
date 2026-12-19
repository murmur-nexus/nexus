// The picker's `x`: stop the row's capsule, if any, and list again. Every way the
// `mur` on $PATH can fail that re-list leaves the picker in nexus's own words, once
// the screen is gone, with exit 1.
import { test, describe, beforeEach, afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import path from "node:path";

import { pidAlive, processStartToken } from "../src/capsuleRegistry.js";
import { stopAndRelist } from "../src/pickerStop.js";
import { listResumableSessions } from "../src/sessionCatalog.js";
import { startFakeDoor } from "./support/fakeDoor.js";
import type { ResumableSession } from "../src/sessionCatalog.js";
import {
  installMurStub,
  listedSession,
  NO_COMMANDS_MAP,
  runningCapsule,
  servedWithout,
  shownConversation,
  type InstalledMurStub,
  type MurStubOptions,
} from "./support/murStub.js";

let prevHome: string | undefined;
let prevPath: string | undefined;
let mur: InstalledMurStub | undefined;
let scratch: string[] = [];
let home: string;
let workdir: string;

beforeEach(() => {
  prevHome = process.env.HOME;
  prevPath = process.env.PATH;
  home = mkdtempSync(path.join(tmpdir(), "nexus-pickerstop-home-"));
  workdir = mkdtempSync(path.join(tmpdir(), "nexus-pickerstop-work-"));
  scratch.push(home, workdir);
  process.env.HOME = home;
});

afterEach(() => {
  mur?.restore();
  mur = undefined;
  process.env.PATH = prevPath;
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  scratch = [];
});

/** A stub `mur` listing one conversation, `ses_a`, for the workdir. */
function listOne(opts: MurStubOptions = {}): InstalledMurStub {
  mur = installMurStub(opts);
  const records = path.join(home, "listed", "ses_a");
  mkdirSync(records, { recursive: true });
  mur.setListing(workdir, [listedSession("ses_a", records, 1000, "ctx_a")]);
  mur.setConversation("ctx_a", shownConversation("ctx_a", { createdMs: 1000, messages: [{ role: "user", content: "hi" }] }));
  return mur;
}

// Not running, so nothing is stopped: what is under test is the re-list.
const row: ResumableSession = {
  sessionId: "ses_a",
  sessionIds: ["ses_a"],
  contextId: "ctx_a",
  createdAt: new Date(1000),
  firstPrompt: "hi",
  messageCount: 1,
  heldBy: "record",
  workdir: "/w",
};

function harness(t: TestContext) {
  let stops = 0;
  const fakeTui = {
    stop: () => {
      stops++;
    },
  };
  const written: string[] = [];
  const write = t.mock.method(process.stderr, "write", ((chunk: unknown) => {
    written.push(String(chunk));
    return true;
  }) as never);
  const exit = t.mock.method(process, "exit", (() => undefined) as never);
  return { fakeTui, stops: () => stops, written, write, exit };
}

function assertLeftInNexusWords(
  h: ReturnType<typeof harness>,
  needles: string[],
  absent: string[] = [],
): void {
  assert.equal(h.stops(), 1, "the screen is gone before anything is written");
  const text = h.written.join("");
  for (const needle of ["nexus --resume needs this project's sessions, and cannot list them.", ...needles]) {
    assert.ok(text.includes(needle), `missing ${JSON.stringify(needle)} in:\n${text}`);
  }
  for (const needle of ["murBinary", "failed (binary:", ...absent]) {
    assert.ok(!text.includes(needle), `unexpected ${JSON.stringify(needle)} in:\n${text}`);
  }
  for (const line of text.split("\n")) assert.ok(!/^\s+at /.test(line), line);
  assert.equal(h.exit.mock.callCount(), 1);
  assert.equal(h.exit.mock.calls[0].arguments[0], 1);
}

const rerunNeedle = "PATH=<directory holding that mur>:$PATH nexus --resume";

describe("stopAndRelist", () => {
  test("(a) resolves with the re-listed rows, and neither stops the screen, writes nor exits", async (t) => {
    listOne();
    const h = harness(t);

    const result = await stopAndRelist(workdir, row, h.fakeTui);

    assert.deepEqual(result.sessions.map((r) => r.sessionId), ["ses_a"]);
    assert.equal("notice" in result, false, "nothing was stopped, so there is nothing to say");
    assert.equal(h.stops(), 0);
    assert.equal(h.write.mock.callCount(), 0);
    assert.equal(h.exit.mock.callCount(), 0);
  });

  test("(b) a mur that does not list `conversation show --json` leaves in nexus's words, exit 1", async (t) => {
    const stub = listOne({ servedCommands: servedWithout("mur conversation show --json") });
    const h = harness(t);

    await stopAndRelist(workdir, row, h.fakeTui);

    assertLeftInNexusWords(h, [
      `The mur on $PATH, ${stub.bin} (mur_version nexus-stub), does not serve \`mur conversation show --json\`: its \`mur version --json\` does not list it.`,
      "Nexus needs a mur that serves `mur conversation show --json` at schema 1.",
      rerunNeedle,
    ]);
    assert.ok(!stub.calls().some((argv) => argv[0] === "conversation"), JSON.stringify(stub.calls()));
  });

  test("(c) a mur with no commands map leaves in nexus's words, exit 1", async (t) => {
    const stub = listOne(NO_COMMANDS_MAP);
    const h = harness(t);

    await stopAndRelist(workdir, row, h.fakeTui);

    assertLeftInNexusWords(h, [
      `The mur on $PATH, ${stub.bin} (mur_version nexus-stub), has no \`commands\` map in its \`mur version --json\`, so it does not say whether it serves \`mur trace list --json\`.`,
      "Nexus needs a mur that serves `mur trace list --json` at schema 1.",
      rerunNeedle,
    ]);
    assert.deepEqual(stub.calls(), [["version", "--json"]]);
  });

  test("(d) no mur on $PATH leaves in nexus's words, exit 1", async (t) => {
    const empty = mkdtempSync(path.join(tmpdir(), "nexus-no-mur-"));
    scratch.push(empty);
    process.env.PATH = empty;
    const h = harness(t);

    await stopAndRelist(workdir, row, h.fakeTui);

    assertLeftInNexusWords(h, [
      "There is no mur on $PATH.",
      "Nexus needs a mur whose `mur version --json` lists the commands nexus runs.",
      rerunNeedle,
    ]);
  });

  test("(e) a mur that refuses the listing is named with its code and first line only, exit 1", async (t) => {
    listOne({
      commands: { "trace list": { exit: 1, stderr: "error[E-TRC-001]: cannot read the records group\n  hint: second line\n" } },
    });
    const h = harness(t);

    await stopAndRelist(workdir, row, h.fakeTui);

    assertLeftInNexusWords(
      h,
      ["E-TRC-001", "exit 1", "error[E-TRC-001]: cannot read the records group"],
      ["hint: second line"],
    );
  });

  test("(f) a running row whose door requires a token is stopped through its door with mur's token", async (t) => {
    const T = "mdt_pickerstop_token_0123456789";
    const door = await startFakeDoor({ sessionId: "ses_a", token: T });
    const child = spawn(process.execPath, ["-e", "process.stdout.write('ready\\n'); setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    await new Promise<void>((resolve) => child.stdout!.once("data", () => resolve()));
    child.stdout!.destroy();
    child.unref();
    const pid = child.pid!;
    let processStart = processStartToken(pid);
    for (let i = 0; processStart === undefined && i < 100; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      processStart = processStartToken(pid);
    }
    try {
      assert.ok(processStart, "the stand-in's start time is readable");
      const stub = listOne();
      stub.setRunning([
        runningCapsule({
          session_id: "ses_a",
          url: door.url.replace(/^http:\/\//, ""),
          pid,
          process_start: processStart,
          workdir,
          records_dir: path.join(home, "listed", "ses_a"),
        }),
      ]);
      stub.setToken("ses_a", T);
      const [running] = await listResumableSessions(workdir);
      assert.ok(running?.running, "the row is marked running");
      assert.equal(running.running.doorToken, T);

      const h = harness(t);
      const result = await stopAndRelist(workdir, running, h.fakeTui);

      const stop = door.requests.find((r) => r.rpcMethod === "murmur.StopSession");
      assert.ok(stop, "the door was asked to stop the session");
      assert.equal(stop.authorization, `Bearer ${T}`);
      const deadline = Date.now() + 5000;
      while (pidAlive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(pidAlive(pid), false, "the capsule process ended");
      assert.match(result.notice ?? "", /^stopped ses_a: its door canceled no task; the process ended on SIGTERM/);
      assert.ok(!result.notice?.includes(T), "the stop line never shows the token");
      assert.equal(h.write.mock.callCount(), 0, "nothing is written under the picker");
      assert.deepEqual(result.sessions.map((r) => r.sessionId), ["ses_a"]);
      assert.equal(h.exit.mock.callCount(), 0);
    } finally {
      await door.close();
      if (processStart !== undefined && processStartToken(pid) === processStart) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });
});
