// preset-runtime-rust-sdlc's chain (tests/support/rustSdlcChain.ts): three cards build on each other's pushed branches and
// land in order, also when the first is sent back and adds a commit.
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { chain, sentBack, TITLES } from "./support/rustSdlcChain.js";

// Side by side, or the file runs into the runner's time limit.
describe("preset-runtime-rust-sdlc chain", { concurrency: true }, () => {
  test("the second card builds on the first while it is still in review, and the three land in order", async () => {
    const w = await chain("rsdlc-chain");
    await w.until(async () => w.builds(2).length > 0, "card 2 to build");
    assert.equal(await w.stage(0), "Review");
    assert.deepEqual(w.landed(), []);
    assert.equal(w.builds(2)[0]!.trim(), "one", "card 2 starts on card 1's commit");

    w.release("review", 1, 2, 3);
    w.release("land", 1, 2, 3);
    await w.until(w.allDone, "every card to land");
    assert.deepEqual(w.landed(), [1, 2, 3]);
    assert.deepEqual(w.main("shared.txt"), TITLES);
    assert.deepEqual(w.order(), [1, 2, 3]);
  });

  test("the first card returns to Build and adds a commit: the cards behind go back, merge it and still land after it", async () => {
    const w = await sentBack("rsdlc-chain-commit", "echo fixed > fix.txt; git add fix.txt; git commit -qm fix");
    assert.equal(w.builds(1).length, 2);
    for (const i of [1, 2]) {
      assert.ok((await w.events(i, "card-parent-reset")).length > 0, `card ${i + 1} was sent back`);
      assert.match(w.builds(i + 1).at(-1)!, /fix/, `card ${i + 1} built on the new commit`);
    }
    assert.deepEqual(w.main("fix.txt"), ["fixed"]);
    assert.deepEqual(w.main("shared.txt"), TITLES);
  });
});
