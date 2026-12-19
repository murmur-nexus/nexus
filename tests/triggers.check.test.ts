// Checks run by a real /bin/sh: S1 fires on the third check and runs nothing after, a
// cancel kills what a running check started (S6), and so does a process exit (S14).
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { TriggerSet, type TriggerDeps, type TriggerEvent } from "../src/triggers/runner.js";
import { killRunningChecks, lastOutputLine, runCheckCommand } from "../src/triggers/check.js";
import { triggerStripLines } from "../src/triggers/render.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const tsxLoader = import.meta.resolve("tsx");
const scratch: string[] = [];
after(() => {
  killRunningChecks();
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-trigger-check-"));
  scratch.push(dir);
  return dir;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const realDeps: TriggerDeps = {
  now: Date.now,
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  runCheck: runCheckCommand,
};

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A zombie still answers signal 0; it is gone for every purpose here.
  try {
    return !/^\S+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

async function goneWithin(pid: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!alive(pid)) return true;
    await wait(25);
  }
  return !alive(pid);
}

async function readPid(file: string, ms = 5_000): Promise<number> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
    if (/^\d+$/.test(text)) return Number(text);
    await wait(20);
  }
  throw new Error(`no pid in ${file}`);
}

describe("S1: a real command fires on its third check", () => {
  test("exactly one fire, checks 3, last output 'check 3', and nothing runs after", async () => {
    const dir = temp();
    const set = new TriggerSet(realDeps);
    const events: TriggerEvent[] = [];
    const fired = new Promise<void>((resolve) => set.onEvent((e) => {
      events.push(e);
      if (e.kind === "fired") resolve();
    }));
    const command = `n=$(cat count 2>/dev/null || echo 0); n=$((n+1)); echo $n > count; echo "check $n"; [ "$n" -ge 3 ]`;
    set.add({ label: "count", command, cwd: dir, everyMs: 50, forMs: 10_000 }, "person");
    await fired;
    await wait(300);
    assert.equal(events.filter((e) => e.kind === "fired").length, 1);
    const t1 = set.get("t1")!;
    assert.equal(t1.checks, 3);
    assert.equal(t1.lastExit, 0);
    assert.equal(t1.lastOutput, "check 3");
    assert.equal(fs.readFileSync(path.join(dir, "count"), "utf8").trim(), "3");
    assert.deepEqual(set.live(), []);
    assert.deepEqual(triggerStripLines(set.list(), Date.now(), 80), []);
  });
});

describe("S6: a cancel kills what the running check started", () => {
  test("the background sleep is gone within 2s of the cancel", async () => {
    const dir = temp();
    const set = new TriggerSet(realDeps);
    set.add({ label: "sleep", command: "sleep 30 & echo $! > pid; wait", cwd: dir, everyMs: 60_000, forMs: 600_000 }, "person");
    const pid = await readPid(path.join(dir, "pid"));
    assert.ok(alive(pid));
    set.cancel("t1");
    assert.ok(await goneWithin(pid, 2_000), `sleep ${pid} still running`);
    assert.equal(set.get("t1")!.checks, 0);
  });
});

describe("S14: a process exit kills a check still running", () => {
  test("the child's background sleep is gone after the child exits", async () => {
    const dir = temp();
    const child = spawn(process.execPath, ["--import", tsxLoader, path.join(here, "support", "triggerExitChild.ts"), dir], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
    const code = await new Promise<number | null>((resolve) => child.on("exit", (c) => resolve(c)));
    assert.equal(code, 0, stderr);
    const pid = await readPid(path.join(dir, "pid"), 1_000);
    assert.ok(await goneWithin(pid, 2_000), `sleep ${pid} outlived the process`);
  });
});

describe("runCheckCommand", () => {
  test("exit codes, output from both streams, and the last non-empty line cleaned", async () => {
    const dir = temp();
    const signal = new AbortController().signal;
    assert.deepEqual(await runCheckCommand("echo out; echo err >&2; exit 3", dir, 5_000, signal), { exit: 3, lastOutput: "err" });
    assert.deepEqual(await runCheckCommand("printf 'a\\n\\033[31mred\\033[0m\\001\\n\\n  \\n'", dir, 5_000, signal), { exit: 0, lastOutput: "red" });
    const long = await runCheckCommand("head -c 300 /dev/zero | tr '\\0' x", dir, 5_000, signal);
    assert.equal(long.lastOutput.length, 200);
  });

  test("a check over its limit counts as 124, its group killed", async () => {
    const dir = temp();
    const r = await runCheckCommand("sleep 30 & echo $! > pid; wait", dir, 300, new AbortController().signal);
    assert.deepEqual(r, { exit: 124, lastOutput: "check timed out after 300ms" });
    assert.ok(await goneWithin(await readPid(path.join(dir, "pid")), 2_000));
  });

  test("a command that cannot start counts as 127 with the error", async () => {
    const r = await runCheckCommand("true", path.join(temp(), "missing"), 5_000, new AbortController().signal);
    assert.equal(r.exit, 127);
    assert.match(r.lastOutput, /ENOENT/);
  });

  test("a command the shell cannot find is the shell's own 127", async () => {
    const r = await runCheckCommand("no-such-command-here", temp(), 5_000, new AbortController().signal);
    assert.equal(r.exit, 127);
    assert.match(r.lastOutput, /not found/);
  });

  test("a check that leaves something in the background still finishes", async () => {
    const dir = temp();
    const started = Date.now();
    const r = await runCheckCommand("sleep 30 & echo $! > pid; echo done", dir, 10_000, new AbortController().signal);
    assert.deepEqual(r, { exit: 0, lastOutput: "done" });
    assert.ok(Date.now() - started < 3_000);
    assert.ok(await goneWithin(await readPid(path.join(dir, "pid")), 2_000), "nothing a check started outlives it");
  });

  test("lastOutputLine", () => {
    assert.equal(lastOutputLine(""), "");
    assert.equal(lastOutputLine("one\r\ntwo\r\n\r\n"), "two");
    assert.equal(lastOutputLine("\x1b]0;title\x07shown"), "shown");
  });
});
