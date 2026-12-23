// 60418f45 S1, S2: a packed preset on a `command` target whose far side has its own HOME. The
// preset is only in the far host's mur store: nexus there finds, checks and installs it, and
// starts the real daemon. An edited archive is refused with no board folder and no daemon.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

import { boardPaths } from "../src/transit/board/paths.js";
import { runTransitCli } from "../src/transit/cli.js";
import { readDriverLock } from "../src/transit/run/driverLock.js";
import { editedArchive, packableDemo, packedPreset, storeArchive } from "./support/packedPreset.js";
import { runTarget } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-packed-command-")));
const CALLER = path.join(TMP, "caller");
const FAR = path.join(TMP, "far");
const FAR_HOME = path.join(FAR, "home");
const FAR_TMP = path.join(FAR, "tmp");
for (const d of [path.join(CALLER, "home"), FAR_HOME, FAR_TMP]) fs.mkdirSync(d, { recursive: true });
const CALLER_MACHINE = path.join(CALLER, "machine.sqlite");
const DUMP = path.join(TMP, "env-dump.jsonl");

const CHILD = fileURLToPath(new URL("./support/targetChild.ts", import.meta.url));
fs.writeFileSync(
  path.join(CALLER, "targets.yaml"),
  JSON.stringify({
    targets: {
      box: {
        type: "command",
        command: [process.execPath, "--import", import.meta.resolve("tsx"), CHILD],
        env: {
          HOME: FAR_HOME,
          TMPDIR: FAR_TMP,
          NEXUS_TRANSIT_MACHINE_FILE: path.join(FAR, "machine.sqlite"),
          TARGET_CHILD_ENV_DUMP: DUMP,
          TARGET_CHILD_PROC_ROOT: path.join(TMP, "no-proc"),
          // The daemon loads through tsx, which takes longer than provision's own wait on a busy host.
          TARGET_CHILD_DAEMON_START_WAIT_MS: "90000",
        },
      },
    },
  }),
);

const saved = { HOME: process.env.HOME, NEXUS_TRANSIT_MACHINE_FILE: process.env.NEXUS_TRANSIT_MACHINE_FILE };
process.env.HOME = path.join(CALLER, "home");
process.env.NEXUS_TRANSIT_MACHINE_FILE = CALLER_MACHINE;

const BOARDS = path.join(FAR, "boards");
const pids = new Set<number>();
after(() => {
  for (const board of ["b1", "b2"]) {
    const recordFile = path.join(BOARDS, board, ".nexus", "transit", "board", "target.json");
    // A daemon that has not taken its board yet is only in the record.
    const recorded = fs.existsSync(recordFile) ? (JSON.parse(fs.readFileSync(recordFile, "utf8")) as { daemonPid: number | null }).daemonPid : null;
    if (recorded !== null) pids.add(recorded);
    const holder = readDriverLock({ paths: boardPaths(path.join(BOARDS, board)) });
    if (holder !== null) pids.add(holder.pid);
  }
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

const io = { cwd: TMP, machineFile: CALLER_MACHINE };
const REF = "local/preset-demo@0.1.0";
const PRESET = { name: "local/preset-demo", version: "0.1.0" };

/** How many daemons the far side started. */
const daemons = () => fs.readFileSync(DUMP, "utf8").trim().split("\n").filter((l) => (JSON.parse(l) as { argv: string[] }).argv.includes("daemon")).length;

test("S1, S2: the far host's store supplies the preset, and an edited archive there is refused", { timeout: 240_000 }, async () => {
  const packed = await packedPreset(TMP, "preset-demo", packableDemo());
  const archive = storeArchive(packed, FAR_HOME, REF);

  const made = await runTarget(["provision", "box", "--board", "b1", "--preset", REF], io);
  assert.equal(made.code, 0, made.out + made.err);
  const project = path.join(BOARDS, "b1");
  assert.deepEqual([made.doc.route, made.doc.state, made.doc.daemon.running, made.doc.project], ["command", "ready", true, project], JSON.stringify(made.doc.handOver));
  assert.deepEqual(made.doc.preset, PRESET);
  assert.ok(made.doc.changes.includes(`installed local/preset-demo 0.1.0 into ${path.join(project, ".nexus", "transit")}`), made.doc.changes.join("\n"));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(project, ".nexus", "transit", "board", "target.json"), "utf8")).preset, PRESET);
  assert.equal(fs.existsSync(path.join(CALLER, "home", ".murmur", "artifacts")), false, "the caller's home holds no store");

  const status = await runTarget(["status", "box", "--board", "b1"], io);
  assert.equal(status.code, 0, status.out + status.err);
  assert.deepEqual(status.doc.preset, PRESET);

  const out = new PassThrough();
  const verified = await runTransitCli(["preset", "verify", "--project", project], { cwd: TMP, stdout: out, stderr: out, interactive: false });
  const text = String(out.read());
  assert.equal(verified, 0, text);
  assert.ok(text.includes(`installed from preset-demo 0.1.0 (${archive})`), text);

  // As mur stores it: mur does not read the summary, so the digest beside it matches.
  storeArchive(editedArchive(packed, "murmur-summary.json", (t) => t.replace('"schema": 1', '"schema": 2')), FAR_HOME, REF);
  const started = daemons();
  const refused = await runTarget(["provision", "box", "--board", "b2", "--preset", REF], io);
  assert.equal(refused.code, 1, refused.out + refused.err);
  assert.equal(refused.doc.error.code, "preset");
  assert.ok(refused.doc.error.message.startsWith("the preset could not be installed: "), refused.doc.error.message);
  assert.match(refused.doc.error.message, /murmur-summary\.json does not match the package's files/);
  assert.equal(fs.existsSync(path.join(BOARDS, "b2")), false, "no board folder");
  assert.equal(daemons(), started, "no daemon");
  assert.deepEqual(fs.readdirSync(FAR_TMP).filter((n) => n.startsWith("nexus-preset-")), [], "no temporary folder");
});
