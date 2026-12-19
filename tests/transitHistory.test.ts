// `history`, `diff` and `show --at` (6a288b85) on a real doltlite board:
// commits listed newest first, a card's changes per commit, the card as a
// commit held it, a deleted card still readable, and none of them writing.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openBoard, type BoardService, type StoredCard } from "../src/transit/board/index.js";
import { interventionActor } from "../src/transit/intervene/context.js";
import { cli } from "./support/intervene.js";
import { doltLog, openRaw } from "./support/transitBoard.js";
import { makeRunProject, seedCards, type RunProject } from "./support/transitRun.js";

const HISTORY_LINE = /^[0-9a-f]{8}  \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC  /;
const NOT_A_COMMIT = /is not a commit: give at least 4 hex digits of a hash nexus transit history prints/;

let p: RunProject;
let contentFile: string;
let cards: StoredCard[];
/** The seeding commit (cards 1 and 2), then card 1's two moves. */
let C0: string;
let C1: string;
let C2: string;

function outLines(out: string): string[] {
  return out.trimEnd().split("\n");
}

function short(hash: string): string {
  return hash.slice(0, 8);
}

function doltStatus(file: string): unknown[] {
  const db = openRaw(file, { readOnly: true });
  try {
    return db.prepare("SELECT table_name, staged, status FROM dolt_status ORDER BY table_name").all();
  } finally {
    db.close();
  }
}

before(async () => {
  p = makeRunProject({ stages: [{ name: "Inbox", roster: null }, { name: "Next", roster: null }, { name: "Done", roster: null }] });
  const board = await openBoard({ projectDir: p.dir });
  try {
    contentFile = board.paths.contentFile;
    cards = await seedCards(board, [
      { title: "First", stage: "Inbox" },
      { title: "Second", stage: "Inbox" },
    ]);
  } finally {
    await board.close();
  }
  C0 = doltLog(contentFile)[0].hash;
  assert.equal((await cli(p.dir, ["mv", "1", "Next", "--yes"])).code, 0);
  C1 = doltLog(contentFile)[0].hash;
  assert.equal((await cli(p.dir, ["mv", "1", "Done", "--yes"])).code, 0);
  C2 = doltLog(contentFile)[0].hash;
});

after(() => {
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test("history <card> lists the card's two moves above the commit that created it, newest first", async () => {
  const run = await cli(p.dir, ["history", "1"]);
  assert.equal(run.code, 0, run.err);
  const lines = outLines(run.out);
  assert.equal(lines.length, 3, run.out);
  for (const text of lines) assert.match(text, HISTORY_LINE);
  assert.deepEqual(
    lines.map((text) => text.slice(0, 8)),
    [short(C2), short(C1), short(C0)],
  );
  assert.match(lines[0], /card 1 moved Next→Done/);
  assert.match(lines[1], /card 1 moved Inbox→Next/);
  const actor = interventionActor("mv");
  assert.ok(lines[0].includes(`  ${actor}  `), lines[0]);
  assert.ok(lines[1].includes(`  ${actor}  `), lines[1]);
  assert.match(lines[2], /card 1 created/);
});

test("history with no card lists every commit, the create commit and doltlite's root included", async () => {
  const run = await cli(p.dir, ["history"]);
  assert.equal(run.code, 0, run.err);
  const lines = outLines(run.out);
  assert.equal(lines.length, doltLog(contentFile).length);
  assert.match(lines.at(-2)!, /create \(nexus transit\): board brd_/);
  assert.match(lines.at(-1)!, /  doltlite  Initialize data repository$/);
});

test("--limit keeps the newest n; 0 is a usage error", async () => {
  const one = await cli(p.dir, ["history", "1", "--limit", "1"]);
  assert.equal(one.code, 0, one.err);
  assert.deepEqual(
    outLines(one.out).map((text) => text.slice(0, 8)),
    [short(C2)],
  );
  const zero = await cli(p.dir, ["history", "--limit", "0"]);
  assert.equal(zero.code, 2);
  assert.match(zero.err, /nexus transit history: --limit must be a positive integer, got "0"/);
});

test("show --at prints the card as each commit held it; plain show is unchanged", async () => {
  const atC1 = await cli(p.dir, ["show", "1", "--at", short(C1)]);
  assert.equal(atC1.code, 0, atC1.err);
  const lines = outLines(atC1.out);
  assert.match(lines[0], new RegExp(`^as of ${short(C1)}  \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d UTC  `));
  assert.ok(lines.includes("  read only: running, workspace and admission are not kept in history"));
  assert.ok(lines.some((text) => text.startsWith("stage    Next · idle")), atC1.out);
  const atC0 = await cli(p.dir, ["show", "1", "--at", C0]);
  assert.ok(outLines(atC0.out).some((text) => text.startsWith("stage    Inbox · idle")), atC0.out);
  const now = await cli(p.dir, ["show", "1"]);
  assert.ok(outLines(now.out).some((text) => text.startsWith("stage    Done · idle")), now.out);
  assert.doesNotMatch(now.out, /read only/);
});

test("control: a card nothing touched since it was made has only its create commit", async () => {
  const history = await cli(p.dir, ["history", "2"]);
  assert.equal(history.code, 0, history.err);
  const lines = outLines(history.out);
  assert.equal(lines.length, 1, history.out);
  assert.ok(lines[0].startsWith(short(C0)));
  assert.doesNotMatch(history.out, new RegExp(`${short(C1)}|${short(C2)}`));
});

test("uncommitted: a card no commit holds yet, and changes a tick has not committed, read without writing", async () => {
  const ticker: BoardService = await openBoard({ projectDir: p.dir, history: { mode: "deferred", action: "tick", actor: "daemon dmn_test" } });
  try {
    await ticker.write((tx) => tx.createCard({ title: "Third", stage: "Inbox" }));
    const none = await cli(p.dir, ["history", "3"]);
    assert.equal(none.code, 0, none.err);
    assert.equal(none.out, "card 3 has no commits yet: its changes are not committed (a tick in progress commits them)\n");
    const board = await cli(p.dir, ["history"]);
    assert.equal(outLines(board.out)[0], "uncommitted  changes not in any commit yet (a tick in progress commits them)");

    await ticker.write((tx) => tx.moveCard(cards[0].cardId, { stage: "Next" }));
    const logBefore = doltLog(contentFile).map((c) => c.hash);
    const statusBefore = doltStatus(contentFile);
    assert.ok(statusBefore.length > 0);

    assert.equal((await cli(p.dir, ["history"])).code, 0);
    const history1 = await cli(p.dir, ["history", "1"]);
    assert.equal(outLines(history1.out)[0], "uncommitted  changes not in any commit yet (a tick in progress commits them)");
    assert.equal(outLines(history1.out).length, 4);
      const atHead = await cli(p.dir, ["show", "1", "--at", short(logBefore[0])]);
    assert.ok(outLines(atHead.out).some((text) => text.startsWith("stage    Done · idle")), atHead.out);

    assert.deepEqual(
      doltLog(contentFile).map((c) => c.hash),
      logBefore,
    );
    assert.deepEqual(doltStatus(contentFile), statusBefore);

    assert.ok((await ticker.commitPending()) !== null);
  } finally {
    await ticker.close();
  }
  const committed = outLines((await cli(p.dir, ["history", "1"])).out);
  assert.doesNotMatch(committed[0], /^uncommitted/);
  assert.match(committed[0], /^[0-9a-f]{8}  .*  daemon dmn_test  tick \(/);
});

test("a deleted card's history and past states stay readable; plain show still refuses it", async () => {
  assert.equal((await cli(p.dir, ["delete", "2", "--yes"])).code, 0);
  const deleteCommit = doltLog(contentFile)[0];
  assert.match(deleteCommit.message, /^delete \(/);

  assert.equal((await cli(p.dir, ["show", "2"])).code, 1);
  const history = await cli(p.dir, ["history", "2"]);
  assert.equal(history.code, 0, history.err);
  assert.deepEqual(
    outLines(history.out).map((text) => text.slice(0, 8)),
    [short(deleteCommit.hash), short(C0)],
  );
  assert.match(outLines(history.out)[0], /delete \(/);
  const atC0 = await cli(p.dir, ["show", "2", "--at", short(C0)]);
  assert.equal(atC0.code, 0, atC0.err);
  assert.ok(outLines(atC0.out).some((text) => text.startsWith("stage    Inbox · idle")), atC0.out);
  const atDelete = await cli(p.dir, ["show", cards[1].cardId, "--at", short(deleteCommit.hash)]);
  assert.equal(atDelete.code, 0, atDelete.err);
  assert.match(atDelete.out, /\n  card 2 was deleted \d{4}-\d\d-\d\d \d\d:\d\d UTC\n/);
});

test("show --at a commit before the card existed names its first commit", async () => {
  const root = doltLog(contentFile).at(-1)!.hash;
  const run = await cli(p.dir, ["show", "1", "--at", short(root)]);
  assert.equal(run.code, 1);
  assert.equal(run.err, `nexus transit show: card 1 did not exist at ${short(root)}; its first commit is ${short(C0)}\n`);
});

test("refs and arity: an unknown commit is refused, a ref that is no hash and extra positionals are usage errors", async () => {
  const hashes = doltLog(contentFile).map((c) => c.hash);
  let absent = "ffffffff";
  for (let i = 0; hashes.some((h) => h.startsWith(absent)); i++) absent = i.toString(16).padStart(8, "e");
  const unknownAt = await cli(p.dir, ["show", "1", "--at", absent]);
  assert.equal(unknownAt.code, 1);
  assert.match(unknownAt.err, /^nexus transit show: no commit /);

  const xyz = await cli(p.dir, ["show", "1", "--at", "xyz"]);
  assert.equal(xyz.code, 2);
  assert.match(xyz.err, /^nexus transit show: "xyz" /);
  assert.match(xyz.err, NOT_A_COMMIT);
  const two = await cli(p.dir, ["history", "1", "2"]);
  assert.equal(two.code, 2);
  assert.match(two.err, /^nexus transit history: takes at most one card, got 2\n/);
});

test("no unresolved ref reaches doltlite: nothing under src/ names its diff binding or its hash-of function", () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (/(doltDiff|dolt_hashof)/.test(fs.readFileSync(abs, "utf8"))) hits.push(path.relative(root, abs));
    }
  };
  walk(root);
  assert.deepEqual(hits, []);
});

test("show --at prints the chosen line as the commit held it: present after the chosen move, absent before it (23ade1b4)", async () => {
  const q = makeRunProject({ stages: [{ name: "Triage", roster: null }, { name: "Build", tracks: true }, { name: "Done", roster: null }] });
  try {
    const board = await openBoard({ projectDir: q.dir });
    let file = "";
    try {
      file = board.paths.contentFile;
      await seedCards(board, [{ title: "Chooser", stage: "Triage" }]);
    } finally {
      await board.close();
    }
    const before = doltLog(file)[0].hash;
    const writer = await openBoard({ projectDir: q.dir });
    try {
      const [card] = await writer.listCards({});
      await writer.write((tx) => {
        const report = tx.recordReport({ cardId: card.cardId, stage: "Triage", sessionId: "ses_1", outcome: "success" });
        const plan = tx.addDeliverable({ cardId: card.cardId, name: "plan", kind: "plan", uri: "plan.md", producedBy: "Triage", reportId: report.reportId });
        tx.moveCard(card.cardId, { stage: "Build" });
        tx.recordTransition({ cardId: card.cardId, fromStage: "Triage", toStage: "Build", toTrack: "b", outcome: "routed", exit: "to", chosenBy: plan.deliverableId, actor: "dmn_x" });
      });
    } finally {
      await writer.close();
    }
    const chosenAt = doltLog(file)[0].hash;
    const at = await cli(q.dir, ["show", "1", "--at", short(chosenAt)]);
    assert.equal(at.code, 0, at.err);
    assert.ok(at.out.split("\n").some((l) => /^chosen {3}Build\.b by plan "plan" · from Triage · \d{4}-\d\d-\d\d \d\d:\d\d UTC$/.test(l)), at.out);
    const earlier = await cli(q.dir, ["show", "1", "--at", short(before)]);
    assert.equal(earlier.code, 0, earlier.err);
    assert.equal(earlier.out.split("\n").some((l) => l.startsWith("chosen")), false, earlier.out);
  } finally {
    fs.rmSync(q.dir, { recursive: true, force: true });
  }
});
