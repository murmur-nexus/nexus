// 448c8392 S11: a preset's `host_check` on a `command` target runs on the far host, inside
// that host's own `provision local` (tests/support/targetChild.ts), and its lines come back
// in the document. A failing check starts no daemon there; once the host is fixed, provision
// again starts a real daemon, status shows the check passed, and teardown stops the daemon.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { boardPaths } from "../src/transit/board/paths.js";
import { readDriverLock } from "../src/transit/run/driverLock.js";
import { DEMO_PRESET, runTarget, writePackage } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-host-check-command-")));
const CALLER = path.join(TMP, "caller");
const REMOTE = path.join(TMP, "remote");
fs.mkdirSync(CALLER);
fs.mkdirSync(REMOTE);
const CALLER_MACHINE = path.join(CALLER, "machine.sqlite");
const REMOTE_MACHINE = path.join(REMOTE, "machine.sqlite");
const FIXED = path.join(TMP, "fixed");
const LIBRARY = path.join(TMP, "lib");
writePackage(LIBRARY, "hc", {
  "package.yaml": 'format: 1\nname: hc\nversion: "0.1.0"\n',
  "preset.yaml": `${DEMO_PRESET}host_check: { command: ${JSON.stringify(`echo "checked in $(pwd -P)"; test -f ${FIXED}`)}, timeout_secs: 30 }\n`,
});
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
    `      TARGET_CHILD_PROC_ROOT: ${JSON.stringify(path.join(TMP, "no-proc"))}`,
    "",
  ].join("\n"),
);

const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
process.env.NEXUS_TRANSIT_MACHINE_FILE = CALLER_MACHINE;

const BOARD_DIR = path.join(REMOTE, "boards", "far-1");
const pids = new Set<number>();

after(() => {
  try {
    const record = JSON.parse(fs.readFileSync(boardPaths(BOARD_DIR).targetFile, "utf8")) as { daemonPid?: number | null };
    if (typeof record.daemonPid === "number") pids.add(record.daemonPid);
  } catch {
    // no record
  }
  const holder = readDriverLock({ paths: boardPaths(BOARD_DIR) });
  if (holder !== null) pids.add(holder.pid);
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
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

test("a command target runs the host check on the far host and starts the daemon once it passes", { timeout: 120_000 }, async () => {
  const first = await runTarget(["provision", "box", "--board", "far-1", "--preset", "hc"], io);
  assert.equal(first.code, 0, first.out + first.err);
  assert.equal(first.doc.route, "command");
  assert.equal(first.doc.state, "needs-person");
  assert.equal(first.doc.hostCheck.verdict, "failed");
  assert.equal(first.doc.hostCheck.output[0], `checked in ${BOARD_DIR}`);
  assert.equal(first.doc.hostCheck.log, path.join(BOARD_DIR, ".nexus", "transit", "board", "host-check", "output.log"));
  assert.deepEqual(first.doc.handOver.map((i: { kind: string }) => i.kind), ["host-check"]);
  assert.equal(first.doc.daemon.running, false);
  assert.equal(readDriverLock({ paths: boardPaths(BOARD_DIR) }), null, "no daemon on the far host");

  fs.writeFileSync(FIXED, "");
  const second = await runTarget(["provision", "box", "--board", "far-1", "--preset", "hc"], io);
  assert.equal(second.code, 0, second.out + second.err);
  assert.equal(second.doc.route, "command");
  assert.equal(second.doc.state, "ready", JSON.stringify(second.doc.handOver));
  assert.equal(second.doc.hostCheck.verdict, "passed");
  assert.equal(second.doc.daemon.running, true);
  const daemonPid = second.doc.daemon.pid as number;
  pids.add(daemonPid);
  assert.ok(alive(daemonPid), "the daemon is a live process");

  const status = await runTarget(["status", "box", "--board", "far-1"], io);
  assert.equal(status.code, 0, status.out + status.err);
  assert.equal(status.doc.hostCheck.verdict, "passed");
  assert.deepEqual(status.doc.hostCheck, second.doc.hostCheck);

  const teardown = await runTarget(["teardown", "box", "--board", "far-1"], io);
  assert.equal(teardown.code, 0, teardown.out + teardown.err);
  assert.equal(teardown.doc.state, "archived");
  assert.equal(teardown.doc.hostCheck, null);
  assert.ok(teardown.doc.changes.includes(`stopped the daemon (pid ${daemonPid})`), teardown.doc.changes.join("\n"));
  assert.equal(alive(daemonPid), false);
});
