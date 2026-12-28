// `merge_dependencies`: a card builds on the pushed branch of a card it depends on before that card
// has merged, and may not ship that work until it has. Real board, real git, real /bin/sh stages.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { cli } from "./support/intervene.js";
import { world } from "./support/mergeDependencies.js";

test("a child builds on its parent's branch and ships only after the parent", async () => {
  const w = await world("merge-deps-build");
  await w.until(w.parent, "Hold complete");
  await w.until(w.child, "Review complete");
  assert.equal(w.read(w.child, "parent.txt"), "v1");
  const merged = (await w.board.listEvents({ cardId: w.child.cardId })).filter((e) => e.kind === "dependency-merged");
  assert.equal(merged.length, 1);
  assert.equal((merged[0].payload as { commit: string }).commit, w.repo.git(["rev-parse", `transit/${w.parent.cardId}`], w.bare));

  const early = await cli(w.project.dir, ["mv", "2", "Done", "--yes"]);
  assert.notEqual(early.code, 0);
  assert.match(early.out + early.err, /unmerged commits of card 1/);

  await w.ship(w.parent);
  await w.until(w.parent, "Done idle");
  await w.until(w.child, "Hold complete");
  await w.ship(w.child);
  await w.until(w.child, "Done idle");
  assert.ok(w.main().includes("child.txt") && w.main().includes("parent.txt"));
});

test("a squash-merged parent releases the child", async () => {
  const w = await world("merge-deps-squash");
  await w.until(w.child, "Review complete");
  const other = path.join(w.repo.parent, "squash");
  w.repo.git(["clone", "-q", w.bare, other], w.repo.parent);
  w.repo.git(["merge", "-q", "--squash", `origin/transit/${w.parent.cardId}`], other);
  w.repo.git(["commit", "-q", "-m", "squashed"], other);
  w.repo.git(["push", "-q", "origin", "HEAD:main"], other);
  await w.board.write((tx) => tx.archiveCard(w.parent.cardId));
  await w.until(w.child, "Hold complete");
  await w.ship(w.child);
  await w.until(w.child, "Done idle");
  assert.ok(w.main().includes("child.txt"));
});

test("a squash merge of a parent's later fix, which the child never took, does not release the child", async () => {
  const w = await world("merge-deps-unseen-fix");
  await w.until(w.child, "Review complete");
  const clone = w.clone(w.parent);
  w.repo.git(["rm", "-q", "parent.txt"], clone);
  fs.writeFileSync(path.join(clone, "fixed.txt"), "fixed\n");
  w.repo.git(["add", "fixed.txt"], clone);
  w.repo.git(["commit", "-q", "-m", "fix"], clone);
  w.repo.git(["push", "-q", "origin", `HEAD:transit/${w.parent.cardId}`], clone);
  const other = path.join(w.repo.parent, "squash");
  w.repo.git(["clone", "-q", w.bare, other], w.repo.parent);
  w.repo.git(["merge", "-q", "--squash", `origin/transit/${w.parent.cardId}`], other);
  w.repo.git(["commit", "-q", "-m", "squashed"], other);
  w.repo.git(["push", "-q", "origin", "HEAD:main"], other);
  await w.board.write((tx) => tx.moveCard(w.parent.cardId, { stage: "Done" }));
  await w.until(w.child, "Hold complete");
  await w.ship(w.child);
  await w.until(w.child, "Ship stalled");
  assert.ok(!w.main().includes("parent.txt"));
});
