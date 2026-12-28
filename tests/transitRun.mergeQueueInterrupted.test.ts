// A merge queue interrupted: a person moves or stops a card, or the driver dies.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { cli } from "./support/intervene.js";
import { allTesting, inStage, landed, realScripts, world } from "./support/mergeQueue.js";

test("moving or stopping a queued card mid test takes it out, and those behind are retested without it", async () => {
  const w = await world("byhand");
  await w.tick();
  await w.until(allTesting(w, 1, 2, 3), "all three checks");
  const moved = await cli(w.projectDir, ["mv", "1", "Wait", "--yes"], { confirm: async () => true, interventions: realScripts });
  assert.equal(moved.code, 0, moved.err);
  await w.until(() => w.tested(2).length === 2 && w.tested(3).length === 2, "the rebuilt candidates");
  const stopped = await cli(w.projectDir, ["stop", "2", "--yes"], { confirm: async () => true, interventions: realScripts });
  assert.equal(stopped.code, 0, stopped.out + stopped.err);
  w.go(1);
  w.go(2);
  w.go(3);
  await w.until(inStage(w, 2, "Done"), "card 3 done");
  assert.deepEqual(landed(w), [3]);
  assert.ok(w.files().includes("3.txt") && !w.files().includes("1.txt") && !w.files().includes("2.txt"));
  assert.equal(w.main(), w.tested(3).at(-1));
});

test("a driver that died mid test: the next one tests again, and lands nothing untested", async () => {
  const w = await world("restart", { cards: [1, 2].map((n) => ({ title: `card ${n}`, stage: "Land" })) });
  const start = w.main();
  await w.tick();
  await w.until(allTesting(w, 1, 2), "both checks");
  // The first engine is abandoned with its runs in flight, as a killed driver leaves them.
  w.engine = await w.newEngine();
  await w.tick();
  assert.equal(w.entries.filter((e) => e.kind === "requeued").length, 2);
  assert.equal(w.main(), start);
  await w.until(() => w.tested(1).length === 2 && w.tested(2).length === 2, "both checks again");
  w.go(1);
  w.go(2);
  await w.until(inStage(w, 1, "Done"), "card 2 done");
  assert.equal(w.main(), w.tested(2)[1]);
  assert.equal((await w.card(0)).status !== "stalled", true);
});

test("a driver that died after the push but before the result: the card is found landed", async () => {
  const w = await world("pushed", { cards: [{ title: "card 1", stage: "Land" }] });
  await w.tick();
  await w.until(allTesting(w, 1), "the check");
  const candidate = w.tested(1)[0];
  w.repo.git(["push", "-q", path.join(w.repo.parent, "origin.git"), `${candidate}:refs/heads/main`], path.join(w.repo.parent, "clones", ".nexus-transit", "queue.git"));
  w.engine = await w.newEngine();
  await w.until(inStage(w, 0, "Done"), "card 1 done");
  assert.equal(w.main(), candidate);
  const back = await cli(w.projectDir, ["mv", "1", "Wait", "--yes"], { confirm: async () => true, interventions: realScripts });
  assert.equal(back.code, 0, back.out + back.err);
  assert.match(back.out, /reverse "Land": remove its run claims \(anything it landed on main stays there\)/);
  assert.equal(w.main(), candidate);
});

test("a card moved while the card ahead is being pushed does not land, and those behind it are retested without it", async () => {
  const w = await world("midpush");
  const [pushing, moved] = ["pushing", "moved"].map((f) => path.join(w.repo.parent, f));
  const hooks = path.join(w.repo.parent, "origin.git", "hooks");
  fs.mkdirSync(hooks, { recursive: true });
  // The first push answers only once card 2 has been moved.
  fs.writeFileSync(
    path.join(hooks, "post-receive"),
    `#!/bin/sh\n[ -e ${pushing} ] && exit 0\ntouch ${pushing}\ni=0\nwhile [ ! -e ${moved} ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done\n`,
    { mode: 0o755 },
  );
  await w.tick();
  await w.until(allTesting(w, 1, 2, 3), "the three checks");
  w.go(2);
  w.go(3);
  const passed = async (i: number) =>
    (await w.board.listEvents({ cardId: w.cards[i].cardId, kinds: ["merge-queue"] })).some((e) => (e.payload as { state?: string }).state === "tested");
  await w.until(async () => (await passed(1)) && (await passed(2)), "cards 2 and 3 passed");
  w.go(1);
  const landing = w.until(() => landed(w).includes(1), "card 1 landed");
  while (!fs.existsSync(pushing)) await new Promise((r) => setTimeout(r, 20));
  const mv = await cli(w.projectDir, ["mv", "2", "Wait", "--yes"], { confirm: async () => true, interventions: realScripts });
  fs.writeFileSync(moved, "");
  assert.equal(mv.code, 0, mv.err);
  await landing;
  await w.until(inStage(w, 2, "Done"), "card 3 done");
  assert.deepEqual(landed(w), [1, 3]);
  assert.equal(w.files().includes("2.txt"), false);
  assert.equal(w.tested(3).length, 2);
  assert.equal((await w.card(1)).stage, "Wait");
});
