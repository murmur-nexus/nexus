// The git-worktree provider against real temporary git repositories.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { snapshotPaths } from "../src/dirSnapshot.js";
import { GitWorktreeProvider, WorkspaceError, type WorkspaceContext } from "../src/transit/workspace/index.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function repo(): TestRepo {
  const r = makeRepo("workspace-git");
  made.push(r.parent);
  return r;
}

function ctx(r: TestRepo, extra: Partial<WorkspaceContext> = {}): WorkspaceContext {
  return { projectDir: r.dir, env: r.env, clock: () => 1_700_000_000_000, ...extra };
}

let seq = 0;
function card(): string {
  seq += 1;
  return `crd_0193e0b0c0d07a1b8c2d3e4f5a6b${seq.toString(16).padStart(4, "0")}`;
}

/** Everything about the checkout a provider must never change. */
function checkoutState(r: TestRepo) {
  const roots = fs.readdirSync(r.dir).filter((n) => n !== ".git");
  return {
    entries: [...snapshotPaths(r.dir, roots).entries],
    status: r.git(["status", "--porcelain=v1", "--untracked-files=all", "--ignored"]),
    head: r.git(["rev-parse", "HEAD"]),
    symbolic: r.git(["symbolic-ref", "HEAD"]),
  };
}

function worktreePaths(r: TestRepo): string[] {
  return r
    .git(["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length));
}

function branchExists(r: TestRepo, branch: string): boolean {
  return r.git(["branch", "--list", branch]) !== "";
}

async function rejectsWith(p: Promise<unknown>, reason: string, pattern?: RegExp): Promise<WorkspaceError> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof WorkspaceError, `expected WorkspaceError, got ${String(err)}`);
    assert.equal(err.reason, reason, err.message);
    if (pattern) assert.match(err.message, pattern);
    return err;
  }
  assert.fail(`expected a ${reason} rejection`);
}

test("provision makes the worktree, branch and record, and leaves the checkout untouched", async () => {
  const r = repo();
  const before = checkoutState(r);
  const p = await GitWorktreeProvider.create({}, ctx(r));
  const id = card();
  const res = await p.provision({ cardId: id, stage: "Work" });
  const wsPath = path.join(r.parent, "proj-worktrees", id);
  assert.deepEqual(res, { handle: { kind: "git-worktree", cardId: id, stage: "Work", path: wsPath }, created: true });
  assert.deepEqual(res.handle, p.locate({ cardId: id, stage: "Work" }));
  assert.equal(r.git(["rev-parse", `refs/heads/transit/${id}`]), before.head);
  assert.equal(r.git(["symbolic-ref", "HEAD"], wsPath), `refs/heads/transit/${id}`);
  const recordFile = path.join(r.parent, "proj-worktrees", ".nexus-transit", `${id}.json`);
  const record = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  assert.deepEqual(record, {
    version: 1,
    kind: "git-worktree",
    cardId: id,
    path: wsPath,
    provisionedBy: "Work",
    provisionedAt: 1_700_000_000_000,
    detail: { repo: r.dir, branch: `transit/${id}`, baseCommit: before.head, startPoint: "HEAD", createdBranch: "true" },
  });
  assert.deepEqual(checkoutState(r), before);

  const d = await p.describe(res.handle);
  assert.equal(d.state, "present");
  assert.equal(d.provisionedBy, "Work");
  assert.equal(d.detail.head, before.head);
  assert.equal(d.detail.branch, `transit/${id}`);
});

test("re-provision, a later stage, and concurrent provisions all address one worktree", async () => {
  const r = repo();
  const p = await GitWorktreeProvider.create({}, ctx(r));
  const id = card();
  const first = await p.provision({ cardId: id, stage: "Work" });
  const again = await p.provision({ cardId: id, stage: "Work" });
  assert.deepEqual(again, { handle: first.handle, created: false });
  const review = await p.provision({ cardId: id, stage: "Review" });
  assert.equal(review.created, false);
  assert.equal(review.handle.path, first.handle.path);
  assert.equal(review.handle.stage, "Review");

  const other = card();
  const p2 = await GitWorktreeProvider.create({}, ctx(r));
  const [a, b] = await Promise.all([p.provision({ cardId: other, stage: "Work" }), p2.provision({ cardId: other, stage: "Work" })]);
  assert.deepEqual(a.handle, b.handle);
  assert.deepEqual([a.created, b.created].sort(), [false, true]);
  assert.equal(worktreePaths(r).filter((w) => w === a.handle.path).length, 1);
});

test("reset reverts a commit, a modified, an untracked and an ignored file, and returns to the card's branch", async () => {
  const r = repo();
  const head = r.git(["rev-parse", "HEAD"]);
  fs.appendFileSync(path.join(r.dir, ".git", "info", "exclude"), "*.log\n");
  const before = checkoutState(r);
  const p = await GitWorktreeProvider.create({}, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Work" });
  const ws = handle.path;
  fs.writeFileSync(path.join(ws, "c.txt"), "c\n");
  r.git(["add", "c.txt"], ws);
  r.git(["commit", "-q", "-m", "c"], ws);
  fs.appendFileSync(path.join(ws, "a.txt"), "more\n");
  fs.writeFileSync(path.join(ws, "u.txt"), "u\n");
  fs.writeFileSync(path.join(ws, "x.log"), "log\n");

  const committed = r.git(["rev-parse", "HEAD"], ws);
  const res = await p.reset(handle);
  assert.deepEqual(res, {
    path: ws,
    discarded: ["a.txt", "u.txt", "x.log"],
    commits: [{ commit: committed, subject: "c" }],
    detail: { baseCommit: head, resetTo: head, droppedCommits: "1" },
  });
  assert.equal(r.git(["status", "--porcelain", "--untracked-files=all", "--ignored"], ws), "");
  assert.equal(r.git(["rev-parse", "HEAD"], ws), head);
  assert.equal(r.git(["symbolic-ref", "HEAD"], ws), `refs/heads/transit/${id}`);
  assert.equal(fs.existsSync(path.join(ws, "c.txt")), false);

  // A capsule that moved to another branch inside the worktree.
  r.git(["checkout", "-q", "-b", "elsewhere"], ws);
  fs.writeFileSync(path.join(ws, "e.txt"), "e\n");
  r.git(["add", "e.txt"], ws);
  r.git(["commit", "-q", "-m", "e"], ws);
  const res2 = await p.reset(handle);
  assert.deepEqual(res2.discarded, []);
  assert.equal(res2.detail.droppedCommits, "0");
  assert.equal(r.git(["symbolic-ref", "HEAD"], ws), `refs/heads/transit/${id}`);
  assert.equal(r.git(["rev-parse", "HEAD"], ws), head);
  assert.equal(fs.existsSync(path.join(ws, "e.txt")), false);
  assert.deepEqual(checkoutState(r), before);
});

for (const [label, dirty, expected] of [
  ["a staged change", (r: TestRepo, ws: string) => (fs.writeFileSync(path.join(ws, "s.txt"), "s\n"), r.git(["add", "s.txt"], ws)), "s.txt"],
  ["a modified tracked file", (_r: TestRepo, ws: string) => fs.appendFileSync(path.join(ws, "a.txt"), "x\n"), "a.txt"],
  ["an untracked file", (_r: TestRepo, ws: string) => fs.writeFileSync(path.join(ws, "n.txt"), "n\n"), "n.txt"],
] as const) {
  test(`teardown refuses a worktree with ${label} and removes nothing`, async () => {
    const r = repo();
    const p = await GitWorktreeProvider.create({}, ctx(r));
    const id = card();
    const { handle } = await p.provision({ cardId: id, stage: "Work" });
    dirty(r, handle.path);
    const res = await p.teardown(handle);
    assert.equal(res.outcome, "refused");
    assert.ok(res.outcome === "refused");
    assert.equal(res.reason, "dirty");
    assert.deepEqual(res.paths, [expected]);
    assert.equal(
      res.message,
      `workspace ${handle.path} has uncommitted changes in 1 path(s): ${expected}; commit or discard them, or reset the workspace, then tear it down again`,
    );
    assert.ok(fs.existsSync(path.join(handle.path, expected)));
    assert.ok(branchExists(r, `transit/${id}`));
    assert.equal((await p.describe(handle)).state, "present");
  });
}

test("teardown of a clean worktree removes it, its branch and its record; a second teardown is absent", async () => {
  const r = repo();
  const p = await GitWorktreeProvider.create({}, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Work" });
  // Ignored files do not make a worktree dirty.
  fs.appendFileSync(path.join(r.dir, ".git", "info", "exclude"), "*.log\n");
  fs.writeFileSync(path.join(handle.path, "build.log"), "x\n");
  assert.deepEqual(await p.teardown(handle), { outcome: "removed", path: handle.path, kept: [] });
  assert.equal(fs.existsSync(handle.path), false);
  assert.equal(branchExists(r, `transit/${id}`), false);
  assert.equal(fs.existsSync(path.join(p.base, ".nexus-transit", `${id}.json`)), false);
  assert.ok(fs.existsSync(path.join(p.base, ".nexus-transit")));
  assert.deepEqual(await p.teardown(handle), { outcome: "absent", path: handle.path });
  assert.equal((await p.describe(handle)).state, "absent");
});

test("teardown keeps a branch with a commit not reachable from the start point, and deletes one merged into it", async () => {
  const r = repo();
  const p = await GitWorktreeProvider.create({}, ctx(r));

  const kept = card();
  const k = (await p.provision({ cardId: kept, stage: "Work" })).handle;
  fs.writeFileSync(path.join(k.path, "k.txt"), "k\n");
  r.git(["add", "k.txt"], k.path);
  r.git(["commit", "-q", "-m", "k"], k.path);
  assert.deepEqual(await p.teardown(k), {
    outcome: "removed",
    path: k.path,
    kept: [`branch transit/${kept} kept: 1 commit(s) not reachable from HEAD`],
  });
  assert.equal(fs.existsSync(k.path), false);
  assert.ok(branchExists(r, `transit/${kept}`));

  const merged = card();
  const m = (await p.provision({ cardId: merged, stage: "Work" })).handle;
  fs.writeFileSync(path.join(m.path, "m.txt"), "m\n");
  r.git(["add", "m.txt"], m.path);
  r.git(["commit", "-q", "-m", "m"], m.path);
  r.git(["merge", "-q", "--ff-only", `transit/${merged}`]);
  assert.deepEqual(await p.teardown(m), { outcome: "removed", path: m.path, kept: [] });
  assert.equal(branchExists(r, `transit/${merged}`), false);
});

test("a branch that existed before is adopted and kept on teardown", async () => {
  const r = repo();
  const id = card();
  r.git(["branch", `transit/${id}`, "HEAD~1"]);
  const tip = r.git(["rev-parse", `transit/${id}`]);
  const p = await GitWorktreeProvider.create({}, ctx(r));
  const { handle, created } = await p.provision({ cardId: id, stage: "Work" });
  assert.equal(created, true);
  assert.equal(r.git(["rev-parse", "HEAD"], handle.path), tip);
  const d = await p.describe(handle);
  assert.equal(d.detail.createdBranch, "false");
  assert.equal(d.detail.baseCommit, tip);
  assert.deepEqual(await p.teardown(handle), {
    outcome: "removed",
    path: handle.path,
    kept: [`branch transit/${id} kept: it existed before this workspace`],
  });
  assert.equal(r.git(["rev-parse", `transit/${id}`]), tip);
});

test("provision fails cleanly when the card's branch is checked out elsewhere", async () => {
  const r = repo();
  const id = card();
  const other = path.join(r.parent, "elsewhere");
  r.git(["worktree", "add", "-q", "-b", `transit/${id}`, other]);
  const p = await GitWorktreeProvider.create({}, ctx(r));
  await rejectsWith(p.provision({ cardId: id, stage: "Work" }), "provider-failed", /already (used|checked out)/);
  assert.equal(fs.existsSync(path.join(p.base, ".nexus-transit", `${id}.json`)), false);
  assert.equal(fs.existsSync(path.join(p.base, id)), false);
  assert.ok(branchExists(r, `transit/${id}`));
});

test("a directory at the path is foreign: provision, reset and teardown refuse and remove nothing", async () => {
  const r = repo();
  const p = await GitWorktreeProvider.create({}, ctx(r));
  const id = card();
  const handle = p.locate({ cardId: id, stage: "Work" });
  fs.mkdirSync(handle.path, { recursive: true });
  fs.writeFileSync(path.join(handle.path, "keep.txt"), "mine\n");
  await rejectsWith(p.provision({ cardId: id, stage: "Work" }), "foreign", /did not create; it will not adopt/);
  await rejectsWith(p.reset(handle), "foreign");
  const t = await p.teardown(handle);
  assert.equal(t.outcome, "refused");
  assert.ok(t.outcome === "refused" && t.reason === "foreign");
  assert.deepEqual(t.paths, []);
  assert.equal((await p.describe(handle)).state, "foreign");
  assert.equal(fs.readFileSync(path.join(handle.path, "keep.txt"), "utf8"), "mine\n");
  assert.equal(branchExists(r, `transit/${id}`), false);
  assert.equal(fs.existsSync(path.join(p.base, ".nexus-transit", `${id}.json`)), false);
});

test("a worktree registered at the path by hand is foreign", async () => {
  const r = repo();
  const p = await GitWorktreeProvider.create({}, ctx(r));
  const id = card();
  const handle = p.locate({ cardId: id, stage: "Work" });
  r.git(["worktree", "add", "-q", "-b", "by-hand", handle.path]);
  await rejectsWith(p.provision({ cardId: id, stage: "Work" }), "foreign");
  await rejectsWith(p.reset(handle), "foreign");
  const t = await p.teardown(handle);
  assert.ok(t.outcome === "refused" && t.reason === "foreign");
  assert.equal((await p.describe(handle)).state, "foreign");
  assert.ok(worktreePaths(r).includes(handle.path));
  assert.ok(branchExists(r, "by-hand"));
});

test("a missing worktree is made again by provision, and torn down by clearing its registration and record", async () => {
  const r = repo();
  const p = await GitWorktreeProvider.create({}, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Work" });
  const away = path.join(r.parent, "moved-away");
  fs.renameSync(handle.path, away);
  assert.equal((await p.describe(handle)).state, "missing");
  assert.deepEqual(await p.provision({ cardId: id, stage: "Review" }), { handle: { ...handle, stage: "Review" }, created: true });
  assert.equal((await p.describe(handle)).state, "present");
  assert.equal((await p.describe(handle)).provisionedBy, "Work");

  fs.rmSync(away, { recursive: true, force: true });
  const away2 = path.join(r.parent, "moved-away-2");
  fs.renameSync(handle.path, away2);
  made.push(away2);
  assert.deepEqual(await p.teardown(handle), { outcome: "removed", path: handle.path, kept: [] });
  assert.equal(worktreePaths(r).includes(handle.path), false);
  assert.equal(fs.existsSync(path.join(p.base, ".nexus-transit", `${id}.json`)), false);
  assert.equal(branchExists(r, `transit/${id}`), false);
});

test("reset of an absent workspace is not-provisioned", async () => {
  const r = repo();
  const p = await GitWorktreeProvider.create({}, ctx(r));
  await rejectsWith(p.reset(p.locate({ cardId: card(), stage: "Work" })), "not-provisioned");
});

test("a locked worktree is refused on teardown", async () => {
  const r = repo();
  const p = await GitWorktreeProvider.create({}, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  r.git(["worktree", "lock", handle.path]);
  const t = await p.teardown(handle);
  assert.ok(t.outcome === "refused" && t.reason === "locked");
  assert.match(t.message, /git worktree unlock/);
  assert.ok(fs.existsSync(handle.path));
  r.git(["worktree", "unlock", handle.path]);
});

test("two providers sharing a base but not a branch prefix disagree: config-mismatch", async () => {
  const r = repo();
  const p1 = await GitWorktreeProvider.create({}, ctx(r));
  const p2 = await GitWorktreeProvider.create({ branch_prefix: "other/" }, ctx(r));
  const id = card();
  await p1.provision({ cardId: id, stage: "Work" });
  const err = await rejectsWith(p2.provision({ cardId: id, stage: "Review" }), "config-mismatch");
  assert.match(err.message, new RegExp(`provisioned by stage "Work"`));
  assert.match(err.message, new RegExp(`"transit/${id}"`));
  assert.match(err.message, new RegExp(`"other/${id}"`));
  assert.match(err.message, /stages sharing a workspace must agree/);
  const h2 = p2.locate({ cardId: id, stage: "Review" });
  assert.equal((await p2.describe(h2)).state, "foreign");
  const t = await p2.teardown(h2);
  assert.ok(t.outcome === "refused" && t.reason === "foreign");
  assert.equal((await p1.describe(p1.locate({ cardId: id, stage: "Work" }))).state, "present");
});

test("a git binary that does not exist is provider-failed", async () => {
  const r = repo();
  await rejectsWith(GitWorktreeProvider.create({}, ctx(r, { gitBinary: "/nonexistent/git" })), "provider-failed", /git was not found/);
});

test("a handle from another provider or for another path is refused", async () => {
  const r = repo();
  const p = await GitWorktreeProvider.create({}, ctx(r));
  const h = p.locate({ cardId: card(), stage: "Work" });
  await rejectsWith(p.teardown({ ...h, path: path.join(r.parent, "elsewhere") }), "invalid-request", /not made by this provider/);
  await rejectsWith(p.describe({ ...h, kind: "tmpdir" }), "invalid-request");
});

// ── Reset to an entry point (`to`), and entryPoint ─────────────────────────

function commitIn(r: TestRepo, ws: string, name: string): string {
  fs.writeFileSync(path.join(ws, name), `${name}\n`);
  r.git(["add", name], ws);
  r.git(["commit", "-q", "-m", `add ${name}`], ws);
  return r.git(["rev-parse", "HEAD"], ws);
}

test("reset to: preview and reset agree, drop only the commits after the entry point, and keep ignored files", async () => {
  const r = repo();
  fs.appendFileSync(path.join(r.dir, ".git", "info", "exclude"), "*.log\n");
  const p = await GitWorktreeProvider.create({}, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Design" });
  const ws = handle.path;
  const base = r.git(["rev-parse", "HEAD"], ws);
  const design = commitIn(r, ws, "spec.md");
  const work = commitIn(r, ws, "work.txt");
  fs.writeFileSync(path.join(ws, "u.txt"), "u\n");
  fs.writeFileSync(path.join(ws, "x.log"), "log\n");

  const preview = await p.previewReset(handle, { to: design });
  assert.deepEqual(preview, {
    path: ws,
    discarded: ["u.txt"],
    commits: [{ commit: work, subject: "add work.txt" }],
    detail: { baseCommit: base, resetTo: design, droppedCommits: "1" },
  });
  assert.equal(r.git(["rev-parse", "HEAD"], ws), work, "preview changes nothing");
  assert.deepEqual(await p.reset(handle, { to: design }), preview);
  assert.equal(r.git(["rev-parse", "HEAD"], ws), design);
  assert.equal(r.git(["symbolic-ref", "HEAD"], ws), `refs/heads/transit/${id}`);
  assert.ok(fs.existsSync(path.join(ws, "spec.md")));
  assert.ok(fs.existsSync(path.join(ws, "x.log")), "an ignored file is kept with to");
  assert.equal(fs.existsSync(path.join(ws, "work.txt")), false);

  const full = await p.reset(handle);
  assert.deepEqual(full.discarded, ["x.log"]);
  assert.deepEqual(full.commits, [{ commit: design, subject: "add spec.md" }]);
  assert.equal(fs.existsSync(path.join(ws, "x.log")), false);
});

test("reset to: a malformed commit is invalid-request and an unknown one provider-failed, and nothing changes", async () => {
  const r = repo();
  const p = await GitWorktreeProvider.create({}, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const ws = handle.path;
  commitIn(r, ws, "w.txt");
  fs.writeFileSync(path.join(ws, "u.txt"), "u\n");
  const state = () => ({ head: r.git(["rev-parse", "HEAD"], ws), status: r.git(["status", "--porcelain", "--untracked-files=all"], ws) });
  const before = state();
  for (const to of ["HEAD", "abc", "G".repeat(40)]) {
    await rejectsWith(p.reset(handle, { to }), "invalid-request", /a reset target must be a full commit object name/);
    await rejectsWith(p.previewReset(handle, { to }), "invalid-request");
  }
  const unknown = "fedcba9876543210fedcba9876543210fedcba98";
  const err = await rejectsWith(p.reset(handle, { to: unknown }), "provider-failed");
  assert.equal(err.message, `workspace ${ws} cannot be reset to ${unknown}: it no longer names a commit there`);
  assert.deepEqual(state(), before);
});

test("entryPoint: HEAD and the changed and untracked paths, ignored ones left out", async () => {
  const r = repo();
  fs.appendFileSync(path.join(r.dir, ".git", "info", "exclude"), "*.log\n");
  const p = await GitWorktreeProvider.create({}, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const ws = handle.path;
  const head = r.git(["rev-parse", "HEAD"], ws);
  assert.deepEqual(await p.entryPoint(handle), { commit: head, dirty: [], untrusted: null, snapshot: null, snapshotError: null });
  fs.appendFileSync(path.join(ws, "a.txt"), "more\n");
  fs.writeFileSync(path.join(ws, "n.txt"), "n\n");
  fs.writeFileSync(path.join(ws, "x.log"), "log\n");
  assert.deepEqual(await p.entryPoint(handle), { commit: head, dirty: ["a.txt", "n.txt"], untrusted: null, snapshot: null, snapshotError: null });
  await rejectsWith(p.entryPoint(p.locate({ cardId: card(), stage: "Work" })), "not-provisioned");
});

/** What a read-only git command must leave as it was: the object store, the index, the working tree and every ref. */
function storeState(r: TestRepo, ws: string) {
  return {
    objects: r.git(["count-objects", "-v"], ws),
    status: r.git(["status", "--porcelain=v1", "--untracked-files=all"], ws),
    refs: r.git(["for-each-ref", "--format=%(refname) %(objectname)"], ws),
    head: r.git(["rev-parse", "HEAD"], ws),
  };
}

test("fileCommit: committed bytes name their blob and HEAD; edited and untracked files say why there is no commit; nothing is written", async () => {
  const r = repo();
  const p = await GitWorktreeProvider.create({}, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const ws = handle.path;
  fs.writeFileSync(path.join(ws, "build.md"), "first\n");
  r.git(["add", "build.md"], ws);
  r.git(["commit", "-q", "-m", "build"], ws);
  const c1 = r.git(["rev-parse", "HEAD"], ws);
  const blob = r.git(["rev-parse", "HEAD:build.md"], ws);
  let before = storeState(r, ws);
  assert.deepEqual(await p.fileCommit(handle, "build.md"), { blob, commit: c1, note: null });
  assert.deepEqual(storeState(r, ws), before);

  fs.writeFileSync(path.join(ws, "build.md"), "second\n");
  fs.writeFileSync(path.join(ws, "new.md"), "new\n");
  before = storeState(r, ws);
  assert.deepEqual(await p.fileCommit(handle, "build.md"), {
    blob: r.git(["hash-object", "build.md"], ws),
    commit: null,
    note: "not committed: HEAD holds other content at build.md",
  });
  assert.deepEqual(await p.fileCommit(handle, "new.md"), {
    blob: r.git(["hash-object", "new.md"], ws),
    commit: null,
    note: "not committed: new.md is not in HEAD",
  });
  assert.deepEqual(storeState(r, ws), before);
});

test("readBlob: from the worktree, then after teardown from the checkout, which shares its objects; a commit id is not a blob; nothing is written", async () => {
  const r = repo();
  const p = await GitWorktreeProvider.create({}, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const ws = handle.path;
  fs.writeFileSync(path.join(ws, "build.md"), "first\n");
  r.git(["add", "build.md"], ws);
  r.git(["commit", "-q", "-m", "build"], ws);
  const c1 = r.git(["rev-parse", "HEAD"], ws);
  const blob = r.git(["rev-parse", "HEAD:build.md"], ws);
  const before = storeState(r, ws);
  const checkout = checkoutState(r);

  assert.deepEqual(await p.readBlob(handle, blob), { bytes: Buffer.from("first\n"), from: ws });
  assert.deepEqual(await p.readBlob(handle, c1), {
    missing: [`worktree ${ws}: ${c1} is not a blob`, `checkout ${r.dir}: ${c1} is not a blob`],
  });
  assert.deepEqual(await p.readBlob(handle, "0123456789abcdef0123456789abcdef01234567"), {
    missing: [`worktree ${ws}: does not hold blob 0123456789ab`, `checkout ${r.dir}: does not hold blob 0123456789ab`],
  });
  assert.deepEqual(storeState(r, ws), before);

  assert.equal((await p.teardown(handle)).outcome, "removed");
  assert.deepEqual(await p.readBlob(handle, blob), { bytes: Buffer.from("first\n"), from: r.dir });
  assert.deepEqual(checkoutState(r), checkout);
});
