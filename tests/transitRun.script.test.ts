// The one script runner (src/transit/run/script.ts): `/bin/sh -c` in its own
// process group, ended with that group, and stopped from another process only
// when the group's leader is still the process its id names or, once the
// leader has exited, a process left in the group carries the run's marker.
// Real /bin/sh.
import { spawn } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { defaultRunScript } from "../src/transit/intervene/context.js";
import { reverseScriptEnv } from "../src/transit/intervene/reverse.js";
import {
  findMarkedMember,
  parseScriptId,
  processStartToken,
  SCRIPT_ID_PATTERN,
  SCRIPT_KILL_GRACE_MS,
  SCRIPT_MARKER_VAR,
  scriptEnv,
  scriptIdFor,
  scriptOutputPath,
  spawnScript,
  stopScriptGroup,
} from "../src/transit/run/index.js";
import { startScriptDriver } from "./fixtures/scriptDriver.js";

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-script-")));
}

/** True while a process (pid > 0) or a process group (pid < 0) exists. */
function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    assert.equal((err as NodeJS.ErrnoException).code, "ESRCH");
    return false;
  }
}

async function waitFor<T>(read: () => Promise<T | null> | T | null, what: string, ms = 10_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value !== null) return value;
    if (Date.now() > until) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function pidIn(file: string): number | null {
  try {
    const text = fs.readFileSync(file, "utf8").trim();
    return text === "" ? null : Number(text);
  } catch {
    return null;
  }
}

const sha8 = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 8);

test("S10: the id names the shell's process group and its start token", async () => {
  const dir = tmp();
  const run = await spawnScript({ script: "sleep 1", cwd: dir, env: process.env, timeoutMs: 10_000, outputFile: null });
  try {
    assert.match(run.scriptId, SCRIPT_ID_PATTERN);
    const parsed = parseScriptId(run.scriptId)!;
    assert.equal(parsed.pgid, run.pid);
    const token = await processStartToken(run.pid);
    assert.notEqual(token, null);
    assert.equal(parsed.token, sha8(token!));
    assert.equal(run.scriptId, scriptIdFor(run.pid, token));
  } finally {
    await run.stop();
  }
  assert.equal(scriptIdFor(42, null), "scr_42_00000000");
  assert.equal(parseScriptId("scr_0_0123abcd"), null);
  assert.equal(parseScriptId("ses_1"), null);
  assert.equal(await processStartToken(run.pid), null, "an ended process has no token");
  assert.equal(await processStartToken(-1), null);
});

test("S10: exit status and stderr; stdout and stderr both land in the output file, 0600 in a 0700 directory", async () => {
  const dir = tmp();
  const output = scriptOutputPath(dir, "crd_x", "Build", 3);
  assert.equal(output, path.join(dir, ".nexus", "transit", "scripts", "crd_x", `${sha8("Build")}-3.log`));
  const run = await spawnScript({
    script: "echo out-line; echo; echo '  first-err  ' >&2; echo second-err >&2; exit 3",
    cwd: dir,
    env: process.env,
    timeoutMs: 10_000,
    outputFile: output,
  });
  const end = await run.ended;
  assert.deepEqual([end.exitCode, end.signal, end.stoppedByTransit], [3, null, null]);
  assert.equal(end.firstError, "first-err");
  assert.equal(end.stderr, "  first-err  \nsecond-err\n");
  const text = fs.readFileSync(output, "utf8");
  for (const line of ["out-line", "first-err", "second-err"]) assert.ok(text.includes(line), text);
  assert.equal(fs.statSync(output).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(output)).mode & 0o777, 0o700);
});

test("captureStdout keeps stdout in memory and still appends it to the output file; without it stdout is not captured", async () => {
  const dir = tmp();
  const output = path.join(dir, "out.log");
  const script = "echo merged: https://example.test/pr/1; echo err >&2; exit 0";
  const captured = await (await spawnScript({ script, cwd: dir, env: process.env, timeoutMs: 10_000, outputFile: output, captureStdout: true })).ended;
  assert.equal(captured.stdout, "merged: https://example.test/pr/1\n");
  assert.equal(captured.stderr, "err\n");
  assert.ok(fs.readFileSync(output, "utf8").includes("merged: https://example.test/pr/1"));

  const noFile = await (await spawnScript({ script, cwd: dir, env: process.env, timeoutMs: 10_000, outputFile: null, captureStdout: true })).ended;
  assert.equal(noFile.stdout, "merged: https://example.test/pr/1\n");

  const plain = await (await spawnScript({ script, cwd: dir, env: process.env, timeoutMs: 10_000, outputFile: null })).ended;
  assert.equal(plain.stdout, undefined);
  assert.equal("stdout" in plain, false);
  const toFile = await (await spawnScript({ script, cwd: dir, env: process.env, timeoutMs: 10_000, outputFile: path.join(dir, "b.log") })).ended;
  assert.equal("stdout" in toFile, false);
});

test("S10: at its timeout the whole group is ended, grandchild included", async () => {
  const dir = tmp();
  const started = Date.now();
  const run = await spawnScript({
    script: 'sleep 60 & echo $! > "$PWD/child.pid"; wait',
    cwd: dir,
    env: process.env,
    timeoutMs: 500,
    outputFile: null,
  });
  const child = await waitFor(() => pidIn(path.join(dir, "child.pid")), "child.pid");
  const end = await run.ended;
  assert.ok(Date.now() - started < 5000, "ended promptly after SIGTERM");
  assert.equal(end.stoppedByTransit, "deadline");
  assert.equal(end.signal, "SIGTERM");
  assert.equal(exists(-run.pid), false, "the group is gone");
  assert.equal(exists(child), false, "the grandchild is gone");
});

test("S10: stop() ends the whole group and reads stop", async () => {
  const dir = tmp();
  const run = await spawnScript({
    script: 'sleep 60 & echo $! > "$PWD/child.pid"; wait',
    cwd: dir,
    env: process.env,
    timeoutMs: 60_000,
    outputFile: null,
  });
  const child = await waitFor(() => pidIn(path.join(dir, "child.pid")), "child.pid");
  await run.stop();
  const end = await run.ended;
  assert.equal(end.stoppedByTransit, "stop");
  assert.equal(exists(-run.pid), false);
  assert.equal(exists(child), false);
});

test("S10: what the shell leaves in its group when it exits by itself is ended with it", async () => {
  const dir = tmp();
  const run = await spawnScript({
    script: 'sleep 60 & echo $! > "$PWD/child.pid"; exit 0',
    cwd: dir,
    env: process.env,
    timeoutMs: 60_000,
    outputFile: null,
  });
  const end = await run.ended;
  assert.deepEqual([end.exitCode, end.stoppedByTransit], [0, null], "a shell that exited by itself was not stopped");
  const child = pidIn(path.join(dir, "child.pid"))!;
  assert.equal(exists(child), false);
  assert.equal(exists(-run.pid), false);
});

test("S10: ended is bounded when a process that left the group still holds stderr", async () => {
  const dir = tmp();
  const started = Date.now();
  const run = await spawnScript({
    // The shell exits only once the child has left the group: it writes its own pid after setsid.
    script:
      'setsid /bin/sh -c \'echo $$ > "$PWD/away.pid"; exec sleep 30\' &\n' +
      'i=0; while [ ! -s "$PWD/away.pid" ]; do i=$((i+1)); [ "$i" -lt 200 ] || exit 9; sleep 0.05; done; exit 0',
    cwd: dir,
    env: process.env,
    timeoutMs: 60_000,
    outputFile: null,
  });
  const end = await run.ended;
  const away = pidIn(path.join(dir, "away.pid"))!;
  try {
    assert.equal(end.exitCode, 0);
    assert.ok(Date.now() - started <= SCRIPT_KILL_GRACE_MS + 2500, `took ${Date.now() - started}ms`);
    assert.equal(exists(away), true, "a process that left the group is not the run's to end");
  } finally {
    try {
      process.kill(away, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
});

test("S10: a shell that cannot start rejects; the reverse path turns that into exit 127", async () => {
  const gone = path.join(tmp(), "missing");
  await assert.rejects(spawnScript({ script: "true", cwd: gone, env: process.env, timeoutMs: 1000, outputFile: null }));
  const result = await defaultRunScript({ script: "true", cwd: gone, env: process.env, timeoutMs: 1000, outputFile: null });
  assert.equal(result.code, 127);
  assert.match(result.stderr, /ENOENT/);
  assert.deepEqual(await defaultRunScript({ script: "echo nope >&2; exit 2", cwd: tmp(), env: process.env, timeoutMs: 5000, outputFile: null }), {
    code: 2,
    signal: null,
    timedOut: false,
    stderr: "nope\n",
  });
});

test("S10: stopScriptGroup ends a live group from outside, and reports a group that has gone", async () => {
  const dir = tmp();
  const run = await spawnScript({
    script: 'sleep 60 & echo $! > "$PWD/child.pid"; wait',
    cwd: dir,
    env: process.env,
    timeoutMs: 60_000,
    outputFile: null,
  });
  const child = await waitFor(() => pidIn(path.join(dir, "child.pid")), "child.pid");
  const report = await stopScriptGroup(run.scriptId);
  assert.deepEqual(report, { ended: true, line: `transit ended script ${run.scriptId} and every process in its group with SIGTERM` });
  assert.equal((await run.ended).signal, "SIGTERM");
  assert.equal(exists(child), false);
  assert.deepEqual(await stopScriptGroup(run.scriptId), { ended: true, line: `script ${run.scriptId} had already ended` });
});

test("S10: stopScriptGroup signals nothing when the pid now belongs to another process, and reports EPERM as not ended", async () => {
  const signals: [number, string | number][] = [];
  const kill = (pid: number, signal: NodeJS.Signals | 0) => {
    signals.push([pid, signal]);
  };
  const id = scriptIdFor(4242, "start-a");
  const stranger = await stopScriptGroup(id, { startToken: async () => "start-b", kill });
  assert.deepEqual(stranger, { ended: true, line: `script ${id} had already ended: process 4242 is now another process` });
  assert.deepEqual(signals, []);

  const denied = await stopScriptGroup(id, {
    startToken: async () => "start-a",
    kill: () => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    },
  });
  assert.deepEqual(denied, { ended: false, line: `transit may not signal script ${id}'s process group 4242 (EPERM)` });

  // A group that ignores SIGTERM gets SIGKILL after the grace.
  const sent: [number, string | number][] = [];
  let now = 0;
  let killed = false;
  const stubborn = await stopScriptGroup(id, {
    startToken: async () => "start-a",
    kill: (pid, signal) => {
      sent.push([pid, signal]);
      if (signal === "SIGKILL") killed = true;
      if (signal === 0 && killed) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    },
    sleep: async (ms) => {
      now += ms;
    },
    now: () => now,
  });
  assert.equal(stubborn.ended, true);
  assert.match(stubborn.line, /with SIGKILL, 5s after SIGTERM$/);
  assert.deepEqual(sent[0], [-4242, "SIGTERM"]);
  assert.ok(sent.some(([pid, s]) => pid === -4242 && s === "SIGKILL"));
});

test("S10: scriptEnv is the reverse script's environment, built once", () => {
  const card = { cardId: "crd_1", number: 7, title: "Ship it", stage: "Publish", epic: null };
  const fields = [
    { name: "ticket", type: "text" as const, value: "T-1" },
    { name: "PATH", type: "text" as const, value: null },
  ];
  const base = { HOME: "/home/x", PATH: "/usr/bin" };
  const env = scriptEnv(card, fields, "/ws/1", base);
  assert.deepEqual(env, {
    HOME: "/home/x",
    PATH: "",
    card_id: "crd_1",
    number: "7",
    title: "Ship it",
    stage: "Publish",
    epic: "",
    ticket: "T-1",
    workspace: "/ws/1",
  });
  assert.deepEqual(reverseScriptEnv(card, fields, "/ws/1", base), env);
  assert.equal(reverseScriptEnv, scriptEnv);
  assert.equal(scriptEnv(card, [], null, {}).workspace, "");
});

/** Sends SIGKILL to `pid` if it is still there. */
function killQuietly(pid: number | null | undefined): void {
  if (pid === null || pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** Starts a background child and holds the shell until `go` exists, so the shell exits only when told to. */
const LEAVES_A_CHILD = 'sleep 30 & echo $! > "$PWD/child.pid"; while [ ! -e "$PWD/go" ]; do sleep 0.05; done';

const unmarkedLine = (id: string) =>
  `script ${id}'s shell has exited, but its process group ${parseScriptId(id)!.pgid} still has processes and none of them ` +
  `carries NEXUS_TRANSIT_SCRIPT_ID=${id}; transit did not signal the group`;

test("an outside stop ends what a crashed driver's script left in its group", async () => {
  const dir = tmp();
  const { scriptId: id, crash } = await startScriptDriver(LEAVES_A_CHILD, dir);
  const pgid = parseScriptId(id)!.pgid;
  let child: number | null = null;
  try {
    child = await waitFor(() => pidIn(path.join(dir, "child.pid")), "child.pid");
    await crash();
    fs.writeFileSync(path.join(dir, "go"), "");
    await waitFor(async () => ((await processStartToken(pgid)) === null ? true : null), "the shell to exit and be reaped");
    assert.equal(exists(child), true, "the shell's background child outlives the shell and the driver");
    assert.equal(await findMarkedMember(pgid, id), child);
    assert.equal(await findMarkedMember(pgid, "scr_1_deadbeef"), null);

    // What the old leader-only check saw: no leader, so nothing to signal.
    const blind = await stopScriptGroup(id, { markedMember: async () => null });
    assert.deepEqual(blind, { ended: false, line: unmarkedLine(id) });
    assert.equal(exists(child), true, "an unmarked group is not signalled");

    const report = await stopScriptGroup(id);
    assert.deepEqual(report, { ended: true, line: `transit ended the processes left in script ${id}'s group with SIGTERM; its shell had exited` });
    assert.equal(exists(child), false, "the background child is gone");
    assert.equal(exists(-pgid), false, "the group is gone");
  } finally {
    await crash();
    killQuietly(child);
  }
});

test("an outside stop never signals a leaderless group without this run's marker", async () => {
  const groups: { dir: string; id: string; child: number | null }[] = [];
  const shells: ReturnType<typeof spawn>[] = [];
  try {
    const { [SCRIPT_MARKER_VAR]: _inherited, ...bare } = process.env;
    for (const env of [bare, { ...bare, [SCRIPT_MARKER_VAR]: "scr_1_deadbeef" }]) {
      const dir = tmp();
      const shell = spawn("/bin/sh", ["-c", LEAVES_A_CHILD], { cwd: dir, env, detached: true, stdio: "ignore" });
      shells.push(shell);
      const pid = shell.pid!;
      const id = scriptIdFor(pid, await processStartToken(pid));
      const group = { dir, id, child: null as number | null };
      groups.push(group);
      group.child = await waitFor(() => pidIn(path.join(dir, "child.pid")), "child.pid");
    }
    for (const [i, { dir, id }] of groups.entries()) {
      const exited = new Promise((resolve) => (shells[i].exitCode === null ? shells[i].once("exit", resolve) : resolve(null)));
      fs.writeFileSync(path.join(dir, "go"), "");
      await exited;
      const pgid = parseScriptId(id)!.pgid;
      await waitFor(async () => ((await processStartToken(pgid)) === null ? true : null), "the shell to be reaped");
      assert.equal(exists(-pgid), true, "the group is still there");
    }
    for (const { id, child } of groups) {
      assert.deepEqual(await stopScriptGroup(id), { ended: false, line: unmarkedLine(id) });
      assert.equal(exists(child!), true, "a group without this run's marker is not signalled");
    }
  } finally {
    for (const { child } of groups) killQuietly(child);
    for (const shell of shells) killQuietly(shell.pid);
  }
});

test("stopScriptGroup once the shell has exited: only a marked group is signalled", async () => {
  const id = scriptIdFor(4242, "start-a");
  const ESRCH = () => Object.assign(new Error("ESRCH"), { code: "ESRCH" });

  const sent: [number, string | number][] = [];
  let gone = false;
  const marked = await stopScriptGroup(id, {
    startToken: async () => null,
    markedMember: async () => 99,
    kill: (pid, signal) => {
      sent.push([pid, signal]);
      if (signal === "SIGTERM") gone = true;
      else if (signal === 0 && gone) throw ESRCH();
    },
    sleep: async () => {},
  });
  assert.deepEqual(marked, { ended: true, line: `transit ended the processes left in script ${id}'s group with SIGTERM; its shell had exited` });
  assert.deepEqual(sent.find(([, s]) => s !== 0), [-4242, "SIGTERM"]);

  const probed: [number, string | number][] = [];
  const asked: [number, string][] = [];
  const unmarked = await stopScriptGroup(id, {
    startToken: async () => null,
    markedMember: async (pgid, scriptId) => {
      asked.push([pgid, scriptId]);
      return null;
    },
    kill: (pid, signal) => {
      probed.push([pid, signal]);
    },
  });
  assert.deepEqual(unmarked, { ended: false, line: unmarkedLine(id) });
  assert.deepEqual(asked, [[4242, id]]);
  assert.ok(probed.every(([, s]) => s === 0), JSON.stringify(probed));

  let looked = false;
  const empty = await stopScriptGroup(id, {
    startToken: async () => null,
    markedMember: async () => {
      looked = true;
      return 99;
    },
    kill: () => {
      throw ESRCH();
    },
  });
  assert.deepEqual(empty, { ended: true, line: `script ${id} had already ended` });
  assert.equal(looked, false, "an empty group needs no marker lookup");

  let now = 0;
  let killed = false;
  const stubborn = await stopScriptGroup(id, {
    startToken: async () => null,
    markedMember: async () => 99,
    kill: (_pid, signal) => {
      if (signal === "SIGKILL") killed = true;
      if (signal === 0 && killed) throw ESRCH();
    },
    sleep: async (ms) => {
      now += ms;
    },
    now: () => now,
  });
  assert.deepEqual(stubborn, {
    ended: true,
    line: `transit ended the processes left in script ${id}'s group with SIGKILL, 5s after SIGTERM; its shell had exited`,
  });

  const denied = await stopScriptGroup(id, {
    startToken: async () => null,
    markedMember: async () => 99,
    kill: (_pid, signal) => {
      if (signal !== 0) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    },
  });
  assert.deepEqual(denied, { ended: false, line: `transit may not signal script ${id}'s process group 4242 (EPERM)` });
});

test("a script sees its marker; its stdin, $0 and arguments are as before", async () => {
  const dir = tmp();
  const output = path.join(dir, "out", "run.log");
  const run = await spawnScript({
    script: 'echo "id=$NEXUS_TRANSIT_SCRIPT_ID"; read x; echo "rc=$? zero=$0 args=$#"',
    cwd: dir,
    env: { ...process.env, NEXUS_TRANSIT_SCRIPT_ID: "spoof" },
    timeoutMs: 10_000,
    outputFile: output,
  });
  const end = await run.ended;
  assert.deepEqual([end.exitCode, end.signal, end.stderr], [0, null, ""]);
  assert.equal(fs.readFileSync(output, "utf8"), `id=${run.scriptId}\nrc=1 zero=/bin/sh args=0\n`);
});
