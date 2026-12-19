// e0ba4e59 S7–S13: a preset's `start_command` (the board's own start) runs in the board
// folder before provision starts the daemon, and the daemon gets exactly the environment it
// built at its `nexus transit daemon`. provision and status name its variables
// (`daemon.env`), never a value; a start command that fails or never reaches the daemon is a
// `daemon` hand-over item (code start-command); a same-request re-run runs nothing.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveTargetIo } from "../src/transit/target/io.js";
import { readTargetRecord } from "../src/transit/target/record.js";
import { makeRepo } from "./support/gitRepo.js";
import { boardFingerprint, DEMO_PRESET, demoPackage, fakeDaemon, filesHolding, runTarget, writePackage } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-environment-")));
const MACHINE_DIR = path.join(TMP, "machine");
fs.mkdirSync(MACHINE_DIR);
const MACHINE_FILE = path.join(MACHINE_DIR, "machine.sqlite");
const BOARDS = path.join(MACHINE_DIR, "boards");
const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
process.env.NEXUS_TRANSIT_MACHINE_FILE = MACHINE_FILE;
const HOME = path.join(TMP, "home");
fs.mkdirSync(HOME);
const SRC = makeRepo("target-environment");
const B = path.join(SRC.parent, "b.git");
SRC.git(["clone", "-q", "--bare", SRC.dir, B], SRC.parent);

after(() => {
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
  for (const d of [TMP, SRC.parent]) fs.rmSync(d, { recursive: true, force: true });
});

const START = "sh .nexus/transit/scripts/start.sh";
/** `envdemo`'s start: two variables of its own, one derived from the copied secret when there is one, a line in $RUNS_FILE when set, then the daemon. */
const ENVDEMO_START = `export BOARD_PROBE=from-start-script
export DERIVED="$HOME/derived"
if [ -n "$FORGE_SOURCE" ]; then export FORGE_TOKEN="$FORGE_SOURCE"; fi
if [ -n "$RUNS_FILE" ]; then echo run >> "$RUNS_FILE"; fi
exec nexus transit daemon --project "$(pwd)"
`;

/** A package `name` whose preset is DEMO_PRESET with `start_command: sh .nexus/transit/scripts/start.sh`, the script being `script`. */
function startPackage(library: string, name: string, script: string): void {
  writePackage(library, name, {
    "package.yaml": `format: 1\nname: ${name}\nversion: "0.1.0"\n`,
    "preset.yaml": `${DEMO_PRESET}start_command: "${START}"\n`,
    "scripts/start.sh": script,
  });
}

const LIBRARY = path.join(TMP, "lib");
writePackage(LIBRARY, "demo", demoPackage());
startPackage(LIBRARY, "envdemo", ENVDEMO_START);
const PGRP_FILE = path.join(TMP, "sleep.pgrp");
startPackage(LIBRARY, "envfail", 'echo "no toolchain" >&2; exit 3\n');
startPackage(LIBRARY, "envelsewhere", "exec nexus transit daemon --project /elsewhere\n");
startPackage(LIBRARY, "envsleep", `read -r _ _ _ _ pgrp _ < /proc/$$/stat; echo "$pgrp" > ${PGRP_FILE}\nsleep 60\n`);

/** A small base environment, so the names a start command sets are exactly its own. */
const BASE: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME, LANG: "C" };

function ioWith(daemon: ReturnType<typeof fakeDaemon>, extra: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = BASE) {
  return { cwd: TMP, machineFile: MACHINE_FILE, presetLibrary: LIBRARY, hostName: "host-a", target: { ...daemon.io, env, ...extra } };
}

function startTemps(): string[] {
  return fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("nexus-start-"));
}

test("S7: the start script's environment reaches the daemon, and provision names its variables", async () => {
  const daemon = fakeDaemon(4242);
  const temps = startTemps();
  const project = path.join(BOARDS, "env-1");
  const r = await runTarget(["provision", "local", "--board", "env-1", "--preset", "envdemo"], ioWith(daemon));
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.state, "ready", JSON.stringify(r.doc.handOver));
  assert.equal(daemon.starts.length, 1);
  const env = daemon.starts[0].env!;
  assert.equal(env.BOARD_PROBE, "from-start-script");
  assert.equal(env.DERIVED, `${HOME}/derived`);
  assert.equal(env.NEXUS_TRANSIT_START_CAPTURE, undefined);
  assert.equal(env.PATH, BASE.PATH);
  assert.equal(env.HOME, HOME);
  assert.deepEqual(r.doc.daemon, { running: true, pid: 4242, env: ["BOARD_PROBE", "DERIVED"], group: null });
  assert.deepEqual(Object.keys(r.doc.daemon), ["running", "pid", "env", "group"]);
  const at = r.doc.changes.indexOf("the daemon has the environment of the board's start command, which sets BOARD_PROBE, DERIVED");
  assert.ok(at >= 0, r.doc.changes.join("\n"));
  assert.equal(r.doc.changes[at + 1], "started the daemon (pid 4242)");
  const record = readTargetRecord(project)!;
  assert.deepEqual(record.daemonEnv, ["BOARD_PROBE", "DERIVED"]);
  assert.equal(record.daemonPid, 4242);
  const fresh = startTemps().filter((n) => !temps.includes(n));
  assert.deepEqual(fresh, [], "no nexus-start-* folder is left");
});

test("S8: the daemon's environment is the one the board's own start gives nexus", async () => {
  const daemon = fakeDaemon(4300);
  const project = path.join(BOARDS, "env-8");
  const r = await runTarget(["provision", "local", "--board", "env-8", "--preset", "envdemo"], ioWith(daemon));
  assert.equal(r.code, 0, r.out + r.err);
  const viaProvision = daemon.starts[0].env!;

  // The board's start run by hand, with a stub nexus first on PATH that dumps its environment.
  const stubDir = path.join(TMP, "stub-bin");
  fs.mkdirSync(stubDir, { recursive: true });
  const dump = path.join(TMP, "by-hand.env");
  fs.writeFileSync(path.join(stubDir, "nexus"), `#!/bin/sh\nenv -0 > ${dump}\n`, { mode: 0o755 });
  execFileSync("sh", [".nexus/transit/scripts/start.sh"], { cwd: project, env: { ...BASE, PATH: `${stubDir}:${BASE.PATH}` }, stdio: "ignore" });
  const byHand: Record<string, string> = {};
  for (const pair of fs.readFileSync(dump, "utf8").split("\0").filter((p) => p !== "")) {
    const eq = pair.indexOf("=");
    byHand[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  assert.equal(byHand.PATH, `${stubDir}:${viaProvision.PATH}`, "PATH differs only by the stub's folder");
  const { PATH: _a, ...handRest } = byHand;
  const { PATH: _b, ...provisionRest } = viaProvision;
  assert.deepEqual(provisionRest, handRest);
});

test("S9: a start command that fails, names another board, or runs too long starts nothing and is handed over", async () => {
  const cases = [
    { preset: "envfail", board: "env-9a", why: "exited 3: no toolchain", timeout: undefined },
    { preset: "envelsewhere", board: "env-9b", why: "started a daemon for /elsewhere, not this board", timeout: undefined },
    { preset: "envsleep", board: "env-9c", why: "ran past 1 s", timeout: 1000 },
  ];
  for (const c of cases) {
    const daemon = fakeDaemon(4400);
    const project = path.join(BOARDS, c.board);
    const r = await runTarget(["provision", "local", "--board", c.board, "--preset", c.preset], ioWith(daemon, c.timeout === undefined ? {} : { startCommandTimeoutMs: c.timeout }));
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(r.doc.state, "needs-person");
    assert.equal(daemon.starts.length, 0, `${c.preset}: no daemon started`);
    assert.deepEqual(r.doc.daemon, { running: false, pid: null, env: null, group: null });
    assert.ok(!r.doc.changes.some((x: string) => x.includes("daemon")), r.doc.changes.join("\n"));
    const items = r.doc.handOver.filter((i: { kind: string }) => i.kind === "daemon");
    assert.equal(items.length, 1, JSON.stringify(r.doc.handOver));
    const logFile = path.join(project, ".nexus", "transit", "board", "daemon.log");
    assert.deepEqual(items[0], {
      kind: "daemon",
      code: "start-command",
      subject: null,
      why: `the board's start command did not reach "nexus transit daemon" for this board: ${c.why}; what it said is in ${logFile}`,
      command: `cd ${project} && ${START}`,
      runOn: "host-a",
    });
    assert.deepEqual(readTargetRecord(project)!.daemonEnv, null);
    if (c.preset === "envfail") assert.match(fs.readFileSync(logFile, "utf8"), /no toolchain/);
  }
  // The sleep's whole process group is gone.
  const pgrp = Number(fs.readFileSync(PGRP_FILE, "utf8").trim());
  assert.ok(pgrp > 1);
  const deadline = Date.now() + 5000;
  let gone = false;
  while (!gone && Date.now() < deadline) {
    try {
      process.kill(-pgrp, 0);
      await new Promise((r) => setTimeout(r, 50));
    } catch (err) {
      assert.equal((err as NodeJS.ErrnoException).code, "ESRCH");
      gone = true;
    }
  }
  assert.ok(gone, "the start command's process group was killed");
});

test("a start command gets 5 minutes unless the caller says otherwise", () => {
  assert.equal(resolveTargetIo({}).startCommandTimeoutMs, 300_000);
});

test("S10: no value the start command set is printed or stored, only its name", async () => {
  const daemon = fakeDaemon(4500);
  const canary = randomBytes(16).toString("hex");
  const project = path.join(BOARDS, "env-10");
  const io = ioWith(daemon, {}, { ...BASE, FORGE_SOURCE: canary });
  const r = await runTarget(["provision", "local", "--board", "env-10", "--preset", "envdemo"], io);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(r.doc.daemon.env, ["BOARD_PROBE", "DERIVED", "FORGE_TOKEN"]);
  assert.equal(daemon.starts[0].env!.FORGE_TOKEN, canary, "the daemon got the value");
  const status = await runTarget(["status", "local", "--board", "env-10"], io);
  assert.equal(status.code, 0, status.out + status.err);
  assert.deepEqual(status.doc.daemon, { running: true, pid: 4500, env: ["BOARD_PROBE", "DERIVED", "FORGE_TOKEN"], group: null });
  for (const text of [r.out, r.err, status.out, status.err]) assert.ok(!text.includes(canary), "the value is printed nowhere");
  assert.deepEqual(filesHolding(path.join(project, ".nexus", "transit", "board"), canary), []);

  // Another daemon holds the board: its environment is not known.
  daemon.stop(project);
  daemon.hold(project, 9999);
  const other = await runTarget(["status", "local", "--board", "env-10"], io);
  assert.deepEqual(other.doc.daemon, { running: true, pid: 9999, env: null, group: null });
});

test("S11: without start_command the daemon gets the base environment and names nothing", async () => {
  const daemon = fakeDaemon(4600);
  const r = await runTarget(["provision", "local", "--board", "env-11", "--preset", "demo"], ioWith(daemon));
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(daemon.starts[0].env, BASE);
  assert.deepEqual(r.doc.daemon, { running: true, pid: 4600, env: [], group: null });
  assert.ok(!r.doc.changes.some((c: string) => c.startsWith("the daemon has the environment")));
  assert.ok(r.doc.changes.includes("started the daemon (pid 4600)"));
  assert.deepEqual(readTargetRecord(path.join(BOARDS, "env-11"))!.daemonEnv, []);
});

test("S12, S13: the same request twice runs nothing the second time; a dead daemon is started again through the start command", async () => {
  const daemon = fakeDaemon(4242);
  const runs = path.join(TMP, "runs.txt");
  const io = ioWith(daemon, {}, { ...BASE, RUNS_FILE: runs, ...pickGitEnv() });
  const project = path.join(BOARDS, "env-12");
  const argv = ["provision", "local", "--board", "env-12", "--preset", "envdemo", "--repo", `file://${B}`];
  const first = await runTarget(argv, io);
  assert.equal(first.code, 0, first.out + first.err);
  assert.equal(first.doc.changes[0], `cloned file://${B} into ${project}`);
  assert.equal(fs.readFileSync(runs, "utf8"), "run\n");

  const before = boardFingerprint(project);
  await new Promise((r) => setTimeout(r, 20));
  const second = await runTarget(argv, io);
  assert.equal(second.code, 0, second.out + second.err);
  assert.equal(second.doc.boardId, first.doc.boardId);
  assert.deepEqual(second.doc.changes, []);
  assert.deepEqual(second.doc.daemon, { running: true, pid: 4242, env: ["BOARD_PROBE", "DERIVED"], group: null });
  assert.deepEqual(boardFingerprint(project), before, "nothing in the board folder changed");
  assert.equal(daemon.starts.length, 1);
  assert.equal(fs.readFileSync(runs, "utf8"), "run\n", "the start command ran once");

  // S13: the daemon died.
  daemon.stop(project);
  const third = await runTarget(argv, io);
  assert.equal(third.code, 0, third.out + third.err);
  assert.equal(daemon.starts.length, 2);
  assert.equal(daemon.starts[1].env!.BOARD_PROBE, "from-start-script");
  assert.equal(fs.readFileSync(runs, "utf8"), "run\nrun\n");
  assert.deepEqual(third.doc.daemon, { running: true, pid: 4243, env: ["BOARD_PROBE", "DERIVED"], group: null });
  const record = readTargetRecord(project)!;
  assert.equal(record.daemonPid, 4243);
  assert.deepEqual(record.daemonEnv, ["BOARD_PROBE", "DERIVED"]);
});

/** The test repo's git settings, so the clone reads no user git config. */
function pickGitEnv(): NodeJS.ProcessEnv {
  return { GIT_CONFIG_GLOBAL: SRC.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: "1" };
}
