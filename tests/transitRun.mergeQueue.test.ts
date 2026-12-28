// The `merge_queue` executor on a git-clone board over a bare file:// origin:
// cards at Land are each tested on main plus the cards ahead of them, at once,
// and land in queue order by moving origin's main to exactly what was tested.
// A real board, real git, real /bin/sh checks, held and released by files.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { cli } from "./support/intervene.js";
import { allTesting, inStage, landed, world } from "./support/mergeQueue.js";

test("cards are tested at once, each on those ahead, and land in queue order as exactly what was tested", async () => {
  const w = await world("order");
  const start = w.main();
  await w.tick();
  await w.until(allTesting(w, 1, 2, 3), "all three checks");
  const [c1, c2, c3] = [1, 2, 3].map((n) => w.tested(n)[0]);
  const parents = (c: string) => w.repo.git(["rev-list", "--parents", "-n", "1", c], path.join(w.repo.parent, "clones", ".nexus-transit", "queue.git")).split(" ").slice(1);
  assert.deepEqual([parents(c1)[0], parents(c2)[0], parents(c3)[0]], [start, c1, c2]);

  w.go(3);
  w.go(2);
  await w.until(async () => (await w.board.listEvents({ kinds: ["merge-queue"] })).filter((e) => (e.payload as { state: string }).state === "tested").length === 2, "two tested");
  assert.equal(w.main(), start, "nothing lands before the head");
  const status = await cli(w.projectDir, ["status"]);
  assert.match(status.out, /merge queue\nLand {2}1 {2}card 1 {2}testing: .*\nLand {2}2 {2}card 2 {2}tested: .*behind card 1/);
  const why = await cli(w.projectDir, ["why", "2"]);
  assert.match(why.out, /number 2 in the merge queue at Land \(to main\), tested/);

  w.go(1);
  await w.until(inStage(w, 2, "Done"), "the third card done");
  assert.deepEqual(landed(w), [1, 2, 3]);
  assert.equal(w.main(), c3);
  assert.deepEqual([w.tested(1), w.tested(2), w.tested(3)], [[c1], [c2], [c3]]);
  const log = w.repo.git(["log", "--first-parent", "--format=%H %s", `${start}..main`], path.join(w.repo.parent, "origin.git")).split("\n");
  assert.deepEqual(log, [`${c3} Merge card #3: card 3`, `${c2} Merge card #2: card 2`, `${c1} Merge card #1: card 1`]);
});

test("a card that fails goes back and never lands; those behind it are retested without it", async () => {
  const w = await world("fail");
  await w.tick();
  await w.until(allTesting(w, 1, 2, 3), "all three checks");
  w.fail(2);
  w.go(2);
  w.go(3);
  for (let i = 0; i < 3; i++) await w.tick();
  assert.equal((await w.card(1)).stage, "Land", "a failure waits its turn: the card ahead might be its cause");
  w.go(1);
  await w.until(inStage(w, 2, "Done"), "card 3 done");
  assert.deepEqual(landed(w), [1, 3]);
  assert.ok(!w.files().includes("2.txt"));
  assert.equal(w.tested(3).length, 2);
  assert.equal(w.main(), w.tested(3)[1]);
  assert.notEqual((await w.card(1)).stage, "Done");
  const notes = await w.board.listStageNotes(w.cards[1].cardId, { stage: "Build" });
  assert.match(notes[0]?.body ?? "", /card 2 is broken/);
});

test("a card that conflicts with one ahead waits for it, goes back with the target to merge, and lands once resolved", async () => {
  const w = await world("conflict", { cards: [1, 2].map((n) => ({ title: `card ${n}`, stage: "Land" })) });
  w.commit(0, "same.txt", "one\n");
  w.commit(1, "same.txt", "two\n");
  await w.tick();
  await w.until(allTesting(w, 1), "card 1's check");
  assert.ok(w.entries.some((e) => e.kind === "queued" && e.number === 2 && /conflicts with the cards ahead/.test(e.reason)));
  assert.equal((await w.card(1)).stage, "Land");
  w.go(1);
  w.go(2);
  await w.until(inStage(w, 1, "Done"), "card 2 done");
  const events = await w.board.listEvents({ cardId: w.cards[1].cardId });
  assert.ok(events.some((e) => e.kind === "card-routed" && (e.payload as { to: string }).to === "Build"));
  assert.ok(!events.some((e) => e.kind === "workspace-rebase-conflict"), "rebase_on_start leaves the conflict to the run");
  assert.deepEqual(landed(w), [1, 2]);
  assert.equal(w.repo.git(["show", "main:same.txt"], path.join(w.repo.parent, "origin.git")), "resolved");
  assert.equal(w.tested(2).length, 1, "the conflicting merge was never tested");
});

test("a push that loses a race retests on the new target instead of forcing", async () => {
  const w = await world("race", { cards: [1, 2].map((n) => ({ title: `card ${n}`, stage: "Land" })) });
  await w.tick();
  await w.until(allTesting(w, 1, 2), "both checks");
  const theirs = w.other("theirs.txt");
  w.go(1);
  w.go(2);
  await w.until(inStage(w, 1, "Done"), "card 2 done");
  assert.deepEqual(landed(w), [1, 2]);
  assert.deepEqual([w.tested(1).length, w.tested(2).length], [2, 2]);
  assert.equal(w.main(), w.tested(2)[1]);
  assert.ok(["theirs.txt", "1.txt", "2.txt"].every((f) => w.files().includes(f)));
  w.repo.git(["merge-base", "--is-ancestor", theirs, "main"], path.join(w.repo.parent, "origin.git"));
});

test("a run that times out does not hold the queue", async () => {
  const w = await world("timeout", { cards: [1, 2].map((n) => ({ title: `card ${n}`, stage: "Land" })), timeoutSecs: 2 });
  w.go(2);
  await w.tick();
  await w.until(inStage(w, 1, "Done"), "card 2 done");
  assert.equal((await w.card(0)).status, "stalled");
  assert.ok(!w.files().includes("1.txt"));
  assert.equal(w.main(), w.tested(2).at(-1));
});

test("the queue's depth bounds what is tested at once", async () => {
  const w = await world("depth", { depth: 1, cards: [1, 2].map((n) => ({ title: `card ${n}`, stage: "Land" })) });
  await w.tick();
  await w.until(allTesting(w, 1), "card 1's check");
  assert.deepEqual(w.tested(2), []);
  const ls = JSON.parse((await cli(w.projectDir, ["ls", "--json"])).out) as { card: { number: number; running: boolean } }[];
  assert.deepEqual(ls.map(({ card }) => [card.number, card.running]).sort(), [[1, true], [2, false]]);
  assert.match((await cli(w.projectDir, ["status"])).out, /card 2 {2}waiting: the queue is full \(depth 1\)/);
  assert.match((await cli(w.projectDir, ["logs", "1"])).out, /merge-queue\s+Land · entered · target main/);
  w.go(1);
  w.go(2);
  await w.until(inStage(w, 1, "Done"), "card 2 done");
  assert.deepEqual(landed(w), [1, 2]);
});

test("precheck runs in the card's workspace and sends the card back; a branch with nothing to land does not pass", async () => {
  const w = await world("precheck", { cards: [1, 2].map((n) => ({ title: `card ${n}`, stage: "Land" })), precheck: 'test ! -e dirty || { echo "the tree is dirty" >&2; exit 1; }' });
  fs.writeFileSync(path.join(w.clone(0), "dirty"), "");
  w.repo.git(["reset", "-q", "--hard", "HEAD~1"], w.clone(1));
  w.go(1);
  w.go(2);
  await w.tick();
  await w.until(async () => (await w.card(0)).stage !== "Land" && (await w.card(1)).status === "stalled", "both judged");
  assert.deepEqual(w.tested(1), []);
  assert.deepEqual(landed(w), []);
  assert.ok((await w.board.listEvents({ cardId: w.cards[0].cardId })).some((e) => e.kind === "card-routed"));
});

test("a single tick and drain tests and lands the whole queue", async () => {
  const w = await world("drain");
  for (const n of [1, 2, 3]) w.go(n);
  await w.tick();
  w.entries.push(...(await w.engine.drain()).entries);
  assert.deepEqual(landed(w), [1, 2, 3]);
  assert.equal(w.main(), w.tested(3)[0]);
});

test("a file with a merge driver in .gitattributes merges in the queue as it does in a clone", async () => {
  const w = await world("attributes", { cards: [1, 2].map((n) => ({ title: `card ${n}`, stage: "Land" })) });
  for (const i of [0, 1]) {
    w.commit(i, ".gitattributes", "LOG merge=union\n");
    w.commit(i, "LOG", `line ${i + 1}\n`);
  }
  w.go(1);
  w.go(2);
  await w.until(inStage(w, 1, "Done"), "card 2 done");
  assert.deepEqual(landed(w), [1, 2]);
  assert.deepEqual(w.entries.filter((e) => e.kind === "queued"), []);
  assert.equal(w.tested(2).length, 1);
});
