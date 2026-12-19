// ddeef8b7: a plain backup (no --move) leaves its source writable, and every restore of it
// warns that another copy may still be running; a second restore also names the first,
// which the backup's restored.json lists with it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { readRestored } from "../src/transit/backup/manifest.js";
import { makeWorld, useHome, type BackupWorld } from "./support/boardBackup.js";
import { cli, type CliRun } from "./support/intervene.js";

let world: BackupWorld | null = null;
let restoreEnv: (() => void) | null = null;
after(() => {
  restoreEnv?.();
  if (world !== null) fs.rmSync(world.root, { recursive: true, force: true });
});

function ok(run: CliRun, what: string): CliRun {
  assert.equal(run.code, 0, `${what}: exit ${run.code}\n${run.out}\n${run.err}`);
  return run;
}

test("a plain backup keeps its source writable, and each restore warns that another copy may be running", async () => {
  const w = makeWorld("board-backup-plain");
  world = w;
  restoreEnv = useHome(w.homeA);
  const A = w.projA;
  const bk = path.join(w.root, "bk");
  ok(await cli(A, ["add", "one"]), "add");
  ok(await cli(A, ["tick"]), "tick");

  const backup = ok(await cli(A, ["board", "backup", bk, "--reason", "nightly"]), "backup");
  assert.doesNotMatch(backup.out, /^moved/m);
  assert.equal(fs.existsSync(path.join(A, ".nexus", "transit", "board", "moved-out.json")), false);
  // The source stays the board's home: it writes and drives.
  ok(await cli(A, ["log", "add", "still here"]), "log add on the source");
  ok(await cli(A, ["tick"]), "tick on the source");
  const sourceLog = ok(await cli(A, ["log"]), "log").out;
  assert.match(sourceLog, /still here/);
  restoreEnv();

  restoreEnv = useHome(w.homeB);
  const B1 = w.projB;
  const B2 = path.join(w.homeB, "proj2");
  w.git(["clone", "-q", w.origin, B2], w.homeB);

  const first = ok(await cli(B1, ["board", "restore", bk]), "first restore");
  const fromA = `${backup.out.split("\n")[0]!.match(/from (\S+:\S+) to /)![1]}`;
  assert.equal(first.err, `warning: ${fromA} was still this board's home when the backup was taken and may still be running it; run only one copy\n`);

  const second = ok(await cli(B2, ["board", "restore", bk]), "second restore");
  const errLines = second.err.trimEnd().split("\n");
  assert.equal(errLines[0], `warning: ${fromA} was still this board's home when the backup was taken and may still be running it; run only one copy`);
  assert.match(errLines[1]!, new RegExp(`^warning: this backup was already restored at \\S+:${B1} on \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC; that copy may still be running$`));

  const restores = readRestored(bk);
  assert.deepEqual(restores.map((r) => r.dir), [B1, B2]);
  // The second restore's board log names the first.
  const log = ok(await cli(B2, ["log", "--json"]), "log B2").out;
  const entry = log.split("\n").filter((l) => l.includes('"board-restored"'))[0]!;
  const payload = (JSON.parse(entry) as { payload: { moved: boolean; earlierRestores: Array<{ dir: string }> } }).payload;
  assert.equal(payload.moved, false);
  assert.deepEqual(payload.earlierRestores.map((r) => r.dir), [B1]);
  // Both restored boards write.
  ok(await cli(B1, ["log", "add", "b1"]), "log add B1");
  ok(await cli(B2, ["log", "add", "b2"]), "log add B2");
});
