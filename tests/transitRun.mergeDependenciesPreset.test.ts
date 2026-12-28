// The keys of stacked start: `touch_lock.pass_dependencies`, a preset without them, and a refused one.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { loadPreset } from "../src/transit/preset/index.js";
import { patchPreset } from "./support/intervene.js";
import { world } from "./support/mergeDependencies.js";
import { seedCards } from "./support/transitRun.js";

test("touch_lock.pass_dependencies lets a card through its own dependency's paths only", async () => {
  const w = await world("merge-deps-lock", { touchLock: true });
  const [other] = await seedCards(w.board, [{ title: "other", stage: "Build" }]);
  w.does(other, w.commit("other.txt", "x"));
  await w.board.write((tx) => {
    for (const c of [w.parent, w.child, other]) tx.setCardTouches(c.cardId, ["src"]);
  });
  await w.until(w.child, "Review complete");
  assert.equal(await w.at(w.parent), "Hold complete");
  assert.equal(await w.at(other), "Build idle");
  await w.ship(w.parent);
  await w.until(w.parent, "Done idle");
  // The child still holds its paths against the unrelated card.
  await w.tick();
  assert.equal(await w.at(other), "Build idle");
  await w.until(w.child, "Hold complete");
  await w.ship(w.child);
  await w.until(w.child, "Done idle");
  await w.until(other, "Hold complete");
});

test("without the keys a child starts from start_point alone", async () => {
  const w = await world("merge-deps-off", { stacked: false });
  await w.until(w.child, "Review complete");
  assert.ok(!fs.existsSync(path.join(w.clone(w.child), "parent.txt")));
  const kinds = (await w.board.listEvents({ cardId: w.child.cardId })).map((e) => e.kind);
  assert.ok(!kinds.some((k) => k.startsWith("dependency-")));
});

test("merge_dependencies is refused without a later stage that waits for dependencies", async () => {
  const w = await world("merge-deps-invalid");
  patchPreset(w.project.presetFile, (stages) => {
    delete stages[3].deps_must_reach_terminal;
  });
  await assert.rejects(async () => {
    const loaded = await loadPreset(w.project.presetFile);
    if (!("stages" in loaded)) throw new Error(JSON.stringify(loaded));
  }, /deps_must_reach_terminal/);
});
