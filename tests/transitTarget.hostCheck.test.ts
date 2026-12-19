// 448c8392 S1–S10: a preset's `host_check` runs on `target provision`, in the board's folder
// with the board's environment, in a process group of its own. Exit 0 lets provision start
// the daemon; any other exit, or running past its limit, is a `host-check` hand-over item and
// no daemon. status shows the last result and never runs it; a preset with no check gives
// `hostCheck: null` and today's files. The check's lines are redacted of `--set` values,
// credential values and URL passwords; its whole output stays in host-check/output.log.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { shellQuote } from "../src/transit/host/shell.js";
import { readTargetRecord } from "../src/transit/target/record.js";
import { boardFingerprint, DEMO_PRESET, demoPackage, fakeDaemon, filesHolding, NO_PROC_ROOT, runTarget, writePackage } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-host-check-")));
const MACHINE_DIR = path.join(TMP, "machine");
fs.mkdirSync(MACHINE_DIR);
const MACHINE_FILE = path.join(MACHINE_DIR, "machine.sqlite");
const BOARDS = path.join(MACHINE_DIR, "boards");
const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
process.env.NEXUS_TRANSIT_MACHINE_FILE = MACHINE_FILE;
const HOME = path.join(TMP, "home");
fs.mkdirSync(HOME);
after(() => {
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
  fs.rmSync(TMP, { recursive: true, force: true });
});

const LIBRARY = path.join(TMP, "lib");
/** A package `name`: DEMO_PRESET plus `host_check` (and `start_command` when given), with `extra` package.yaml lines and files. */
function hcPackage(name: string, check: { command: string; timeout_secs?: number }, opts: { start?: string; packageExtra?: string; files?: Record<string, string> } = {}): void {
  const hostCheck = `host_check: { command: ${JSON.stringify(check.command)}${check.timeout_secs === undefined ? "" : `, timeout_secs: ${check.timeout_secs}`} }\n`;
  writePackage(LIBRARY, name, {
    "package.yaml": `format: 1\nname: ${name}\nversion: "0.1.0"\n${opts.packageExtra ?? ""}`,
    "preset.yaml": `${DEMO_PRESET}${opts.start === undefined ? "" : `start_command: ${JSON.stringify(opts.start)}\n`}${hostCheck}`,
    ...(opts.files ?? {}),
  });
}

writePackage(LIBRARY, "demo", demoPackage());
hcPackage("hc", { command: "echo toolchain ok" });
hcPackage("hcfail", { command: "echo need libseccomp-dev; echo apt-get install libseccomp-dev >&2; exit 3" });
const S3_FIXED = path.join(TMP, "s3-fixed");
const S3_COUNT = path.join(TMP, "s3-count");
hcPackage("hcfix", { command: `echo run >> ${S3_COUNT}; test -f ${S3_FIXED} || { echo "missing ${S3_FIXED}"; exit 1; }` });
const S4_COUNT = path.join(TMP, "s4-count");
hcPackage("hcstatus", { command: `echo run >> ${S4_COUNT}; exit 2` });
const SHELL_PID = path.join(TMP, "shell.pid");
const CHILD_PID = path.join(TMP, "child.pid");
hcPackage("hcslow", { command: `echo $$ > ${SHELL_PID}; sleep 60 & echo $! > ${CHILD_PID}; wait`, timeout_secs: 1 });
const S7_RUNS = path.join(TMP, "s7-start-runs");
const S7_PROJECT = path.join(BOARDS, "hc-7");
hcPackage(
  "hcenv",
  { command: `test "$BOARD_PROBE" = from-start && test "$(pwd -P)" = ${JSON.stringify(S7_PROJECT)}` },
  {
    start: "sh .nexus/transit/scripts/start.sh",
    files: { "scripts/start.sh": `echo run >> ${S7_RUNS}\nexport BOARD_PROBE=from-start\nexec nexus transit daemon --project "$(pwd)"\n` },
  },
);
const S8_COUNT = path.join(TMP, "s8-count");
hcPackage("hcnostart", { command: `echo run >> ${S8_COUNT}` }, { start: "exit 4" });
hcPackage(
  "hcsecret",
  { command: 'echo "hint {{ param.token_hint }}"; echo "env $PROBE_SECRET"; echo "clone https://u:pw@example.com/x"; exit 1' },
  { packageExtra: 'parameters:\n  - { name: token_hint, type: text, question: "Hint?" }\ncredentials:\n  - name: probe\n    default: PROBE_SECRET\n' },
);
hcPackage("hclong", { command: `awk 'BEGIN { for (i = 1; i <= 100; i++) print "line " i; print ""; s = ""; for (i = 0; i < 2000; i++) s = s "x"; print s; exit 1 }'` });

/** A small base environment, so the check sees exactly what the test gives it. */
const BASE: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME, LANG: "C" };
let clockMs = 1_800_000_000_000;
const clock = () => clockMs;

function ioWith(daemon: ReturnType<typeof fakeDaemon>, extra: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = BASE) {
  return {
    cwd: TMP,
    machineFile: MACHINE_FILE,
    presetLibrary: LIBRARY,
    hostName: "host-a",
    clock,
    presetInstall: { env, home: HOME },
    target: { ...daemon.io, env, ...extra },
  };
}

const provision = (board: string, preset: string, io: ReturnType<typeof ioWith>, extra: string[] = []) => runTarget(["provision", "local", "--board", board, "--preset", preset, ...extra], io);
const logOf = (project: string) => path.join(project, ".nexus", "transit", "board", "host-check", "output.log");
const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").length : 0);

test("S1: a check that passes lets provision start the daemon, and the document and record carry it", async () => {
  const daemon = fakeDaemon(4242);
  const project = path.join(BOARDS, "hc-1");
  const r = await provision("hc-1", "hc", ioWith(daemon));
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.state, "ready", JSON.stringify(r.doc.handOver));
  assert.deepEqual(r.doc.handOver, []);
  const keys = Object.keys(r.doc);
  assert.equal(keys[keys.indexOf("readiness") + 1], "hostCheck", "hostCheck comes right after readiness");
  assert.deepEqual(Object.keys(r.doc.hostCheck), ["command", "timeoutSecs", "at", "durationMs", "verdict", "exitCode", "signal", "env", "output", "truncated", "why", "log"]);
  const { durationMs, ...rest } = r.doc.hostCheck;
  assert.equal(typeof durationMs, "number");
  assert.deepEqual(rest, {
    command: "echo toolchain ok",
    timeoutSecs: 120,
    at: clockMs,
    verdict: "passed",
    exitCode: 0,
    signal: null,
    env: "target",
    output: ["toolchain ok"],
    truncated: false,
    why: null,
    log: logOf(project),
  });
  const ran = r.doc.changes.indexOf("ran the host check: passed");
  assert.ok(ran >= 0, r.doc.changes.join("\n"));
  assert.equal(r.doc.changes[ran + 1], "started the daemon (pid 4242)");
  assert.equal(daemon.starts.length, 1);
  assert.deepEqual(readTargetRecord(project)!.hostCheck, r.doc.hostCheck);
});

test("S2: a check that fails hands over its lines and starts no daemon", async () => {
  const daemon = fakeDaemon(4300);
  const project = path.join(BOARDS, "hc-2");
  const r = await provision("hc-2", "hcfail", ioWith(daemon));
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.state, "needs-person");
  assert.equal(r.doc.hostCheck.verdict, "failed");
  assert.equal(r.doc.hostCheck.exitCode, 3);
  assert.equal(r.doc.hostCheck.why, "exited 3");
  assert.deepEqual(r.doc.hostCheck.output, ["need libseccomp-dev", "apt-get install libseccomp-dev"]);
  assert.equal(r.doc.handOver.length, 1, JSON.stringify(r.doc.handOver));
  const item = r.doc.handOver[0];
  assert.equal(item.kind, "host-check");
  assert.equal(item.code, "host-check");
  assert.equal(item.subject, null);
  assert.equal(item.runOn, "host-a");
  assert.equal(item.command, `cd ${shellQuote([project])} && echo need libseccomp-dev; echo apt-get install libseccomp-dev >&2; exit 3`);
  for (const part of ["exited 3", "apt-get install libseccomp-dev", "the daemon was not started", logOf(project)]) assert.ok(item.why.includes(part), `${part} in ${item.why}`);
  assert.deepEqual(daemon.starts, []);
  assert.deepEqual(r.doc.daemon, { running: false, pid: null, env: null, group: null });
  assert.ok(r.doc.changes.includes("ran the host check: exited 3"), r.doc.changes.join("\n"));
  assert.ok(!r.doc.changes.some((c: string) => c.startsWith("started the daemon")));

  const log = logOf(project);
  assert.equal(fs.readFileSync(log, "utf8"), "need libseccomp-dev\napt-get install libseccomp-dev\n");
  assert.equal(fs.statSync(log).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(log)).mode & 0o777, 0o700);
  const record = readTargetRecord(project)!;
  assert.deepEqual(record.lastProvision.handOver, [item]);
  assert.equal(record.daemonPid, null);
});

test("S3: provision again runs the check again, and starts the daemon once it passes", async () => {
  const daemon = fakeDaemon(4400);
  const project = path.join(BOARDS, "hc-3");
  const first = await provision("hc-3", "hcfix", ioWith(daemon));
  assert.equal(first.doc.state, "needs-person");
  assert.equal(first.doc.hostCheck.verdict, "failed");
  assert.deepEqual(first.doc.hostCheck.output, [`missing ${S3_FIXED}`]);
  assert.equal(daemon.starts.length, 0);
  assert.equal(lines(S3_COUNT), 1);

  fs.writeFileSync(S3_FIXED, "");
  clockMs += 60_000;
  const second = await provision("hc-3", "hcfix", ioWith(daemon));
  assert.equal(second.code, 0, second.out + second.err);
  assert.equal(second.doc.state, "ready", JSON.stringify(second.doc.handOver));
  assert.equal(second.doc.hostCheck.verdict, "passed");
  assert.ok(second.doc.hostCheck.at > first.doc.hostCheck.at);
  assert.equal(daemon.starts.length, 1);
  assert.equal(second.doc.daemon.pid, 4400);
  assert.deepEqual(readTargetRecord(project)!.hostCheck, second.doc.hostCheck);
  assert.equal(readTargetRecord(project)!.daemonPid, 4400);
  assert.equal(lines(S3_COUNT), 2);

  clockMs += 60_000;
  const third = await provision("hc-3", "hcfix", ioWith(daemon));
  assert.equal(third.doc.state, "ready");
  assert.equal(third.doc.hostCheck.verdict, "passed");
  assert.equal(third.doc.hostCheck.env, "target", "the fake daemon's environ does not read");
  assert.deepEqual(third.doc.changes, ["ran the host check: passed"]);
  assert.equal(daemon.starts.length, 1, "nothing more is started");
  assert.equal(lines(S3_COUNT), 3);
  assert.equal(readTargetRecord(project)!.hostCheck!.at, clockMs);
});

test("S4: status shows the last check and never runs it; teardown carries none", async () => {
  const daemon = fakeDaemon(4500);
  const project = path.join(BOARDS, "hc-4");
  const p = await provision("hc-4", "hcstatus", ioWith(daemon));
  assert.equal(p.doc.state, "needs-person");
  assert.equal(lines(S4_COUNT), 1);
  const status = await runTarget(["status", "local", "--board", "hc-4"], ioWith(daemon));
  assert.equal(status.code, 0, status.out + status.err);
  assert.equal(status.doc.state, "needs-person");
  assert.deepEqual(status.doc.hostCheck, readTargetRecord(project)!.hostCheck);
  assert.equal(status.doc.hostCheck.verdict, "failed");
  assert.equal(lines(S4_COUNT), 1, "status runs no check");
  const down = await runTarget(["teardown", "local", "--board", "hc-4"], ioWith(daemon));
  assert.equal(down.code, 0, down.out + down.err);
  assert.equal(down.doc.hostCheck, null);
  assert.equal(lines(S4_COUNT), 1, "teardown runs no check");
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

test("S5: a check past its limit is stopped with everything it started, and no daemon starts", { timeout: 30_000 }, async () => {
  const daemon = fakeDaemon(4600);
  const started = Date.now();
  const r = await provision("hc-5", "hcslow", ioWith(daemon));
  const took = Date.now() - started;
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.state, "needs-person");
  assert.equal(r.doc.hostCheck.verdict, "timed-out");
  assert.equal(r.doc.hostCheck.why, "ran past its limit of 1 s and was stopped");
  assert.equal(r.doc.handOver.length, 1);
  assert.equal(r.doc.handOver[0].code, "host-check-timeout");
  assert.ok(r.doc.handOver[0].why.includes("did not finish within 1 s"), r.doc.handOver[0].why);
  assert.ok(r.doc.changes.includes("ran the host check: ran past 1 s"), r.doc.changes.join("\n"));
  assert.deepEqual(daemon.starts, []);
  for (const file of [SHELL_PID, CHILD_PID]) {
    const pid = Number(fs.readFileSync(file, "utf8").trim());
    assert.ok(pid > 0);
    assert.equal(alive(pid), false, `${path.basename(file)} ${pid} is gone`);
  }
  assert.ok(took < 10_000, `took ${took} ms`);
});

test("S6: a preset with no host_check carries none and writes nothing of one", async () => {
  const daemon = fakeDaemon(4700);
  const project = path.join(BOARDS, "hc-6");
  const first = await provision("hc-6", "demo", ioWith(daemon));
  assert.equal(first.code, 0, first.out + first.err);
  assert.equal(first.doc.hostCheck, null);
  assert.ok(!first.doc.changes.some((c: string) => c.includes("host check")));
  assert.ok(!fs.existsSync(path.join(project, ".nexus", "transit", "board", "host-check")));
  assert.ok(!("hostCheck" in readTargetRecord(project)!), "the record has no hostCheck key");
  const before = boardFingerprint(project);
  const again = await provision("hc-6", "demo", ioWith(daemon));
  assert.equal(again.doc.hostCheck, null);
  assert.deepEqual(again.doc.changes, []);
  assert.deepEqual(boardFingerprint(project), before);
  const status = await runTarget(["status", "local", "--board", "hc-6"], ioWith(daemon));
  assert.equal(status.doc.hostCheck, null);
  const down = await runTarget(["teardown", "local", "--board", "hc-6"], ioWith(daemon));
  assert.equal(down.doc.hostCheck, null);
});

test("S7: the check runs in the board folder with the start command's, then the live daemon's, then the target's environment", async () => {
  const daemon = fakeDaemon(4800);
  const fresh = await provision("hc-7", "hcenv", ioWith(daemon));
  assert.equal(fresh.code, 0, fresh.out + fresh.err);
  assert.equal(fresh.doc.state, "ready", JSON.stringify(fresh.doc.handOver));
  assert.equal(fresh.doc.hostCheck.verdict, "passed", JSON.stringify(fresh.doc.hostCheck));
  assert.equal(fresh.doc.hostCheck.env, "start-command");
  const envLine = fresh.doc.changes.indexOf("the daemon has the environment of the board's start command, which sets BOARD_PROBE");
  assert.ok(envLine >= 0, fresh.doc.changes.join("\n"));
  assert.equal(fresh.doc.changes[envLine + 1], "ran the host check: passed");
  assert.equal(fresh.doc.changes[envLine + 2], "started the daemon (pid 4800)");
  assert.equal(lines(S7_RUNS), 1);

  // A daemon of its own holds the board: its environ is the board's environment.
  daemon.stop(S7_PROJECT);
  daemon.hold(S7_PROJECT, 777);
  const procRoot = path.join(TMP, "proc");
  fs.mkdirSync(path.join(procRoot, "777"), { recursive: true });
  fs.writeFileSync(path.join(procRoot, "777", "environ"), `BOARD_PROBE=from-start\0PATH=${process.env.PATH}\0`);
  const live = await provision("hc-7", "hcenv", ioWith(daemon, { procRoot }));
  assert.equal(live.doc.hostCheck.verdict, "passed", JSON.stringify(live.doc.hostCheck));
  assert.equal(live.doc.hostCheck.env, "daemon");
  assert.equal(live.doc.state, "ready");
  assert.equal(lines(S7_RUNS), 1, "the start command does not run while a daemon lives");
  assert.equal(daemon.starts.length, 1);

  // Its environ does not read: the target's environment, which lacks BOARD_PROBE.
  const target = await provision("hc-7", "hcenv", ioWith(daemon, { procRoot: NO_PROC_ROOT }));
  assert.equal(target.doc.hostCheck.env, "target");
  assert.equal(target.doc.hostCheck.verdict, "failed");
  assert.equal(target.doc.state, "needs-person");
  assert.deepEqual(target.doc.daemon.pid, 777, "the live daemon is left running");
  const item = target.doc.handOver.find((i: { kind: string }) => i.kind === "host-check");
  assert.ok(item.why.includes("the daemon (pid 777) still runs"), item.why);
  assert.equal(lines(S7_RUNS), 1);
  assert.equal(daemon.starts.length, 1);
  assert.deepEqual(daemon.signals, [], "no daemon is stopped for a check");
});

test("S8: a start command that fails leaves the check not run", async () => {
  const daemon = fakeDaemon(4900);
  const project = path.join(BOARDS, "hc-8");
  const r = await provision("hc-8", "hcnostart", ioWith(daemon));
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.state, "needs-person");
  assert.deepEqual(r.doc.hostCheck, {
    command: `echo run >> ${S8_COUNT}`,
    timeoutSecs: 120,
    at: clockMs,
    durationMs: 0,
    verdict: "not-run",
    exitCode: null,
    signal: null,
    env: null,
    output: [],
    truncated: false,
    why: "the board's start command did not reach the daemon, so the board's environment could not be built",
    log: logOf(project),
  });
  assert.deepEqual(
    r.doc.handOver.map((i: { kind: string; code: string }) => `${i.kind}/${i.code}`),
    ["daemon/start-command"],
  );
  assert.ok(!fs.existsSync(S8_COUNT), "the check did not run");
  assert.deepEqual(daemon.starts, []);
  assert.deepEqual(readTargetRecord(project)!.hostCheck, r.doc.hostCheck);
});

test("S9: --set values, credential values and URL passwords never leave the log", async () => {
  const daemon = fakeDaemon(5000);
  const project = path.join(BOARDS, "hc-9");
  const env = { ...BASE, PROBE_SECRET: "sekrit-env-value" };
  const r = await provision("hc-9", "hcsecret", ioWith(daemon, {}, env), ["--set", "token_hint=sekrit-set-value"]);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.hostCheck.verdict, "failed");
  assert.deepEqual(r.doc.hostCheck.output, ["hint <the --set value>", "env <the value of PROBE_SECRET>", "clone https://***@example.com/x"]);
  const item = r.doc.handOver.find((i: { kind: string }) => i.kind === "host-check");
  assert.ok(item.why.includes("clone https://***@example.com/x"), item.why);
  assert.ok(!r.out.includes("sekrit-"), "no value in the document");
  assert.ok(!r.out.includes("u:pw@"), "no URL password in the document");
  assert.deepEqual(filesHolding(path.join(project, ".nexus", "transit", "board"), "sekrit-"), [logOf(project)]);
  const log = fs.readFileSync(logOf(project), "utf8");
  assert.ok(log.includes("sekrit-set-value") && log.includes("sekrit-env-value"), "the raw log keeps the output whole");
});

test("S10: the document keeps the last 40 non-blank lines, each cut to 500 characters", async () => {
  const daemon = fakeDaemon(5100);
  const r = await provision("hc-10", "hclong", ioWith(daemon));
  assert.equal(r.code, 0, r.out + r.err);
  const out: string[] = r.doc.hostCheck.output;
  assert.equal(out.length, 40);
  assert.equal(r.doc.hostCheck.truncated, true);
  assert.equal(out[0], "line 62");
  assert.equal(out[38], "line 100");
  const last = out[39];
  assert.equal(last.length, 500);
  assert.ok(last.endsWith("…"));
  assert.equal(last, `${"x".repeat(499)}…`);
  assert.ok(out.every((l) => l.trim() !== ""), "no blank entry");
});
