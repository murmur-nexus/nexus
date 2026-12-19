// S9: placing a folder in the capsule's work folder — what is copied, what is
// refused, and that the copies stay out of git.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CAPSULE_FILES_DIR, CAPSULE_FILES_LIMITS, CapsuleFilePlacer } from "../src/capsuleFiles.js";

const temps: string[] = [];
after(() => {
  for (const dir of temps) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // gone
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function temp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

/** A skill folder: SKILL.md, notes.txt, sub/deep.txt and a .git folder. */
function skillFolder(): string {
  const dir = path.join(temp("nexus-cf-src-"), "hello");
  fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".git"));
  fs.writeFileSync(path.join(dir, "SKILL.md"), "body\n");
  fs.writeFileSync(path.join(dir, "notes.txt"), "notes\n");
  fs.writeFileSync(path.join(dir, "sub", "deep.txt"), "deep\n");
  fs.writeFileSync(path.join(dir, ".git", "config"), "[core]\n");
  fs.writeFileSync(path.join(dir, "sub", ".git"), "gitdir: /elsewhere\n");
  return dir;
}

/** Every path under `dir`, relative, sorted. */
function tree(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true }) as string[]).map((p) => p.split(path.sep).join("/")).sort();
}

describe("S9: CapsuleFilePlacer", () => {
  test("no work folder: unavailable, and nothing is written", () => {
    const src = skillFolder();
    const before = tree(path.dirname(src));
    assert.deepEqual(new CapsuleFilePlacer(undefined).place(src, "claude/hello"), { kind: "unavailable" });
    assert.deepEqual(tree(path.dirname(src)), before);
  });

  test("copies the folder under .nexus/sent/<key>, without .git, with a .gitignore of *", () => {
    const src = skillFolder();
    const work = temp("nexus-cf-work-");
    const placed = new CapsuleFilePlacer(work).place(src, "claude/hello");
    const dest = path.join(work, ".nexus", "sent", "claude", "hello");
    assert.deepEqual(placed, { kind: "placed", dir: dest, copied: true });
    assert.equal(CAPSULE_FILES_DIR, path.join(".nexus", "sent"));
    assert.deepEqual(tree(dest), ["SKILL.md", "notes.txt", "sub", "sub/deep.txt"]);
    assert.equal(fs.readFileSync(path.join(dest, "sub", "deep.txt"), "utf8"), "deep\n");
    assert.equal(fs.readFileSync(path.join(work, ".nexus", "sent", ".gitignore"), "utf8"), "*\n");
  });

  test("a link to an outside file is copied as a regular file; a link to the folder's parent ends", () => {
    const src = skillFolder();
    const outside = path.join(temp("nexus-cf-out-"), "outside.txt");
    fs.writeFileSync(outside, "from outside\n");
    fs.symlinkSync(outside, path.join(src, "linked.txt"));
    fs.symlinkSync(path.dirname(src), path.join(src, "up"));
    const work = temp("nexus-cf-work-");

    const placed = new CapsuleFilePlacer(work).place(src, "claude/hello");
    assert.equal(placed.kind, "placed");
    const dest = path.join(work, ".nexus", "sent", "claude", "hello");
    const linked = path.join(dest, "linked.txt");
    assert.equal(fs.lstatSync(linked).isFile(), true);
    assert.equal(fs.readFileSync(linked, "utf8"), "from outside\n");
    assert.equal(fs.lstatSync(path.join(dest, "up")).isDirectory(), true);
    // The parent holds the skill folder itself, which was already visited.
    assert.equal(fs.existsSync(path.join(dest, "up", "hello")), false);
  });

  test("over the limits: too-large with the counts, and nothing written under .nexus/sent", () => {
    const src = skillFolder();
    const work = temp("nexus-cf-work-");
    const placed = new CapsuleFilePlacer(work, { files: 2, bytes: 1e9 }).place(src, "claude/hello");
    assert.equal(placed.kind, "too-large");
    assert.equal(placed.kind === "too-large" && placed.files, 3);
    assert.equal(placed.kind === "too-large" && placed.bytes, "body\n".length + "notes\n".length + "deep\n".length);
    assert.equal(fs.existsSync(path.join(work, ".nexus")), false);
    assert.deepEqual(CAPSULE_FILES_LIMITS, { files: 1000, bytes: 20 * 1024 * 1024 });
  });

  test("a read-only work folder: failed with a reason, no throw", { skip: process.getuid?.() === 0 }, () => {
    const src = skillFolder();
    const work = temp("nexus-cf-work-");
    fs.chmodSync(work, 0o500);
    try {
      const placed = new CapsuleFilePlacer(work).place(src, "claude/hello");
      assert.equal(placed.kind, "failed");
      assert.ok(placed.kind === "failed" && placed.reason.length > 0);
    } finally {
      fs.chmodSync(work, 0o700);
    }
  });

  test("keys that would leave .nexus/sent, or hide in it, fail and write nothing", () => {
    const src = skillFolder();
    const work = temp("nexus-cf-work-");
    const placer = new CapsuleFilePlacer(work);
    for (const key of ["../x", "claude/../../x", "claude/.hidden", "", "claude/", "/abs"]) {
      assert.equal(placer.place(src, key).kind, "failed", key);
    }
    assert.deepEqual(tree(work), []);
  });

  test("a symlink where .nexus/sent should be is refused, and nothing goes through it", () => {
    const src = skillFolder();
    const work = temp("nexus-cf-work-");
    const elsewhere = temp("nexus-cf-elsewhere-");
    fs.mkdirSync(path.join(work, ".nexus"));
    fs.symlinkSync(elsewhere, path.join(work, ".nexus", "sent"));
    assert.equal(new CapsuleFilePlacer(work).place(src, "claude/hello").kind, "failed");
    assert.deepEqual(tree(elsewhere), []);
  });

  test("the same unchanged folder twice copies once; a changed file copies again", () => {
    const src = skillFolder();
    const work = temp("nexus-cf-work-");
    const placer = new CapsuleFilePlacer(work);
    assert.equal(placer.place(src, "claude/hello").kind === "placed", true);
    const again = placer.place(src, "claude/hello");
    assert.equal(again.kind === "placed" && again.copied, false);

    fs.writeFileSync(path.join(src, "notes.txt"), "changed notes\n");
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(path.join(src, "notes.txt"), later, later);
    const third = placer.place(src, "claude/hello");
    assert.equal(third.kind === "placed" && third.copied, true);
    assert.equal(fs.readFileSync(path.join(work, ".nexus", "sent", "claude", "hello", "notes.txt"), "utf8"), "changed notes\n");

    // A copy removed behind its back is made again even though the source is unchanged.
    fs.rmSync(path.join(work, ".nexus", "sent", "claude", "hello"), { recursive: true });
    const fourth = placer.place(src, "claude/hello");
    assert.equal(fourth.kind === "placed" && fourth.copied, true);
  });

  test("in a git repo, a placement leaves git status empty", () => {
    const src = skillFolder();
    const work = temp("nexus-cf-repo-");
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: work, encoding: "utf8" });
    git("init", "-q");
    assert.equal(new CapsuleFilePlacer(work).place(src, "claude/hello").kind, "placed");
    assert.equal(git("status", "--porcelain", "--untracked-files=all"), "");
  });
});
