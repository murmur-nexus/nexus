// f19c466b S5: `target provision --operator`. Without NEXUS_TRANSIT_TOOL_KEY in mur's config
// the operator is written and waits for a person, who gets the exact command that stores
// the board tool key (made 0600 beside the machine file, its contents printed nowhere);
// with it, a re-run starts serve, installs, launches and subscribes, in that order; a third
// run changes nothing; a launch that throws stops the serve it started. Every operator step
// is a fake through TargetIo.operator; mur's config is a scratch file.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { TargetOperatorIo } from "../src/transit/target/operator.js";
import { readTargetRecord } from "../src/transit/target/record.js";
import { demoPackage, fakeDaemon, runTarget, tmpdirPackage, writePackage } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-operator-")));
const MACHINE_DIR = path.join(TMP, "machine");
fs.mkdirSync(MACHINE_DIR);
const MACHINE_FILE = path.join(MACHINE_DIR, "machine.sqlite");
const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
process.env.NEXUS_TRANSIT_MACHINE_FILE = MACHINE_FILE;
const LIBRARY = path.join(TMP, "lib");
writePackage(LIBRARY, "demo", demoPackage());
const WORK_ROOT = path.join(TMP, "work");
writePackage(LIBRARY, "tmpdemo", tmpdirPackage(WORK_ROOT));
const SCRATCH_HOME = path.join(TMP, "home");
const MUR_CONFIG = path.join(SCRATCH_HOME, ".murmur", "config.yaml");
fs.mkdirSync(path.dirname(MUR_CONFIG), { recursive: true });
fs.writeFileSync(MUR_CONFIG, "registry:\n  scopes:\n    allow: [murmur]\n");
after(() => {
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
  fs.rmSync(TMP, { recursive: true, force: true });
});

const KEY_FILE = path.join(MACHINE_DIR, "tool.key");
const DOOR = "http://127.0.0.1:47123";

/**
 * A fake operator: each step records its name; pids from 7000; `alive` until stopped.
 * `launches` keeps each launch's options. `workRoot` is not faked: the real one reads the
 * board's preset as `operator init` does.
 */
function fakeOperator(opts: { launchThrows?: string } = {}) {
  const calls: string[] = [];
  const launches: { manifest: string; operatorDir: string; workdir: string | null }[] = [];
  const stops: number[] = [];
  const live = new Set<number>();
  let next = 7000;
  const ops: Partial<TargetOperatorIo> = {
    async init({ projectDir, name }) {
      calls.push("init");
      fs.mkdirSync(path.join(projectDir, ".nexus", "transit", "operators", name), { recursive: true });
      return { ok: true };
    },
    async startServe() {
      calls.push("startServe");
      const pid = next++;
      live.add(pid);
      return pid;
    },
    async install() {
      calls.push("install");
      return { ok: true };
    },
    async launch(o) {
      calls.push("launch");
      launches.push(o);
      if (opts.launchThrows !== undefined) throw new Error(opts.launchThrows);
      const pid = next++;
      live.add(pid);
      return { pid, door: DOOR };
    },
    async subscribe() {
      calls.push("subscribe");
      return { ok: true };
    },
    async unsubscribe() {
      calls.push("unsubscribe");
      return { ok: true };
    },
    stop(pid) {
      calls.push("stop");
      stops.push(pid);
      live.delete(pid);
    },
    alive: (pid) => live.has(pid),
  };
  return { ops, calls, stops, live, launches };
}

function ioFor(op: ReturnType<typeof fakeOperator>, daemon = fakeDaemon(6000)) {
  return {
    daemon,
    io: {
      cwd: TMP,
      machineFile: MACHINE_FILE,
      presetLibrary: LIBRARY,
      hostName: "host-o",
      target: { ...daemon.io, murConfigFile: MUR_CONFIG, operator: op.ops },
    },
  };
}

test("a missing credential hands over the exact command; with it, the operator runs", async () => {
  const op = fakeOperator();
  const { io, daemon } = ioFor(op);
  const argv = ["provision", "local", "--board", "op-1", "--preset", "demo", "--operator"];

  const first = await runTarget(argv, io);
  assert.equal(first.code, 0, first.out + first.err);
  assert.equal(first.doc.state, "needs-person");
  assert.deepEqual(first.doc.operator, { requested: true, state: "waiting-for-person", running: false, name: "operator", door: null });
  assert.deepEqual(
    first.doc.handOver.map((h: any) => ({ kind: h.kind, subject: h.subject, command: h.command, runOn: h.runOn })),
    [{ kind: "credential", subject: "NEXUS_TRANSIT_TOOL_KEY", command: `mur config set -g credentials.NEXUS_TRANSIT_TOOL_KEY "$(cat ${KEY_FILE})"`, runOn: "host-o" }],
  );
  assert.ok(fs.existsSync(KEY_FILE));
  assert.equal(fs.statSync(KEY_FILE).mode & 0o777, 0o600);
  const key = fs.readFileSync(KEY_FILE, "utf8").trim();
  assert.ok(key.length >= 32);
  assert.deepEqual(op.calls, ["init"], "only init ran");
  assert.equal(daemon.starts.length, 1, "the daemon was started");
  const project = path.join(MACHINE_DIR, "boards", "op-1");
  for (const text of [first.out, first.err, fs.readFileSync(path.join(project, ".nexus", "transit", "board", "target.json"), "utf8")]) {
    assert.ok(!text.includes(key), "the key is in no output");
  }

  // A person stores the credential; a re-run carries on from there.
  fs.appendFileSync(MUR_CONFIG, `credentials:\n  NEXUS_TRANSIT_TOOL_KEY: ${key}\n`);
  const second = await runTarget(argv, io);
  assert.equal(second.code, 0, second.out + second.err);
  assert.deepEqual(op.calls, ["init", "startServe", "install", "launch", "subscribe"]);
  assert.deepEqual(second.doc.operator, { requested: true, state: "running", running: true, name: "operator", door: DOOR });
  assert.equal(second.doc.state, "ready");
  assert.deepEqual(second.doc.handOver, []);
  // The demo preset keeps no workspace: operator init names no work root, so no --workdir.
  assert.deepEqual(op.launches.map((l) => l.workdir), [null]);
  const changes = second.doc.changes.join("\n");
  assert.match(changes, /started nexus transit serve on port \d+ \(pid 7000\)/);
  assert.match(changes, /installed the operator's artifacts/);
  assert.match(changes, /launched the operator capsule \(pid 7001\)/);
  assert.match(changes, new RegExp(`subscribed the operator operator at ${DOOR.replace(/[.]/g, "\\.")}`));
  assert.ok(!second.out.includes(key) && !second.err.includes(key));
  const record = readTargetRecord(project)!;
  assert.deepEqual(
    { state: record.operator!.state, servePid: record.operator!.servePid, capsulePid: record.operator!.capsulePid, door: record.operator!.door, subscriber: record.operator!.subscriber },
    { state: "running", servePid: 7000, capsulePid: 7001, door: DOOR, subscriber: "operator" },
  );

  // A third run changes nothing, and starts nothing.
  const third = await runTarget(argv, io);
  assert.equal(third.code, 0, third.out + third.err);
  assert.deepEqual(third.doc.changes, []);
  assert.equal(op.calls.length, 5);
  assert.equal(third.doc.operator.state, "running");

  // Without --operator, a recorded operator carries on as it is.
  const plain = await runTarget(["provision", "local", "--board", "op-1", "--preset", "demo"], io);
  assert.deepEqual(plain.doc.changes, []);
  assert.equal(plain.doc.operator.running, true);
});

test("a launch that throws stops the serve it started and leaves the operator failed with the error's words", async () => {
  const op = fakeOperator({ launchThrows: "the door did not open in 30 s" });
  const { io } = ioFor(op, fakeDaemon(6100));
  const r = await runTarget(["provision", "local", "--board", "op-2", "--preset", "demo", "--operator"], io);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(op.calls, ["init", "startServe", "install", "launch", "stop"]);
  assert.deepEqual(op.stops, [7000], "the serve it started was stopped");
  assert.equal(op.live.size, 0);
  assert.deepEqual(r.doc.operator, { requested: true, state: "failed", running: false, name: "operator", door: null });
  assert.ok(r.doc.changes.some((c: string) => c.includes("the door did not open in 30 s")), r.doc.changes.join("\n"));
  const record = readTargetRecord(path.join(MACHINE_DIR, "boards", "op-2"))!;
  assert.equal(record.operator!.state, "failed");
  assert.match(record.operator!.why!, /the operator capsule: the door did not open in 30 s/);
  assert.equal(record.operator!.servePid, null);
  assert.equal(record.state, "provisioned", "the board is still provisioned");
});

test("the operator capsule is launched in the work root operator init names, where the cards' clones live", async () => {
  const op = fakeOperator();
  const { io } = ioFor(op, fakeDaemon(6200));
  // The credential is in mur's config from the first test; this run goes straight to launch.
  const r = await runTarget(["provision", "local", "--board", "op-3", "--preset", "tmpdemo", "--operator"], io);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.operator.state, "running", r.doc.changes.join("\n"));
  assert.equal(op.launches.length, 1);
  assert.equal(op.launches[0].workdir, WORK_ROOT);
  assert.equal(op.launches[0].manifest, path.join(MACHINE_DIR, "boards", "op-3", ".nexus", "transit", "operators", "operator", "murmur.yaml"));
});
