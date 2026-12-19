// 8ded0074 S1–S10: provision says whether the board's daemon outlives the process that ran
// it. The daemon starts in its own session and process group with stdin on /dev/null and
// its output in daemon.log (S1, a real process). Its control group is read from a fake proc
// root: one shared with a systemd service that ran provision is a `shared-group` hand-over
// with the systemd-run line that moves it (S2, S3), a shared scope is only named (S4), and
// an own or unreadable group is nothing (S5). status reads the group live (S6); a second
// provision changes nothing (S7). A started daemon that exits before it takes the board, or
// is gone at the re-check, is a `daemon-exited` item (S8, S9, and S10 with a real program).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { boardPaths } from "../src/transit/board/paths.js";
import { daemonArgv, startDaemonDetached } from "../src/transit/run/daemonStart.js";
import { innermostUnit, ownUnitCommand, parseControlGroup } from "../src/transit/target/daemonGroup.js";
import { readTargetRecord } from "../src/transit/target/record.js";
import { boardFingerprint, DEMO_PRESET, demoPackage, fakeDaemon, fakeProcRoot, filesHolding, runTarget, writePackage } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-daemon-group-")));
const MACHINE_DIR = path.join(TMP, "machine");
fs.mkdirSync(MACHINE_DIR);
const MACHINE_FILE = path.join(MACHINE_DIR, "machine.sqlite");
const BOARDS = path.join(MACHINE_DIR, "boards");
const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
process.env.NEXUS_TRANSIT_MACHINE_FILE = MACHINE_FILE;
const LIBRARY = path.join(TMP, "lib");
writePackage(LIBRARY, "demo", demoPackage());
writePackage(LIBRARY, "startdemo", {
  "package.yaml": `format: 1\nname: startdemo\nversion: "0.1.0"\n`,
  "preset.yaml": `${DEMO_PRESET}start_command: "sh start.sh"\n`,
});
after(() => {
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
  fs.rmSync(TMP, { recursive: true, force: true });
});

const SVC = "/user.slice/user-1000.slice/user@1000.service/app.slice/provision.service";
const SCOPE = "/user.slice/user-1000.slice/session-7.scope";
const linuxOnly = { skip: process.platform !== "linux" && "needs /proc" };

function procDir(name: string): string {
  const dir = path.join(TMP, "proc", name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function ioWith(target: Record<string, unknown>) {
  return { cwd: TMP, machineFile: MACHINE_FILE, presetLibrary: LIBRARY, hostName: "host-g", target };
}

function logOf(project: string): string {
  return path.join(boardPaths(project).dir, "daemon.log");
}

function ownSession(): number {
  const stat = fs.readFileSync("/proc/self/stat", "utf8");
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3]);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("S1: the daemon starts in its own session and process group, stdin on /dev/null, output appended to its log", linuxOnly, async () => {
  const dir = path.join(TMP, "s1");
  fs.mkdirSync(dir);
  const report = path.join(dir, "report.json");
  const script = path.join(dir, "fake-daemon.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
const stat = fs.readFileSync("/proc/self/stat", "utf8");
const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
const fd = (n) => fs.readlinkSync("/proc/self/fd/" + n);
fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ pid: process.pid, pgrp: Number(f[2]), session: Number(f[3]), fd0: fd(0), fd1: fd(1), fd2: fd(2) }));
`,
  );
  const logFile = path.join(dir, "daemon.log");
  const pid = startDaemonDetached({ projectDir: dir, presetFile: null, logFile, entry: [process.execPath, script] });
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(report) && Date.now() < deadline) await sleep(25);
  let r: { pid: number; pgrp: number; session: number; fd0: string; fd1: string; fd2: string } | null = null;
  while (r === null && Date.now() < deadline) {
    try {
      r = JSON.parse(fs.readFileSync(report, "utf8"));
    } catch {
      await sleep(25);
    }
  }
  assert.ok(r !== null, "the fake daemon wrote its report");
  assert.equal(r.pid, pid);
  assert.equal(r.pgrp, pid, "its own process group");
  assert.equal(r.session, pid, "its own session");
  assert.notEqual(r.session, ownSession(), "not this process's session");
  assert.equal(r.fd0, "/dev/null");
  assert.equal(r.fd1, logFile);
  assert.equal(r.fd2, logFile);

  assert.deepEqual(daemonArgv({ projectDir: dir, presetFile: null, logFile, entry: [process.execPath, script] }), [process.execPath, script, "transit", "daemon", "--project", dir]);
  const plain = daemonArgv({ projectDir: dir, presetFile: "/p.yaml", logFile, maxCapsules: "2" });
  assert.deepEqual(plain, [process.execPath, ...process.execArgv, process.argv[1], "transit", "daemon", "--project", dir, "--preset", "/p.yaml", "--max-capsules", "2"]);
});

// S2's board, kept for S3, S6 and S7.
const svcDaemon = fakeDaemon(4242);
const svcProc = fakeProcRoot(procDir("svc"), { self: SVC, 4242: SVC });
const svcIo = ioWith({ ...svcDaemon.io, procRoot: svcProc });
const SVC_ARGV = ["provision", "local", "--board", "svc", "--preset", "demo"];
const SVC_PROJECT = path.join(BOARDS, "svc");
let svcDoc: any = null;

test("S2: a daemon in the control group of the systemd service that ran provision is a shared-group hand-over", async () => {
  const r = await runTarget(SVC_ARGV, svcIo);
  assert.equal(r.code, 0, r.out + r.err);
  svcDoc = r.doc;
  assert.equal(r.doc.state, "needs-person");
  assert.equal(svcDaemon.starts.length, 1);
  assert.equal(r.doc.daemon.running, true);
  assert.equal(r.doc.daemon.pid, 4242);
  const command = r.doc.daemon.group.command;
  assert.equal(typeof command, "string");
  assert.deepEqual(r.doc.daemon.group, { path: SVC, unit: "provision.service", shared: true, command });
  assert.deepEqual(Object.keys(r.doc.daemon), ["running", "pid", "env", "group"]);
  const items = r.doc.handOver.filter((i: any) => i.code === "shared-group");
  assert.equal(items.length, 1, JSON.stringify(r.doc.handOver));
  assert.deepEqual(r.doc.handOver, items, "the only item");
  const item = items[0];
  assert.equal(item.kind, "daemon");
  assert.equal(item.subject, "provision.service");
  assert.equal(item.command, command);
  assert.equal(item.runOn, "host-g");
  assert.equal(
    item.why,
    `the daemon (pid 4242) is in the control group ${SVC} of provision.service, which the process that ran provision shares; systemd stops every process in that group when provision.service ends, the daemon with it`,
  );
  const record = readTargetRecord(SVC_PROJECT)!;
  assert.equal(record.provisionGroup, SVC);
  assert.equal(record.daemonPid, 4242);
});

test("S3: the command stops the daemon and starts it under nexus-transit-<board>, naming variables, never their values", async () => {
  assert.ok(svcDoc !== null, "S2 ran");
  const command: string = svcDoc.daemon.group.command;
  const logFile = logOf(SVC_PROJECT);
  assert.equal(
    command,
    ownUnitCommand({
      pid: 4242,
      board: "svc",
      project: SVC_PROJECT,
      daemonArgv: daemonArgv({ projectDir: SVC_PROJECT, presetFile: null, logFile, maxCapsules: null }),
      startCommand: null,
      machineFileSet: process.env.NEXUS_TRANSIT_MACHINE_FILE !== undefined,
    }),
  );
  assert.ok(
    command.startsWith("kill 4242 2>/dev/null; while kill -0 4242 2>/dev/null; do sleep 1; done; systemd-run --user --unit=nexus-transit-svc --collect --working-directory="),
    command,
  );
  assert.ok(command.includes(` -E PATH -E NEXUS_TRANSIT_MACHINE_FILE -- ${process.execPath} `), command);
  assert.ok(command.endsWith(` transit daemon --project ${SVC_PROJECT}`), command);
  assert.ok(!command.includes(MACHINE_FILE), "the machine file's value is not in it");

  // Without the machine file set, only PATH is named.
  const bare = ownUnitCommand({ pid: 7, board: "b", project: "/x y", daemonArgv: ["nexus", "transit", "daemon"], startCommand: null, machineFileSet: false });
  assert.equal(bare, "kill 7 2>/dev/null; while kill -0 7 2>/dev/null; do sleep 1; done; systemd-run --user --unit=nexus-transit-b --collect --working-directory='/x y' -E PATH -- nexus transit daemon");

  // A preset with a start command: the unit runs it.
  const cmdProject = path.join(BOARDS, "cmd");
  fs.mkdirSync(cmdProject, { recursive: true });
  fs.writeFileSync(path.join(cmdProject, "start.sh"), 'exec nexus transit daemon --project "$(pwd)"\n');
  const cmdDaemon = fakeDaemon(4242);
  const cmdProc = fakeProcRoot(procDir("cmd"), { self: SVC, 4242: SVC });
  const withStart = await runTarget(["provision", "local", "--board", "cmd", "--preset", "startdemo"], ioWith({ ...cmdDaemon.io, procRoot: cmdProc, env: { PATH: process.env.PATH, HOME: TMP, LANG: "C" } }));
  assert.equal(withStart.code, 0, withStart.out + withStart.err);
  assert.equal(withStart.doc.daemon.running, true, JSON.stringify(withStart.doc.handOver));
  const startCommand: string = withStart.doc.daemon.group.command;
  assert.equal(startCommand.slice(startCommand.indexOf(" -- ") + 4), "/bin/sh -c 'sh start.sh'");
  assert.ok(startCommand.includes("--unit=nexus-transit-cmd "), startCommand);
  assert.ok(startCommand.includes(" -E PATH -- "), "no machine file in this env, so only PATH");

  // Canary values for both names reach no output and no file.
  const hex = randomBytes(6).toString("hex");
  const canaryPath = `/opt/canary-path-${hex}`;
  const canaryFile = `/tmp/canary-file-${hex}.sqlite`;
  const canaryProject = path.join(BOARDS, "canary");
  const canaryDaemon = fakeDaemon(4242);
  const canaryProc = fakeProcRoot(procDir("canary"), { self: SVC, 4242: SVC });
  const canary = await runTarget(
    ["provision", "local", "--board", "canary", "--preset", "demo"],
    ioWith({ ...canaryDaemon.io, procRoot: canaryProc, env: { PATH: `${canaryPath}:${process.env.PATH}`, NEXUS_TRANSIT_MACHINE_FILE: canaryFile, HOME: TMP } }),
  );
  assert.equal(canary.code, 0, canary.out + canary.err);
  assert.ok(canary.doc.daemon.group.command.includes(" -E PATH -E NEXUS_TRANSIT_MACHINE_FILE -- "), canary.doc.daemon.group.command);
  for (const needle of [canaryPath, canaryFile, `canary-path-${hex}`, `canary-file-${hex}`]) {
    assert.ok(!canary.out.includes(needle) && !canary.err.includes(needle), `${needle} is in no output`);
    assert.deepEqual(filesHolding(canaryProject, needle), [], `${needle} is in no file of the board`);
  }
});

test("S3: parseControlGroup and innermostUnit", () => {
  assert.equal(parseControlGroup("0::/user.slice/a.service\n"), "/user.slice/a.service");
  assert.equal(parseControlGroup("12:memory:/x\n1:name=systemd:/x.service\n"), "/x.service");
  assert.equal(parseControlGroup("12:memory:/x\n3:cpu,cpuacct:/y\n"), null);
  assert.equal(parseControlGroup(""), null);
  assert.equal(innermostUnit("/user.slice/user-1000.slice/user@1000.service/app.slice/a.scope"), "a.scope");
  assert.equal(innermostUnit("/user.slice/user-1000.slice/user@1000.service/init.scope"), "init.scope");
  assert.equal(innermostUnit("/"), null);
  assert.equal(innermostUnit("/system.slice"), null);
});

test("S4: a daemon in a shared scope is named, with the command, but not handed over", async () => {
  const daemon = fakeDaemon(4242);
  const procRoot = fakeProcRoot(procDir("scope"), { self: SCOPE, 4242: SCOPE });
  const r = await runTarget(["provision", "local", "--board", "scope", "--preset", "demo"], ioWith({ ...daemon.io, procRoot }));
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.state, "ready");
  assert.deepEqual(r.doc.handOver, []);
  assert.equal(r.doc.daemon.group.path, SCOPE);
  assert.equal(r.doc.daemon.group.unit, "session-7.scope");
  assert.equal(r.doc.daemon.group.shared, true);
  assert.equal(typeof r.doc.daemon.group.command, "string");
  assert.ok(r.doc.daemon.group.command.includes("--unit=nexus-transit-scope "));
});

const OWN = "/user.slice/user-1000.slice/user@1000.service/app.slice/nexus-transit-own.service";
const ownDaemon = fakeDaemon(4242);
const ownIo = ioWith({ ...ownDaemon.io, procRoot: fakeProcRoot(procDir("own"), { self: "/user.slice/user-1000.slice/session-3.scope", 4242: OWN }) });
const OWN_ARGV = ["provision", "local", "--board", "own", "--preset", "demo"];

test("S5: a daemon in a group of its own is not shared; an unreadable group is null", async () => {
  const own = await runTarget(OWN_ARGV, ownIo);
  assert.equal(own.code, 0, own.out + own.err);
  assert.equal(own.doc.state, "ready");
  assert.deepEqual(own.doc.handOver, []);
  assert.deepEqual(own.doc.daemon.group, { path: OWN, unit: "nexus-transit-own.service", shared: false, command: null });

  const daemon = fakeDaemon(4242);
  const none = await runTarget(["provision", "local", "--board", "none", "--preset", "demo"], ioWith({ ...daemon.io, procRoot: procDir("empty") }));
  assert.equal(none.code, 0, none.out + none.err);
  assert.equal(none.doc.state, "ready");
  assert.deepEqual(none.doc.daemon, { running: true, pid: 4242, env: [], group: null });
  assert.equal(readTargetRecord(path.join(BOARDS, "none"))!.provisionGroup, null);
});

test("S7: a second provision with the same id changes nothing, with and without a shared group", async () => {
  for (const [argv, io, d, project] of [
    [SVC_ARGV, svcIo, svcDaemon, SVC_PROJECT],
    [OWN_ARGV, ownIo, ownDaemon, path.join(BOARDS, "own")],
  ] as const) {
    const before = boardFingerprint(project);
    const first = readTargetRecord(project)!;
    const starts = d.starts.length;
    await sleep(20);
    const again = await runTarget([...argv], io);
    assert.equal(again.code, 0, again.out + again.err);
    assert.deepEqual(again.doc.changes, []);
    assert.equal(d.starts.length, starts, "nothing started");
    assert.equal(again.doc.daemon.pid, 4242);
    assert.deepEqual(again.doc.handOver, first.lastProvision.handOver);
    assert.deepEqual(boardFingerprint(project), before, "no file written");
  }
});

test("S6: status reads the live daemon's group, and keeps a dead daemon's item", async () => {
  const status = () => runTarget(["status", "local", "--board", "svc"], svcIo);
  const before = boardFingerprint(SVC_PROJECT);

  const live = await status();
  assert.equal(live.code, 0, live.out + live.err);
  assert.equal(live.doc.state, "needs-person");
  assert.deepEqual(live.doc.handOver, svcDoc.handOver);
  assert.deepEqual(live.doc.daemon.group, svcDoc.daemon.group);

  const cgroup = path.join(svcProc, "4242", "cgroup");
  fs.writeFileSync(cgroup, "0::/user.slice/user-1000.slice/user@1000.service/app.slice/nexus-transit-svc.service\n");
  const moved = await status();
  assert.equal(moved.doc.daemon.group.shared, false);
  assert.equal(moved.doc.daemon.group.command, null);
  assert.equal(moved.doc.daemon.group.unit, "nexus-transit-svc.service");
  assert.ok(!moved.doc.handOver.some((i: any) => i.code === "shared-group"));
  assert.equal(moved.doc.state, "ready");

  fs.writeFileSync(cgroup, `0::${SVC}\n`);
  svcDaemon.stop(SVC_PROJECT);
  const dead = await status();
  assert.equal(dead.doc.daemon.running, false);
  assert.equal(dead.doc.daemon.group, null);
  assert.deepEqual(dead.doc.handOver, svcDoc.handOver, "the persisted item is still listed");
  assert.equal(dead.doc.state, "needs-person");

  assert.deepEqual(boardFingerprint(SVC_PROJECT), before, "status writes nothing");
});

test("S8: a started daemon that exits at once ends the wait, with the last line it wrote", async () => {
  const daemon = fakeDaemon(4300);
  daemon.state.exitAtOnce = "error: the board's preset does not load";
  const project = path.join(BOARDS, "exit");
  const started = Date.now();
  const r = await runTarget(["provision", "local", "--board", "exit", "--preset", "demo"], ioWith({ ...daemon.io, daemonStartWaitMs: 30_000 }));
  assert.ok(Date.now() - started < 5_000, `returned in ${Date.now() - started} ms`);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(r.doc.daemon, { running: false, pid: null, env: null, group: null });
  assert.equal(r.doc.state, "needs-person");
  const items = r.doc.handOver.filter((i: any) => i.code === "daemon-exited");
  assert.equal(items.length, 1, JSON.stringify(r.doc.handOver));
  assert.equal(items[0].kind, "daemon");
  assert.equal(items[0].why, `the daemon (pid 4300) exited before it took the board: error: the board's preset does not load; what it said is in ${logOf(project)}`);
  assert.equal(items[0].command, `nexus transit daemon --project ${project}`);
  assert.ok(r.doc.changes.includes("started the daemon (pid 4300)"));
  assert.ok(!r.out.includes('"running":true'));
  assert.equal(daemon.state.exitAtOnce, null, "reset after one start");
  assert.equal(readTargetRecord(project)!.daemonPid, 4300);
});

test("S9: a daemon gone at the re-check after it took the board is daemon-exited", async () => {
  const daemon = fakeDaemon(4400);
  daemon.state.goneAfterTake = true;
  const project = path.join(BOARDS, "gone");
  const r = await runTarget(["provision", "local", "--board", "gone", "--preset", "demo"], ioWith({ ...daemon.io, daemonSettleMs: 20 }));
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.daemon.running, false);
  assert.equal(r.doc.state, "needs-person");
  const items = r.doc.handOver.filter((i: any) => i.code === "daemon-exited");
  assert.equal(items.length, 1, JSON.stringify(r.doc.handOver));
  assert.equal(items[0].why, `the daemon (pid 4400) took the board and was gone 0.02 s later; what it said is in ${logOf(project)}`);
  assert.equal(items[0].command, `nexus transit daemon --project ${project}`);
  assert.equal(daemon.state.goneAfterTake, false, "reset after one start");
});

test("S10: a real program that exits at once is daemon-exited, with what it wrote", linuxOnly, async () => {
  const started = Date.now();
  const r = await runTarget(
    ["provision", "local", "--board", "real", "--preset", "demo"],
    ioWith({
      startDaemon: (o: Parameters<typeof startDaemonDetached>[0]) => startDaemonDetached({ ...o, entry: [process.execPath, "-e", "console.error('fake daemon: no toolchain'); process.exit(3)"] }),
      daemonStartWaitMs: 30_000,
    }),
  );
  assert.ok(Date.now() - started < 10_000, `returned in ${Date.now() - started} ms`);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.daemon.running, false);
  assert.equal(r.doc.state, "needs-person");
  const items = r.doc.handOver.filter((i: any) => i.code === "daemon-exited");
  assert.equal(items.length, 1, JSON.stringify(r.doc.handOver));
  assert.ok(items[0].why.includes("exited before it took the board: fake daemon: no toolchain;"), items[0].why);
});
