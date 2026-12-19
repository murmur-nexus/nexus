// ddeef8b7: the moved-out marker, `board/moved-out.json`. Its text names the backup and
// the restore command; one that cannot be read keeps the copy read only too. A copy with
// the marker refuses every write, including a writer that opened the board before the
// marker was written, while reads still work and print a note; deleting the file by hand
// makes the copy writable again.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  BoardMovedOutError,
  boardPaths,
  movedOutMessage,
  movedOutNote,
  openBoard,
  parseMovedOut,
  readMovedOut,
  removeMovedOut,
  writeMovedOut,
  type MovedMarker,
} from "../src/transit/board/index.js";
import { makeWorld, useHome, type BackupWorld } from "./support/boardBackup.js";
import { cli } from "./support/intervene.js";

const AT = Date.UTC(2026, 11, 14, 9, 5, 30);
const MARKER: MovedMarker = {
  kind: "moved",
  boardId: "brd_test",
  at: AT,
  actor: "ops",
  head: "0123456789abcdef",
  commits: 42,
  to: { host: "host-a", user: "ops", dir: "/srv/bk" },
  backup: "/srv/bk",
};
const MESSAGE =
  "this board was moved out to the backup host-a:/srv/bk on 2026-12-14 09:05 UTC, by ops; this copy is read only. " +
  "Restore that backup where the board should run: nexus transit board restore /srv/bk";

let world: BackupWorld | null = null;
let restoreEnv: (() => void) | null = null;
after(() => {
  restoreEnv?.();
  if (world !== null) fs.rmSync(world.root, { recursive: true, force: true });
});

test("the marker's message names the backup and the restore command; the note stops at read only", () => {
  assert.equal(movedOutMessage(MARKER), MESSAGE);
  assert.equal(movedOutNote(MARKER), "this board was moved out to the backup host-a:/srv/bk on 2026-12-14 09:05 UTC, by ops; this copy is read only");
  assert.deepEqual(parseMovedOut(JSON.stringify(MARKER)), MARKER);
  assert.deepEqual(parseMovedOut(JSON.stringify({ ...MARKER, to: { host: "h", dir: "/d" } })), { ...MARKER, to: { host: "h", user: null, dir: "/d" } });
});

test("a marker that cannot be read keeps the copy read only", () => {
  const notJson = parseMovedOut("{");
  assert.equal(notJson.kind, "unreadable");
  assert.match(movedOutMessage(notJson), /^this board's moved-out marker cannot be read \(it is not JSON: .+\); this copy is read only until it is fixed or removed$/);
  assert.deepEqual(parseMovedOut("[]"), { kind: "unreadable", problem: "it is not a JSON object" });
  assert.deepEqual(parseMovedOut('{"kind":"away"}'), { kind: "unreadable", problem: 'it is not a moved-out marker (kind "away")' });
  assert.equal(movedOutNote(parseMovedOut("[]")), "this board's moved-out marker cannot be read (it is not a JSON object); this copy is read only");
});

test("a copy with the marker refuses writes, even from a board opened before it, and reads still work", async () => {
  const w = makeWorld("board-moved-out");
  world = w;
  restoreEnv = useHome(w.homeA);
  const A = w.projA;
  assert.equal((await cli(A, ["add", "one"])).code, 0);
  const paths = boardPaths(A);
  assert.equal(readMovedOut(paths), null);

  const board = await openBoard({ projectDir: A, mustExist: true });
  try {
    writeMovedOut(paths, MARKER);
    assert.deepEqual(readMovedOut(paths), MARKER);
    assert.deepEqual(board.movedOut(), MARKER);
    const cardId = (await board.listCards())[0]!.cardId;
    await assert.rejects(
      board.write((tx) => tx.appendEvent({ cardId, kind: "log-entry", payload: { text: "x" }, needsHuman: false })),
      (err: unknown) => err instanceof BoardMovedOutError && err.kind === "moved-out" && err.message === MESSAGE,
    );
    await assert.rejects(board.claim({ cardId, track: "main", daemonId: "dmn_test", ttlMs: 60_000, capsules: 0 }), BoardMovedOutError);
    assert.equal((await board.getCard(cardId))?.title, "one", "reads still work");
  } finally {
    await board.close();
  }

  const ls = await cli(A, ["ls"]);
  assert.equal(ls.code, 0, ls.err);
  assert.match(ls.out, /one/);
  assert.equal(ls.err, `note: ${movedOutNote(MARKER)}\n`);
  const lsJson = await cli(A, ["ls", "--json"]);
  assert.equal(lsJson.err, "", "a --json read prints no note");

  const add = await cli(A, ["add", "two"]);
  assert.equal(add.code, 1);
  assert.equal(add.err, `nexus transit add: ${MESSAGE}\n`);
  const addJson = await cli(A, ["add", "two", "--json"]);
  assert.equal(addJson.code, 1);
  assert.equal((JSON.parse(addJson.out) as { error: { code: string } }).error.code, "moved-out");
  const tick = await cli(A, ["tick"]);
  assert.equal(tick.code, 1);
  assert.equal(tick.err, `nexus transit tick: ${MESSAGE}\n`);

  // Undoing a move is deleting the marker by hand.
  removeMovedOut(paths);
  assert.equal(fs.existsSync(path.join(A, ".nexus", "transit", "board", "moved-out.json")), false);
  assert.equal((await cli(A, ["add", "two"])).code, 0);
});
