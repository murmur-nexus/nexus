// A merge queue over a trunk that fails its own check: cards are held, not sent
// back, and go on once the trunk passes. A real board, real git, real /bin/sh
// checks, held and released by files.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { cli } from "./support/intervene.js";
import { inStage, landed, world } from "./support/mergeQueue.js";

test("a red trunk holds every card after one check of it, and they land once it moves", async () => {
  const w = await world("trunk-red", { patch: (land) => (land.on_outcome = { rejected: { return_to: "Build", max_rounds: 1 } }) });
  const red = w.other("red.txt");
  const transitions = () => Promise.all(w.cards.map(async (c) => (await w.board.listTransitions(c.cardId)).length));
  const before = await transitions();
  for (const n of [1, 2, 3]) w.go(n);
  const heldCount = async () => (await w.board.listEvents({ kinds: ["merge-queue"] })).filter((e) => (e.payload as { state: string }).state === "held").length;
  await w.tick();
  await w.until(async () => (await heldCount()) === 3, "all three held");
  assert.deepEqual(w.trunkChecks(), [red]);
  assert.deepEqual(await transitions(), before);

  const reason = `held: main at ${red.slice(0, 12)} fails its own check, so the queue is held until main moves`;
  const status = (await cli(w.projectDir, ["status"])).out;
  for (const n of [1, 2, 3]) assert.ok(status.includes(`Land  ${n}  card ${n}  ${reason}`), status);
  assert.ok((await cli(w.projectDir, ["why", "1"])).out.includes(`number 1 in the merge queue at Land (to main), ${reason}`));
  assert.equal((await cli(w.projectDir, ["ls"])).out.match(/Land {2}idle, held/g)?.length, 3);
  assert.deepEqual(await w.board.needsHuman(), []);

  const runs = () => [1, 2, 3].map((n) => w.tested(n).length);
  const ran = runs();
  for (let i = 0; i < 5; i++) await w.tick();
  w.engine = await w.newEngine();
  for (let i = 0; i < 3; i++) await w.tick();
  assert.deepEqual(runs(), ran);
  assert.equal(await heldCount(), 3);

  w.other("red.txt", true);
  await w.until(inStage(w, 2, "Done"), "card 3 done");
  assert.deepEqual(landed(w), [1, 2, 3]);
  assert.deepEqual(w.trunkChecks(), [red]);
});

test("a card that makes the trunk pass lands past the held ones, which then follow", async () => {
  const w = await world("trunk-fix", { depth: 1 });
  const red = w.other("red.txt");
  const origin = pathToFileURL(path.join(w.repo.parent, "origin.git")).href;
  w.repo.git(["fetch", "-q", origin, "main"], w.clone(2));
  w.repo.git(["merge", "-q", "--no-edit", "FETCH_HEAD"], w.clone(2));
  w.repo.git(["rm", "-q", "red.txt"], w.clone(2));
  w.repo.git(["commit", "-q", "-m", "fix"], w.clone(2));
  for (const n of [1, 2, 3]) w.go(n);
  await w.tick();
  await w.until(inStage(w, 1, "Done"), "card 2 done");
  assert.deepEqual(landed(w), [3, 1, 2]);
  assert.deepEqual(w.trunkChecks(), [red]);
});

test("two queue stages on one trunk commit share one check of it", async () => {
  const w = await world("trunk-two-queues", {
    cards: [
      { title: "card 1", stage: "Land" },
      { title: "card 2", stage: "Land2" },
    ],
    patch: (land, preset) => {
      const stages = preset.stages as Record<string, unknown>[];
      stages.splice(stages.indexOf(land) + 1, 0, { ...land, name: "Land2" });
    },
  });
  const red = w.other("red.txt");
  w.holdTrunk(true);
  w.go(1);
  w.go(2);
  await w.tick();
  await w.until(() => w.trunkChecks().length > 0 && w.tested(2).length > 0, "both checks");
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 40));
    await w.tick();
  }
  assert.deepEqual(w.trunkChecks(), [red]);
  w.holdTrunk(false);
  const ls = async () => (await cli(w.projectDir, ["ls"])).out.match(/idle, held/g)?.length ?? 0;
  await w.until(async () => (await ls()) === 2, "both held");
  assert.deepEqual(w.trunkChecks(), [red]);
});
