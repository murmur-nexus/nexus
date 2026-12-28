// `merge_dependencies`: a dependency is fixed after the card built on it, or its work conflicts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { fakeLauncher } from "./support/fakeLauncher.js";
import { world } from "./support/mergeDependencies.js";

for (const conflicting of [false, true]) {
  test(`a parent sent back and fixed: the child picks up the ${conflicting ? "conflicting " : ""}fix`, async () => {
    const w = await world(`merge-deps-fix-${conflicting}`);
    if (conflicting) w.does(w.child, `[ -e child.txt ] || { ${w.commit("parent.txt", "childs")}; ${w.commit("child.txt", "mine")}; }`);
    await w.until(w.child, "Review complete");
    w.does(w.parent, w.commit("parent.txt", "v2"));
    await w.board.write((tx) => {
      tx.moveCard(w.parent.cardId, { stage: "Build" });
      tx.setCardStatus(w.parent.cardId, "idle");
      tx.recordTransition({ cardId: w.parent.cardId, fromStage: "Hold", toStage: "Build", outcome: "manual", actor: "test" });
    });
    await w.until(w.parent, "Hold complete");
    if (conflicting) {
      await w.until(w.child, "Build stalled");
      const tip = w.repo.git(["rev-parse", `transit/${w.parent.cardId}`], w.bare);
      assert.throws(() => execFileSync("git", ["merge", tip], { cwd: w.clone(w.child), stdio: "pipe" }));
      fs.writeFileSync(path.join(w.clone(w.child), "parent.txt"), "both\n");
      w.repo.git(["commit", "-q", "-a", "--no-edit"], w.clone(w.child));
      await w.run("retry", "2", "--yes");
    }
    await w.until(w.child, "Review complete");
    assert.equal(w.read(w.child, "parent.txt"), conflicting ? "both" : "v2");
    // The parent's commits were merged, not replayed.
    w.repo.git(["merge-base", "--is-ancestor", w.repo.git(["rev-parse", `transit/${w.parent.cardId}`], w.bare), "HEAD"], w.clone(w.child));
    await w.ship(w.parent);
    await w.until(w.parent, "Done idle");
    await w.until(w.child, "Hold complete");
    await w.ship(w.child);
    await w.until(w.child, "Done idle");
  });
}

test("a model run is told to merge what conflicts and is told the base commit", async () => {
  const launcher = fakeLauncher();
  const w = await world("merge-deps-note", { model: launcher });
  // The parent's pushed work, and the child's own that conflicts with it.
  w.repo.git(["checkout", "-q", "-b", "p"], w.repo.dir);
  fs.writeFileSync(path.join(w.repo.dir, "parent.txt"), "theirs\n");
  w.repo.git(["add", "parent.txt"]);
  w.repo.git(["commit", "-q", "-m", "p"]);
  const tip = w.repo.git(["rev-parse", "HEAD"]);
  const branch = `transit/${w.parent.cardId}`;
  w.repo.git(["push", "-q", w.bare, `HEAD:${branch}`]);
  w.repo.git(["checkout", "-q", "main"]);
  w.repo.git(["checkout", "-q", "-b", "c"]);
  fs.writeFileSync(path.join(w.repo.dir, "parent.txt"), "ours\n");
  w.repo.git(["add", "parent.txt"]);
  w.repo.git(["commit", "-q", "-m", "c"]);
  w.repo.git(["push", "-q", w.bare, `HEAD:transit/${w.child.cardId}`]);
  w.repo.git(["checkout", "-q", "main"]);
  await w.board.write((tx) => {
    tx.moveCard(w.parent.cardId, { stage: "Hold" });
    tx.setCardStatus(w.parent.cardId, "complete");
    tx.appendEvent({ cardId: w.parent.cardId, kind: "workspace-pushed", payload: { branch, commit: tip }, needsHuman: false });
  });
  for (let n = 0; n < 5 && launcher.launches.length < 1; n++) await w.engine.tick();
  assert.equal(launcher.launches.length, 1);
  const briefing = launcher.launches[0].briefing;
  assert.match(briefing, /in progress in the workspace.*parent\.txt/);
  assert.ok(briefing.includes(`git diff ${tip}...HEAD`));
  assert.match(w.read(w.child, "parent.txt"), /^<<<<<<< HEAD\nours\n/);
  launcher.endAll({ exitCode: 1 });
  await w.engine.tick();

  // Main moves on, and the merge still conflicts: the run that merges by hand diffs against the new main.
  fs.writeFileSync(path.join(w.repo.dir, "other.txt"), "landed\n");
  w.repo.git(["add", "other.txt"]);
  w.repo.git(["commit", "-q", "-m", "other card"]);
  w.repo.git(["push", "-q", w.bare, "HEAD:main"]);
  const landed = w.repo.git(["rev-parse", "HEAD"]);
  await w.run("retry", "2", "--yes");
  for (let n = 0; n < 5 && launcher.launches.length < 2; n++) await w.engine.tick();
  assert.equal(launcher.launches.length, 2);
  assert.equal(w.repo.git(["rev-parse", "origin/main"], w.clone(w.child)), landed);
  launcher.endAll({ exitCode: 1 });
  await w.engine.tick();
});
