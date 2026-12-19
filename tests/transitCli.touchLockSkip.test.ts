// The touch lock against skip_if through the CLI, no tick run: a person's mv
// into a stage the card skips is not held by the lock, `show` prints "holds the
// touch lock" only once the card is at or past the first span stage it does not
// skip, `touches` names no card that holds nothing, and mv into that first stage
// waits as before.
import { test } from "node:test";
import assert from "node:assert/strict";

import { cli, setStageKeys } from "./support/intervene.js";
import { makeRunProject } from "./support/transitRun.js";

function lines(text: string): string[] {
  return text.split("\n").filter((l) => l !== "");
}

function project() {
  const p = makeRunProject({
    workspace: "none",
    cardFields: ["change"],
    touchLock: { from: "Build", until: "Done" },
    stages: [
      { name: "Backlog", roster: null },
      { name: "Plan", script: true, reverseUnattended: true },
      { name: "Build", script: true, reverseUnattended: true },
      { name: "Prove", script: true, reverseUnattended: true },
      { name: "Verify", script: true, reverseUnattended: true },
      { name: "Done", roster: null },
    ],
  });
  setStageKeys(p.presetFile, {
    Build: { skip_if: { fields: { change: ["proofs", "docs"] } } },
    Prove: { skip_if: { fields: { change: ["docs"] } } },
    Verify: { skip_if: { fields: { change: ["docs"] } } },
  });
  return p;
}

async function ok(dir: string, argv: string[]) {
  const r = await cli(dir, argv);
  assert.equal(r.code, 0, `${argv.join(" ")}: ${r.err}${r.out}`);
  return r;
}

test("a card that skips Build is moved into Build past a holder, holds nothing there, and waits to enter Prove", async () => {
  const p = project();
  await ok(p.dir, ["add", "Gap", "--field", "change=proofs"]);
  await ok(p.dir, ["add", "Feature", "--field", "change=code"]);
  await ok(p.dir, ["touches", "1", "src/a.rs"]);
  await ok(p.dir, ["touches", "2", "src/a.rs"]);

  await ok(p.dir, ["mv", "2", "Prove", "--yes"]);
  await ok(p.dir, ["mv", "1", "Build", "--yes"]);

  const show1 = await ok(p.dir, ["show", "1"]);
  assert.ok(lines(show1.out).includes("touches  src/a.rs"), show1.out);
  assert.doesNotMatch(show1.out, /holds the touch lock/);
  const show2 = await ok(p.dir, ["show", "2"]);
  assert.ok(lines(show2.out).includes("touches  src/a.rs · holds the touch lock"), show2.out);

  const touches = await ok(p.dir, ["touches", "2", "src/a.rs"]);
  assert.doesNotMatch(touches.out, /#1/);

  const refused = await cli(p.dir, ["mv", "1", "Prove", "--yes"]);
  assert.equal(refused.code, 1, refused.out);
  assert.match(
    refused.err,
    /card 1 cannot enter Prove: touch-lock: the card's paths overlap 1 card holding the touch lock \(Build to Done\): "src\/a\.rs"; held by #2 "Feature" \(Prove\); released when each reaches Done or a terminal stage, is archived, or moves back before Build/,
  );

  await ok(p.dir, ["mv", "2", "Done", "--yes"]);
  await ok(p.dir, ["mv", "1", "Prove", "--yes"]);
  const shown = await ok(p.dir, ["show", "1"]);
  assert.ok(lines(shown.out).includes("touches  src/a.rs · holds the touch lock"), shown.out);
});
