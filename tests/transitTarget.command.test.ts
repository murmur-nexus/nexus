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

import { openBoard } from "../src/transit/board/index.js";
import { boardPaths } from "../src/transit/board/paths.js";
import { readDriverLock } from "../src/transit/run/driverLock.js";
import { readTargetRecord, valueDigest } from "../src/transit/target/record.js";
import { childEnv } from "../src/transit/target/route.js";
import { seedCards } from "./support/transitRun.js";
import { filesHolding, makeTargetLibrary, runTarget, transportPackage, writePackage } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-command-")));
const CALLER = path.join(TMP, "caller");
const REMOTE = path.join(TMP, "remote");
fs.mkdirSync(CALLER);
fs.mkdirSync(REMOTE);
const CALLER_MACHINE = path.join(CALLER, "machine.sqlite");
const REMOTE_MACHINE = path.join(REMOTE, "machine.sqlite");
const DUMP = path.join(TMP, "env-dump.jsonl");
const LIBRARY = makeTargetLibrary(TMP);
writePackage(LIBRARY, "transport", transportPackage());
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
    "  older:",
    "    type: command",
    `    command: ${yamlList([process.execPath, "-e", `console.log(JSON.stringify({ error: { code: "usage", message: "unknown verb; the verbs are provision, status, teardown" } })); process.exit(2)`])}`,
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
const STEERED_DIR = path.join(REMOTE, "boards", "steered");
const pids = new Set<number>();

function kill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

after(() => {
  for (const dir of [BOARD_DIR, STEERED_DIR]) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, ".nexus", "transit", "board", "target.json"), "utf8")) as { daemonPid?: number | null };
      if (typeof record.daemonPid === "number") pids.add(record.daemonPid);
    } catch {
      // no record
    }
    const holder = readDriverLock({ paths: boardPaths(dir) });
    if (holder !== null) pids.add(holder.pid);
  }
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

test("2b4995a2 S13: set, mv and retry through a command target act as the caller, and nothing the caller gave is in an argv", { timeout: 120_000 }, async () => {
  const outputs: string[] = [];
  const argvBefore = dumps().length;
  const run = async (argv: string[], code = 0) => {
    const r = await runTarget([argv[0], "box", ...argv.slice(1), "--board", "steered"], { ...io, actor: `ada via nexus transit target ${argv[0]}` });
    outputs.push(r.out, r.err);
    assert.equal(r.code, code, `${argv.join(" ")}: ${r.out}${r.err}`);
    if (code === 0) assert.deepEqual([r.doc.verb, r.doc.target, r.doc.route], [argv[0], "box", "command"]);
    return r.doc;
  };
  const gone = async (pid: number) => {
    process.kill(pid, "SIGTERM");
    const deadline = Date.now() + 20_000;
    while ((alive(pid) || readDriverLock({ paths: boardPaths(STEERED_DIR) }) !== null) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    assert.ok(!alive(pid), `the far daemon ${pid} is gone`);
  };
  const provisioned = await run(["provision", "--preset", "transport"]);
  const pid = provisioned.daemon.pid as number;
  pids.add(pid);

  const set = await run(["set", "--set", "transport=set2-http", "--reason", "host-has-no-cli"]);
  assert.deepEqual(set.changes.slice(0, 1), ["changed the setting transport"]);
  assert.equal(set.daemon.pid, pid, "the live daemon was left running");
  assert.match(fs.readFileSync(path.join(STEERED_DIR, ".nexus", "transit", "preset.yaml"), "utf8"), /transports\/set2-http\/run\.sh/);
  assert.deepEqual(readTargetRecord(STEERED_DIR)!.valueDigests, { transport: valueDigest("transport", "set2-http") });

  // With no far daemon nothing but these verbs moves the card.
  await gone(pid);
  const seeding = await openBoard({ projectDir: STEERED_DIR, mustExist: true });
  const [card] = await seedCards(seeding, [{ title: "one", stage: "Backlog" }]);
  await seeding.close();

  const preview = await run(["mv", "1", "Build", "--dry-run"]);
  assert.deepEqual([preview.card.outcome, preview.card.stage, preview.changes], ["dry-run", "Backlog", []]);
  const moved = await run(["mv", "1", "Build", "--reason", "approved-by-ada"]);
  assert.deepEqual([moved.card.outcome, moved.card.stage, moved.card.by], ["done", "Build", "ada via nexus transit target mv"]);
  const stalling = await openBoard({ projectDir: STEERED_DIR, mustExist: true });
  await stalling.write((tx) => {
    tx.setCardStatus(card.cardId, "stalled");
    tx.appendEvent({ cardId: card.cardId, kind: "card-stalled", needsHuman: true, reason: "the script exited 1" });
  });
  await stalling.close();
  const retried = await run(["retry", "1"]);
  assert.deepEqual(retried.changes, ["retried card 1 in Build"]);
  assert.equal(retried.card.status, "idle");
  assert.deepEqual(await run(["mv", "9", "Build"], 1), { error: { code: "no-card", message: "nexus transit mv: no card 9 on the board" } });

  const far = await openBoard({ projectDir: STEERED_DIR, mustExist: true });
  const events = await far.listEvents({});
  await far.close();
  const actorOf = (kind: string) => events.filter((e) => e.kind === kind).map((e) => [e.actor, e.actorReason]);
  assert.deepEqual(actorOf("log-entry"), [["ada via nexus transit target set", "host-has-no-cli"]]);
  assert.deepEqual(actorOf("card-moved"), [["ada via nexus transit target mv", "approved-by-ada"]]);
  assert.deepEqual(actorOf("card-rerun"), [["ada via nexus transit target retry", null]]);

  const children = dumps().slice(argvBefore).filter((d) => d.argv[COMMAND.length + 1] === "target");
  assert.deepEqual(
    children.map((d) => d.argv),
    ["provision", "set", "mv", "mv", "retry", "mv"].map((verb) => [...COMMAND, "transit", "target", verb, "local", "--request", "-"]),
  );
  for (const d of dumps()) assert.ok(!JSON.stringify(d).includes("canary-"), "no canary in a child's argv or environment");
  for (const text of outputs) assert.ok(!text.includes("canary-"), "no canary in any output");
  assert.deepEqual(filesHolding(STEERED_DIR, "canary-"), []);

  // A far nexus from before these verbs: its own error document, exit 1.
  const older = await runTarget(["mv", "older", "1", "Build", "--board", "x"], io);
  assert.equal(older.code, 1);
  assert.deepEqual(older.doc, { error: { code: "usage", message: "unknown verb; the verbs are provision, status, teardown" } });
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
