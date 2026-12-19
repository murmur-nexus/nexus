// S1, S14, S15, S16 (folders): a trigger is one TOML file in the work folder, kept out of
// git; ids rise per folder and are never reused; an unreadable file is left alone; a
// link where the folder should be refuses it.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { decodeTriggerFile } from "../src/triggers/file.js";
import { FILE_COMMENT, TRIGGER_DIR } from "../src/triggers/words.js";
import { FakeClock, folderSet, folderWindow, readTrigger, tempFolder, triggerFile } from "./support/triggers.js";

const ADD = "add --every 5s --label two -- false";

describe("S1: add writes one file per trigger, kept out of git", () => {
  test("two adds give t1.toml, t2.toml, the lease file and a .gitignore; git sees none of them", async () => {
    const dir = tempFolder();
    execFileSync("git", ["init", "-q", dir]);
    const w = folderWindow(dir);
    try {
      assert.equal((await w.console.run({ text: "add --every 5s -- false" }, "person")).exit, 0);
      assert.equal((await w.console.run({ text: ADD }, "person")).exit, 0);
      const folder = path.join(dir, TRIGGER_DIR);
      assert.deepEqual(fs.readdirSync(folder).filter((n) => !n.startsWith("leases.sqlite-")).sort(), [".gitignore", "leases.sqlite", "t1.toml", "t2.toml"]);
      assert.equal(fs.readFileSync(path.join(folder, ".gitignore"), "utf8"), "*\n");
      for (const id of ["t1", "t2"]) {
        const text = fs.readFileSync(triggerFile(dir, id), "utf8");
        assert.equal(text.split("\n")[0], FILE_COMMENT);
        const decoded = decodeTriggerFile(text, `${id}.toml`);
        assert.ok(!("unreadable" in decoded), JSON.stringify(decoded));
        assert.deepEqual(decoded.record, w.set.get(id));
        assert.ok(decoded.approval, "a person's add is sealed");
      }
      const status = execFileSync("git", ["-C", dir, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" });
      assert.ok(!status.includes(".nexus/triggers"), status);
    } finally {
      w.stop();
    }
  });

  test("control: a window on a fresh folder that adds nothing writes nothing there", async () => {
    const dir = tempFolder();
    const w = folderWindow(dir);
    w.console.run({ text: "list" }, "person");
    await w.clock.advance(35_000);
    w.stop();
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

describe("S14: ids are per folder", () => {
  test("two handles adding ten each, interleaved, give t1…t20; after a sweep the next is t21", async () => {
    const dir = tempFolder();
    const clock = new FakeClock();
    const a = folderSet(dir, { clock });
    const b = folderSet(dir, { clock });
    const ids: string[] = [];
    // Ten live each would pass the folder's live limit: each add is cancelled at once.
    for (let i = 0; i < 10; i++) {
      for (const s of [a.set, b.set]) {
        const r = s.add({ label: `n${i}`, command: "false", cwd: dir, everyMs: 5_000, forMs: 60_000 }, "person");
        assert.ok(!("refused" in r), JSON.stringify(r));
        ids.push(r.id);
        s.cancel(r.id);
      }
    }
    assert.deepEqual(ids, Array.from({ length: 20 }, (_, i) => `t${i + 1}`));
    assert.equal(new Set(ids).size, 20);

    // Every file is ended; past endedKeepMs a scan sweeps them.
    clock.sleep(7 * 24 * 3_600_000 + 1);
    a.set.scan();
    assert.deepEqual(fs.readdirSync(path.join(dir, TRIGGER_DIR)).filter((n) => n.endsWith(".toml")), []);
    const next = a.set.add({ label: "after", command: "false", cwd: dir, everyMs: 5_000, forMs: 60_000 }, "person");
    assert.ok(!("refused" in next));
    assert.equal(next.id, "t21");
    a.set.stop();
    b.set.stop();
  });

  test("the live limit counts the whole folder", () => {
    const dir = tempFolder();
    const clock = new FakeClock();
    const a = folderSet(dir, { clock });
    const b = folderSet(dir, { clock });
    for (let i = 0; i < 16; i++) {
      const r = (i % 2 ? a : b).set.add({ label: `n${i}`, command: "false", cwd: dir, everyMs: 5_000, forMs: 60_000 }, "person");
      assert.ok(!("refused" in r));
    }
    const over = a.set.add({ label: "17", command: "false", cwd: dir, everyMs: 5_000, forMs: 60_000 }, "person");
    assert.ok("refused" in over && over.refused.includes("16 live triggers"), JSON.stringify(over));
    a.set.stop();
    b.set.stop();
  });
});

describe("S15: an unreadable file is left alone", () => {
  test("bad TOML and a mismatched id are listed with their reasons, never rewritten, never leased; a good t1 still runs", async () => {
    const dir = tempFolder();
    const w = folderWindow(dir, { script: () => ({ exit: 1 }) });
    try {
      w.console.run({ text: "add --every 5s -- false" }, "person");
      const t1 = fs.readFileSync(triggerFile(dir, "t1"), "utf8");
      fs.writeFileSync(triggerFile(dir, "t5"), "not = [toml");
      fs.writeFileSync(triggerFile(dir, "t6"), t1);
      fs.writeFileSync(path.join(dir, TRIGGER_DIR, "notes.txt"), "mine");
      const before = { t5: fs.readFileSync(triggerFile(dir, "t5")), t6: fs.readFileSync(triggerFile(dir, "t6")) };
      for (let i = 0; i < 6; i++) await w.clock.advance(1_000);
      const lines = (await w.console.run({ text: "list" }, "person")).out;
      const t5 = lines.find((l) => l.startsWith("t5 · unreadable: "));
      const t6 = lines.find((l) => l.startsWith("t6 · unreadable: "));
      assert.ok(t5?.endsWith("· not run"), lines.join("\n"));
      assert.equal(t6, "t6 · unreadable: id t1 does not match the file t6.toml · not run");
      assert.ok(fs.readFileSync(triggerFile(dir, "t5")).equals(before.t5));
      assert.ok(fs.readFileSync(triggerFile(dir, "t6")).equals(before.t6));
      assert.equal(fs.readFileSync(path.join(dir, TRIGGER_DIR, "notes.txt"), "utf8"), "mine");
      const rows = w.store.read().leases;
      assert.ok(!rows.has("t5") && !rows.has("t6"), "no lease row for an unreadable file");
      assert.ok(w.checks.calls.length >= 2, "t1 runs on");
      assert.ok(readTrigger(dir, "t1").record.checks >= 2);
    } finally {
      w.stop();
    }
  });
});

describe("S16: a link where the folder should be", () => {
  test("/trigger answers not offered, and nothing is written through the link", () => {
    const dir = tempFolder();
    const elsewhere = tempFolder();
    fs.mkdirSync(path.join(dir, ".nexus"));
    fs.symlinkSync(elsewhere, path.join(dir, TRIGGER_DIR));
    const opened = folderStoreOrRefusal(dir);
    assert.ok("refused" in opened, "the store refuses the folder");
    assert.match(opened.refused, /is a link or not a folder/);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
  });
});

function folderStoreOrRefusal(dir: string): { refused: string } | { ok: true } {
  try {
    folderSet(dir);
    return { ok: true };
  } catch (err) {
    return { refused: (err as Error).message };
  }
}
