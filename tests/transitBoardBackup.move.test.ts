// ddeef8b7 acceptance: a board with one card done, one parked halfway with commits and
// uncommitted work in its (shelved) clone and one not started is backed up with --move,
// then restored in a second project folder under a second HOME. There ls and show report
// all three as before, retry resumes the parked card with its commits, tick runs the
// unstarted one, and the first copy says the board has moved. Real git, the CLI in-process.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { GitCloneProvider } from "../src/transit/workspace/index.js";
import { dumpOf, makeWorld, useHome, withoutRestore, type BackupWorld } from "./support/boardBackup.js";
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

async function statusOf(dir: string, n: number): Promise<{ stage: string; status: string }> {
  const shown = JSON.parse(ok(await cli(dir, ["show", String(n), "--json"]), `show ${n}`).out) as { card: { stage: string; status: string } };
  return { stage: shown.card.stage, status: shown.card.status };
}

/** Both homes read as one, so workspace paths compare equal. */
function sameHome(w: BackupWorld, text: string): string {
  return text.split(w.homeA).join("<home>").split(w.homeB).join("<home>");
}

function cardId(dir: string, n: number): Promise<string> {
  return cli(dir, ["show", String(n), "--json"]).then((r) => (JSON.parse(r.out) as { card: { cardId: string } }).card.cardId);
}

test("a board backed up with --move restores under another HOME: same cards, the parked one resumes with its commits, the old copy is read only", async () => {
  const w = makeWorld("board-backup-move");
  world = w;
  const bk = path.join(w.root, "bk");

  // ── A ──
  restoreEnv = useHome(w.homeA);
  const A = w.projA;
  ok(await cli(A, ["add", "one"]), "add one");
  ok(await cli(A, ["tick"]), "tick 1");
  ok(await cli(A, ["tick"]), "tick 2");
  assert.deepEqual(await statusOf(A, 1), { stage: "Done", status: "idle" });

  ok(await cli(A, ["add", "two"]), "add two");
  ok(await cli(A, ["tick"]), "tick 3");
  assert.deepEqual(await statusOf(A, 2), { stage: "Check", status: "idle" });
  const id2 = await cardId(A, 2);
  const cloneA = path.join(w.homeA, "proj-clones", id2);
  assert.match(w.git(["log", "--format=%s"], cloneA), /^build two$/m);
  fs.appendFileSync(path.join(cloneA, "README"), "parked with this\n");
  ok(await cli(A, ["park", "2"]), "park 2");
  ok(await cli(A, ["tick"]), "tick 4: the release pass shelves card 2");
  assert.equal(fs.existsSync(cloneA), false, "card 2's clone is shelved");
  ok(await cli(A, ["add", "three"]), "add three");

  const lsA = ok(await cli(A, ["ls", "--json"]), "ls A").out;
  const showA = await Promise.all([1, 2, 3].map(async (n) => ok(await cli(A, ["show", String(n), "--json"]), `show ${n}`).out));
  const dumpA = await dumpOf(A);

  const backup = ok(await cli(A, ["board", "backup", bk, "--move"]), "board backup --move");
  const lines = backup.out.trimEnd().split("\n");
  assert.match(lines[0]!, new RegExp(`^backed up board brd_\\S+ from \\S+:${A} to ${bk}$`));
  assert.match(lines[1]!, /^content {4}head [0-9a-f]{8}, \d+ commits$/);
  assert.equal(lines[2], "cards      3: 2 idle, 1 parked");
  assert.match(backup.out, /^work {7}card 2: \d+ refs, HEAD [0-9a-f]{8}, uncommitted changes \(from its shelf\)$/m);
  assert.match(backup.out, /^logs {7}\d+ cards' script logs \(\d+ files\)$/m);
  assert.match(backup.out, /^stays {6}leases, subscribers, driver lock, chat holds, this host's workspaces$/m);
  assert.equal(lines.at(-1), `moved      this copy is now read only; restore the backup where the board should run: nexus transit board restore ${bk}`);
  assert.ok(fs.existsSync(path.join(A, ".nexus", "transit", "board", "moved-out.json")));
  assert.deepEqual(await dumpOf(A), dumpA, "the source's content is as it was");
  assert.equal(fs.statSync(bk).mode & 0o777, 0o700);

  for (const argv of [["log", "add", "x"], ["mv", "3", "Check"], ["tick"]]) {
    const refused = await cli(A, argv);
    assert.equal(refused.code, 1, argv.join(" "));
    assert.match(refused.err, /moved out to the backup /, `${argv.join(" ")}: ${refused.err}`);
    assert.ok(refused.err.includes(`nexus transit board restore ${fs.realpathSync(bk)}`), refused.err);
  }
  const lsMoved = ok(await cli(A, ["ls"]), "ls on the moved copy");
  assert.match(lsMoved.err, /^note: this board was moved out to the backup \S+ on .*; this copy is read only$/m);
  restoreEnv();
  restoreEnv = null;

  // ── B ──
  restoreEnv = useHome(w.homeB);
  const B = w.projB;
  const restored = ok(await cli(B, ["board", "restore", bk]), "board restore");
  assert.match(restored.out, new RegExp(`^restored board brd_\\S+ from \\S+:${A} \\(backed up \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC\\) into ${B}$`, "m"));
  assert.ok(restored.out.includes(`work       card 2: shelved here; its next run rebuilds its clone at ${path.join(w.homeB, "proj-clones", id2)}\n`), restored.out);
  assert.doesNotMatch(restored.err, /warning/, "a --move backup restored once warns of nothing");

  assert.deepEqual(withoutRestore(await dumpOf(B)), dumpA, "the restored content is the source's, plus the restore's entry");
  assert.equal(sameHome(w, ok(await cli(B, ["ls", "--json"]), "ls B").out), sameHome(w, lsA));
  for (const n of [1, 2, 3]) {
    const a = JSON.parse(sameHome(w, showA[n - 1]!)) as Record<string, unknown>;
    const b = JSON.parse(sameHome(w, ok(await cli(B, ["show", String(n), "--json"]), `show ${n} B`).out)) as Record<string, unknown>;
    for (const key of ["card", "reports", "transitions", "deliverables", "fields", "lastReport"]) assert.deepEqual(b[key], a[key], `show ${n} ${key}`);
  }

  const provider = (await GitCloneProvider.create({ repo: "." }, { projectDir: B }))!;
  const handle = provider.locate({ cardId: id2, stage: "Check" });
  assert.equal((await provider.describe(handle)).state, "shelved");

  ok(await cli(B, ["retry", "2"]), "retry 2");
  for (let i = 0; i < 6; i++) {
    const [two, three] = [await statusOf(B, 2), await statusOf(B, 3)];
    if (two.stage === "Done" && three.stage === "Done") break;
    ok(await cli(B, ["tick"]), `tick B ${i}`);
  }
  assert.deepEqual(await statusOf(B, 2), { stage: "Done", status: "idle" });
  assert.deepEqual(await statusOf(B, 3), { stage: "Done", status: "idle" });
  const cloneB = path.join(w.homeB, "proj-clones", id2);
  assert.match(w.git(["log", "--format=%s"], cloneB), /^build two$/m, "Check saw the commit");
  assert.equal(fs.readFileSync(path.join(cloneB, "README"), "utf8"), "readme\nparked with this\n");

  const log = ok(await cli(B, ["log"]), "log B");
  assert.match(log.out, /board-restored {2}from \S+ · moved out · backup /);
});
