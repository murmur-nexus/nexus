// What a deliverable's file held when it was attached (deliverableContent.ts):
// the hash and size of a regular file, and the note that says why anything
// else has none. Recording never rejects and never follows a link or opens a
// FIFO.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DELIVERABLE_HASH_MAX_BYTES, hashDeliverableFile, recordDeliverableContent } from "../src/transit/run/index.js";
import type { WorkspaceFileCommit } from "../src/transit/workspace/index.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-deliverable-hash-test-")));
  made.push(dir);
  return dir;
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const NONE = { sha256: null, size: null, contentNote: null, gitBlob: null, gitCommit: null, commitNote: null };

/** A `fileCommit` that records what it was asked and answers `answer`. */
function commits(answer: WorkspaceFileCommit | null, asked: string[] = []) {
  return async (rel: string) => {
    asked.push(rel);
    return answer;
  };
}

test("the cap is 64 MiB", () => {
  assert.equal(DELIVERABLE_HASH_MAX_BYTES, 64 * 1024 * 1024);
});

test("a regular file inside the workspace: its hash and size, and the blob and commit fileCommit names for its relative path", async () => {
  const ws = scratch();
  fs.mkdirSync(path.join(ws, "out"));
  fs.writeFileSync(path.join(ws, "out", "build.md"), "first\n");
  const asked: string[] = [];
  const found = { blob: "b".repeat(40), commit: "c".repeat(40), note: null };
  assert.deepEqual(await recordDeliverableContent({ uri: "out/build.md", workspace: ws, fileCommit: commits(found, asked) }), {
    ...NONE,
    sha256: sha("first\n"),
    size: 6,
    gitBlob: found.blob,
    gitCommit: found.commit,
  });
  assert.deepEqual(asked, ["out/build.md"]);
  // A file:// uri and an absolute path inside the workspace name the same file.
  assert.equal(
    (await recordDeliverableContent({ uri: `file://${ws}/out/build.md`, workspace: ws, fileCommit: commits(found) })).gitCommit,
    found.commit,
  );
  assert.deepEqual(await hashDeliverableFile(path.join(ws, "out", "build.md")), { sha256: sha("first\n"), size: 6 });
  fs.writeFileSync(path.join(ws, "empty"), "");
  assert.deepEqual(await hashDeliverableFile(path.join(ws, "empty")), { sha256: sha(""), size: 0 });
});

test("a provider that keeps no history, and fileCommit's own notes, are the commit note", async () => {
  const ws = scratch();
  fs.writeFileSync(path.join(ws, "a.md"), "a\n");
  const tmpdir = await recordDeliverableContent({ uri: "a.md", workspace: ws, fileCommit: commits(null) });
  assert.equal(tmpdir.commitNote, "no commit: the workspace keeps no history");
  assert.equal((await recordDeliverableContent({ uri: "a.md", workspace: ws, fileCommit: null })).commitNote, "no commit: the workspace keeps no history");
  const edited = { blob: "b".repeat(40), commit: null, note: "not committed: HEAD holds other content at a.md" };
  assert.deepEqual(await recordDeliverableContent({ uri: "a.md", workspace: ws, fileCommit: commits(edited) }), {
    ...NONE,
    sha256: sha("a\n"),
    size: 2,
    gitBlob: edited.blob,
    commitNote: edited.note,
  });
});

test("missing, a directory, a symbolic link and a FIFO are refused with their note, and fileCommit is never asked", async () => {
  const ws = scratch();
  const asked: string[] = [];
  const record = (uri: string) => recordDeliverableContent({ uri, workspace: ws, fileCommit: commits({ blob: "b", commit: "c", note: null }, asked) });
  assert.deepEqual(await record("gone.md"), { ...NONE, contentNote: `${ws}/gone.md does not exist` });
  fs.mkdirSync(path.join(ws, "dir"));
  assert.deepEqual(await record("dir"), { ...NONE, contentNote: `${ws}/dir is a directory, not a file` });
  fs.writeFileSync(path.join(ws, "real.md"), "real\n");
  fs.symlinkSync(path.join(ws, "real.md"), path.join(ws, "link.md"));
  assert.deepEqual(await record("link.md"), { ...NONE, contentNote: `${ws}/link.md is a symbolic link; nexus does not follow it` });
  assert.deepEqual(asked, []);

  let fifo = true;
  try {
    execFileSync("mkfifo", [path.join(ws, "pipe")], { stdio: "ignore" });
  } catch {
    fifo = false;
  }
  if (fifo) {
    const started = Date.now();
    assert.deepEqual(await record("pipe"), { ...NONE, contentNote: `${ws}/pipe is not a regular file` });
    assert.ok(Date.now() - started < 2000, "a FIFO is refused without opening it");
    assert.deepEqual(asked, []);
  }
});

test("a URL, a uri problem, a relative uri with no workspace, and an absolute path with none", async () => {
  const asked: string[] = [];
  const fileCommit = commits({ blob: "b", commit: "c", note: null }, asked);
  assert.deepEqual(await recordDeliverableContent({ uri: "https://example.test/pr/1", workspace: "/w", fileCommit }), {
    ...NONE,
    contentNote: "a URL, not a local file",
  });
  assert.deepEqual(await recordDeliverableContent({ uri: "build.md", workspace: null, fileCommit: null }), {
    ...NONE,
    contentNote: "build.md is relative and the stage runs without a workspace",
  });
  const bad = await recordDeliverableContent({ uri: "file://host/x", workspace: null, fileCommit: null });
  assert.match(bad.contentNote ?? "", /^file:\/\/host\/x is not a file transit can read: /);
  const dir = scratch();
  fs.writeFileSync(path.join(dir, "abs.md"), "abs\n");
  assert.deepEqual(await recordDeliverableContent({ uri: path.join(dir, "abs.md"), workspace: null, fileCommit: null }), {
    ...NONE,
    sha256: sha("abs\n"),
    size: 4,
    commitNote: "no commit: the stage runs without a workspace",
  });
  assert.deepEqual(asked, []);
});

test("an absolute path outside the workspace keeps its hash, and fileCommit is never asked", async () => {
  const ws = scratch();
  const elsewhere = scratch();
  fs.writeFileSync(path.join(elsewhere, "out.md"), "out\n");
  const asked: string[] = [];
  assert.deepEqual(
    await recordDeliverableContent({ uri: path.join(elsewhere, "out.md"), workspace: ws, fileCommit: commits({ blob: "b", commit: "c", note: null }, asked) }),
    { ...NONE, sha256: sha("out\n"), size: 4, commitNote: "outside the workspace" },
  );
  assert.deepEqual(asked, []);
});

test("a file over the cap keeps its size only, and fileCommit is never asked", async () => {
  const ws = scratch();
  fs.writeFileSync(path.join(ws, "big.bin"), Buffer.alloc(2048, 1));
  const asked: string[] = [];
  assert.deepEqual(
    await recordDeliverableContent({ uri: "big.bin", workspace: ws, fileCommit: commits({ blob: "b", commit: "c", note: null }, asked), maxBytes: 1024 }),
    { ...NONE, size: 2048, contentNote: "larger than 1024 bytes; nexus keeps its size only" },
  );
  assert.deepEqual(await hashDeliverableFile(path.join(ws, "big.bin"), { maxBytes: 2048 }), {
    sha256: createHash("sha256").update(Buffer.alloc(2048, 1)).digest("hex"),
    size: 2048,
  });
  assert.deepEqual(await hashDeliverableFile(path.join(ws, "big.bin"), { maxBytes: 2047 }), {
    size: 2048,
    problem: "larger than 2047 bytes; nexus keeps its size only",
  });
  assert.deepEqual(asked, []);
});

test("a fileCommit that throws becomes the commit note; recording never rejects", async () => {
  const ws = scratch();
  fs.writeFileSync(path.join(ws, "a.md"), "a\n");
  const content = await recordDeliverableContent({
    uri: "a.md",
    workspace: ws,
    fileCommit: async () => {
      throw new Error("git was not found (looked for `git`)");
    },
  });
  assert.deepEqual(content, { ...NONE, sha256: sha("a\n"), size: 2, commitNote: "git was not found (looked for `git`)" });
});
