// f19c466b S9: a `command` target. The caller's targets.yaml names `box`, whose command
// runs tests/support/targetChild.ts: the far side's own `local` target, with its own
// machine file and preset library. provision, status and teardown go through it; the real
// daemon is a grandchild process. Each child's argv is the configured argv plus the six
// fixed words, and its environment holds only the allowlist and the target's `env:`, so the
// canaries this process carries reach no child, no output and no file. A child that prints
// no JSON, exits 3, or outlives timeout_secs refuses with route-failed.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { boardPaths } from "../src/transit/board/paths.js";
import { readDriverLock } from "../src/transit/run/driverLock.js";
import { childEnv } from "../src/transit/target/route.js";
import { filesHolding, makeTargetLibrary, runTarget } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-command-")));
const CALLER = path.join(TMP, "caller");
const REMOTE = path.join(TMP, "remote");
fs.mkdirSync(CALLER);
fs.mkdirSync(REMOTE);
const CALLER_MACHINE = path.join(CALLER, "machine.sqlite");
const REMOTE_MACHINE = path.join(REMOTE, "machine.sqlite");
const DUMP = path.join(TMP, "env-dump.jsonl");
const LIBRARY = makeTargetLibrary(TMP);
fs.writeFileSync(path.join(REMOTE, "targets.yaml"), `targets:\n  local:\n    type: local\n    presets: ${JSON.stringify(LIBRARY)}\n`);

const CHILD = fileURLToPath(new URL("./support/targetChild.ts", import.meta.url));
const COMMAND = [process.execPath, "--import", import.meta.resolve("tsx"), CHILD];
const yamlList = (argv: string[]) => `[${argv.map((a) => JSON.stringify(a)).join(", ")}]`;
fs.writeFileSync(
  path.join(CALLER, "targets.yaml"),
  [
    "targets:",
    "  box:",
    "    type: command",
    `    command: ${yamlList(COMMAND)}`,
    "    env:",
    `      NEXUS_TRANSIT_MACHINE_FILE: ${JSON.stringify(REMOTE_MACHINE)}`,
    `      TARGET_CHILD_ENV_DUMP: ${JSON.stringify(DUMP)}`,
    `      TARGET_CHILD_PROC_ROOT: ${JSON.stringify(path.join(TMP, "no-proc"))}`,
    "  notjson:",
    "    type: command",
    `    command: ${yamlList([process.execPath, "-e", "console.log('not json')"])}`,
    "  exit3:",
    "    type: command",
    `    command: ${yamlList([process.execPath, "-e", "process.exit(3)"])}`,
    "  sleepy:",
    "    type: command",
    `    command: ${yamlList([process.execPath, "-e", "setTimeout(() => {}, 30000)"])}`,
    "    timeout_secs: 1",
    "",
  ].join("\n"),
);

const CANARY = `canary-${randomBytes(8).toString("hex")}`;
const saved = {
  NEXUS_TRANSIT_MACHINE_FILE: process.env.NEXUS_TRANSIT_MACHINE_FILE,
  NEXUS_CANARY_TOKEN: process.env.NEXUS_CANARY_TOKEN,
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
};
process.env.NEXUS_TRANSIT_MACHINE_FILE = CALLER_MACHINE;
process.env.NEXUS_CANARY_TOKEN = CANARY;
process.env.ANTHROPIC_API_KEY = CANARY;

const BOARD_DIR = path.join(REMOTE, "boards", "e2e");
const pids = new Set<number>();

function kill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

after(() => {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(BOARD_DIR, ".nexus", "transit", "board", "target.json"), "utf8")) as { daemonPid?: number | null };
    if (typeof record.daemonPid === "number") pids.add(record.daemonPid);
  } catch {
    // no record
  }
  const holder = readDriverLock({ paths: boardPaths(BOARD_DIR) });
  if (holder !== null) pids.add(holder.pid);
  for (const pid of pids) kill(pid);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

const io = { cwd: TMP, machineFile: CALLER_MACHINE };

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface Dump {
  argv: string[];
  env: Record<string, string>;
}

function dumps(): Dump[] {
  return fs.readFileSync(DUMP, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Dump);
}

test("a command target provisions, polls and tears down, and passes on none of the caller's environment", { timeout: 120_000 }, async () => {
  const outputs: string[] = [];
  const provision = await runTarget(["provision", "box", "--board", "e2e", "--preset", "demo"], io);
  outputs.push(provision.out, provision.err);
  assert.equal(provision.code, 0, provision.out + provision.err);
  assert.equal(provision.doc.target, "box");
  assert.equal(provision.doc.route, "command");
  assert.equal(provision.doc.state, "ready", JSON.stringify(provision.doc.handOver));
  assert.equal(provision.doc.daemon.running, true);
  assert.equal(provision.doc.project, BOARD_DIR);
  const daemonPid = provision.doc.daemon.pid as number;
  pids.add(daemonPid);
  assert.ok(alive(daemonPid), "the daemon is a live process");

  const status = await runTarget(["status", "box", "--board", "e2e"], io);
  outputs.push(status.out, status.err);
  assert.equal(status.code, 0, status.out + status.err);
  assert.equal(status.doc.route, "command");
  assert.equal(status.doc.target, "box");
  assert.deepEqual(status.doc.daemon, { running: true, pid: daemonPid, env: [], group: null });

  const teardown = await runTarget(["teardown", "box", "--board", "e2e"], io);
  outputs.push(teardown.out, teardown.err);
  assert.equal(teardown.code, 0, teardown.out + teardown.err);
  assert.equal(teardown.doc.route, "command");
  assert.equal(teardown.doc.state, "archived");
  assert.ok(teardown.doc.changes.includes(`stopped the daemon (pid ${daemonPid})`), teardown.doc.changes.join("\n"));
  const deadline = Date.now() + 10_000;
  while (alive(daemonPid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  assert.ok(!alive(daemonPid), "the daemon pid is gone");

  // The argv of each target child: the configured argv and the six fixed words, nothing of the caller's.
  const all = dumps();
  const children = all.filter((d) => d.argv[COMMAND.length + 1] === "target");
  assert.deepEqual(
    children.map((d) => d.argv),
    ["provision", "status", "teardown"].map((verb) => [...COMMAND, "transit", "target", verb, "local", "--request", "-"]),
  );
  for (const d of children) assert.ok(!d.argv.some((a) => a.includes("e2e") || a.includes("demo")), d.argv.join(" "));
  assert.ok(all.some((d) => d.argv.includes("daemon")), "the daemon ran the child script too");

  // Every environment, the daemon's included: the allowlist and the three env: names, no canary.
  const allowed = new Set(["PATH", "HOME", "LANG", "LC_ALL", "TZ", "TMPDIR", "NEXUS_TRANSIT_MACHINE_FILE", "TARGET_CHILD_ENV_DUMP", "TARGET_CHILD_PROC_ROOT"]);
  for (const d of all) {
    assert.ok(!JSON.stringify(d.env).includes("canary-"), "no canary in a child's environment");
    assert.ok(!("ANTHROPIC_API_KEY" in d.env));
    const extra = Object.keys(d.env).filter((k) => !allowed.has(k));
    assert.deepEqual(extra, [], `unexpected variables: ${extra.join(", ")}`);
  }
  for (const text of outputs) assert.ok(!text.includes("canary-"), "no canary in any output");
  assert.deepEqual(filesHolding(BOARD_DIR, "canary-"), [], "no canary in any file of the remote board");
  assert.ok(fs.existsSync(path.join(BOARD_DIR, ".nexus", "transit", "board", "daemon.log")));
});

test("a target that prints no JSON, exits 3 with nothing, or outlives timeout_secs refuses with route-failed", { timeout: 60_000 }, async () => {
  const notJson = await runTarget(["status", "notjson", "--board", "x"], io);
  assert.equal(notJson.code, 1);
  assert.equal(notJson.doc.error.code, "route-failed");
  assert.match(notJson.doc.error.message, /printed no JSON document \(exit 0\)/);

  const exit3 = await runTarget(["status", "exit3", "--board", "x"], io);
  assert.equal(exit3.code, 1);
  assert.equal(exit3.doc.error.code, "route-failed");
  assert.match(exit3.doc.error.message, /exit 3/);

  const started = Date.now();
  const sleepy = await runTarget(["status", "sleepy", "--board", "x"], io);
  assert.equal(sleepy.code, 1);
  assert.equal(sleepy.doc.error.code, "route-failed");
  assert.match(sleepy.doc.error.message, /no answer within 1 s \(timeout_secs\); the command was killed/);
  assert.ok(Date.now() - started < 10_000, "killed at the timeout");
});

test("childEnv keeps the allowlist and the target's env, nothing else", () => {
  assert.deepEqual(childEnv({ PATH: "/p", SECRET: "s", HOME: "/h" }, { X: "1" }), { PATH: "/p", HOME: "/h", X: "1" });
});
