// S11: card files committed with the project behave as hand-written ones. A
// clone's card file imports as the same bytes written by hand do, and the
// watcher creates and archives a card as `git checkout` adds and removes its
// file, with no importer or watcher change for git.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { cardsDir, startCardWatcher, type WatchReport } from "../src/transit/cards/index.js";
import { cid, waitFor } from "./support/cardFiles.js";
import { makeRepo } from "./support/gitRepo.js";
import { cli } from "./support/intervene.js";
import { makeProject } from "./support/transitBoard.js";

const ID = cid(1);
const BODY = `id = "${ID}"\ntitle = "Committed card"\n\n[fields]\nnote = { type = "text", value = "from git" }\n`;

/** A repo whose branch `with-card` adds the card file; `main` has only a placeholder in the cards folder. */
function repoWithCardBranch() {
  const r = makeRepo("cards-git");
  const cards = cardsDir(r.dir);
  fs.mkdirSync(cards, { recursive: true });
  fs.writeFileSync(path.join(cards, "README.md"), "Card files.\n");
  r.git(["add", ".nexus/transit/cards/README.md"]);
  r.git(["commit", "-q", "-m", "cards folder"]);
  r.git(["checkout", "-q", "-b", "with-card"]);
  fs.writeFileSync(path.join(cards, `${ID}.toml`), BODY);
  r.git(["add", `.nexus/transit/cards/${ID}.toml`]);
  r.git(["commit", "-q", "-m", "a card"]);
  r.git(["checkout", "-q", "main"]);
  assert.equal(fs.existsSync(path.join(cards, `${ID}.toml`)), false);
  return { r, cards };
}

async function authored(board: BoardService) {
  const cards = await board.listCards();
  return Promise.all(
    cards.map(async (c) => ({
      cardId: c.cardId,
      number: c.number,
      title: c.title,
      stage: c.stage,
      epic: c.epic,
      dependsOn: c.dependsOn,
      archivedAt: c.archivedAt,
      fields: await board.getFields(c.cardId),
    })),
  );
}

test("S11a: a card file from a clone imports the same as the same bytes written by hand", async () => {
  const { r } = repoWithCardBranch();
  const clone = path.join(r.parent, "clone");
  r.git(["clone", "-q", "--branch", "with-card", r.dir, clone], r.parent);
  const cloned = path.join(cardsDir(clone), `${ID}.toml`);
  assert.equal(fs.readFileSync(cloned, "utf8"), BODY);

  const fromGit = makeProject("cards-git-a");
  const byHand = makeProject("cards-git-b");
  const handFile = path.join(cardsDir(byHand), `${ID}.toml`);
  fs.mkdirSync(path.dirname(handFile), { recursive: true });
  fs.writeFileSync(handFile, BODY);

  const a = await cli(fromGit, ["import", cloned]);
  const b = await cli(byHand, ["import"]);
  assert.equal(a.code, 0, a.err);
  assert.equal(b.code, 0, b.err);
  assert.match(a.out, /created/);
  assert.match(b.out, /created/);

  const boardA = await openBoard({ projectDir: fromGit, mustExist: true });
  const boardB = await openBoard({ projectDir: byHand, mustExist: true });
  try {
    const stateA = await authored(boardA);
    assert.equal(stateA.length, 1);
    assert.deepEqual(stateA, await authored(boardB));
  } finally {
    await boardA.close();
    await boardB.close();
  }
});

test("S11b: git checkout adds the card file and the watcher creates the card; checking out main archives it", async () => {
  const { r, cards } = repoWithCardBranch();
  const file = path.join(cards, `${ID}.toml`);
  let board: BoardService | null = null;
  let watcher: Awaited<ReturnType<typeof startCardWatcher>> | null = null;
  const reports: WatchReport[] = [];
  const errors: unknown[] = [];
  try {
    board = await openBoard({ projectDir: r.dir });
    watcher = await startCardWatcher({
      board,
      dir: cards,
      settleMs: 200,
      debounceMs: 20,
      rescanMs: 100,
      onReport: (rep) => reports.push(rep),
      onError: (e) => errors.push(e),
    });
    const created = () => reports.flatMap((rep) => rep.outcomes).filter((o) => o.kind === "created");

    r.git(["checkout", "-q", "with-card"]);
    await waitFor(() => created().length === 1, 5000, "the card");
    const card = await board.getCard(ID);
    assert.equal(card.title, "Committed card");
    assert.equal(card.archivedAt, null);

    r.git(["checkout", "-q", "main"]);
    await waitFor(() => reports.some((rep) => rep.archived.length > 0), 5000, "the archive");
    assert.deepEqual(
      reports.flatMap((rep) => rep.archived),
      [{ path: file, cardId: ID, number: card.number }],
    );
    assert.notEqual((await board.getCard(ID)).archivedAt, null);
    const events = (await board.listEvents()).filter((e) => e.kind === "card-archived");
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].payload, { source: "card-file", path: file, reason: "file-removed" });
    assert.equal(created().length, 1);
    assert.deepEqual(errors, []);
  } finally {
    await watcher?.close();
    await board?.close();
  }
});
