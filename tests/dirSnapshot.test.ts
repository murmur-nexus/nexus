import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { removeAddedSince, snapshotPaths } from "../src/dirSnapshot.js";

function makeTmpDir(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-dirsnapshot-test-")));
}

test("a root that did not exist is removed whole, deepest first, with nothing reported", () => {
  const dir = makeTmpDir();
  const before = snapshotPaths(dir, ["a.txt", "store"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "x");
  fs.mkdirSync(path.join(dir, "store", "x", "y"), { recursive: true });
  fs.writeFileSync(path.join(dir, "store", "x", "y", "f"), "payload");

  assert.deepEqual(removeAddedSince(before), { notRemoved: [], changed: [] });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("paths outside the roots are neither walked nor removed", () => {
  const dir = makeTmpDir();
  const before = snapshotPaths(dir, ["store"]);
  fs.mkdirSync(path.join(dir, "store"));
  fs.writeFileSync(path.join(dir, "other.txt"), "kept");

  removeAddedSince(before);

  assert.deepEqual(fs.readdirSync(dir), ["other.txt"]);
});

test("a symlink below a root is not descended through, and what it points at is left alone", () => {
  const dir = makeTmpDir();
  const outside = makeTmpDir();
  fs.writeFileSync(path.join(outside, "keep"), "outside");
  fs.mkdirSync(path.join(dir, "store"));
  fs.symlinkSync(outside, path.join(dir, "store", "link"));
  const before = snapshotPaths(dir, ["store"]);
  // Added behind the link: not under the root as walked, so never seen as added.
  fs.writeFileSync(path.join(outside, "new"), "outside too");

  assert.deepEqual(removeAddedSince(before), { notRemoved: [], changed: [] });
  assert.deepEqual(fs.readdirSync(outside).sort(), ["keep", "new"]);
  assert.ok(fs.lstatSync(path.join(dir, "store", "link")).isSymbolicLink());
});

test("a symlink at a followed path is walked through, so what the run added behind it is removed", () => {
  const dir = makeTmpDir();
  const shared = makeTmpDir();
  fs.writeFileSync(path.join(shared, "keep"), "shared");
  fs.mkdirSync(path.join(dir, "store"));
  fs.symlinkSync(shared, path.join(dir, "store", "artifacts"));
  const before = snapshotPaths(dir, ["store"], { followLinks: [path.join("store", "artifacts")] });
  fs.mkdirSync(path.join(dir, "store", "artifacts", "s", "n"), { recursive: true });
  fs.writeFileSync(path.join(dir, "store", "artifacts", "s", "n", "p"), "payload");

  assert.deepEqual(removeAddedSince(before), { notRemoved: [], changed: [] });
  assert.deepEqual(fs.readdirSync(shared), ["keep"]);
});

test("an earlier file that was rewritten or deleted is reported and left as it is", () => {
  const dir = makeTmpDir();
  fs.mkdirSync(path.join(dir, "store", "sub"), { recursive: true });
  fs.writeFileSync(path.join(dir, "store", "rewritten"), "old");
  fs.writeFileSync(path.join(dir, "store", "deleted"), "old");
  const before = snapshotPaths(dir, ["store"]);
  fs.writeFileSync(path.join(dir, "store", "rewritten"), "much newer");
  fs.rmSync(path.join(dir, "store", "deleted"));
  fs.rmdirSync(path.join(dir, "store", "sub"));

  assert.deepEqual(removeAddedSince(before), {
    notRemoved: [],
    changed: [path.join(dir, "store", "deleted"), path.join(dir, "store", "rewritten"), path.join(dir, "store", "sub")],
  });
  assert.equal(fs.readFileSync(path.join(dir, "store", "rewritten"), "utf8"), "much newer");
});
