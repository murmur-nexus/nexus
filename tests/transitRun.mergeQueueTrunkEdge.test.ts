// The edges of a merge queue's trunk check: a time-out, a precheck, a trunk
// that moves to another failing commit, and a driver or person ending the check.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { cli } from "./support/intervene.js";
import { inStage, realScripts, world, type World } from "./support/mergeQueue.js";

const lastEvent = async (w: World, i: number) =>
  (await w.board.listEvents({ cardId: w.cards[i].cardId, kinds: ["merge-queue"] })).at(-1)?.payload as { state?: string; trunk?: string } | undefined;
const heldOn = (w: World, i: number, trunk: string) => async () => {
  const last = await lastEvent(w, i);
  return last?.state === "held" && last.trunk === trunk;
};

test("a check that times out on the candidate and on the trunk holds the card", async () => {
  const w = await world("trunk-timeout", { cards: [{ title: "card 1", stage: "Land" }], timeoutSecs: 2 });
  const start = w.main();
  w.holdTrunk(true);
  await w.tick();
  await w.until(heldOn(w, 0, start), "the card held");
  assert.equal((await w.card(0)).status, "idle");
  assert.deepEqual(w.trunkChecks(), [start]);
});

test("a failing precheck stays the card's, and a trunk that moves to another failing commit is checked once", async () => {
  const w = await world("trunk-moves", {
    depth: 1,
    cards: [1, 2].map((n) => ({ title: `card ${n}`, stage: "Land" })),
    precheck: 'test ! -e dirty || { echo "the tree is dirty" >&2; exit 1; }',
  });
  const first = w.other("red.txt");
  fs.writeFileSync(path.join(w.clone(1), "dirty"), "");
  w.go(1);
  w.go(2);
  await w.tick();
  await w.until(inStage(w, 1, "Build"), "card 2 sent back");
  assert.deepEqual(w.trunkChecks(), [first]);
  fs.rmSync(path.join(w.clone(1), "dirty"));

  const second = w.other("still-red.txt");
  await w.until(async () => (await heldOn(w, 0, second)()) && (await heldOn(w, 1, second)()), "both held on the second commit");
  assert.deepEqual(w.trunkChecks(), [first, second]);

  w.other("red.txt", true);
  await w.until(async () => (await inStage(w, 0, "Done")()) && (await inStage(w, 1, "Done")()), "both done");
  assert.deepEqual(w.trunkChecks(), [first, second]);
});

test("a running trunk check is shown, started again by a new driver, and ended by stop", async () => {
  const w = await world("trunk-stop", { cards: [{ title: "card 1", stage: "Land" }] });
  const red = w.other("red.txt");
  w.holdTrunk(true);
  w.go(1);
  await w.tick();
  await w.until(() => w.trunkChecks().length === 1, "the trunk's check");
  const why = (await cli(w.projectDir, ["why", "1"])).out;
  assert.ok(why.includes(`its check failed; the check is running on main at ${red.slice(0, 12)} alone`), why);

  w.engine = await w.newEngine();
  await w.tick();
  await w.until(() => w.trunkChecks().length === 2, "the trunk's check again");
  const stopped = await cli(w.projectDir, ["stop", "1", "--yes"], { confirm: async () => true, interventions: realScripts });
  assert.equal(stopped.code, 0, stopped.err);
  await w.tick();
  assert.equal((await w.card(0)).status, "stalled");
  const runs = path.join(w.repo.parent, "clones", ".nexus-transit", "queue-runs");
  assert.deepEqual(fs.readdirSync(runs).filter((name) => name.startsWith(w.cards[0].cardId)), []);
});
