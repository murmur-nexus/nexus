// `stack_dependencies`: what happens to the cards queued behind one that is rejected or in conflict.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { fakeLauncher } from "./support/fakeLauncher.js";
import { done, world } from "./support/mergeQueueStack.js";

test("rejecting the first of three resets the other two, and nothing unchecked reaches main", async () => {
  const w = await world("stack-reject-three", { titles: ["a", "b", "c"], deps: { 1: [0], 2: [1] } });
  w.does(0, `${w.writes(0, "card-a.txt")}\necho x > bad.txt; git add bad.txt; git diff --cached --quiet || git commit -qm bad`);
  await w.until(() => w.tested(1) && w.tested(2) && w.tested(3), "all three checks to run at once");
  const main = w.repo.git(["rev-parse", "main"], w.bare);
  // The first is built again only when the test lets it.
  const fixed = path.join(w.repo.parent, "gates", "fixed");
  w.does(0, `while [ ! -e ${fixed} ]; do sleep 0.05; done\ngit rm -q --ignore-unmatch bad.txt; git diff --cached --quiet || git commit -qm fix`);
  for (const n of [3, 2, 1]) w.go(n);
  await w.until(async () => (await w.events(1, "card-parent-reset")).length === 1 && (await w.events(2, "card-parent-reset")).length === 1, "both dependents to be reset");
  for (let n = 0; n < 4; n++) await w.tick();
  assert.deepEqual(await Promise.all([0, 1, 2].map(async (i) => (await w.card(i)).stage)), ["Build", "Build", "Build"]);
  assert.equal(w.repo.git(["rev-parse", "main"], w.bare), main);
  fs.writeFileSync(fixed, "");
  await w.until(done(w, 0, 1, 2), "all three to land");
  assert.deepEqual(w.landed(), [1, 2, 3]);
  assert.ok(!w.files().includes("bad.txt"));
  // Every commit main took is one whose check passed: the candidate of the card that landed it.
  const tested = (n: number) => fs.readFileSync(path.join(w.repo.parent, "gates", `tested.${n}`), "utf8").trim().split("\n").at(-1);
  assert.deepEqual(w.repo.git(["rev-list", "--first-parent", "--reverse", `${main}..main`], w.bare).split("\n"), [tested(1), tested(2), tested(3)]);
  for (const i of [1, 2]) {
    assert.equal((await w.events(i, "card-parent-reset")).length, 1);
    assert.equal((await w.events(i, "card-reported")).filter((e) => (e.payload as { outcome: string }).outcome === "rejected").length, 0);
  }
});

test("a card without dependencies that conflicts with the target gets the merge started for it", async () => {
  const launcher = fakeLauncher();
  const w = await world("stack-conflict", { titles: ["a"], model: launcher });
  const git = (...args: string[]) => w.repo.git(args, w.clone(0));
  const launched = (n: number) => w.until(() => launcher.launches.length === n, `launch ${n}`);
  const write = (text: string) => fs.writeFileSync(path.join(w.clone(0), "shared.txt"), `${text}\n`);
  await launched(1);
  write("ours");
  git("add", "shared.txt");
  git("commit", "-q", "-m", "ours");
  fs.writeFileSync(path.join(w.repo.dir, "shared.txt"), "theirs\n");
  w.repo.git(["add", "shared.txt"]);
  w.repo.git(["commit", "-q", "-m", "theirs"]);
  const main = w.repo.git(["rev-parse", "HEAD"]);
  w.repo.git(["push", "-q", w.bare, "HEAD:refs/heads/main"]);
  launcher.endAll({ exitCode: 0 });
  await launched(2);
  assert.equal(git("rev-parse", "MERGE_HEAD"), main);
  const briefing = launcher.launches[1].briefing;
  assert.match(briefing, /in progress in the workspace.*shared\.txt/);
  assert.match(briefing, /Finish the merge in progress/);
  write("both");
  git("add", "shared.txt");
  git("commit", "-q", "--no-edit");
  w.go(1);
  launcher.endAll({ exitCode: 0 });
  await w.until(done(w, 0), "the card to land");
  assert.deepEqual(w.show("shared.txt"), ["both"]);
});
