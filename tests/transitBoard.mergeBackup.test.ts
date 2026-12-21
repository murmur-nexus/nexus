// a6bbbd46: the merge of docs/transit/board-merge.md, with the box's copy made the
// way the design sends it: a real `nexus transit board backup` here and `board
// restore` there. Its own file because it switches HOME between the two projects.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { boardPaths } from "../src/transit/board/index.js";
import { mergeBoardCopy } from "./support/boardMerge.js";
import { dumpOf, makeWorld, useHome, type BackupWorld } from "./support/boardBackup.js";
import { cli, type CliRun } from "./support/intervene.js";
import { openRaw } from "./support/transitBoard.js";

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

type CardRow = { card_id: string; number: number; title: string; stage: string; status: string };

function cardsOf(projectDir: string): CardRow[] {
  const db = openRaw(boardPaths(projectDir).contentFile, { readOnly: true });
  try {
    return db.prepare("SELECT card_id, number, title, stage, status FROM cards ORDER BY number").all() as CardRow[];
  } finally {
    db.close();
  }
}

test("M14: a box restored from a backup, backed up again and merged home, keeps every local number", async () => {
  const w = makeWorld("board-merge-backup");
  world = w;
  const A = w.projA;
  const B = w.projB;
  const bk = path.join(w.root, "bk");
  const bk2 = path.join(w.root, "bk2");

  // 1. Project A: two cards, a tick, a backup, then a third card.
  restoreEnv = useHome(w.homeA);
  ok(await cli(A, ["add", "one"]), "add one");
  ok(await cli(A, ["add", "two"]), "add two");
  ok(await cli(A, ["tick"]), "tick A");
  ok(await cli(A, ["board", "backup", bk]), "backup A");
  ok(await cli(A, ["add", "three"]), "add three");
  const [one, two, three] = cardsOf(A) as [CardRow, CardRow, CardRow];
  // The tick ran Build, so both are at Check when the backup is taken.
  assert.deepEqual([one.stage, two.stage, three.stage], ["Check", "Check", "Build"]);
  assert.deepEqual([one.number, two.number, three.number], [1, 2, 3]);
  restoreEnv();
  restoreEnv = null;

  // 2. Project B, the box: restore, two cards of its own, a tick, a backup.
  restoreEnv = useHome(w.homeB);
  ok(await cli(B, ["board", "restore", bk]), "restore into B");
  ok(await cli(B, ["add", "box one"]), "add box one");
  ok(await cli(B, ["add", "box two"]), "add box two");
  ok(await cli(B, ["tick"]), "tick B");
  ok(await cli(B, ["board", "backup", bk2]), "backup B");
  const onBox = new Map(cardsOf(B).map((c) => [c.card_id, c]));
  const boxThree = cardsOf(B).find((c) => c.title === "box one")!;
  assert.equal(boxThree.number, 3);
  // The box's tick ran Check on the restored work, and moved both on.
  assert.deepEqual([onBox.get(one.card_id)!.stage, onBox.get(two.card_id)!.stage], ["Done", "Done"]);
  restoreEnv();
  restoreEnv = null;

  // 3. Merge a copy of the box's backed-up content into A, with A's first two cards out.
  restoreEnv = useHome(w.homeA);
  const theirs = path.join(w.root, "theirs.doltlite");
  fs.copyFileSync(path.join(bk2, "content.doltlite"), theirs);
  const result = mergeBoardCopy(boardPaths(A).contentFile, { theirs, out: new Set([one.card_id, two.card_id]), now: Date.now() });
  assert.equal(result.kind, "merged");
  assert.ok(result.kind === "merged" && result.renumbered.some((r) => r.cardId === boxThree.card_id && r.from === 3 && r.to === 5));

  const merged = new Map(cardsOf(A).map((c) => [c.card_id, c]));
  assert.equal(merged.get(three.card_id)!.number, 3, "A's third card keeps its number");
  assert.equal(merged.get(boxThree.card_id)!.number, 5, "the box's card 3 is now 5");
  for (const card of [one, two]) {
    const box = onBox.get(card.card_id)!;
    assert.equal(merged.get(card.card_id)!.stage, box.stage, `${card.title} is where the box moved it`);
    assert.equal(merged.get(card.card_id)!.status, box.status);
  }
  const dump = await dumpOf(A);
  assert.equal(dump.events.filter((e) => e.kind === "board-merged").length, 1);

  // A still works as a board, and restore still refuses a project that has one.
  const ls = ok(await cli(A, ["ls"]), "ls A after the merge");
  assert.match(ls.out, /box one/);
  ok(await cli(A, ["tick"]), "tick A after the merge");
  const refused = await cli(A, ["board", "restore", bk2]);
  assert.equal(refused.code, 1, `${refused.out}\n${refused.err}`);
  assert.match(refused.err, /already has a board/);
});
