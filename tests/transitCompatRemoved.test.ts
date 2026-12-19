// 70fdc6e9: the compatibility code that let old boards load is gone. A board folder
// that holds an away marker or a pre-history content file opens like any other,
// and none of the removed names is left in src/.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import { boardPaths, openBoard } from "../src/transit/board/index.js";
import { cardsDir } from "../src/transit/cards/index.js";
import { writeCardFile } from "./support/cardFiles.js";
import { cli } from "./support/intervene.js";
import { fileFingerprint, isDoltliteFile } from "./support/transitBoard.js";
import { makeRunProject } from "./support/transitRun.js";

const SRC = path.resolve(import.meta.dirname, "..", "src");

/** Names of removed code and of event kinds the board no longer writes. */
const REMOVED_NAMES = [
  "card-cleared",
  "card-skipped",
  "escalation-offered",
  "escalation-claimed",
  "escalation-handed-over",
  "escalation-fell-back",
  "escalation-resolved",
  "execution_abandoned",
  "board-move-started",
  "board-moved-in",
  "board-move-abandoned",
  "LEGACY_EVENT_KINDS",
  "readAway",
  "BoardMovedError",
  "legacyContentError",
  "readLegacyContent",
  "lockContentForCopy",
  "operatorEventId",
  "CONTENT_SCHEMA_VERSION",
];

function project() {
  return makeRunProject({ stages: [{ name: "Backlog", roster: null }, { name: "Done", roster: null }], workspace: "none" });
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.isFile() && entry.name.endsWith(".ts") ? [full] : [];
  });
}

test("S10: no file under src/ names a removed kind or a removed symbol", () => {
  const files = sourceFiles(SRC);
  assert.ok(files.length > 100, `only ${files.length} files under ${SRC}`);
  const found: string[] = [];
  for (const file of files) {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.forEach((text, i) => {
      for (const name of REMOVED_NAMES) if (text.includes(name)) found.push(`${path.relative(SRC, file)}:${i + 1}: ${name}`);
    });
  }
  assert.deepEqual(found, []);
  for (const gone of ["transit/board/away.ts", "transit/board/contentCopy.ts"]) assert.equal(fs.existsSync(path.join(SRC, gone)), false, gone);
});

test("S8a: a board folder holding an away.json opens and writes like any other; add and import exit 0", async () => {
  const p = project();
  const paths = boardPaths(p.dir);
  fs.mkdirSync(paths.dir, { recursive: true });
  const away = path.join(paths.dir, "away.json");
  fs.writeFileSync(away, JSON.stringify({ kind: "moved", boardId: "brd_x", to: { host: "vm", dir: "/elsewhere" } }));

  const board = await openBoard({ projectDir: p.dir });
  try {
    const card = await board.write((tx) => tx.createCard({ title: "written beside a marker", stage: "Backlog" }));
    assert.equal(card.number, 1);
  } finally {
    await board.close();
  }

  const add = await cli(p.dir, ["add", "added beside a marker"]);
  assert.equal(add.code, 0, add.err);
  assert.match(add.out, /^created {3}card 2 {2}crd_/m);

  // A lease-file write too.
  const sub = await cli(p.dir, ["subscribe", "127.0.0.1:47123", "--name", "ops", "--events", "stalled"]);
  assert.equal(sub.code, 0, sub.err);

  const id = "crd_019a0000010170008000000000000777";
  writeCardFile(cardsDir(p.dir), id, `id = "${id}"\ntitle = "imported beside a marker"\nstage = "Backlog"\n`);
  const imported = await cli(p.dir, ["import"]);
  assert.equal(imported.code, 0, imported.err);

  const reader = await openBoard({ projectDir: p.dir, mustExist: true });
  try {
    assert.deepEqual((await reader.listCards()).map((c) => c.title).sort(), ["added beside a marker", "imported beside a marker", "written beside a marker"]);
  } finally {
    await reader.close();
  }
  assert.ok(fs.existsSync(away), "the marker is left where it was");
});

test("S8b: a board folder holding only a content.sqlite opens: content.doltlite is made beside it, and the old file is untouched", async () => {
  const p = project();
  const paths = boardPaths(p.dir);
  fs.mkdirSync(paths.dir, { recursive: true });
  const legacy = path.join(paths.dir, "content.sqlite");
  const db = new Database(legacy);
  db.exec("CREATE TABLE cards (card_id TEXT PRIMARY KEY, title TEXT); INSERT INTO cards VALUES ('crd_old', 'old');");
  db.close();
  const before = fileFingerprint(legacy);
  assert.equal(fs.existsSync(paths.contentFile), false);

  const board = await openBoard({ projectDir: p.dir });
  try {
    const card = await board.write((tx) => tx.createCard({ title: "new", stage: "Backlog" }));
    assert.equal(card.number, 1);
  } finally {
    await board.close();
  }
  assert.ok(isDoltliteFile(paths.contentFile), paths.contentFile);
  assert.deepEqual(fileFingerprint(legacy), before, "content.sqlite is never opened or changed");
});
