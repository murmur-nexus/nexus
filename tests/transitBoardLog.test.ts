// 61290de0: `nexus transit log`, the board's one log of how it was operated,
// and `log add`, which records something done outside a board command. The log
// is the event table: who acted, what happened, which card at which address,
// and why. It survives a restart, reads at a commit, and travels with a copy of
// the content file.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { interventionActor } from "../src/transit/actor.js";
import { BoardNotFoundError, boardPaths, openBoard } from "../src/transit/board/index.js";
import { daemonIdFor } from "../src/transit/run/index.js";
import { cli, snapshot } from "./support/intervene.js";
import { doltLog, makeProject, rawCount } from "./support/transitBoard.js";
import { makeRunProject, seedCards } from "./support/transitRun.js";

const TIME = "\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2} UTC";

function lines(text: string): string[] {
  return text.split("\n").filter((l) => l !== "");
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function stalledBoard() {
  const p = makeRunProject({
    stages: [{ name: "Build", script: { apply: "exit 1" } }, { name: "Review", roster: null }, { name: "Done", roster: null }],
    workspace: "none",
  });
  const board = await openBoard({ projectDir: p.dir });
  let cardIds: string[];
  try {
    cardIds = (await seedCards(board, [{ title: "one", stage: "Build" }, { title: "two", stage: "Build" }])).map((c) => c.cardId);
  } finally {
    await board.close();
  }
  const tick = await cli(p.dir, ["tick"], { pid: 4242 });
  assert.equal(tick.code, 0, tick.err);
  return { p, cardIds, contentFile: boardPaths(p.dir).contentFile, tickActor: `tick ${daemonIdFor(p.dir)} pid 4242` };
}

/** S1's board: two stalled cards, then retry, mv and two log entries, each with a reason. */
async function s1Board() {
  const base = await stalledBoard();
  const { p } = base;
  const runs = {
    retry: await cli(p.dir, ["retry", "1", "--yes", "--reason", "flaky network"]),
    mv: await cli(p.dir, ["mv", "2", "Review", "--yes", "--reason", "reviewed by hand"]),
    add1: await cli(p.dir, ["log", "add", "reset the clone to origin/main", "--card", "2", "--reason", "detached HEAD"]),
    add2: await cli(p.dir, ["log", "add", "installed jq on the host", "--reason", "the script needs it"]),
  };
  for (const [name, run] of Object.entries(runs)) assert.equal(run.code, 0, `${name}: ${run.err}`);
  return { ...base, runs };
}

test("S1: one log, oldest first: the tick's entries, then retry, mv and the two log entries, each with its actor and reason", async () => {
  const { p, runs, tickActor } = await s1Board();
  assert.match(runs.add1.out, /^logged evt_[0-9a-f]{32} on card 2\n$/);
  assert.match(runs.add2.out, /^logged evt_[0-9a-f]{32}\n$/);

  const log = await cli(p.dir, ["log"]);
  assert.equal(log.code, 0, log.err);
  assert.equal(log.err, "");
  const all = lines(log.out);
  const firstCommand = all.findIndex((l) => !l.includes(`  ${tickActor}  `));
  assert.ok(firstCommand > 0, log.out);
  for (const l of all.slice(0, firstCommand)) {
    // The driver's own cardless records: the content of the preset it took up, by host.
    if (l.includes("  board  ")) assert.match(l, new RegExp(`^${TIME}  ${escape(tickActor)}  board  preset-content-recorded  `));
    else assert.match(l, new RegExp(`^${TIME}  ${escape(tickActor)}  card [12] at Build  `));
  }
  assert.ok(all.slice(0, firstCommand).some((l) => l.includes("card-stalled")), log.out);
  const commands = all.slice(firstCommand);
  const retry = commands.filter((l) => l.includes(`  ${interventionActor("retry")}  `));
  const mv = commands.filter((l) => l.includes(`  ${interventionActor("mv")}  `));
  assert.ok(retry.length > 0 && mv.length > 0, log.out);
  for (const l of retry) assert.match(l, /  card 1( at Build)?  .*  reason: flaky network$/);
  for (const l of mv) assert.match(l, /  card 2( at \S+)?  .*  reason: reviewed by hand$/);
  assert.deepEqual(commands.slice(0, retry.length), retry, "retry's entries come first");
  assert.deepEqual(commands.slice(retry.length, retry.length + mv.length), mv, "then mv's");
  const tail = commands.slice(retry.length + mv.length);
  assert.equal(tail.length, 2, log.out);
  assert.match(
    tail[0],
    new RegExp(`^${TIME}  ${escape(interventionActor("log add"))}  card 2 at Review  logged: reset the clone to origin/main  reason: detached HEAD$`),
  );
  assert.match(tail[1], new RegExp(`^${TIME}  ${escape(interventionActor("log add"))}  board  logged: installed jq on the host  reason: the script needs it$`));
});

test("S2: --card, --actor, --limit and --json filter and shape the log", async () => {
  const { p, cardIds } = await s1Board();
  const all = lines((await cli(p.dir, ["log"])).out);

  const two = await cli(p.dir, ["log", "--card", "2"]);
  assert.equal(two.code, 0, two.err);
  const twoLines = lines(two.out);
  assert.deepEqual(twoLines, all.filter((l) => / {2}card 2( at \S+)? {2}/.test(l)));
  assert.ok(twoLines.some((l) => l.includes("card-stalled")), "the tick's entries");
  assert.ok(twoLines.some((l) => l.includes("card-moved")), "the move");
  assert.ok(twoLines.some((l) => l.includes("logged: reset the clone")), "the log entry");
  assert.ok(!twoLines.some((l) => l.includes("  card 1") || l.includes("  board  ")), two.out);
  assert.equal((await cli(p.dir, ["log", "--card", cardIds[1]])).out, two.out);

  const one = lines((await cli(p.dir, ["log", "--card", "1"])).out);
  assert.ok(one.some((l) => l.includes("card-rerun") && l.endsWith("reason: flaky network")), one.join("\n"));

  const byCommand = lines((await cli(p.dir, ["log", "--actor", "via nexus transit"])).out);
  assert.deepEqual(byCommand, all.filter((l) => l.includes(" via nexus transit ")));
  const actors = new Set(byCommand.map((l) => l.split("  ")[1]));
  assert.deepEqual([...actors].sort(), [interventionActor("log add"), interventionActor("mv"), interventionActor("retry")].sort());
  assert.ok(byCommand.every((l) => / {2}reason: /.test(l)));

  assert.deepEqual(lines((await cli(p.dir, ["log", "--limit", "2"])).out), all.slice(-2));

  const json = await cli(p.dir, ["log", "--json"]);
  assert.equal(json.code, 0, json.err);
  const docs = lines(json.out).map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(docs.length, all.length);
  for (const doc of docs) {
    for (const key of ["eventId", "at", "kind", "name", "cardId", "number", "address", "actor", "actorReason", "reason", "needsHuman", "payload", "what"]) {
      assert.ok(Object.hasOwn(doc, key), `${key} in ${JSON.stringify(doc)}`);
    }
  }
  const entry = docs.find((d) => d.kind === "log-entry" && d.cardId !== null)!;
  assert.deepEqual(
    { number: entry.number, address: entry.address, actorReason: entry.actorReason, what: entry.what, actor: entry.actor },
    { number: 2, address: "Review", actorReason: "detached HEAD", what: "reset the clone to origin/main", actor: interventionActor("log add") },
  );
  const cardless = docs.find((d) => d.kind === "log-entry" && d.cardId === null)!;
  assert.deepEqual({ cardId: cardless.cardId, number: cardless.number, address: cardless.address }, { cardId: null, number: null, address: null });
});

test("S3: the log survives a driver restart: the first process's entries stay, unchanged, before the second's", async () => {
  const p = makeRunProject({ stages: [{ name: "Build", script: { apply: "exit 1" } }, { name: "Done", roster: null }], workspace: "none" });
  const seed = async (title: string) => {
    const board = await openBoard({ projectDir: p.dir });
    try {
      await seedCards(board, [{ title, stage: "Build" }]);
    } finally {
      await board.close();
    }
  };
  await seed("first");
  assert.equal((await cli(p.dir, ["tick"], { pid: 4242 })).code, 0);
  const firstRun = lines((await cli(p.dir, ["log"])).out);
  await seed("second");
  assert.equal((await cli(p.dir, ["tick"], { pid: 5120 })).code, 0);

  const log = lines((await cli(p.dir, ["log"])).out);
  const daemonId = daemonIdFor(p.dir);
  assert.deepEqual(log.slice(0, firstRun.length), firstRun);
  assert.ok(firstRun.length > 0 && firstRun.every((l) => l.includes(`  tick ${daemonId} pid 4242  `)));
  const later = log.slice(firstRun.length);
  assert.ok(later.length > 0 && later.every((l) => l.includes(`  tick ${daemonId} pid 5120  `)), later.join("\n"));

  const pick = (items: Awaited<ReturnType<import("../src/transit/board/index.js").BoardService["boardLog"]>>) =>
    items.map((i) => [i.event.eventId, i.event.actor, i.event.actorReason]);
  const a = await openBoard({ projectDir: p.dir });
  const first = pick(await a.boardLog());
  await a.close();
  const b = await openBoard({ projectDir: p.dir });
  try {
    assert.deepEqual(pick(await b.boardLog()), first);
    assert.equal(first.length, log.length);
  } finally {
    await b.close();
  }
});

test("S4: the log is in the board's history: --at reads it as a commit held it, history shows the reasons, a copy of the content file carries it", async () => {
  const { p, contentFile } = await s1Board();
  const all = lines((await cli(p.dir, ["log"])).out);
  const mvCommit = doltLog(contentFile).find((c) => c.message.startsWith("mv ("))!;
  const at = await cli(p.dir, ["log", "--at", mvCommit.hash.slice(0, 8)]);
  assert.equal(at.code, 0, at.err);
  const atLines = lines(at.out);
  const lastMove = all.map((l) => l.includes(`  ${interventionActor("mv")}  `)).lastIndexOf(true);
  assert.deepEqual(atLines, all.slice(0, lastMove + 1));
  assert.ok(!atLines.some((l) => l.includes("logged:")), at.out);

  const history = await cli(p.dir, ["history"]);
  assert.equal(history.code, 0, history.err);
  const hl = history.out.split("\n");
  const mvAt = hl.findIndex((l) => l.includes(`  mv (${interventionActor("mv")}): `));
  assert.equal(hl[mvAt + 1], "          Reason: reviewed by hand");
  assert.ok(hl.some((l) => l.endsWith(`  log (${interventionActor("log add")}): card 2 logged`)), history.out);
  const message = doltLog(contentFile).find((c) => c.message.startsWith("log (") && c.message.includes("card 2 logged"))!.message;
  assert.equal(message, `log (${interventionActor("log add")}): card 2 logged\n\nReason: detached HEAD`);

  const copy = makeProject("board-log-copy");
  fs.mkdirSync(boardPaths(copy).dir, { recursive: true });
  fs.copyFileSync(contentFile, boardPaths(copy).contentFile);
  const copied = await cli(p.dir, ["log", "--project", copy]);
  assert.equal(copied.code, 0, copied.err);
  assert.deepEqual(lines(copied.out), all);

  assert.equal((await cli(p.dir, ["park", "2"])).code, 0);
  assert.equal(doltLog(contentFile)[0].message, `park (${interventionActor("park")}): card 2 parked`);
});

test("S5: a named caller acts as itself: its log entry, its command's events and its commits carry its actor", async () => {
  const { p, contentFile, cardIds } = await stalledBoard();
  const actor = "operator-capsule ops-1 session ses_abc";
  assert.equal((await cli(p.dir, ["log", "add", "rebuilt the clone", "--card", "1", "--reason", "repair"], { actor })).code, 0);
  const park = await cli(p.dir, ["park", "1"], { actor });
  assert.equal(park.code, 0, park.err);

  const log = lines((await cli(p.dir, ["log", "--actor", "ops-1"])).out);
  assert.ok(log.some((l) => l.includes("logged: rebuilt the clone") && l.endsWith("reason: repair")), log.join("\n"));
  assert.ok(log.some((l) => l.includes("card-parked")), log.join("\n"));
  for (const l of log) assert.equal(l.split("  ")[1], actor);

  const board = await openBoard({ projectDir: p.dir });
  try {
    const parked = (await board.listEvents({ cardId: cardIds[0] })).find((e) => e.kind === "card-parked")!;
    assert.equal((parked.payload as { actor: string }).actor, actor);
    assert.equal(parked.actor, actor);
  } finally {
    await board.close();
  }
  const commits = doltLog(contentFile).slice(0, 2);
  assert.deepEqual(commits.map((c) => c.committer), [actor, actor]);

  const commitsBefore = doltLog(contentFile).length;
  const eventsBefore = rawCount(contentFile, "SELECT count(*) FROM events");
  for (const bad of ["  ", "a\nb"]) {
    const run = await cli(p.dir, ["log", "add", "x", "--card", "1"], { actor: bad });
    assert.equal(run.code, 2, run.err);
    assert.equal(run.out, "");
    assert.match(run.err, /actor/);
    assert.equal((await cli(p.dir, ["park", "1"], { actor: bad })).code, 2);
  }
  assert.equal(doltLog(contentFile).length, commitsBefore);
  assert.equal(rawCount(contentFile, "SELECT count(*) FROM events"), eventsBefore);
});

test("S6: each refusal exits with its code, prints one line on stderr, nothing on stdout, and writes nothing", async () => {
  const { p, contentFile } = await stalledBoard();
  const hashes = doltLog(contentFile).map((c) => c.hash);
  const unknown = ["deadbeef", "0badc0de", "facefeed"].find((h) => !hashes.some((x) => x.startsWith(h)))!;
  const ref = hashes[0].slice(0, 8);
  const cases: [string[], number][] = [
    [["log", "add"], 2],
    [["log", "add", "   "], 2],
    [["log", "add", "a", "b"], 2],
    [["log", "add", "x", "--reason", ""], 2],
    [["log", "add", "x", "--card", "99"], 1],
    [["log", "frobnicate"], 2],
    [["log", "--card", "99"], 1],
    [["log", "--at", "zz"], 2],
    [["log", "--at", unknown], 1],
    [["log", "--at", ref, "-f"], 2],
    [["log", "--limit", "0"], 2],
  ];
  const commits = doltLog(contentFile).length;
  const events = rawCount(contentFile, "SELECT count(*) FROM events");
  for (const [argv, code] of cases) {
    const run = await cli(p.dir, argv);
    const what = `${argv.join(" ")}: ${run.err}`;
    assert.equal(run.code, code, what);
    assert.equal(run.out, "", what);
    const errLines = lines(run.err);
    assert.equal(errLines.length, code === 2 ? 2 : 1, what);
    if (code === 2) assert.match(errLines[1], /nexus transit --help/);
    assert.equal(doltLog(contentFile).length, commits, what);
    assert.equal(rawCount(contentFile, "SELECT count(*) FROM events"), events, what);
  }
  assert.match((await cli(p.dir, ["log", "add", "x", "--card", "99"])).err, /^nexus transit log add: no card 99 on the board\n$/);

  const empty = makeProject("board-log-none");
  const none = await cli(empty, ["log"]);
  assert.equal(none.code, 1);
  assert.equal(none.out, "");
  assert.equal(lines(none.err).length, 1);
  assert.ok(!fs.existsSync(path.join(empty, ".nexus")), "log creates no board");
});

test("S6: log --card finds a deleted card through its tombstone and lists its entries, card-deleted included", async () => {
  const p = makeRunProject({ stages: [{ name: "Build", roster: null }, { name: "Done", roster: null }], workspace: "none" });
  const board = await openBoard({ projectDir: p.dir });
  try {
    await seedCards(board, [{ title: "doomed", stage: "Build" }]);
  } finally {
    await board.close();
  }
  assert.equal((await cli(p.dir, ["log", "add", "looked at it", "--card", "1"])).code, 0);
  const deleted = await cli(p.dir, ["delete", "1", "--yes"]);
  assert.equal(deleted.code, 0, deleted.err);
  assert.equal((await cli(p.dir, ["log", "add", "x", "--card", "1"])).code, 1, "a deleted card takes no log entry");
  const log = await cli(p.dir, ["log", "--card", "1"]);
  assert.equal(log.code, 0, log.err);
  const out = lines(log.out);
  assert.ok(out.some((l) => l.includes("logged: looked at it")), log.out);
  assert.ok(out.at(-1)!.includes("card-deleted"), log.out);
  for (const l of out) assert.match(l, / {2}card 1( at \S+)? {2}/);
});

test("appendLogEntry refuses blank text and a missing or deleted card before writing; an archived card is accepted", async () => {
  const p = makeRunProject({ stages: [{ name: "Build", roster: null }, { name: "Done", roster: null }], workspace: "none" });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [live, archived, gone] = await seedCards(board, [
      { title: "live", stage: "Build" },
      { title: "archived", stage: "Build" },
      { title: "gone", stage: "Build" },
    ]);
    await board.write((tx) => {
      tx.archiveCard(archived.cardId);
      tx.deleteCard(gone.cardId, { actor: "test" });
    });
    const count = (await board.listEvents()).length;
    await assert.rejects(board.appendLogEntry({ what: "  " }), TypeError);
    await assert.rejects(board.appendLogEntry({ what: "x", cardId: gone.cardId }), BoardNotFoundError);
    await assert.rejects(board.appendLogEntry({ what: "x", cardId: "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b" }), BoardNotFoundError);
    assert.equal((await board.listEvents()).length, count);

    const { event, card } = await board.appendLogEntry({ what: "on the archived card", cardId: archived.cardId });
    assert.equal(card!.cardId, archived.cardId);
    assert.deepEqual(event.payload, { what: "on the archived card", stage: "Build" });
    const cardless = await board.appendLogEntry({ what: "board-wide" });
    assert.equal(cardless.card, null);
    assert.deepEqual(cardless.event.payload, { what: "board-wide" });
    assert.equal(cardless.event.actor, "nexus transit");

    const log = await board.boardLog();
    assert.deepEqual(log.at(-1), { event: cardless.event, number: null });
    assert.equal(log.find((i) => i.event.cardId === gone.cardId)!.number, 3, "a deleted card keeps its number");
    assert.deepEqual((await board.boardLog({ limit: 2 })).map((i) => i.event.eventId), [event.eventId, cardless.event.eventId]);
    await board.appendLogEntry({ what: "on the live card", cardId: live.cardId });
    assert.deepEqual((await board.boardLog({ cardId: live.cardId })).map((i) => [i.event.kind, i.number]), [["log-entry", 1]]);
    await assert.rejects(board.boardLog({ at: "a".repeat(32), after: event.eventId }), TypeError);
    await assert.rejects(board.boardLog({ limit: 0 }), TypeError);
  } finally {
    await board.close();
  }
});

test("S8: a log entry changes nothing else: ls, status and the card stay byte-identical, and the next tick leaves it stalled", async () => {
  const { p, cardIds } = await stalledBoard();
  const before = { ls: await cli(p.dir, ["ls"]), status: await cli(p.dir, ["status"]) };
  let board = await openBoard({ projectDir: p.dir });
  const card = await snapshot(board, cardIds[1]);
  await board.close();

  const add = await cli(p.dir, ["log", "add", "looked at it", "--card", "2"]);
  assert.equal(add.code, 0, add.err);
  assert.deepEqual(await cli(p.dir, ["ls"]), before.ls);
  assert.deepEqual(await cli(p.dir, ["status"]), before.status);
  board = await openBoard({ projectDir: p.dir });
  try {
    const after = (await snapshot(board, cardIds[1])) as { events: { kind: string }[] };
    const { events: beforeEvents, ...beforeRest } = card as { events: unknown[] };
    const { events: afterEvents, ...afterRest } = after;
    assert.deepEqual(afterRest, beforeRest);
    assert.deepEqual(afterEvents.slice(0, beforeEvents.length), beforeEvents);
    assert.deepEqual(afterEvents.slice(beforeEvents.length).map((e) => e.kind), ["log-entry"]);
  } finally {
    await board.close();
  }

  const tick = await cli(p.dir, ["tick"], { pid: 4243 });
  assert.equal(tick.code, 0, tick.err);
  assert.doesNotMatch(tick.out, /card 2 /);
  board = await openBoard({ projectDir: p.dir });
  try {
    const now = await board.findCard({ cardId: cardIds[1] });
    assert.equal(now!.status, "stalled");
  } finally {
    await board.close();
  }
  const logs = await cli(p.dir, ["logs", "2"]);
  assert.match(logs.out, new RegExp(`${TIME}  log-entry  looked at it\n`));
});
