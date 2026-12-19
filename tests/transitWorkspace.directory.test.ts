// The tmpdir provider: a plain directory per card under a root outside the project.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DirectoryProvider, defaultDirectoryRoot, GitWorktreeProvider, WorkspaceError } from "../src/transit/workspace/index.js";
import { makeProject } from "./support/transitBoard.js";
import { makeRepo } from "./support/gitRepo.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

/** A project directory and a separate scratch directory to hold roots. */
function setup(): { project: string; scratch: string } {
  const project = makeProject("workspace-dir-proj");
  const scratch = makeProject("workspace-dir-root");
  made.push(project, scratch);
  return { project, scratch };
}

const CARD = "crd_0193e0b0c0d07a1b8c2d3e4f5a6b7c8d";

function mode(p: string): number {
  return fs.statSync(p).mode & 0o777;
}

function assertWorkspaceError(fn: () => unknown, reason: string): void {
  assert.throws(fn, (err: unknown) => err instanceof WorkspaceError && err.reason === reason);
}

async function rejectsWith(p: Promise<unknown>, reason: string, pattern?: RegExp): Promise<void> {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof WorkspaceError, String(err));
    assert.equal(err.reason, reason, err.message);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

test("provision, re-provision and a later stage address one directory, with the record written", async () => {
  const { project, scratch } = setup();
  const root = path.join(scratch, "ws");
  const p = await DirectoryProvider.create({ root }, { projectDir: project, clock: () => 42 });
  const first = await p.provision({ cardId: CARD, stage: "Work" });
  assert.deepEqual(first, { handle: { kind: "tmpdir", cardId: CARD, stage: "Work", path: path.join(root, CARD) }, created: true });
  assert.deepEqual(first.handle, p.locate({ cardId: CARD, stage: "Work" }));
  assert.ok(fs.statSync(first.handle.path).isDirectory());
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, ".nexus-transit", `${CARD}.json`), "utf8")), {
    version: 1,
    kind: "tmpdir",
    cardId: CARD,
    path: first.handle.path,
    provisionedBy: "Work",
    provisionedAt: 42,
    detail: {},
  });
  assert.deepEqual(await p.provision({ cardId: CARD, stage: "Work" }), { handle: first.handle, created: false });
  const review = await p.provision({ cardId: CARD, stage: "Review" });
  assert.equal(review.created, false);
  assert.equal(review.handle.path, first.handle.path);
  assert.deepEqual(await p.describe(review.handle), {
    kind: "tmpdir",
    cardId: CARD,
    path: first.handle.path,
    state: "present",
    provisionedBy: "Work",
    provisionedAt: 42,
    detail: {},
  });
  assert.deepEqual(fs.readdirSync(project), []);
});

test("a created root, its .nexus-transit and the workspace are mode 0700", async () => {
  const { project, scratch } = setup();
  const root = path.join(scratch, "a", "b");
  const p = await DirectoryProvider.create({ root }, { projectDir: project });
  const { handle } = await p.provision({ cardId: CARD, stage: "Work" });
  assert.equal(mode(root), 0o700);
  assert.equal(mode(path.join(root, ".nexus-transit")), 0o700);
  assert.equal(mode(handle.path), 0o700);
});

test("concurrent provisions from two instances make one directory", async () => {
  const { project, scratch } = setup();
  const p1 = await DirectoryProvider.create({ root: scratch }, { projectDir: project });
  const p2 = await DirectoryProvider.create({ root: scratch }, { projectDir: project });
  const [a, b] = await Promise.all([p1.provision({ cardId: CARD, stage: "Work" }), p2.provision({ cardId: CARD, stage: "Work" })]);
  assert.deepEqual(a.handle, b.handle);
  assert.deepEqual([a.created, b.created].sort(), [false, true]);
});

test("reset empties the directory and keeps it", async () => {
  const { project, scratch } = setup();
  const p = await DirectoryProvider.create({ root: scratch }, { projectDir: project });
  const { handle } = await p.provision({ cardId: CARD, stage: "Work" });
  fs.writeFileSync(path.join(handle.path, "z.md"), "z");
  fs.mkdirSync(path.join(handle.path, "notes", "deep"), { recursive: true });
  fs.writeFileSync(path.join(handle.path, "notes", "deep", "n.md"), "n");
  fs.writeFileSync(path.join(handle.path, ".hidden"), "h");
  assert.equal(await p.entryPoint(handle), null);
  assert.deepEqual(await p.previewReset(handle, { to: "a".repeat(40) }), {
    path: handle.path,
    discarded: [".hidden", "notes", "z.md"],
    commits: [],
    detail: {},
  });
  assert.deepEqual(await p.reset(handle), { path: handle.path, discarded: [".hidden", "notes", "z.md"], commits: [], detail: {} });
  assert.deepEqual(fs.readdirSync(handle.path), []);
  assert.equal(mode(handle.path), 0o700);
});

test("teardown removes the directory and record, then reports absent; the root stays", async () => {
  const { project, scratch } = setup();
  const p = await DirectoryProvider.create({ root: scratch }, { projectDir: project });
  const { handle } = await p.provision({ cardId: CARD, stage: "Work" });
  fs.writeFileSync(path.join(handle.path, "f"), "f");
  assert.deepEqual(await p.teardown(handle), { outcome: "removed", path: handle.path, kept: [] });
  assert.equal(fs.existsSync(handle.path), false);
  assert.equal(fs.existsSync(path.join(scratch, ".nexus-transit", `${CARD}.json`)), false);
  assert.ok(fs.existsSync(path.join(scratch, ".nexus-transit")));
  assert.deepEqual(await p.teardown(handle), { outcome: "absent", path: handle.path });
  assert.equal((await p.describe(handle)).state, "absent");
  await rejectsWith(p.reset(handle), "not-provisioned");
});

test("something at the path with no record is foreign and never touched", async () => {
  const { project, scratch } = setup();
  const p = await DirectoryProvider.create({ root: scratch }, { projectDir: project });
  const handle = p.locate({ cardId: CARD, stage: "Work" });
  fs.mkdirSync(handle.path);
  fs.writeFileSync(path.join(handle.path, "keep.txt"), "mine");
  await rejectsWith(p.provision({ cardId: CARD, stage: "Work" }), "foreign", /did not create; it will not adopt/);
  await rejectsWith(p.reset(handle), "foreign");
  const t = await p.teardown(handle);
  assert.ok(t.outcome === "refused" && t.reason === "foreign");
  assert.deepEqual(t.paths, []);
  assert.equal((await p.describe(handle)).state, "foreign");
  assert.equal(fs.readFileSync(path.join(handle.path, "keep.txt"), "utf8"), "mine");
  assert.equal(fs.existsSync(path.join(scratch, ".nexus-transit", `${CARD}.json`)), false);
});

test("a missing directory is made again; teardown of a missing one clears the record", async () => {
  const { project, scratch } = setup();
  const p = await DirectoryProvider.create({ root: scratch }, { projectDir: project });
  const { handle } = await p.provision({ cardId: CARD, stage: "Work" });
  fs.rmdirSync(handle.path);
  assert.equal((await p.describe(handle)).state, "missing");
  await rejectsWith(p.reset(handle), "not-provisioned", /missing/);
  assert.deepEqual(await p.provision({ cardId: CARD, stage: "Review" }), { handle: { ...handle, stage: "Review" }, created: true });
  assert.equal(mode(handle.path), 0o700);
  assert.equal((await p.describe(handle)).provisionedBy, "Work");
  fs.rmdirSync(handle.path);
  assert.deepEqual(await p.teardown(handle), { outcome: "removed", path: handle.path, kept: [] });
  assert.equal((await p.describe(handle)).state, "absent");
});

test("a record with another version or that does not parse is provider-failed, naming the file", async () => {
  const { project, scratch } = setup();
  const p = await DirectoryProvider.create({ root: scratch }, { projectDir: project });
  fs.mkdirSync(path.join(scratch, ".nexus-transit"));
  const file = path.join(scratch, ".nexus-transit", `${CARD}.json`);
  fs.writeFileSync(file, JSON.stringify({ version: 2 }));
  await rejectsWith(p.provision({ cardId: CARD, stage: "Work" }), "provider-failed", new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  fs.writeFileSync(file, "{not json");
  await rejectsWith(p.describe(p.locate({ cardId: CARD, stage: "Work" })), "provider-failed", /not valid JSON/);
});

test("a root inside the project directory is inside-checkout, and nothing is created", async () => {
  const { project } = setup();
  for (const root of ["sub", ".", path.join(project, "x", "y")]) {
    await rejectsWith(DirectoryProvider.create({ root }, { projectDir: project }), "inside-checkout", new RegExp(project));
  }
  assert.deepEqual(fs.readdirSync(project), []);
});

test("defaultDirectoryRoot is under os.tmpdir(), outside the project, stable per project and distinct across projects", async () => {
  const { project } = setup();
  const other = makeProject("workspace-dir-other");
  made.push(other);
  const root = defaultDirectoryRoot(project);
  assert.ok(root.startsWith(path.join(os.tmpdir(), "nexus-transit-workspaces") + path.sep), root);
  assert.ok(!root.startsWith(project + path.sep));
  assert.match(path.basename(root), new RegExp(`^${path.basename(project)}-[0-9a-f]{12}$`));
  assert.equal(defaultDirectoryRoot(project), root);
  assert.notEqual(defaultDirectoryRoot(other), root);
  const p = await DirectoryProvider.create({}, { projectDir: project });
  assert.equal(p.root, path.join(fs.realpathSync(os.tmpdir()), path.relative(os.tmpdir(), root)));
});

test("an unusable card id or stage is invalid-request and touches nothing", async () => {
  const { project, scratch } = setup();
  const root = path.join(scratch, "ws");
  const p = await DirectoryProvider.create({ root }, { projectDir: project });
  for (const req of [
    { cardId: "../x", stage: "Work" },
    { cardId: ".hidden", stage: "Work" },
    { cardId: "a/b", stage: "Work" },
    { cardId: "", stage: "Work" },
    { cardId: CARD, stage: "" },
    { cardId: CARD, stage: "   " },
  ]) {
    assertWorkspaceError(() => p.locate(req), "invalid-request");
    await rejectsWith(p.provision(req), "invalid-request", req.stage.trim() === "" ? /stage/ : /one path segment of letters, digits/);
  }
  assert.equal(fs.existsSync(root), false);
});

test("a handle made by another provider is refused", async () => {
  const { project, scratch } = setup();
  const p = await DirectoryProvider.create({ root: path.join(scratch, "one") }, { projectDir: project });
  const q = await DirectoryProvider.create({ root: path.join(scratch, "two") }, { projectDir: project });
  const fromQ = (await q.provision({ cardId: CARD, stage: "Work" })).handle;
  await rejectsWith(p.teardown(fromQ), "invalid-request", /not made by this provider/);
  await rejectsWith(p.reset(fromQ), "invalid-request");
  await rejectsWith(p.describe(fromQ), "invalid-request");
  assert.ok(fs.existsSync(fromQ.path));

  const r = makeRepo("workspace-dir-git");
  made.push(r.parent);
  const g = await GitWorktreeProvider.create({}, { projectDir: r.dir, env: r.env });
  await rejectsWith(p.describe(g.locate({ cardId: CARD, stage: "Work" })), "invalid-request");
  await rejectsWith(p.teardown({ ...p.locate({ cardId: CARD, stage: "Work" }), kind: "git-worktree" }), "invalid-request");
});

test("fileCommit and readBlob: a plain directory keeps no history, so both give null and nothing changes", async () => {
  const { project, scratch } = setup();
  const p = await DirectoryProvider.create({ root: scratch }, { projectDir: project });
  const { handle } = await p.provision({ cardId: CARD, stage: "Work" });
  fs.writeFileSync(path.join(handle.path, "build.md"), "first\n");
  assert.equal(await p.fileCommit(handle, "build.md"), null);
  assert.equal(await p.readBlob(handle, "a".repeat(40)), null);
  assert.deepEqual(fs.readdirSync(handle.path), ["build.md"]);
});
