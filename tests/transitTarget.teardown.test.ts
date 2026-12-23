// f19c466b S7: `target teardown` stops the operator (unsubscribe, its capsule, serve), stops
// each running card with the existing `stop`, stops the daemon and waits for it to let the
// board go, archives every card with the existing `archive` (which gives each workspace
// back), writes the board log entry and marks target.json archived; it keeps every file.
// A second teardown changes nothing. A daemon that keeps the board leaves the cards as
// they are, with a `kill <pid>` hand-over, and a later teardown finishes. A daemon in a
// systemd unit of its own has that unit seen gone too (96117c75). The daemon and
// the operator are fakes; card 2 runs under the fake launcher; the workspaces are real.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { loadPreset } from "../src/transit/preset/index.js";
import { createTickEngine } from "../src/transit/run/index.js";
import type { TargetOperatorIo } from "../src/transit/target/operator.js";
import { readTargetRecord } from "../src/transit/target/record.js";
import { TEARDOWN_LOG_ENTRY } from "../src/transit/target/local.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { machineWith } from "./support/intervene.js";
import { installMurStub } from "./support/murStub.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, seedCards } from "./support/transitRun.js";
import { demoPackage, fakeDaemon, fakeProcRoot, runTarget, writePackage } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-teardown-")));
const MACHINE_DIR = path.join(TMP, "machine");
fs.mkdirSync(MACHINE_DIR);
const MACHINE_FILE = path.join(MACHINE_DIR, "machine.sqlite");
const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
process.env.NEXUS_TRANSIT_MACHINE_FILE = MACHINE_FILE;
const WORKSPACES = path.join(TMP, "workspaces");
const LIBRARY = path.join(TMP, "lib");
writePackage(LIBRARY, "demo", demoPackage());
// Build: a script on a tmpdir workspace, left for a person; Work: a one member roster.
writePackage(LIBRARY, "tmpwork", {
  "package.yaml": 'format: 1\nname: tmpwork\nversion: "0.1.0"\nrequires: { mur: ">=0.18.0" }\n',
  "preset.yaml": `version: 2
name: "tmpwork"
mode: transit
workspace_provider: { type: tmpdir, config: { root: ${JSON.stringify(WORKSPACES)} } }
stages:
  - name: Backlog
    executor: null
    advance_on: manual
  - name: Build
    executor: { type: script, apply: "true", reverse: "true" }
    advance_on: manual
  - name: Work
    executor:
      type: roster
      roster: { path: rosters/agent }
      template: templates/brief.md
      stage_intent: "Do the work."
    advance_on: executor_success
  - name: Done
    executor: null
    advance_on: manual
`,
  "rosters/agent/roster.yaml": "roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsules/agent\n    entry: true\n",
  "capsules/agent/murmur.yaml": 'name: local/agent\nversion: "0.1.0"\nruntime: capsule\ninference:\n  model: stub\n',
  "templates/brief.md": "# Brief\n\n{{ card }}\n",
});
const SCRATCH_HOME = path.join(TMP, "home");
const MUR_CONFIG = path.join(SCRATCH_HOME, ".murmur", "config.yaml");
fs.mkdirSync(path.dirname(MUR_CONFIG), { recursive: true });
fs.writeFileSync(MUR_CONFIG, "credentials:\n  NEXUS_TRANSIT_TOOL_KEY: set-by-a-person\n");
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
  fs.rmSync(TMP, { recursive: true, force: true });
});

function fakeOperator() {
  const calls: string[] = [];
  const live = new Set<number>();
  let next = 8000;
  const ops: Partial<TargetOperatorIo> = {
    init: async ({ projectDir, name }) => {
      fs.mkdirSync(path.join(projectDir, ".nexus", "transit", "operators", name), { recursive: true });
      return { ok: true };
    },
    startServe: async () => {
      const pid = next++;
      live.add(pid);
      return pid;
    },
    install: async () => ({ ok: true }),
    launch: async () => {
      const pid = next++;
      live.add(pid);
      return { pid, door: "http://127.0.0.1:47200" };
    },
    subscribe: async () => ({ ok: true }),
    unsubscribe: async ({ name }) => {
      calls.push(`unsubscribe ${name}`);
      return { ok: true };
    },
    stop: (pid) => {
      calls.push(`stop ${pid}`);
      live.delete(pid);
    },
    alive: (pid) => live.has(pid),
  };
  return { ops, calls, live };
}

const project = (board: string) => path.join(MACHINE_DIR, "boards", board);

test("teardown stops everything, releases clones, archives the board, and can run twice", async () => {
  const daemon = fakeDaemon(4900);
  const op = fakeOperator();
  const asked: string[] = [];
  let formationId = "";
  const io = {
    cwd: TMP,
    machineFile: MACHINE_FILE,
    presetLibrary: LIBRARY,
    hostName: "host-t",
    interventions: {
      readMachine: async () => machineWith(),
      stopFormation: async (id: string) => {
        asked.push(id);
        return { stopped: true, lines: [`stopped team ${id}`] };
      },
    },
    target: { ...daemon.io, murConfigFile: MUR_CONFIG, operator: op.ops },
  };
  const dir = project("t-1");
  const provisioned = await runTarget(["provision", "local", "--board", "t-1", "--preset", "tmpwork", "--operator"], io);
  assert.equal(provisioned.code, 0, provisioned.out + provisioned.err);
  assert.equal(provisioned.doc.operator.state, "running");

  // Card 1 runs Build and keeps its workspace; card 2 is running at Work.
  const record = readTargetRecord(dir)!;
  const preset = (await loadPreset(record.presetFile)).preset;
  const board = await openBoard({ projectDir: dir, mustExist: true });
  const launcher = fakeLauncher();
  const engineOf = () => createTickEngine({ board, preset, projectDir: dir, launcher, reports: NO_REPORT_STORE, daemonId: dmn(1), preflight: PASSING_PREFLIGHT });
  let engine2: Awaited<ReturnType<typeof engineOf>> | null = null;
  try {
    const [one] = await seedCards(board, [{ title: "holds a workspace", stage: "Build" }]);
    const engine1 = await engineOf();
    await engine1.tick();
    await engine1.drain();
    const workspace = path.join(WORKSPACES, one!.cardId);
    assert.ok(fs.existsSync(workspace), "card 1 holds a workspace");
    assert.equal((await board.findCard({ cardId: one!.cardId }))!.stage, "Build");
    await seedCards(board, [{ title: "running", stage: "Work" }]);
    engine2 = await engineOf();
    await engine2.tick();
    assert.equal(launcher.launches.length, 1);
    formationId = launcher.launches[0].runId.formationId!;
    assert.ok((await board.listCards()).find((c) => c.number === 2)!.running, "card 2 is running");

    const first = await runTarget(["teardown", "local", "--board", "t-1"], io);
    assert.equal(first.code, 0, first.out + first.err);
    assert.equal(first.doc.state, "archived");
    assert.deepEqual(first.doc.changes, [
      "unsubscribed the operator operator",
      "stopped the operator capsule (pid 8001)",
      "stopped nexus transit serve (pid 8000)",
      "stopped card 2",
      "stopped the daemon (pid 4900)",
      "archived card 1",
      "archived card 2",
      `wrote the board log entry "${TEARDOWN_LOG_ENTRY}"`,
    ]);
    assert.deepEqual(op.calls, ["unsubscribe operator", "stop 8001", "stop 8000"]);
    assert.deepEqual(asked, [formationId], "card 2's team was stopped through the existing stop");
    assert.deepEqual(daemon.signals, [{ pid: 4900, signal: "SIGTERM" }]);
    assert.deepEqual(first.doc.daemon, { running: false, pid: null, env: null, group: null });
    assert.equal(first.doc.operator.state, "stopped");
    assert.equal(first.doc.operator.running, false);
    assert.deepEqual(first.doc.handOver, []);

    for (const c of await board.listCards({ includeArchived: true })) assert.notEqual(c.archivedAt, null, `card ${c.number} is archived`);
    assert.ok(!fs.existsSync(workspace), "card 1's workspace folder is gone");
    const log = await board.listEvents({ kinds: ["log-entry"] });
    assert.ok(log.some((e) => (e.payload as { what?: unknown }).what === TEARDOWN_LOG_ENTRY), "the board log has the entry");
    assert.equal(readTargetRecord(dir)!.state, "archived");
    assert.ok(fs.existsSync(path.join(dir, ".nexus", "transit", "preset.yaml")), "files are kept");

    const second = await runTarget(["teardown", "local", "--board", "t-1"], io);
    assert.equal(second.code, 0, second.out + second.err);
    assert.deepEqual(second.doc.changes, []);
    assert.equal(second.doc.state, "archived");

    const status = await runTarget(["status", "local", "--board", "t-1"], io);
    assert.equal(status.code, 0, status.out + status.err);
    assert.equal(status.doc.state, "archived");

    const again = await runTarget(["provision", "local", "--board", "t-1", "--preset", "tmpwork"], io);
    assert.equal(again.code, 1);
    assert.equal(again.doc.error.code, "board-archived");
  } finally {
    launcher.endAll();
    if (engine2 !== null) await engine2.drain();
    await board.close();
  }
});

test("a daemon that keeps the board leaves the cards for a person, and a later teardown finishes", async () => {
  const daemon = fakeDaemon(4950);
  daemon.state.releaseOnTerm = false;
  const io = { cwd: TMP, machineFile: MACHINE_FILE, presetLibrary: LIBRARY, hostName: "host-t", target: { ...daemon.io, daemonStopWaitMs: 60, pollMs: 10 } };
  const dir = project("t-2");
  const provisioned = await runTarget(["provision", "local", "--board", "t-2", "--preset", "demo"], io);
  assert.equal(provisioned.code, 0, provisioned.out + provisioned.err);
  const board = await openBoard({ projectDir: dir, mustExist: true });
  try {
    await seedCards(board, [{ title: "resting", stage: "Backlog" }]);
  } finally {
    await board.close();
  }

  const held = await runTarget(["teardown", "local", "--board", "t-2"], io);
  assert.equal(held.code, 0, held.out + held.err);
  assert.equal(held.doc.state, "needs-person");
  assert.deepEqual(held.doc.changes, ["sent SIGTERM to the daemon (pid 4950)"]);
  assert.deepEqual(
    held.doc.handOver.map((h: any) => ({ kind: h.kind, command: h.command, runOn: h.runOn })),
    [{ kind: "daemon", command: "kill 4950", runOn: "host-t" }],
  );
  const check = await openBoard({ projectDir: dir, mustExist: true });
  try {
    assert.ok((await check.listCards()).every((c) => c.archivedAt === null), "no card was archived");
  } finally {
    await check.close();
  }
  assert.equal(readTargetRecord(dir)!.state, "provisioned");

  daemon.stop(dir);
  const done = await runTarget(["teardown", "local", "--board", "t-2"], io);
  assert.equal(done.code, 0, done.out + done.err);
  assert.equal(done.doc.state, "archived");
  assert.deepEqual(done.doc.changes, ["archived card 1", `wrote the board log entry "${TEARDOWN_LOG_ENTRY}"`]);
});

test("teardown sees the daemon's own unit gone once the board is let go, and leaves the cards when it is not", async () => {
  const unitIo = (daemon: ReturnType<typeof fakeDaemon>, answers: ("gone" | "stopped" | "still-running")[], procRoot?: string) => {
    const asked: { board: string; project: string }[] = [];
    return {
      asked,
      io: {
        cwd: TMP,
        machineFile: MACHINE_FILE,
        presetLibrary: LIBRARY,
        hostName: "host-t",
        target: {
          ...daemon.io,
          ...(procRoot === undefined ? {} : { procRoot }),
          stopDaemonUnit: async (o: { board: string; project: string }) => {
            assert.equal(daemon.io.driverAlive!(o.project), null, "after the daemon let the board go");
            asked.push({ board: o.board, project: o.project });
            return answers.shift()!;
          },
        },
      },
    };
  };
  const inUnit = (daemon: ReturnType<typeof fakeDaemon>, pid: number) => ({
    startDaemonInUnit: async (o: { projectDir: string }) => {
      daemon.hold(o.projectDir, pid);
      return { kind: "started" as const, pid, adopted: false, skipped: [] };
    },
  });
  const log = `wrote the board log entry "${TEARDOWN_LOG_ENTRY}"`;

  for (const [board, answer, changes] of [
    ["u-gone", "gone", ["stopped the daemon (pid 4960)", log]],
    ["u-stopped", "stopped", ["stopped the daemon (pid 4960)", `stopped the unit nexus-transit-u-stopped.service`, log]],
  ] as const) {
    const daemon = fakeDaemon();
    const { io, asked } = unitIo(daemon, [answer]);
    await runTarget(["provision", "local", "--board", board, "--preset", "demo"], { ...io, target: { ...io.target, ...inUnit(daemon, 4960) } });
    const r = await runTarget(["teardown", "local", "--board", board], io);
    assert.deepEqual([r.code, r.doc.state, r.doc.changes, r.doc.handOver], [0, "archived", changes, []], r.out);
    assert.deepEqual(asked, [{ board, project: project(board) }]);
    assert.deepEqual(daemon.signals, [{ pid: 4960, signal: "SIGTERM" }]);
  }

  // A person started the daemon in the unit with the printed line: its control group says so.
  const daemon = fakeDaemon(4970);
  const procRoot = fakeProcRoot(path.join(TMP, "proc"), { 4970: "/user.slice/app.slice/nexus-transit-u-still.service" });
  const { io, asked } = unitIo(daemon, ["still-running", "gone"], procRoot);
  await runTarget(["provision", "local", "--board", "u-still", "--preset", "demo"], io);
  assert.equal(readTargetRecord(project("u-still"))!.daemonUnit, null);
  const board = await openBoard({ projectDir: project("u-still"), mustExist: true });
  try {
    await seedCards(board, [{ title: "resting", stage: "Backlog" }]);
  } finally {
    await board.close();
  }
  const held = await runTarget(["teardown", "local", "--board", "u-still"], io);
  assert.deepEqual([held.code, held.doc.state, held.doc.changes], [0, "needs-person", ["stopped the daemon (pid 4970)"]], held.out);
  assert.deepEqual(
    held.doc.handOver.map((h: any) => [h.kind, h.code, h.subject, h.command, h.runOn]),
    [["daemon", null, "nexus-transit-u-still.service", "systemctl --user stop nexus-transit-u-still.service", "host-t"]],
  );
  assert.equal(readTargetRecord(project("u-still"))!.state, "provisioned");
  const done = await runTarget(["teardown", "local", "--board", "u-still"], io);
  assert.deepEqual([done.doc.state, done.doc.changes], ["archived", ["archived card 1", log]], done.out);
  assert.equal(asked.length, 2, "asked again, with no daemon alive");

  // A board whose daemon had no unit never asks.
  const bare = fakeDaemon(4980);
  const none = unitIo(bare, []);
  await runTarget(["provision", "local", "--board", "u-none", "--preset", "demo"], none.io);
  const r = await runTarget(["teardown", "local", "--board", "u-none"], none.io);
  assert.deepEqual([r.doc.state, none.asked], ["archived", []]);
});

test("teardown of an unknown id refuses with no-board", async () => {
  const r = await runTarget(["teardown", "local", "--board", "none-here"], { cwd: TMP, machineFile: MACHINE_FILE, presetLibrary: LIBRARY });
  assert.equal(r.code, 1);
  assert.equal(r.doc.error.code, "no-board");
});
