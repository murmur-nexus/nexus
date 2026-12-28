// `on_dropped_dependency: rebuild`: a card holding a dependency's commits that can no longer land is
// started over from start_point, with no person, and at most `max_resets` times.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { fakeLauncher } from "./support/fakeLauncher.js";
import { world } from "./support/mergeDependencies.js";

type World = Awaited<ReturnType<typeof world>>;

/** Sends the parent back to Build, where its branch starts again from main with `text`. */
async function restartParent(w: World, text: string): Promise<void> {
  w.does(w.parent, `git reset -q --hard origin/main\n${w.commit("parent.txt", text)}`);
  await w.board.write((tx) => {
    tx.moveCard(w.parent.cardId, { stage: "Build" });
    tx.setCardStatus(w.parent.cardId, "idle");
    tx.recordTransition({ cardId: w.parent.cardId, fromStage: "Hold", toStage: "Build", outcome: "manual", actor: "test" });
  });
  await w.until(w.parent, "Hold complete");
}

const parentTip = (w: World) => w.repo.git(["rev-parse", `transit/${w.parent.cardId}`], w.bare);
const kinds = async (w: World, kind: string) => (await w.board.listEvents({ cardId: w.child.cardId })).filter((e) => e.kind === kind);

test("a parent whose branch starts over: the child is rebuilt on the new one and ships", async () => {
  const w = await world("merge-deps-rebuild", { rebuild: 3 });
  await w.until(w.child, "Review complete");
  const old = parentTip(w);
  await restartParent(w, "v2");
  await w.until(w.child, "Review complete");
  assert.equal(w.read(w.child, "parent.txt"), "v2");
  assert.equal((await kinds(w, "dependency-rebuild")).length, 1);
  const [rebuilt] = await kinds(w, "dependency-rebuilt");
  // The discarded work is kept in the clone.
  w.repo.git(["rev-parse", "--verify", `refs/remotes/nexus-transit/discarded/${(rebuilt.payload as { previous: string }).previous}`], w.clone(w.child));
  await w.ship(w.parent);
  await w.until(w.parent, "Done idle");
  await w.until(w.child, "Hold complete");
  await w.ship(w.child);
  await w.until(w.child, "Done idle");
  assert.throws(() => w.repo.git(["merge-base", "--is-ancestor", old, "main"], w.bare));
});

test("a removed dependency: the child is rebuilt without its code", async () => {
  const w = await world("merge-deps-rebuild-removed", { rebuild: 3 });
  await w.until(w.child, "Review complete");
  await w.board.write((tx) => tx.removeDependency(w.child.cardId, w.parent.cardId));
  await w.until(w.child, "Hold complete");
  assert.ok(!fs.existsSync(path.join(w.clone(w.child), "parent.txt")));
  await w.ship(w.child);
  await w.until(w.child, "Done idle");
  assert.ok(w.main().includes("child.txt") && !w.main().includes("parent.txt"));
});

test("a drop the shipping stage is first to see rebuilds the child there", async () => {
  const w = await world("merge-deps-rebuild-ship", { rebuild: 3 });
  await w.until(w.child, "Review complete");
  // As when `depends_on` changes between the tick's own check and the claim.
  (w.engine as unknown as { rebuildDropped: () => Promise<[]> }).rebuildDropped = async () => [];
  await w.board.write((tx) => tx.removeDependency(w.child.cardId, w.parent.cardId));
  await w.ship(w.child);
  await w.until(w.child, "Build idle");
  assert.equal((await kinds(w, "dependency-rebuild")).length, 1);
  assert.deepEqual(await w.board.liveLeases(), []);
  assert.ok(!w.main().includes("child.txt"));
});

test("a cancelled dependency still named: the child stalls at Ship and is not rebuilt", async () => {
  const w = await world("merge-deps-rebuild-cancelled", { rebuild: 3 });
  await w.until(w.child, "Review complete");
  await w.board.write((tx) => tx.archiveCard(w.parent.cardId));
  await w.until(w.child, "Hold complete");
  await w.ship(w.child);
  await w.until(w.child, "Ship stalled");
  assert.equal((await kinds(w, "dependency-rebuild")).length, 0);
  assert.ok(!w.main().includes("child.txt"));
});

test("past max_resets rebuilds the child stalls", async () => {
  const w = await world("merge-deps-rebuild-bound", { rebuild: 1 });
  await w.until(w.child, "Review complete");
  await restartParent(w, "v2");
  await w.until(w.child, "Review complete");
  await restartParent(w, "v3");
  await w.until(w.child, "Build stalled");
  assert.match((await w.board.needsHuman()).find((n) => n.cardId === w.child.cardId)!.reason, /max_resets is 1/);
});

test("a running run of a card to be rebuilt is stopped", async () => {
  const launcher = fakeLauncher();
  const w = await world("merge-deps-rebuild-running", { rebuild: 3, model: launcher });
  const branch = `transit/${w.parent.cardId}`;
  w.repo.git(["checkout", "-q", "-b", "p"], w.repo.dir);
  fs.writeFileSync(path.join(w.repo.dir, "parent.txt"), "theirs\n");
  w.repo.git(["add", "parent.txt"]);
  w.repo.git(["commit", "-q", "-m", "p"]);
  w.repo.git(["push", "-q", w.bare, `HEAD:${branch}`]);
  const tip = w.repo.git(["rev-parse", "HEAD"]);
  w.repo.git(["checkout", "-q", "main"]);
  await w.board.write((tx) => {
    tx.moveCard(w.parent.cardId, { stage: "Hold" });
    tx.setCardStatus(w.parent.cardId, "complete");
    tx.appendEvent({ cardId: w.parent.cardId, kind: "workspace-pushed", payload: { branch, commit: tip }, needsHuman: false });
  });
  for (let n = 0; n < 5 && launcher.launches.length < 1; n++) await w.engine.tick();
  assert.equal(w.read(w.child, "parent.txt"), "theirs");
  await w.board.write((tx) => tx.removeDependency(w.child.cardId, w.parent.cardId));
  for (let n = 0; n < 5 && launcher.launches.length < 2; n++) await w.engine.tick();
  assert.equal(launcher.launches[0].stopped, true);
  assert.equal(launcher.launches.length, 2);
  assert.ok(!fs.existsSync(path.join(w.clone(w.child), "parent.txt")));
  launcher.endAll({ exitCode: 1 });
  await w.engine.tick();
});
