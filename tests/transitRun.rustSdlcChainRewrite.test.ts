// preset-runtime-rust-sdlc's chain (tests/support/rustSdlcChain.ts): the first card is sent back and rewrites its branch.
// Apart from transitRun.rustSdlcChain.test.ts, so that neither file nears the runner's time limit.
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { sentBack, TITLES } from "./support/rustSdlcChain.js";

describe("preset-runtime-rust-sdlc chain, rewritten", () => {
  test("the first card's branch is rewritten: the cards behind are built again and still land after it", async () => {
    const w = await sentBack("rsdlc-chain-rewrite", "git reset -q --hard HEAD~1; echo one > shared.txt; git add shared.txt; git commit -qm one-again");
    assert.ok((await w.events(1, "dependency-rebuild")).length > 0, "card 2 was built again");
    assert.match(w.builds(2).at(-1)!, /one-again/);
    assert.deepEqual(w.main("shared.txt"), TITLES);
  });
});
