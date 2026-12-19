import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { BOARD_APPLICATION_IDS, BoardFileError, openBoard, type BoardFileReason } from "../src/transit/board/index.js";
import { CONTENT_MIGRATIONS } from "../src/transit/board/migrations.js";
import { doltliteLockFile } from "../src/transit/board/doltliteFile.js";
import { fileFingerprint, makeProject, rawExec } from "./support/transitBoard.js";

async function freshBoard(): Promise<{ project: string; contentFile: string; leaseFile: string }> {
  const project = makeProject("board-files");
  const board = await openBoard({ projectDir: project });
  await board.write((tx) => tx.createCard({ title: "c", stage: "design" }));
  await board.close();
  return { project, contentFile: board.paths.contentFile, leaseFile: board.paths.leaseFile };
}

async function assertRefused(project: string, file: string, reason: BoardFileReason, includes?: string): Promise<void> {
  const before = fileFingerprint(file);
  // doltlite makes its sidecar lock file when it writes; none may appear for a refused file.
  fs.rmSync(doltliteLockFile(file), { force: true });
  await assert.rejects(openBoard({ projectDir: project }), (err: unknown) => {
    assert.ok(err instanceof BoardFileError, `expected BoardFileError, got ${String(err)}`);
    assert.equal(err.reason, reason);
    assert.equal(err.path, file);
    assert.ok(err.message.includes(file), err.message);
    assert.ok(err.message.includes("refusing to open it"), err.message);
    if (includes !== undefined) assert.ok(err.message.includes(includes), err.message);
    return true;
  });
  assert.deepEqual(fileFingerprint(file), before, `${file} changed`);
  assert.ok(!fs.existsSync(`${file}-wal`), `${file}-wal was created`);
  assert.ok(!fs.existsSync(`${file}-shm`), `${file}-shm was created`);
  assert.ok(!fs.existsSync(doltliteLockFile(file)), `${doltliteLockFile(file)} was created`);
}

test("positive control: a board this service created reopens", async () => {
  const { project } = await freshBoard();
  const board = await openBoard({ projectDir: project });
  assert.equal((await board.listCards()).length, 1);
  await board.close();
});

test("a lease file replaced by text is refused as not-sqlite and left unchanged", async () => {
  const { project, leaseFile } = await freshBoard();
  fs.writeFileSync(leaseFile, "not a database, just text....");
  await assertRefused(project, leaseFile, "not-sqlite");
});

test("a text file longer than the header is refused as not-sqlite too", async () => {
  const { project, leaseFile } = await freshBoard();
  fs.writeFileSync(leaseFile, "x".repeat(4096));
  await assertRefused(project, leaseFile, "not-sqlite");
});

test("a lease file replaced by an empty file is refused as empty and left unchanged", async () => {
  const { project, leaseFile } = await freshBoard();
  fs.writeFileSync(leaseFile, "");
  await assertRefused(project, leaseFile, "empty");
});

test("a content file with byte 0 corrupted is refused as not-doltlite and left unchanged", async () => {
  const { project, contentFile } = await freshBoard();
  const bytes = fs.readFileSync(contentFile);
  bytes[0] = bytes[0] ^ 0xff;
  fs.writeFileSync(contentFile, bytes);
  await assertRefused(project, contentFile, "not-doltlite", 'its first 4 bytes are not "CTLD"');
});

test("a content file replaced by text is refused as not-doltlite and left unchanged", async () => {
  const { project, contentFile } = await freshBoard();
  fs.writeFileSync(contentFile, "not a database, just text....");
  await assertRefused(project, contentFile, "not-doltlite");
});

test("a content file replaced by a copy of the lease file is refused as not-doltlite, saying it is stock SQLite", async () => {
  const { project, contentFile, leaseFile } = await freshBoard();
  fs.copyFileSync(leaseFile, contentFile);
  await assertRefused(project, contentFile, "not-doltlite", "it is a stock SQLite file");
});

test("swapped content and lease files are refused and left unchanged", async () => {
  const { project, contentFile, leaseFile } = await freshBoard();
  const tmp = `${contentFile}.swap`;
  fs.renameSync(contentFile, tmp);
  fs.renameSync(leaseFile, contentFile);
  fs.renameSync(tmp, leaseFile);
  const contentBefore = fileFingerprint(contentFile);
  // The lease file opens first, so it is the one refused: a doltlite file is not SQLite.
  await assertRefused(project, leaseFile, "not-sqlite");
  assert.deepEqual(fileFingerprint(contentFile), contentBefore);
});

test("a doltlite content file stamped with the lease file's application_id is refused as wrong-application", async () => {
  const { project, contentFile } = await freshBoard();
  rawExec(contentFile, `PRAGMA application_id = ${BOARD_APPLICATION_IDS.leases}`);
  await assertRefused(project, contentFile, "wrong-application", "it is a board leases file, not the content file");
});

test("a doltlite content file stamped with another application_id is refused as wrong-application", async () => {
  const { project, contentFile } = await freshBoard();
  rawExec(contentFile, "PRAGMA application_id = 1234");
  await assertRefused(project, contentFile, "wrong-application", "application_id 0x000004d2");
});

test("a file whose user_version is above the migration count is refused as newer-schema and left unchanged", async () => {
  const { project, contentFile } = await freshBoard();
  rawExec(contentFile, "PRAGMA user_version = 99");
  await assertRefused(project, contentFile, "newer-schema", `schema version 99, this code knows up to ${CONTENT_MIGRATIONS.length}`);
});

test("a missing projectDir is refused as missing, and nothing is created", async () => {
  const parent = makeProject("board-files");
  const missing = path.join(parent, "nope");
  await assert.rejects(openBoard({ projectDir: missing }), (err: unknown) => {
    assert.ok(err instanceof BoardFileError);
    assert.equal(err.reason, "missing");
    assert.equal(err.path, missing);
    return true;
  });
  assert.ok(!fs.existsSync(missing));

  const file = path.join(parent, "a-file");
  fs.writeFileSync(file, "");
  await assert.rejects(openBoard({ projectDir: file }), (err: unknown) => err instanceof BoardFileError && err.reason === "missing");
});

test("when the content file is refused after the lease file opened, the lease file is closed again", async () => {
  const { project, contentFile, leaseFile } = await freshBoard();
  fs.writeFileSync(contentFile, "");
  await assertRefused(project, contentFile, "empty");
  // A closed last connection removes its WAL and shared-memory files; an open
  // one keeps them, and its handle would keep this test process alive.
  assert.ok(!fs.existsSync(`${leaseFile}-wal`), "lease connection left open");
  assert.ok(!fs.existsSync(`${leaseFile}-shm`), "lease connection left open");
});

test("a crash during creation leaves only a .creating-* file, which the next open ignores", async () => {
  const project = makeProject("board-files");
  const dir = path.join(project, ".nexus", "transit", "board");
  fs.mkdirSync(dir, { recursive: true });
  const leftovers = ["leases.sqlite.creating-1-abc", "content.doltlite.creating-1-abc", ".content.doltlite.creating-1-abc-lock"];
  for (const name of leftovers) fs.writeFileSync(path.join(dir, name), "half made");
  const board = await openBoard({ projectDir: project });
  await board.write((tx) => tx.createCard({ title: "c", stage: "design" }));
  await board.close();
  assert.deepEqual(
    fs.readdirSync(dir).filter((e) => e !== ".content.doltlite-lock").sort(),
    [...leftovers, "content.doltlite", "leases.sqlite"].sort(),
  );
  for (const name of leftovers) assert.equal(fs.readFileSync(path.join(dir, name), "utf8"), "half made");
});
