// 96117c75: provision starts the board's daemon in the systemd user unit
// `nexus-transit-<board>`, against a scripted host: `systemctl`, `loginctl` and `systemd-run`
// are answered here and no unit is made. Covered: the exact calls; every reason a unit cannot
// be used, each with a detached daemon and one `no-own-unit` item; the unit another provision
// of the board started; a daemon that exits at once; what a repeat provision, `status` and
// `mv` say; the file the daemon's variables go through; and that no value of the environment is
// in an argument, a unit property, an output or a file of the board.
// The real user manager is tests/transitTarget.ownUnit.cgroup.test.ts.
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { boardPaths } from "../src/transit/board/paths.js";
import { ownUnitService, startDaemonInUnit, stopDaemonUnit, type HostCommand, type HostCommandResult, type OwnUnitIo, type UnitStartOptions } from "../src/transit/target/ownUnit.js";
import { readTargetRecord } from "../src/transit/target/record.js";
import { boardFingerprint, DEMO_PRESET, demoPackage, fakeDaemon, fakeProcRoot, filesHolding, runTarget, writePackage } from "./support/targetLibrary.js";
import { seedCards } from "./support/transitRun.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-own-unit-")));
const MACHINE_FILE = path.join(TMP, "machine", "machine.sqlite");
fs.mkdirSync(path.dirname(MACHINE_FILE));
const BOARDS = path.join(TMP, "machine", "boards");
const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
process.env.NEXUS_TRANSIT_MACHINE_FILE = MACHINE_FILE;
const LIBRARY = path.join(TMP, "lib");
writePackage(LIBRARY, "demo", demoPackage());
writePackage(LIBRARY, "startdemo", {
  "package.yaml": `format: 1\nname: startdemo\nversion: "0.1.0"\n`,
  "preset.yaml": `${DEMO_PRESET}start_command: "sh start.sh"\n`,
});
const RUNTIME = path.join(TMP, "run");
fs.mkdirSync(RUNTIME);
/** The arguments of `systemd-run` that would put a value in the unit. */
const inUnitProperties: string[] = [];
afterEach(() => {
  assert.deepEqual(inUnitProperties.splice(0), [], "no value in a unit property");
  assert.deepEqual(fs.readdirSync(RUNTIME), [], "no variables file is left");
});
after(() => {
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
  fs.rmSync(TMP, { recursive: true, force: true });
});

const ok = (stdout = ""): HostCommandResult => ({ code: 0, stdout, stderr: "", missing: false });
const failed = (stderr: string, code: number | null = 1): HostCommandResult => ({ code, stdout: "", stderr, missing: false });
const MISSING: HostCommandResult = { code: null, stdout: "", stderr: "", missing: true };

interface Unit {
  state: string;
  pid: number;
  folder: string;
}

/** The file `systemd-run` is told to read, as it is while the call runs. */
function variablesFile(args: readonly string[]): { path: string; mode: number; text: string } {
  const named = args.filter((a) => a.startsWith("EnvironmentFile="));
  assert.equal(named.length, 1, args.join(" "));
  const file = named[0]!.slice("EnvironmentFile=".length);
  return { path: file, mode: fs.statSync(file).mode & 0o777, text: fs.readFileSync(file, "utf8") };
}

/** A host whose one unit is `unit`. Each hook replaces that program's answer. */
function fakeSystemd() {
  const calls: { program: string; args: readonly string[]; env: NodeJS.ProcessEnv; timeoutMs: number }[] = [];
  const host = {
    calls,
    unit: null as Unit | null,
    linger: ok("yes\n"),
    environment: ok("HOME=/home/x\nLANG=C\n"),
    onShow: null as (() => HostCommandResult | null) | null,
    onRun: (() => ok()) as (args: readonly string[]) => HostCommandResult,
    onStop: (() => ok()) as () => HostCommandResult,
    names: () => calls.map((c) => (c.program === "systemctl" ? `systemctl ${c.args[1]}` : c.program)),
    run: null as unknown as HostCommand,
  };
  host.run = async (program, args, opts) => {
    calls.push({ program, args, env: opts.env, timeoutMs: opts.timeoutMs });
    if (program === "loginctl") return host.linger;
    if (program === "systemd-run") {
      const own = args.slice(0, args.indexOf("--"));
      const bad = own.filter((a) => /^(-E|--setenv)|^(-p|--property=)?Environment=/.test(a));
      inUnitProperties.push(...bad);
      assert.deepEqual(bad, [], "no value in a unit property");
      return host.onRun(args);
    }
    if (args[1] === "show-environment") return host.environment;
    if (args[1] === "stop") return host.onStop();
    const said = host.onShow?.() ?? null;
    if (said !== null) return said;
    const u = host.unit;
    return ok(u === null ? "MainPID=0\nLoadState=not-found\nActiveState=inactive\n" : `MainPID=${u.pid}\nWorkingDirectory=${u.folder}\nLoadState=loaded\nActiveState=${u.state}\n`);
  };
  return host;
}

type FakeSystemd = ReturnType<typeof fakeSystemd>;

const ENV = { PATH: "/usr/bin:/bin", HOME: TMP, XDG_RUNTIME_DIR: RUNTIME };
const project = (board: string) => path.join(BOARDS, board);
const logOf = (board: string) => path.join(boardPaths(project(board)).dir, "daemon.log");

/** `runTarget`'s io for a board whose daemons are `daemon`'s and whose host is `host`. */
function ioWith(host: FakeSystemd, daemon: ReturnType<typeof fakeDaemon>, more: Record<string, unknown> = {}, unitIo: OwnUnitIo = {}) {
  const on: OwnUnitIo = { run: host.run, platform: "linux", uid: 7, pollMs: 2, goneWaitMs: 40, ...unitIo };
  return {
    cwd: TMP,
    machineFile: MACHINE_FILE,
    presetLibrary: LIBRARY,
    hostName: "host-u",
    target: {
      ...daemon.io,
      env: ENV,
      startDaemonInUnit: (o: UnitStartOptions) => startDaemonInUnit({ ...o, entry: ["/opt/node", "/opt/nexus.js"] }, on),
      stopDaemonUnit: (o: { board: string; project: string }) => stopDaemonUnit(o, on),
      ...more,
    },
  };
}

/** systemd-run starts `pid`, which takes the board. */
function starts(host: FakeSystemd, daemon: ReturnType<typeof fakeDaemon>, board: string, pid: number) {
  host.onRun = () => {
    host.unit = { state: "active", pid, folder: project(board) };
    daemon.hold(project(board), pid);
    return ok();
  };
}

const provision = (board: string, io: ReturnType<typeof ioWith>, preset = "demo") => runTarget(["provision", "local", "--board", board, "--preset", preset], io);

test("provision starts the daemon in nexus-transit-<board>, with these arguments and no value", async () => {
  const canary = `canary-${randomBytes(8).toString("hex")}`;
  const host = fakeSystemd();
  const daemon = fakeDaemon();
  starts(host, daemon, "one", 5100);
  const start = host.onRun;
  let file: ReturnType<typeof variablesFile> | null = null;
  host.onRun = (args) => {
    file = variablesFile(args);
    return start(args);
  };
  host.environment = ok("HOME=/home/x\nLANG=C\nGTK_MODULES=a b\nODD-NAME=1\nXDG_RUNTIME_DIR=/run/user/7\nDBUS_SESSION_BUS_ADDRESS=unix:path=/x\n");
  const env = { ...ENV, SECRET_TOKEN: canary, "BASH_FUNC_x%%": canary, EMPTY: "" };
  const group = `/user.slice/app.slice/${ownUnitService("one")}`;
  const procRoot = fakeProcRoot(path.join(TMP, "proc-one"), { self: "/user.slice/session-3.scope", 5100: group });
  const io = ioWith(host, daemon, { env, procRoot });
  const r = await provision("one", io);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.state, "ready", r.out);
  assert.deepEqual(r.doc.handOver, []);
  assert.deepEqual(r.doc.daemon, { running: true, pid: 5100, env: [], group: { path: group, unit: "nexus-transit-one.service", shared: false, command: null } });
  assert.deepEqual(r.doc.changes.slice(-2), [
    "started the daemon (pid 5100) in nexus-transit-one.service",
    "started it without BASH_FUNC_x%%: systemd does not take their names or values",
  ]);
  assert.equal(daemon.starts.length, 0, "no detached daemon");

  const show = ["--user", "show", "nexus-transit-one.service", "-p", "LoadState", "-p", "ActiveState", "-p", "MainPID", "-p", "WorkingDirectory"];
  const log = logOf("one");
  const written = file!;
  assert.equal(path.dirname(written.path), RUNTIME);
  assert.match(path.basename(written.path), /^nexus-transit-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}\.env$/);
  assert.equal(written.mode, 0o600);
  assert.equal(written.text, `EMPTY=""\nHOME="${TMP}"\nPATH="/usr/bin:/bin"\nSECRET_TOKEN="${canary}"\nXDG_RUNTIME_DIR="${RUNTIME}"\n`);
  assert.ok(!fs.existsSync(written.path), "deleted once systemd-run returned");
  assert.deepEqual(
    host.calls.map((c) => [c.program, c.args, c.timeoutMs]),
    [
      ["systemctl", show, 10_000],
      ["loginctl", ["show-user", "7", "-p", "Linger", "--value"], 10_000],
      ["systemctl", ["--user", "show-environment"], 10_000],
      [
        "systemd-run",
        [
          ...["--user", "--collect", "--service-type=exec", "--unit=nexus-transit-one", `--working-directory=${project("one")}`],
          ...["-p", "OOMPolicy=continue", "-p", `StandardOutput=append:${log}`, "-p", `StandardError=append:${log}`],
          ...["-p", "UnsetEnvironment=LANG GTK_MODULES"],
          ...["-p", `EnvironmentFile=${written.path}`],
          ...["--", "/opt/node", "/opt/nexus.js", "transit", "daemon", "--project", project("one")],
        ],
        30_000,
      ],
      ["systemctl", show, 10_000],
    ],
  );
  assert.equal(host.calls[3]!.env.SECRET_TOKEN, canary, "systemd-run gets the daemon's environment as its own");
  assert.ok(!JSON.stringify(host.calls.map((c) => c.args)).includes(canary));
  assert.ok(!r.out.includes(canary) && !r.err.includes(canary));
  assert.deepEqual(filesHolding(project("one"), canary), []);
  assert.ok(fs.existsSync(log), "the log is there before the daemon writes to it");
  const record = readTargetRecord(project("one"))!;
  assert.deepEqual([record.daemonPid, record.daemonUnit, record.provisionGroup], [5100, "nexus-transit-one.service", "/user.slice/session-3.scope"]);

  // Again: the live daemon is found by its lock, no program is run and nothing is written.
  const before = boardFingerprint(project("one"));
  const asked = host.calls.length;
  const again = await provision("one", io);
  assert.deepEqual([again.doc.state, again.doc.changes, again.doc.daemon], ["ready", [], r.doc.daemon]);
  assert.equal(host.calls.length, asked);
  assert.deepEqual(boardFingerprint(project("one")), before);

  // The daemon died: the next provision starts one more, and the record names it.
  daemon.stop(project("one"));
  host.unit = null;
  starts(host, daemon, "one", 5101);
  const restarted = await provision("one", io);
  assert.equal(restarted.doc.daemon.pid, 5101);
  assert.deepEqual([readTargetRecord(project("one"))!.daemonPid, readTargetRecord(project("one"))!.daemonUnit], [5101, "nexus-transit-one.service"]);
});

test("a dollar in an argument is doubled, the program's own path is left alone, and nothing is unset when the manager's variables do not read", async () => {
  const host = fakeSystemd();
  host.environment = failed("no");
  const folder = path.join(TMP, "a $HOME b");
  fs.mkdirSync(folder);
  await startDaemonInUnit(
    { board: "d", projectDir: folder, presetFile: "/p/${X}.yaml", logFile: path.join(folder, "log"), env: ENV, entry: ["/opt/$n/node", "a$b"], held: () => false },
    { run: host.run, platform: "linux", uid: 7 },
  );
  const args = host.calls.find((c) => c.program === "systemd-run")!.args;
  assert.deepEqual(args.slice(args.indexOf("--") + 1), ["/opt/$n/node", "a$$b", "transit", "daemon", "--project", folder.replace("$", "$$$$"), "--preset", "/p/$${X}.yaml"]);
  assert.ok(args.includes(`--working-directory=${folder}`));
  assert.ok(!args.some((a) => a.startsWith("UnsetEnvironment")));
});

test("not Linux: no program is run, and provision is as it was", async () => {
  const host = fakeSystemd();
  const daemon = fakeDaemon(5200);
  const io = ioWith(host, daemon, {}, { platform: "darwin" });
  const r = await provision("mac", io);
  assert.deepEqual([r.code, r.doc.state, r.doc.handOver], [0, "ready", []]);
  assert.ok(r.doc.changes.includes("started the daemon (pid 5200)"));
  assert.equal(readTargetRecord(project("mac"))!.daemonUnit, null);
  assert.equal(await stopDaemonUnit({ board: "mac", project: project("mac") }, { run: host.run, platform: "darwin" }), "gone");
  assert.deepEqual(host.calls, []);
});

const LINGER = "loginctl enable-linger";
const NO_FOLDER = path.join(TMP, "no-such-folder");
const NOT_A_FOLDER = path.join(TMP, "lib", "demo", "preset.yaml");
const ASKED = ["systemctl show", "loginctl", "systemctl show-environment"];
const unwritten = (where: string) => `nexus could not write the daemon's variables to a private file in ${where}`;
const REASONS: { board: string; set?: (h: FakeSystemd) => void; env?: NodeJS.ProcessEnv; because: string; command: string | null; ran: string[] }[] = [
  { board: "no-folder", env: { XDG_RUNTIME_DIR: NO_FOLDER }, because: unwritten(`${NO_FOLDER} (ENOENT)`), command: null, ran: ASKED },
  { board: "not-a-folder", env: { XDG_RUNTIME_DIR: NOT_A_FOLDER }, because: unwritten(`${NOT_A_FOLDER} (ENOTDIR)`), command: null, ran: ASKED },
  { board: "relative", env: { XDG_RUNTIME_DIR: "run" }, because: unwritten("XDG_RUNTIME_DIR, which names no absolute path"), command: null, ran: ASKED },
  { board: "no-runtime", env: { XDG_RUNTIME_DIR: "" }, because: unwritten("XDG_RUNTIME_DIR, which names no absolute path"), command: null, ran: ASKED },
  { board: "no-systemctl", set: (h) => (h.onShow = () => MISSING), because: "this host has no systemctl", command: null, ran: ["systemctl show"] },
  { board: "no-loginctl", set: (h) => (h.linger = MISSING), because: "this host has no loginctl", command: null, ran: ["systemctl show", "loginctl"] },
  { board: "no-run", set: (h) => (h.onRun = () => MISSING), because: "this host has no systemd-run", command: null, ran: ["systemctl show", "loginctl", "systemctl show-environment", "systemd-run"] },
  {
    board: "no-manager",
    set: (h) => (h.onShow = () => failed("\nFailed to connect to bus: No medium found\nmore\n")),
    because: "no systemd user manager answers: Failed to connect to bus: No medium found",
    command: LINGER,
    ran: ["systemctl show"],
  },
  { board: "slow-manager", set: (h) => (h.onShow = () => failed("", null)), because: "no systemd user manager answers: it did not end within 10 s", command: LINGER, ran: ["systemctl show"] },
  { board: "no-linger", set: (h) => (h.linger = ok("no\n")), because: "this user's systemd user manager ends when you log out, and the daemon with it", command: LINGER, ran: ["systemctl show", "loginctl"] },
  { board: "no-user", set: (h) => (h.linger = failed("Failed to get user")), because: "this user's systemd user manager ends when you log out, and the daemon with it", command: LINGER, ran: ["systemctl show", "loginctl"] },
  {
    board: "in-use",
    set: (h) => (h.unit = { state: "active", pid: 77, folder: "/elsewhere/in-use" }),
    because: "the unit nexus-transit-in-use.service already runs for /elsewhere/in-use",
    command: "systemctl --user status nexus-transit-in-use.service",
    ran: ["systemctl show"],
  },
  {
    board: "unnamed",
    set: (h) => (h.unit = { state: "active", pid: 77, folder: "" }),
    because: "the unit nexus-transit-unnamed.service already runs for a folder it does not name",
    command: "systemctl --user status nexus-transit-unnamed.service",
    ran: ["systemctl show"],
  },
  {
    board: "refused",
    set: (h) => (h.onRun = () => failed("Failed to start transient service unit: no\n")),
    because: "systemd did not start it: Failed to start transient service unit: no",
    command: null,
    ran: ["systemctl show", "loginctl", "systemctl show-environment", "systemd-run", "systemctl show"],
  },
  { board: "silent", set: (h) => (h.onRun = () => failed("", 4)), because: "systemd did not start it: it exited 4", command: null, ran: ["systemctl show", "loginctl", "systemctl show-environment", "systemd-run", "systemctl show"] },
];

for (const c of REASONS) {
  test(`where no unit can be used (${c.board}), the daemon starts detached, with one no-own-unit item`, async () => {
    const host = fakeSystemd();
    c.set?.(host);
    const daemon = fakeDaemon(5300);
    const canary = `canary-${randomBytes(8).toString("hex")}`;
    const env = { ...ENV, SECRET_TOKEN: canary, ...c.env };
    // A uid with no folder under /run/user, so that an empty XDG_RUNTIME_DIR stays empty.
    const io = ioWith(host, daemon, { env }, { uid: 4_000_000_000 });
    const r = await provision(c.board, io);
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(host.names(), c.ran, "and no unit is stopped");
    assert.deepEqual([r.doc.daemon.running, r.doc.daemon.pid, r.doc.state], [true, 5300, "needs-person"]);
    assert.equal(daemon.starts.length, 1);
    assert.equal(daemon.starts[0]!.env!.SECRET_TOKEN, canary, "with all its variables");
    assert.ok(!r.out.includes(canary) && !r.err.includes(canary));
    assert.ok(r.doc.changes.includes("started the daemon (pid 5300)"));
    assert.equal(r.doc.handOver.length, 1, r.out);
    const { why, ...item } = r.doc.handOver[0];
    assert.deepEqual(item, { kind: "daemon", code: "no-own-unit", subject: "5300", command: c.command, runOn: "host-u" });
    assert.ok(
      why.startsWith(
        `the daemon (pid 5300) runs without a systemd unit of its own, because ${c.because}; so the memory its capsules use is not measured while they share its control group, and their limits are not learned; `,
      ),
      why,
    );
    assert.ok(why.endsWith(", then stop the daemon when no card is running (kill 5300) and run provision again"), why);
    assert.equal(readTargetRecord(project(c.board))!.daemonUnit, null);

    const before = boardFingerprint(project(c.board));
    const asked = host.calls.length;
    const again = await provision(c.board, io);
    assert.deepEqual(again.doc.changes, []);
    assert.deepEqual(again.doc.handOver, r.doc.handOver);
    assert.equal(host.calls.length, asked, "a live daemon asks systemd nothing");
    assert.deepEqual(boardFingerprint(project(c.board)), before, "no file written");
  });
}

test("status and mv repeat the item while that daemon runs or none does; another daemon ends it", async () => {
  const host = fakeSystemd();
  host.linger = ok("no\n");
  const daemon = fakeDaemon(5400);
  const service = "/system.slice/ci.service";
  const procRoot = fakeProcRoot(path.join(TMP, "proc-said"), { self: service, 5400: service });
  const io = ioWith(host, daemon, { procRoot });
  const r = await provision("said", io);
  const codes = (doc: any) => doc.handOver.map((i: any) => i.code);
  assert.deepEqual(codes(r.doc), ["shared-group", "no-own-unit"]);
  const again = await provision("said", io);
  assert.deepEqual([again.doc.changes, again.doc.handOver], [[], r.doc.handOver], "the same items in the same places");

  const item = r.doc.handOver[1];
  const saidBy = async (argv: string[]) => {
    const said = await runTarget(argv, io);
    assert.equal(said.code, 0, said.out + said.err);
    return { state: said.doc.state, item: said.doc.handOver.find((i: any) => i.code === "no-own-unit") };
  };
  const status = ["status", "local", "--board", "said"];
  assert.deepEqual(await saidBy(status), { state: "needs-person", item });
  const board = await openBoard({ projectDir: project("said"), mustExist: true });
  try {
    await seedCards(board, [{ title: "one", stage: "Backlog" }]);
  } finally {
    await board.close();
  }
  assert.deepEqual(await saidBy(["mv", "local", "1", "Build", "--board", "said"]), { state: "needs-person", item });
  daemon.stop(project("said"));
  assert.deepEqual(await saidBy(status), { state: "needs-person", item });

  // The person turned lingering on and ran provision again.
  host.linger = ok("yes\n");
  starts(host, daemon, "said", 5401);
  const fixed = await provision("said", io);
  assert.deepEqual([fixed.doc.state, fixed.doc.handOver, fixed.doc.daemon.pid], ["ready", [], 5401]);
  assert.deepEqual(await saidBy(status), { state: "ready", item: undefined });
});

test("a unit of this folder that is ending is waited for, and then one daemon is started", async () => {
  const host = fakeSystemd();
  const daemon = fakeDaemon();
  host.unit = { state: "deactivating", pid: 5500, folder: project("ending") };
  let looks = 0;
  host.onShow = () => {
    if (++looks === 3) host.unit = null;
    return null;
  };
  starts(host, daemon, "ending", 5501);
  const r = await provision("ending", ioWith(host, daemon, {}, { goneWaitMs: 5_000 }));
  assert.ok(r.doc.changes.includes("started the daemon (pid 5501) in nexus-transit-ending.service"), r.out);
  assert.deepEqual(host.names().filter((n) => n !== "systemctl show"), ["loginctl", "systemctl show-environment", "systemd-run"]);
});

test("a unit of this folder that takes the lock, or stays, is used, and no second daemon is started", async () => {
  for (const [board, takes] of [["taking", true], ["staying", false]] as const) {
    const host = fakeSystemd();
    const daemon = fakeDaemon();
    host.unit = { state: "active", pid: 5600, folder: project(board) };
    let looks = 0;
    host.onShow = () => {
      if (++looks === 3 && takes) daemon.hold(project(board), 5600);
      return null;
    };
    const r = await provision(board, ioWith(host, daemon, { pidAlive: (pid: number) => pid === 5600, daemonStartWaitMs: 30, pollMs: 5 }, { goneWaitMs: takes ? 5_000 : 30 }));
    assert.equal(r.code, 0, r.out + r.err);
    assert.ok(r.doc.changes.includes(`used the daemon already starting in nexus-transit-${board}.service (pid 5600)`), r.out);
    assert.equal(daemon.starts.length, 0);
    assert.ok(host.names().every((n) => n === "systemctl show"), host.names().join());
    assert.equal(readTargetRecord(project(board))!.daemonUnit, ownUnitService(board));
    assert.equal(r.doc.daemon.running, takes);
    assert.deepEqual(r.doc.handOver.map((i: any) => i.code), takes ? [] : [null], "not in the board: the item there has always been");
  }
});

test("two provisions at once: the one systemd refuses uses the other's daemon", async () => {
  for (const [board, answer] of [["race", failed("Unit nexus-transit-race.service was already loaded or has a fragment file.")], ["slow", failed("", null)]] as const) {
    const host = fakeSystemd();
    const daemon = fakeDaemon();
    host.onRun = () => {
      host.unit = { state: "active", pid: 5700, folder: project(board) };
      daemon.hold(project(board), 5700);
      return answer;
    };
    const r = await provision(board, ioWith(host, daemon));
    assert.deepEqual([r.doc.state, r.doc.daemon.pid, daemon.starts.length], ["ready", 5700, 0], r.out);
    assert.ok(r.doc.changes.includes(`used the daemon already starting in nexus-transit-${board}.service (pid 5700)`), r.out);
  }
});

test("a daemon that exits before systemd is asked for its pid is daemon-exited, with its last line, and no other is started", async () => {
  const host = fakeSystemd();
  const daemon = fakeDaemon();
  host.onRun = () => {
    fs.appendFileSync(logOf("gone"), "error: no such preset\n");
    return ok();
  };
  const asked: number[] = [];
  const r = await provision("gone", ioWith(host, daemon, { pidAlive: (pid: number) => (asked.push(pid), false) }));
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.daemon.running, false);
  assert.ok(r.doc.changes.includes("started the daemon in nexus-transit-gone.service"), r.out);
  assert.deepEqual(r.doc.handOver.map((i: any) => [i.code, i.why]), [
    ["daemon-exited", `the daemon exited before it took the board: error: no such preset; what it said is in ${logOf("gone")}`],
  ]);
  assert.deepEqual([asked, daemon.starts.length], [[], 0]);
});

test("a detached daemon that exits gives daemon-exited alone: the next provision says why it had no unit", async () => {
  const host = fakeSystemd();
  host.linger = ok("no\n");
  const daemon = fakeDaemon();
  daemon.state.exitAtOnce = "error: no";
  const r = await provision("died", ioWith(host, daemon));
  assert.deepEqual(r.doc.handOver.map((i: any) => i.code), ["daemon-exited"]);
  // Alive, but slow to take the board: both are said.
  const slow = fakeDaemon(5800);
  slow.io.startDaemon = () => 5800;
  const s = await provision("late", ioWith(host, slow, { pidAlive: () => true, daemonStartWaitMs: 10, pollMs: 2 }));
  assert.deepEqual(s.doc.handOver.map((i: any) => [i.code, i.subject]), [[null, null], ["no-own-unit", "5800"]]);
});

test("the start command runs once and gives the unit's daemon its environment, in a unit or without", async () => {
  for (const [board, linger] of [["cmd-unit", "yes\n"], ["cmd-none", "no\n"]] as const) {
    const secret = `value-${randomBytes(8).toString("hex")}`;
    fs.mkdirSync(project(board), { recursive: true });
    fs.writeFileSync(path.join(project(board), "start.sh"), `echo ran >> runs\nFROM_START=$SEED exec nexus transit daemon --project "$(pwd)"\n`);
    const host = fakeSystemd();
    host.linger = ok(linger);
    const daemon = fakeDaemon(5900);
    starts(host, daemon, board, 5901);
    const start = host.onRun;
    let text = "";
    host.onRun = (args) => {
      text = variablesFile(args).text;
      return start(args);
    };
    const r = await provision(board, ioWith(host, daemon, { env: { ...ENV, PATH: process.env.PATH, SEED: secret } }), "startdemo");
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(fs.readFileSync(path.join(project(board), "runs"), "utf8"), "ran\n");
    assert.deepEqual([r.doc.daemon.running, r.doc.daemon.env], [true, ["FROM_START"]], r.out);
    const run = host.calls.find((c) => c.program === "systemd-run");
    if (linger === "yes\n") {
      assert.match(text, new RegExp(`^FROM_START="${secret}"$`, "m"));
      assert.equal(run!.env.FROM_START, secret);
      assert.equal(daemon.starts.length, 0);
    } else {
      assert.equal(run, undefined);
      assert.equal(daemon.starts[0]!.env!.FROM_START, secret);
    }
    assert.ok(!r.out.includes(secret) && !JSON.stringify(host.calls.map((c) => c.args)).includes(secret));
  }
});

test("stopDaemonUnit: gone, ended by itself, stopped, still running, and never another folder's", async () => {
  const at = { board: "b", project: "/boards/b", env: ENV };
  const here = { state: "deactivating", pid: 9, folder: "/boards/b" };
  const stopWith = async (unit: Unit | null, set: (h: FakeSystemd) => void = () => {}, goneWaitMs = 20) => {
    const host = fakeSystemd();
    host.unit = unit;
    set(host);
    const outcome = await stopDaemonUnit(at, { run: host.run, platform: "linux", uid: 7, pollMs: 2, goneWaitMs });
    return { outcome, stops: host.calls.filter((c) => c.args[1] === "stop").map((c) => [c.args, c.timeoutMs]) };
  };
  const stop = [[["--user", "stop", "nexus-transit-b.service"], 100_000]];
  assert.deepEqual(await stopWith(null), { outcome: "gone", stops: [] });
  assert.deepEqual(await stopWith({ ...here, state: "failed" }), { outcome: "gone", stops: [] });
  assert.deepEqual(await stopWith({ ...here, state: "active", folder: "/other/b" }), { outcome: "gone", stops: [] });
  let looks = 0;
  const ends = (h: FakeSystemd) => {
    h.onShow = () => {
      if (++looks === 3) h.unit = null;
      return null;
    };
  };
  assert.deepEqual(await stopWith(here, ends, 5_000), { outcome: "gone", stops: [] });
  const stops = (h: FakeSystemd) => {
    h.onStop = () => {
      h.unit = null;
      return ok();
    };
  };
  assert.deepEqual(await stopWith(here, stops), { outcome: "stopped", stops: stop });
  assert.deepEqual(await stopWith(here), { outcome: "still-running", stops: stop });
});

const direct = (host: FakeSystemd, env: NodeJS.ProcessEnv = ENV) =>
  startDaemonInUnit(
    { board: "f", projectDir: TMP, presetFile: null, logFile: path.join(TMP, "f.log"), env, entry: ["/opt/node"], held: () => false },
    { run: host.run, platform: "linux", uid: 7 },
  );

test("the file holds one quoted entry per variable, with only a quote, a backslash, a backtick and a dollar escaped", async () => {
  const host = fakeSystemd();
  let text = "";
  host.onRun = (args) => ((text = variablesFile(args).text), ok());
  await direct(host, { XDG_RUNTIME_DIR: RUNTIME, B: ` "q" 'q' \\ \` $HOME \${PATH} $$ %h \\n # `, A: "one\\\ntwo\t\u001b[31m\r end\\", EMPTY: "", UNSET: undefined });
  assert.equal(text, `A="one\\\\\ntwo\t\u001b[31m\r end\\\\"\nB=" \\"q\\" 'q' \\\\ \\\` \\$HOME \\\${PATH} \\$\\$ %h \\\\n # "\nEMPTY=""\nXDG_RUNTIME_DIR="${RUNTIME}"\n`);
});

test("the file is gone after every outcome of systemd-run, and no two calls share one", async () => {
  const outcomes: [string, HostCommandResult | Error][] = [
    ["started", ok()],
    ["refused", failed("no")],
    ["timed out", failed("", null)],
    ["no systemd-run", MISSING],
    ["threw", new Error("boom")],
    ["lost to another provision", failed("already loaded")],
  ];
  const files = new Set<string>();
  for (const [what, outcome] of outcomes) {
    const host = fakeSystemd();
    host.onRun = (args) => {
      files.add(variablesFile(args).path);
      if (what === "lost to another provision") host.unit = { state: "active", pid: 8, folder: TMP };
      if (outcome instanceof Error) throw outcome;
      return outcome;
    };
    const lookedAt: string[][] = [];
    host.onShow = () => (lookedAt.push(fs.readdirSync(RUNTIME)), null);
    if (outcome instanceof Error) await assert.rejects(direct(host), outcome);
    else await direct(host);
    assert.deepEqual(fs.readdirSync(RUNTIME), [], what);
    assert.ok(lookedAt.every((l) => l.length === 0), `${what}: gone before the unit is looked at again`);
  }
  assert.equal(files.size, outcomes.length);
});

test("a file that cannot be deleted is an error", async () => {
  const host = fakeSystemd();
  let file = "";
  host.onRun = (args) => {
    // A folder in the file's place, which a delete of a file does not remove.
    file = variablesFile(args).path;
    fs.rmSync(file);
    fs.mkdirSync(file);
    return ok();
  };
  try {
    await assert.rejects(direct(host), { code: "ERR_FS_EISDIR" });
  } finally {
    fs.rmdirSync(file);
  }
});

test("a variable whose value holds a noncharacter is left out, named, and unset where the manager has it", async () => {
  const host = fakeSystemd();
  const daemon = fakeDaemon();
  starts(host, daemon, "nonchar", 6100);
  const start = host.onRun;
  let file = "";
  let args: readonly string[] = [];
  host.onRun = (a) => {
    args = a;
    file = variablesFile(a).text;
    return start(a);
  };
  host.environment = ok("BAD_BMP=from-the-manager\nHOME=/home/x\n");
  const env = { ...ENV, BAD_BMP: "a\uffff", BAD_ARABIC: "\ufdd0", BAD_LAST: "\u{10ffff}b", BAD_PLANE: "\u{1fffe}", KEPT: "\ufffd\u{1f600}" };
  const r = await provision("nonchar", ioWith(host, daemon, { env }));
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(r.doc.changes.includes("started it without BAD_ARABIC, BAD_BMP, BAD_LAST, BAD_PLANE: systemd does not take their names or values"), r.out);
  assert.ok(args.includes("UnsetEnvironment=BAD_BMP"), args.join(" "));
  assert.ok(!file.includes("BAD_"), file);
  assert.ok(file.includes('KEPT="\ufffd\u{1f600}"\n'), file);
});
