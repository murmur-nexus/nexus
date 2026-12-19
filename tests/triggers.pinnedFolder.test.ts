// The pinned folder (acff45f7 S7): every operation lands in the folder that was opened,
// whatever is swapped in at its path after; and what readSmall refuses.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { PinnedFolder, TriggerFolderRefused, procFdUsable } from "../src/triggers/pinnedFolder.js";
import { TriggerFolderRefused as FromStore } from "../src/triggers/store.js";
import { tempFolder } from "./support/triggers.js";

function pin(root: string, parts: string[], options: Parameters<typeof PinnedFolder.open>[2] = { create: false }): PinnedFolder {
  const opened = PinnedFolder.open(root, parts, options);
  if (!(opened instanceof PinnedFolder)) throw new Error(JSON.stringify(opened));
  return opened;
}

const fdHalf = process.platform === "linux" ? {} : { skip: "/proc/self/fd is Linux only" };

describe("S7: the mode", () => {
  test("procFdUsable() is true on Linux, and a pin there is in fd mode; procFd false is checked mode", { ...fdHalf }, () => {
    assert.equal(procFdUsable(), true);
    const root = tempFolder();
    fs.mkdirSync(path.join(root, "a"));
    const p = pin(root, ["a"]);
    assert.equal(p.mode, "fd");
    assert.equal(p.path, path.join(root, "a"));
    p.close();
    const c = pin(root, ["a"], { create: false, internals: { procFd: false } });
    assert.equal(c.mode, "checked");
    c.close();
  });

  test("TriggerFolderRefused is the store's, re-exported under the same name", () => {
    assert.equal(FromStore, TriggerFolderRefused);
  });
});

describe("S7: opening", () => {
  test("missing parts: { missing } without create; made as real folders with it", () => {
    for (const procFd of [true, false]) {
      const root = tempFolder();
      assert.deepEqual(PinnedFolder.open(root, ["x", "y"], { create: false, internals: { procFd } }), { missing: path.join(root, "x") });
      assert.equal(fs.existsSync(path.join(root, "x")), false);
      const p = pin(root, ["x", "y"], { create: true, internals: { procFd } });
      assert.ok(fs.lstatSync(path.join(root, "x", "y")).isDirectory());
      p.createExclusive("f", "hi", 0o644);
      assert.equal(fs.readFileSync(path.join(root, "x", "y", "f"), "utf8"), "hi");
      p.close();
    }
  });

  test("a part that is a link, or a file, is refused at open; the root may be a link", () => {
    for (const procFd of [true, false]) {
      const root = tempFolder();
      const elsewhere = tempFolder();
      fs.symlinkSync(elsewhere, path.join(root, "a"));
      assert.deepEqual(PinnedFolder.open(root, ["a"], { create: true, internals: { procFd } }), { refused: `${path.join(root, "a")} is a link or not a folder` });
      fs.writeFileSync(path.join(root, "b"), "");
      assert.deepEqual(PinnedFolder.open(root, ["b", "c"], { create: true, internals: { procFd } }), { refused: `${path.join(root, "b")} is a link or not a folder` });
      assert.deepEqual(fs.readdirSync(elsewhere), []);

      const linkedRoot = path.join(tempFolder(), "root-link");
      fs.symlinkSync(root, linkedRoot);
      const p = pin(linkedRoot, ["c"], { create: true, internals: { procFd } });
      assert.ok(fs.lstatSync(path.join(root, "c")).isDirectory());
      p.close();
    }
  });

  test("a name that is not one path part throws TypeError", () => {
    const root = tempFolder();
    const p = pin(root, [], { create: false });
    for (const bad of ["", ".", "..", "a/b", "a\0b", "/etc"]) {
      assert.throws(() => p.lstat(bad), TypeError, JSON.stringify(bad));
      assert.throws(() => p.createExclusive(bad, "x", 0o644), TypeError);
      assert.throws(() => p.rename("ok", bad), TypeError);
    }
    p.close();
    assert.throws(() => PinnedFolder.open(root, ["../x"], { create: true }), TypeError);
  });
});

describe("S7: readSmall refuses what is not one small regular file", () => {
  for (const procFd of [true, false]) {
    test(`${procFd ? "fd" : "checked"} mode: link, FIFO, directory, nlink 2, too big; null when missing`, () => {
      const root = tempFolder();
      const outside = path.join(tempFolder(), "victim.json");
      fs.writeFileSync(outside, "secret");
      fs.symlinkSync(outside, path.join(root, "link"));
      assert.equal(spawnSync("mkfifo", [path.join(root, "fifo")]).status, 0);
      fs.mkdirSync(path.join(root, "dir"));
      fs.linkSync(outside, path.join(root, "hard"));
      fs.writeFileSync(path.join(root, "big"), Buffer.alloc(2049, 0x61));
      fs.writeFileSync(path.join(root, "ok"), "hello");
      const p = pin(root, [], { create: false, internals: { procFd } });
      assert.deepEqual(p.readSmall("link", 2048), { unreadable: "a link, not a file" });
      assert.deepEqual(p.readSmall("fifo", 2048), { unreadable: "not a regular file" });
      assert.deepEqual(p.readSmall("dir", 2048), { unreadable: "not a regular file" });
      assert.deepEqual(p.readSmall("hard", 2048, { singleLink: true }), { unreadable: "more than one name" });
      assert.equal(String(p.readSmall("hard", 2048)), "secret", "without singleLink a second name is read");
      assert.deepEqual(p.readSmall("big", 2048), { unreadable: "larger than 2 KiB" });
      assert.equal(p.readSmall("missing", 2048), null);
      assert.equal(String(p.readSmall("ok", 2048)), "hello");
      p.close();
      assert.equal(fs.readFileSync(outside, "utf8"), "secret");
    });
  }

  test("createExclusive never follows a link; rename replaces a link at its target", () => {
    for (const procFd of [true, false]) {
      const root = tempFolder();
      const outside = path.join(tempFolder(), "victim");
      fs.writeFileSync(outside, "keep");
      fs.symlinkSync(outside, path.join(root, "planted"));
      const p = pin(root, [], { create: false, internals: { procFd } });
      assert.throws(() => p.createExclusive("planted", "x", 0o644), /EEXIST/);
      p.createExclusive("new", "fresh", 0o644);
      p.rename("new", "planted");
      assert.ok(fs.lstatSync(path.join(root, "planted")).isFile());
      assert.equal(fs.readFileSync(path.join(root, "planted"), "utf8"), "fresh");
      assert.equal(fs.readFileSync(outside, "utf8"), "keep");
      assert.equal(p.rmdirEmpty("planted"), false);
      p.mkdir("sub");
      assert.equal(p.rmdirEmpty("sub"), true);
      p.close();
    }
  });
});

describe("S7: a folder swapped for a link after the pin", () => {
  /** Pins root/a, then renames `a` to `a.old` and links `a` to `elsewhere`. */
  function swapped(procFd: boolean) {
    const root = tempFolder();
    const elsewhere = tempFolder();
    fs.mkdirSync(path.join(root, "a"));
    fs.writeFileSync(path.join(root, "a", "mine"), "pinned");
    fs.writeFileSync(path.join(elsewhere, "theirs"), "outside");
    const p = pin(root, ["a"], {
      create: false,
      internals: {
        procFd,
        afterPin: () => {
          fs.renameSync(path.join(root, "a"), path.join(root, "a.old"));
          fs.symlinkSync(elsewhere, path.join(root, "a"));
        },
      },
    });
    return { root, elsewhere, p };
  }

  test("fd mode: readdir, read, create, rename, unlink and mkdir land in the pinned folder", { ...fdHalf }, () => {
    const { root, elsewhere, p } = swapped(true);
    assert.deepEqual(p.readdir(), ["mine"]);
    assert.equal(String(p.readSmall("mine", 100)), "pinned");
    assert.equal(p.readSmall("theirs", 100), null);
    p.createExclusive("new", "x", 0o644);
    p.rename("new", "renamed");
    p.mkdir("d");
    p.unlink("mine");
    assert.equal(p.lstat("theirs"), null);
    p.close();
    assert.deepEqual(fs.readdirSync(path.join(root, "a.old")).sort(), ["d", "renamed"]);
    assert.deepEqual(fs.readdirSync(elsewhere), ["theirs"]);
    assert.equal(fs.readFileSync(path.join(elsewhere, "theirs"), "utf8"), "outside");
  });

  test("checked mode: every operation throws TriggerFolderRefused, and nothing lands in the target", () => {
    const { root, elsewhere, p } = swapped(false);
    const refused = `${path.join(root, "a")} is a link or not a folder`;
    assert.throws(() => p.readdir(), (err: unknown) => err instanceof TriggerFolderRefused && err.message === refused);
    assert.throws(() => p.readSmall("theirs", 100), TriggerFolderRefused);
    assert.throws(() => p.createExclusive("new", "x", 0o644), TriggerFolderRefused);
    assert.throws(() => p.unlink("theirs"), TriggerFolderRefused);
    assert.throws(() => p.mkdir("d"), TriggerFolderRefused);
    assert.throws(() => p.rename("theirs", "x"), TriggerFolderRefused);
    p.close();
    assert.deepEqual(fs.readdirSync(elsewhere), ["theirs"]);
    assert.deepEqual(fs.readdirSync(path.join(root, "a.old")), ["mine"]);
  });
});
