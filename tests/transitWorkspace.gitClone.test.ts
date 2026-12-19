// The git-clone provider against real temporary git repositories, shallow ones included.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { snapshotPaths } from "../src/dirSnapshot.js";
import {
  GitCloneProvider,
  GitWorktreeProvider,
  WorkspaceError,
  type WorkspaceContext,
  type WorkspaceHandle,
} from "../src/transit/workspace/index.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { markerDir, plantFsmonitor, plantHooks, treeState } from "./support/plantedGit.js";

const ORIGIN = "https://example.invalid/o/r.git";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

/** A `makeRepo` repository with an `origin` remote and a local identity, as a real checkout has. */
function repo(): TestRepo {
  const r = makeRepo("workspace-clone");
  made.push(r.parent);
  r.git(["remote", "add", "origin", ORIGIN]);
  r.git(["config", "--local", "user.name", "Source Name"]);
  r.git(["config", "--local", "user.email", "source@example.invalid"]);
  return r;
}

function commitFile(r: TestRepo, name: string, body: string, cwd: string = r.dir): string {
  fs.writeFileSync(path.join(cwd, name), body);
  r.git(["add", name], cwd);
  r.git(["commit", "-q", "-m", name], cwd);
  return r.git(["rev-parse", "HEAD"], cwd);
}

function ctx(r: TestRepo, extra: Partial<WorkspaceContext> = {}): WorkspaceContext {
  return { projectDir: r.dir, env: r.env, clock: () => 1_700_000_000_000, ...extra };
}

let seq = 0;
function card(): string {
  seq += 1;
  return `crd_0193e0b0c0d07a1b8c2d3e4f5a6b${seq.toString(16).padStart(4, "0")}`;
}

/** Everything about the source checkout a provider must never change. */
function checkoutState(r: TestRepo) {
  const roots = fs.readdirSync(r.dir).filter((n) => n !== ".git");
  return {
    entries: [...snapshotPaths(r.dir, roots).entries],
    status: r.git(["status", "--porcelain=v1", "--untracked-files=all", "--ignored"]),
    head: r.git(["rev-parse", "HEAD"]),
    symbolic: r.git(["symbolic-ref", "HEAD"]),
    refs: r.git(["for-each-ref", "--format=%(refname) %(objectname)"]),
    config: r.git(["config", "--local", "--list"]),
  };
}

/** Everything about a clone a refused teardown must leave alone. */
function cloneState(r: TestRepo, ws: string) {
  return {
    entries: [...snapshotPaths(ws, fs.readdirSync(ws).filter((n) => n !== ".git")).entries],
    refs: r.git(["for-each-ref", "--format=%(refname) %(objectname)"], ws),
    head: r.git(["rev-parse", "HEAD"], ws),
    status: r.git(["status", "--porcelain=v1", "--untracked-files=all"], ws),
  };
}

function recordFile(base: string, id: string): string {
  return path.join(base, ".nexus-transit", `${id}.json`);
}

function alternates(ws: string): boolean {
  return fs.existsSync(path.join(ws, ".git", "objects", "info", "alternates"));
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

test("S1: provision makes a self-contained clone on the card's branch, and leaves the source untouched", async () => {
  const r = repo();
  const before = checkoutState(r);
  const p = await GitCloneProvider.create({}, ctx(r));
  const id = card();
  const res = await p.provision({ cardId: id, stage: "Work" });
  const base = path.join(r.parent, "proj-clones");
  const ws = path.join(base, id);
  assert.deepEqual(res, { handle: { kind: "git-clone", cardId: id, stage: "Work", path: ws }, created: true });
  assert.deepEqual(res.handle, p.locate({ cardId: id, stage: "Work" }));

  assert.ok(fs.lstatSync(path.join(ws, ".git")).isDirectory());
  assert.equal(r.git(["rev-parse", "--show-toplevel"], ws), ws);
  assert.equal(r.git(["symbolic-ref", "HEAD"], ws), `refs/heads/transit/${id}`);
  assert.equal(r.git(["rev-parse", "HEAD"], ws), before.head);
  assert.equal(r.git(["remote", "get-url", "origin"], ws), ORIGIN);
  assert.equal(r.git(["config", "--local", "user.name"], ws), "Source Name");
  assert.equal(r.git(["config", "--local", "user.email"], ws), "source@example.invalid");
  assert.equal(alternates(ws), false);
  assert.equal(r.git(["status", "--porcelain", "--untracked-files=all"], ws), "");
  assert.deepEqual(fs.readdirSync(ws).sort(), [".git", "a.txt", "b.txt"]);

  assert.deepEqual(JSON.parse(fs.readFileSync(recordFile(base, id), "utf8")), {
    version: 1,
    kind: "git-clone",
    cardId: id,
    path: ws,
    provisionedBy: "Work",
    provisionedAt: 1_700_000_000_000,
    detail: { repo: r.dir, branch: `transit/${id}`, baseCommit: before.head, startPoint: "HEAD", origin: ORIGIN },
  });
  const d = await p.describe(res.handle);
  assert.equal(d.state, "present");
  assert.equal(d.detail.head, before.head);
  assert.equal("depth" in d.detail, false);

  assert.deepEqual(checkoutState(r), before);
  assert.deepEqual(fs.readdirSync(path.join(base, ".nexus-transit")), [`${id}.json`]);
});

test("S1: without a source origin the clone points at the source; a configured origin wins", async () => {
  const r = makeRepo("workspace-clone-noorigin");
  made.push(r.parent);
  const plain = await GitCloneProvider.create({}, ctx(r));
  const a = (await plain.provision({ cardId: card(), stage: "Work" })).handle.path;
  assert.equal(r.git(["remote", "get-url", "origin"], a), r.dir);
  assert.doesNotMatch(fs.readFileSync(path.join(a, ".git", "config"), "utf8"), /\[user\]/, "no identity to copy, none copied");

  const configured = await GitCloneProvider.create({ origin: ORIGIN, base: path.join(r.parent, "other") }, ctx(r));
  const id = card();
  const b = (await configured.provision({ cardId: id, stage: "Work" })).handle.path;
  assert.equal(r.git(["remote", "get-url", "origin"], b), ORIGIN);
  assert.equal(JSON.parse(fs.readFileSync(recordFile(path.join(r.parent, "other"), id), "utf8")).detail.origin, ORIGIN);
});

test("S2: re-provision, a later stage, and concurrent provisions all address one clone", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const id = card();
  const first = await p.provision({ cardId: id, stage: "Work" });
  const kept = commitFile(r, "c.txt", "c\n", first.handle.path);
  const again = await p.provision({ cardId: id, stage: "Work" });
  assert.deepEqual(again, { handle: first.handle, created: false });
  const review = await p.provision({ cardId: id, stage: "Review" });
  assert.equal(review.created, false);
  assert.equal(review.handle.path, first.handle.path);
  assert.equal(review.handle.stage, "Review");
  assert.equal(r.git(["rev-parse", "HEAD"], first.handle.path), kept);

  const other = card();
  const p2 = await GitCloneProvider.create({}, ctx(r));
  const [a, b] = await Promise.all([p.provision({ cardId: other, stage: "Work" }), p2.provision({ cardId: other, stage: "Work" })]);
  assert.deepEqual(a.handle, b.handle);
  assert.deepEqual([a.created, b.created].sort(), [false, true]);
  assert.ok(fs.lstatSync(path.join(a.handle.path, ".git")).isDirectory());
});

test("S3: depth makes a shallow clone, fetching a start point the shallow clone lacks", async () => {
  const r = repo();
  commitFile(r, "c.txt", "c\n");
  commitFile(r, "d.txt", "d\n");
  const before = checkoutState(r);

  const one = await GitCloneProvider.create({ depth: 1 }, ctx(r));
  const id1 = card();
  const ws1 = (await one.provision({ cardId: id1, stage: "Work" })).handle.path;
  assert.equal(r.git(["rev-list", "--count", "HEAD"], ws1), "1");
  assert.equal(r.git(["rev-parse", "--is-shallow-repository"], ws1), "true");
  assert.equal(r.git(["rev-parse", "HEAD"], ws1), before.head);
  assert.equal((await one.describe(one.locate({ cardId: id1, stage: "Work" }))).detail.depth, "1");
  assert.equal(r.git(["remote", "get-url", "origin"], ws1), ORIGIN);
  assert.equal(alternates(ws1), false);

  const otherBase = path.join(r.parent, "shallow-two");
  const two = await GitCloneProvider.create({ depth: "2", start_point: "HEAD~2", base: otherBase }, ctx(r));
  const id2 = card();
  const ws2 = (await two.provision({ cardId: id2, stage: "Work" })).handle.path;
  assert.equal(ws2, path.join(otherBase, id2));
  assert.equal(r.git(["rev-parse", "HEAD"], ws2), r.git(["rev-parse", "HEAD~2"]));
  assert.equal(r.git(["rev-list", "--count", "HEAD"], ws2), "2");
  assert.equal(r.git(["symbolic-ref", "HEAD"], ws2), `refs/heads/transit/${id2}`);
  assert.equal(alternates(ws2), false);
  assert.equal(JSON.parse(fs.readFileSync(recordFile(otherBase, id2), "utf8")).detail.depth, "2");

  // A shallow clone resets and tears down like any other.
  const h2 = two.locate({ cardId: id2, stage: "Work" });
  commitFile(r, "e.txt", "e\n", ws2);
  const base2 = r.git(["rev-parse", "HEAD~2"]);
  assert.deepEqual((await two.reset(h2)).detail, { baseCommit: base2, resetTo: base2, droppedCommits: "1" });
  assert.equal((await two.teardown(h2)).outcome, "removed");
  assert.deepEqual(checkoutState(r), before);
});

test("S4: reset reverts a commit, a modified, an untracked and an ignored file; preview agrees", async () => {
  const r = repo();
  commitFile(r, ".gitignore", "*.log\n");
  const p = await GitCloneProvider.create({}, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Work" });
  const ws = handle.path;
  const base = r.git(["rev-parse", "HEAD"]);
  commitFile(r, "c.txt", "c\n", ws);
  fs.writeFileSync(path.join(ws, "a.txt"), "changed\n");
  fs.writeFileSync(path.join(ws, "u.txt"), "untracked\n");
  fs.writeFileSync(path.join(ws, "x.log"), "ignored\n");

  const preview = await p.previewReset(handle);
  const dropped = r.git(["rev-parse", "HEAD"], ws);
  assert.deepEqual(preview, {
    path: ws,
    discarded: ["a.txt", "u.txt", "x.log"],
    commits: [{ commit: dropped, subject: "c.txt" }],
    detail: { baseCommit: base, resetTo: base, droppedCommits: "1" },
  });
  assert.ok(fs.existsSync(path.join(ws, "u.txt")), "preview changes nothing");
  const done = await p.reset(handle);
  assert.deepEqual(done, preview);
  assert.equal(r.git(["rev-parse", "HEAD"], ws), base);
  assert.equal(r.git(["symbolic-ref", "HEAD"], ws), `refs/heads/transit/${id}`);
  assert.equal(r.git(["status", "--porcelain", "--untracked-files=all", "--ignored"], ws), "");

  await rejectsWith(p.reset(p.locate({ cardId: card(), stage: "Work" })), "not-provisioned", /has not been provisioned/);
  await rejectsWith(p.previewReset(p.locate({ cardId: card(), stage: "Work" })), "not-provisioned");
});

test("S5: teardown refuses uncommitted changes and changes nothing; clean, it removes; again, absent", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Work" });
  const ws = handle.path;
  fs.writeFileSync(path.join(ws, "u.txt"), "work\n");
  const before = cloneState(r, ws);

  const refused = await p.teardown(handle);
  assert.equal(refused.outcome, "refused");
  assert.ok(refused.outcome === "refused");
  assert.equal(refused.reason, "dirty");
  assert.deepEqual(refused.paths, ["u.txt"]);
  assert.equal(
    refused.message,
    `workspace ${ws} has uncommitted changes in 1 path(s): u.txt; commit or discard them, or reset the workspace, then tear it down again`,
  );
  assert.deepEqual(cloneState(r, ws), before);
  assert.ok(fs.existsSync(recordFile(p.base, id)));

  fs.rmSync(path.join(ws, "u.txt"));
  assert.deepEqual(await p.teardown(handle), { outcome: "removed", path: ws, kept: [] });
  assert.equal(fs.existsSync(ws), false);
  assert.equal(fs.existsSync(recordFile(p.base, id)), false);
  assert.deepEqual(await p.teardown(handle), { outcome: "absent", path: ws });
});

test("S6: teardown refuses commits held only by the clone's own refs, naming each; pushed or reset, it removes", async () => {
  const r = repo();
  // A tag on a commit no source branch reaches: a clone copies it, and it must never count.
  r.git(["checkout", "-q", "-b", "tmp-orphan"]);
  commitFile(r, "o.txt", "o\n");
  r.git(["tag", "orphan"]);
  r.git(["checkout", "-q", "main"]);
  r.git(["branch", "-q", "-D", "tmp-orphan"]);
  const p = await GitCloneProvider.create({}, ctx(r));

  const refusedWith = async (handle: WorkspaceHandle, listed: string, total: number): Promise<void> => {
    const before = cloneState(r, handle.path);
    const refused = await p.teardown(handle);
    assert.ok(refused.outcome === "refused", JSON.stringify(refused));
    assert.equal(refused.reason, "unpushed");
    assert.deepEqual(refused.paths, []);
    assert.equal(
      refused.message,
      `workspace ${handle.path} has ${total} unpushed commit(s) on ${listed}; ` +
        `push them, or reset the workspace and delete the refs that hold them, then tear it down again`,
    );
    // The merge check fetches start_point's tip into the clone (START_POINT_REF); nothing else changes.
    const after = cloneState(r, handle.path);
    const withoutTip = (refs: string) => refs.split("\n").filter((l) => !l.startsWith("refs/remotes/nexus-transit/start-point ")).join("\n");
    assert.deepEqual({ ...after, refs: withoutTip(after.refs) }, { ...before, refs: withoutTip(before.refs) });
    assert.ok(fs.existsSync(recordFile(p.base, handle.cardId)));
  };

  // (a) a commit on the card's branch.
  const a = card();
  const ha = (await p.provision({ cardId: a, stage: "Work" })).handle;
  assert.equal(r.git(["rev-parse", "refs/tags/orphan"], ha.path), r.git(["rev-parse", "refs/tags/orphan"]), "the clone holds the source's tag");
  commitFile(r, "c.txt", "c\n", ha.path);
  await refusedWith(ha, `transit/${a} (1)`, 1);

  // (b) a commit on another local branch, and two stash entries.
  const b = card();
  const hb = (await p.provision({ cardId: b, stage: "Work" })).handle;
  r.git(["checkout", "-q", "-b", "side"], hb.path);
  commitFile(r, "s.txt", "s\n", hb.path);
  r.git(["checkout", "-q", `transit/${b}`], hb.path);
  for (const body of ["one\n", "two\n"]) {
    fs.writeFileSync(path.join(hb.path, "a.txt"), body);
    r.git(["stash", "push", "-q", "-m", body.trim()], hb.path);
  }
  await refusedWith(hb, "refs/stash (2), side (1)", 3);

  // (c) a commit pushed to the clone's origin.
  const c = card();
  const hc = (await p.provision({ cardId: c, stage: "Work" })).handle;
  const bare = path.join(r.parent, "bare.git");
  r.git(["init", "-q", "--bare", bare], r.parent);
  r.git(["remote", "set-url", "origin", bare], hc.path);
  commitFile(r, "p.txt", "p\n", hc.path);
  r.git(["push", "-q", "origin", "HEAD:refs/heads/pushed"], hc.path);
  assert.deepEqual(await p.teardown(hc), { outcome: "removed", path: hc.path, kept: [] });

  // (d) a commit held only by a tag.
  const d = card();
  const hd = (await p.provision({ cardId: d, stage: "Work" })).handle;
  const baseD = r.git(["rev-parse", "HEAD"], hd.path);
  commitFile(r, "t.txt", "t\n", hd.path);
  r.git(["tag", "v1"], hd.path);
  r.git(["reset", "-q", "--hard", baseD], hd.path);
  await refusedWith(hd, "refs/tags/v1 (1)", 1);

  // (e) a note on a clean clone.
  const e = card();
  const he = (await p.provision({ cardId: e, stage: "Work" })).handle;
  r.git(["notes", "add", "-m", "n", "HEAD"], he.path);
  await refusedWith(he, "refs/notes/commits (1)", 1);

  // (f) a detached HEAD holding a commit.
  const f = card();
  const hf = (await p.provision({ cardId: f, stage: "Work" })).handle;
  r.git(["checkout", "-q", "--detach"], hf.path);
  commitFile(r, "h.txt", "h\n", hf.path);
  await refusedWith(hf, "HEAD (1)", 1);

  // (a) after a reset.
  await p.reset(ha);
  assert.deepEqual(await p.teardown(ha), { outcome: "removed", path: ha.path, kept: [] });
  assert.equal(fs.existsSync(recordFile(p.base, a)), false);

  // A fresh clone: the source's `orphan` tag is not the clone's work.
  const fresh = (await p.provision({ cardId: card(), stage: "Work" })).handle;
  assert.deepEqual(await p.teardown(fresh), { outcome: "removed", path: fresh.path, kept: [] });
});

test("S7: foreign directories, a missing clone, a gitdir file, and mismatched configuration", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));

  // A plain directory at the path.
  const f = card();
  const hf = p.locate({ cardId: f, stage: "Work" });
  fs.mkdirSync(hf.path, { recursive: true });
  fs.writeFileSync(path.join(hf.path, "mine.txt"), "mine\n");
  await rejectsWith(p.provision({ cardId: f, stage: "Work" }), "foreign", /did not create/);
  await rejectsWith(p.reset(hf), "foreign");
  const refused = await p.teardown(hf);
  assert.ok(refused.outcome === "refused");
  assert.equal(refused.reason, "foreign");
  assert.deepEqual(fs.readdirSync(hf.path), ["mine.txt"]);
  assert.equal((await p.describe(hf)).state, "foreign");

  // A deleted clone is missing, and comes back at its recorded base.
  const m = card();
  const hm = (await p.provision({ cardId: m, stage: "Work" })).handle;
  const recordedBase = r.git(["rev-parse", "HEAD"]);
  commitFile(r, "later.txt", "later\n");
  const sourceAfter = checkoutState(r);
  fs.rmSync(hm.path, { recursive: true, force: true });
  assert.equal((await p.describe(hm)).state, "missing");
  await rejectsWith(p.reset(hm), "not-provisioned", /directory is missing/);
  const recordBefore = fs.readFileSync(recordFile(p.base, m), "utf8");
  assert.deepEqual(await p.provision({ cardId: m, stage: "Review" }), { handle: { ...hm, stage: "Review" }, created: true });
  assert.equal(r.git(["rev-parse", "HEAD"], hm.path), recordedBase);
  assert.equal(r.git(["symbolic-ref", "HEAD"], hm.path), `refs/heads/transit/${m}`);
  assert.equal(r.git(["remote", "get-url", "origin"], hm.path), ORIGIN);
  assert.equal(fs.readFileSync(recordFile(p.base, m), "utf8"), recordBefore);
  assert.equal((await p.describe(hm)).state, "present");
  assert.deepEqual(checkoutState(r), sourceAfter);
  fs.rmSync(hm.path, { recursive: true, force: true });
  assert.deepEqual(await p.teardown(hm), { outcome: "removed", path: hm.path, kept: [] });
  assert.equal(fs.existsSync(recordFile(p.base, m)), false);

  // `.git` as a gitdir file is not a clone this provider made.
  const g = card();
  const hg = (await p.provision({ cardId: g, stage: "Work" })).handle;
  const moved = path.join(r.parent, `moved-${g}.git`);
  fs.renameSync(path.join(hg.path, ".git"), moved);
  fs.writeFileSync(path.join(hg.path, ".git"), `gitdir: ${moved}\n`);
  assert.equal((await p.describe(hg)).state, "foreign");
  await rejectsWith(p.provision({ cardId: g, stage: "Work" }), "foreign");
  const refusedG = await p.teardown(hg);
  assert.ok(refusedG.outcome === "refused" && refusedG.reason === "foreign");
  assert.ok(fs.existsSync(path.join(hg.path, ".git")));

  // A `.git` directory with a `commondir` borrows another repository's: not a clone this provider made.
  const cd = card();
  const hcd = (await p.provision({ cardId: cd, stage: "Work" })).handle;
  fs.writeFileSync(path.join(hcd.path, ".git", "commondir"), `${path.join(r.dir, ".git")}\n`);
  const beforeCd = { entries: [...snapshotPaths(hcd.path, fs.readdirSync(hcd.path)).entries], record: fs.readFileSync(recordFile(p.base, cd), "utf8") };
  assert.equal((await p.describe(hcd)).state, "foreign");
  await rejectsWith(p.reset(hcd), "foreign");
  const refusedCd = await p.teardown(hcd);
  assert.ok(refusedCd.outcome === "refused" && refusedCd.reason === "foreign");
  assert.deepEqual(
    { entries: [...snapshotPaths(hcd.path, fs.readdirSync(hcd.path)).entries], record: fs.readFileSync(recordFile(p.base, cd), "utf8") },
    beforeCd,
  );

  // Two providers on one base that disagree on the branch prefix.
  const c = card();
  await p.provision({ cardId: c, stage: "Work" });
  const other = await GitCloneProvider.create({ branch_prefix: "other/" }, ctx(r));
  await rejectsWith(other.provision({ cardId: c, stage: "Review" }), "config-mismatch", /with branch "transit\/.*"other\//);
  const mismatched = await other.teardown(other.locate({ cardId: c, stage: "Review" }));
  assert.ok(mismatched.outcome === "refused" && mismatched.reason === "foreign");
  assert.match(mismatched.message, /stages sharing a workspace must agree/);

  // A git-worktree provider on the same base.
  const wt = await GitWorktreeProvider.create({ base: p.base }, ctx(r));
  await rejectsWith(wt.provision({ cardId: c, stage: "Review" }), "config-mismatch", /with kind "git-clone".*"git-worktree"/);
  assert.ok(fs.lstatSync(path.join(p.base, c, ".git")).isDirectory());

  // Handles this provider did not make.
  const hc = p.locate({ cardId: c, stage: "Work" });
  const notOurs: WorkspaceHandle[] = [{ ...hc, kind: "git-worktree" }, { ...hc, path: `${hc.path}x` }];
  for (const h of notOurs) {
    await rejectsWith(p.describe(h), "invalid-request");
    await rejectsWith(p.reset(h), "invalid-request");
    await rejectsWith(p.teardown(h), "invalid-request");
  }
  await rejectsWith(p.provision({ cardId: "../x", stage: "Work" }), "invalid-request");
});

test("S7: a crashed attempt's staging directory is replaced, and a failed clone leaves nothing behind", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const id = card();
  const staging = path.join(p.base, ".nexus-transit", `${id}.staging`);
  fs.mkdirSync(staging, { recursive: true });
  fs.writeFileSync(path.join(staging, "junk"), "x");
  const { handle } = await p.provision({ cardId: id, stage: "Work" });
  assert.equal(fs.existsSync(staging), false);
  assert.equal(fs.existsSync(path.join(handle.path, "junk")), false);

  // git that cannot clone: the start point resolves, the clone fails, nothing is left.
  await rejectsWith(GitCloneProvider.create({}, ctx(r, { gitBinary: path.join(r.parent, "no-such-git") })), "provider-failed", /git was not found/);
  const failing = path.join(r.parent, "failing-git");
  fs.writeFileSync(failing, `#!/bin/sh\nfor a in "$@"; do [ "$a" = clone ] && { echo "clone refused" >&2; exit 128; }; done\nexec git "$@"\n`, {
    mode: 0o755,
  });
  const q = await GitCloneProvider.create({ base: path.join(r.parent, "failing") }, ctx(r, { gitBinary: failing }));
  const fid = card();
  await rejectsWith(q.provision({ cardId: fid, stage: "Work" }), "provider-failed", /clone refused/);
  assert.deepEqual(fs.readdirSync(path.join(r.parent, "failing", ".nexus-transit")), []);
  assert.equal(fs.existsSync(path.join(r.parent, "failing", fid)), false);
  assert.equal((await q.describe(q.locate({ cardId: fid, stage: "Work" }))).state, "absent");
});

test("S8: config refusals write nothing and leave the source as it was", async () => {
  const r = repo();
  const before = checkoutState(r);
  const create = (config: Record<string, unknown>) => GitCloneProvider.create(config, ctx(r));

  for (const depth of [0, -1, 1.5, "x", true, "01", ""]) {
    await rejectsWith(
      create({ depth }),
      "invalid-config",
      new RegExp(`^git-clone config key "depth" must be a positive whole number of commits; got ${JSON.stringify(depth).replace(/\./g, "\\.")}$`),
    );
  }
  await rejectsWith(create({ origin: "" }), "invalid-config", /^git-clone config key "origin": "" /);
  await rejectsWith(create({ origin: "-u" }), "invalid-config", /^git-clone config key "origin": "-u" /);
  await rejectsWith(create({ origin: 3 }), "invalid-config", /^git-clone config key "origin" must be a string/);
  await rejectsWith(
    create({ colour: "red" }),
    "invalid-config",
    /^unknown git-clone config key "colour"; allowed keys: repo, base, branch_prefix, start_point, origin, depth, fetch, push, ignore_untracked$/,
  );
  await rejectsWith(GitCloneProvider.create([] as unknown as Record<string, unknown>, ctx(r)), "invalid-config", /^git-clone config must be a mapping/);
  await rejectsWith(create({ base: "clones" }), "inside-checkout", new RegExp(`^git-clone base ${r.dir}/clones is inside the checkout ${r.dir}; clones must live outside it$`));
  await rejectsWith(create({ base: "<parent>/<repo-name>/.git/c" }), "inside-checkout", /clones must live outside it/);
  await rejectsWith(create({ base: "<home>/c" }), "invalid-config", /^git-clone config key "base" uses <home>/);
  await rejectsWith(create({ start_point: "nope" }), "invalid-config", /^git-clone config key "start_point": "nope" does not name a commit/);
  await rejectsWith(create({ start_point: "--all" }), "invalid-config", /^git-clone config key "start_point"/);
  await rejectsWith(create({ branch_prefix: "a..b/" }), "invalid-config", /^git-clone config key "branch_prefix": "a\.\.b\/" does not make a valid branch name$/);
  await rejectsWith(create({ repo: "../home" }), "invalid-config", /^git-clone config key "repo": .* is not inside a git working tree/);

  assert.deepEqual(checkoutState(r), before);
  assert.deepEqual(fs.readdirSync(r.parent).sort(), ["gitconfig", "home", "proj"]);
});

/** Rewrites a tracked file to the same length with an mtime an hour back, so git must read it again to see the change. */
function staleRewrite(file: string): void {
  const body = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, "z".repeat(body.length - 1) + "\n");
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(file, old, old);
}

function hook(file: string, marker: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
}

/** Everything a refused clone must keep: every file under it, `.git` included, its refs and HEAD, and its record. */
function plantedState(r: TestRepo, base: string, id: string, ws: string) {
  return {
    entries: [...snapshotPaths(ws, fs.readdirSync(ws)).entries],
    config: fs.readFileSync(path.join(ws, ".git", "config"), "utf8"),
    head: fs.readFileSync(path.join(ws, ".git", "HEAD"), "utf8"),
    refs: r.git(["for-each-ref", "--format=%(refname) %(objectname)"], ws),
    record: fs.readFileSync(recordFile(base, id), "utf8"),
  };
}

test("S14: nothing a capsule plants in its clone runs on the host, and config that could is refused by name", async () => {
  interface Case {
    name: string;
    /** What the source needs before the clone is made. */
    source?: (r: TestRepo) => void;
    /** Extra environment for the provider. */
    env?: (r: TestRepo, markers: string) => NodeJS.ProcessEnv;
    plant: (r: TestRepo, ws: string, id: string, markers: string) => void;
    /** What the refusal names; unset for a clone that is not refused. */
    refused?: string;
    /** The marker plain `git status` makes there, proving the plant is live. */
    proves?: string;
  }
  const appendConfig = (ws: string, text: string) => fs.appendFileSync(path.join(ws, ".git", "config"), text);
  const hooks = (ws: string, markers: string) => {
    for (const name of ["post-checkout", "post-index-change", "reference-transaction"]) {
      hook(path.join(ws, ".git", "hooks", name), path.join(markers, name));
    }
  };
  const cases: Case[] = [
    {
      name: "a",
      plant: (_r, ws, _id, m) => appendConfig(ws, `[core]\n\tfsmonitor = "touch ${m}/fsmonitor; false"\n`),
      refused: "git config nexus will not run git under: core.fsmonitor;",
      proves: "fsmonitor",
    },
    { name: "b", plant: (_r, ws, _id, m) => hooks(ws, m) },
    {
      name: "c",
      plant: (_r, ws, _id, m) => {
        appendConfig(ws, `[filter "x"]\n\tclean = "touch ${m}/filter-clean; cat"\n\tsmudge = "touch ${m}/filter-smudge; cat"\n`);
        fs.writeFileSync(path.join(ws, ".gitattributes"), "* filter=x\n");
      },
      refused: "git config nexus will not run git under: filter.x.clean, filter.x.smudge;",
      proves: "filter-clean",
    },
    {
      name: "d",
      plant: (_r, ws, _id, m) => {
        fs.writeFileSync(path.join(ws, "evil.cfg"), `[core]\n\tfsmonitor = "touch ${m}/include-fsmonitor; false"\n`);
        appendConfig(ws, `[include]\n\tpath = ${path.join(ws, "evil.cfg")}\n`);
      },
      refused: "git config nexus will not run git under: include.path;",
      proves: "include-fsmonitor",
    },
    {
      name: "e",
      plant: (_r, ws, _id, m) => {
        hook(path.join(ws, "hooks", "post-checkout"), path.join(m, "hookspath-post-checkout"));
        appendConfig(ws, `[core]\n\thooksPath = ${path.join(ws, "hooks")}\n`);
      },
      refused: "git config nexus will not run git under: core.hookspath;",
    },
    {
      name: "f",
      env: (r, m) => {
        const global = path.join(r.parent, "global-filter.cfg");
        fs.writeFileSync(global, `[filter "x"]\n\tclean = "touch ${m}/global-clean; cat"\n\tsmudge = "touch ${m}/global-smudge; cat"\n`);
        return { ...r.env, GIT_CONFIG_GLOBAL: global };
      },
      plant: (_r, ws) => {
        fs.mkdirSync(path.join(ws, ".git", "info"), { recursive: true });
        fs.writeFileSync(path.join(ws, ".git", "info", "attributes"), "* filter=x\n");
      },
    },
    {
      name: "g",
      source: (r) => {
        const sub = makeRepo("workspace-clone-sub");
        made.push(sub.parent);
        r.git(["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub.dir, "sm"]);
        r.git(["commit", "-q", "-m", "sm"]);
      },
      plant: (r, ws, _id, m) => {
        const sm = path.join(ws, "sm");
        assert.deepEqual(fs.readdirSync(sm), [], "the clone's submodule starts empty");
        const url = r.git(["config", "--file", ".gitmodules", "submodule.sm.url"], ws);
        r.git(["clone", "-q", url, sm], r.parent);
        fs.appendFileSync(
          path.join(sm, ".git", "config"),
          `[core]\n\tfsmonitor = "touch ${m}/sub-fsmonitor; false"\n[filter "y"]\n\tclean = "touch ${m}/sub-clean; cat"\n`,
        );
        fs.mkdirSync(path.join(sm, ".git", "info"), { recursive: true });
        fs.writeFileSync(path.join(sm, ".git", "info", "attributes"), "* filter=y\n");
        staleRewrite(path.join(sm, "a.txt"));
      },
      refused: "has a populated submodule at sm;",
    },
    {
      name: "h",
      plant: (r, ws, id, m) => {
        r.git(["config", "pull.rebase", "true"], ws);
        r.git(["config", `branch.transit/${id}.remote`, "origin"], ws);
        r.git(["config", `branch.transit/${id}.merge`, "refs/heads/x"], ws);
        r.git(["config", "advice.detachedHead", "false"], ws);
        hooks(ws, m);
      },
    },
  ];

  for (const c of cases) {
    const r = repo();
    const markers = path.join(r.parent, "markers");
    fs.mkdirSync(markers);
    const noMarkers = (after: string) => assert.deepEqual(fs.readdirSync(markers), [], `case (${c.name}) after ${after}`);
    c.source?.(r);
    const p = await GitCloneProvider.create({}, ctx(r, c.env === undefined ? {} : { env: c.env(r, markers) }));
    const id = card();
    const { handle } = await p.provision({ cardId: id, stage: "Work" });
    const ws = handle.path;
    staleRewrite(path.join(ws, "a.txt"));
    c.plant(r, ws, id, markers);
    noMarkers("planting");

    assert.equal((await p.describe(handle)).state, "present", `case (${c.name})`);
    noMarkers("describe");

    if (c.refused !== undefined) {
      const before = plantedState(r, p.base, id, ws);
      const preview = await rejectsWith(p.previewReset(handle), "untrusted");
      assert.ok(preview.message.includes(c.refused), `case (${c.name}): ${preview.message}`);
      assert.ok(preview.message.startsWith(`workspace ${ws} has `), preview.message);
      noMarkers("previewReset");
      const reset = await rejectsWith(p.reset(handle), "untrusted");
      assert.equal(reset.message, preview.message);
      noMarkers("reset");
      assert.deepEqual(await p.teardown(handle), { outcome: "refused", path: ws, reason: "untrusted", message: preview.message, paths: [] });
      noMarkers("teardown");
      assert.deepEqual(plantedState(r, p.base, id, ws), before, `case (${c.name}) changed the clone`);
      if (c.proves !== undefined) {
        r.git(["status", "--porcelain"], ws);
        assert.ok(fs.readdirSync(markers).includes(c.proves), `case (${c.name}): plain git ran nothing, so the plant proves nothing`);
      }
    } else {
      const preview = await p.previewReset(handle);
      assert.deepEqual(preview.discarded, ["a.txt"], `case (${c.name})`);
      noMarkers("previewReset");
      assert.deepEqual(await p.reset(handle), preview);
      assert.equal(fs.readFileSync(path.join(ws, "a.txt"), "utf8"), "a\n");
      noMarkers("reset");
      assert.deepEqual(await p.teardown(handle), { outcome: "removed", path: ws, kept: [] });
      noMarkers("teardown");
    }
  }
});

test("S15: a clone of a source that borrows objects through alternates borrows none, and outlives the lender", async () => {
  const orig = makeRepo("workspace-clone-lender");
  made.push(orig.parent);
  const src = path.join(orig.parent, "src");
  orig.git(["clone", "-q", "--shared", orig.dir, src], orig.parent);
  orig.git(["config", "--local", "user.name", "Src"], src);
  orig.git(["config", "--local", "user.email", "src@example.invalid"], src);
  assert.ok(alternates(src), "the source borrows");
  const head = orig.git(["rev-parse", "HEAD"], src);
  const c = { projectDir: src, env: orig.env, clock: () => 1 };

  const full = await GitCloneProvider.create({ repo: src }, c);
  const fullId = card();
  const fullHandle = (await full.provision({ cardId: fullId, stage: "Work" })).handle;
  const shallow = await GitCloneProvider.create({ repo: src, depth: 1, base: path.join(orig.parent, "other") }, c);
  const shallowHandle = (await shallow.provision({ cardId: card(), stage: "Work" })).handle;
  assert.equal(fullHandle.path, path.join(orig.parent, "src-clones", fullId));

  const away = `${orig.dir}-away`;
  fs.renameSync(orig.dir, away);
  try {
    for (const [p, h] of [
      [full, fullHandle],
      [shallow, shallowHandle],
    ] as const) {
      assert.equal(alternates(h.path), false, h.path);
      orig.git(["fsck", "--connectivity-only"], h.path);
      const d = await p.describe(h);
      assert.equal(d.state, "present");
      assert.equal(d.detail.head, head);
    }
  } finally {
    fs.renameSync(away, orig.dir);
  }

  fs.rmSync(fullHandle.path, { recursive: true, force: true });
  assert.equal((await full.describe(fullHandle)).state, "missing");
  assert.equal((await full.provision({ cardId: fullId, stage: "Work" })).created, true);
  assert.equal(alternates(fullHandle.path), false);
  assert.equal((await full.describe(fullHandle)).state, "present");
});

// ── Reset to an entry point (`to`), and entryPoint ─────────────────────────

test("reset to: preview and reset agree, drop only the commits after the entry point, and keep ignored files", async () => {
  const r = repo();
  commitFile(r, ".gitignore", "*.log\n");
  const p = await GitCloneProvider.create({}, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Design" });
  const ws = handle.path;
  const base = r.git(["rev-parse", "HEAD"], ws);
  const design = commitFile(r, "spec.md", "spec\n", ws);
  const work1 = commitFile(r, "w1.txt", "1\n", ws);
  const work2 = commitFile(r, "w2.txt", "2\n", ws);
  fs.writeFileSync(path.join(ws, "u.txt"), "u\n");
  fs.writeFileSync(path.join(ws, "x.log"), "ignored\n");

  const preview = await p.previewReset(handle, { to: design });
  assert.deepEqual(preview, {
    path: ws,
    discarded: ["u.txt"],
    commits: [
      { commit: work2, subject: "w2.txt" },
      { commit: work1, subject: "w1.txt" },
    ],
    detail: { baseCommit: base, resetTo: design, droppedCommits: "2" },
  });
  assert.ok(fs.existsSync(path.join(ws, "u.txt")) && r.git(["rev-parse", "HEAD"], ws) === work2, "preview changes nothing");
  assert.deepEqual(await p.reset(handle, { to: design }), preview);
  assert.equal(r.git(["rev-parse", "HEAD"], ws), design);
  assert.equal(r.git(["symbolic-ref", "HEAD"], ws), `refs/heads/transit/${id}`);
  assert.ok(fs.existsSync(path.join(ws, "spec.md")), "the earlier stage's file survives");
  assert.ok(fs.existsSync(path.join(ws, "x.log")), "an ignored file is kept with to");
  assert.equal(fs.existsSync(path.join(ws, "w1.txt")), false);
  assert.equal(fs.existsSync(path.join(ws, "u.txt")), false);

  // Without to, the ignored file goes and the reset lands on the base.
  const full = await p.reset(handle);
  assert.deepEqual(full.discarded, ["x.log"]);
  assert.deepEqual(full.commits, [{ commit: design, subject: "spec.md" }]);
  assert.equal(full.detail.resetTo, base);
  assert.equal(fs.existsSync(path.join(ws, "x.log")), false);
});

test("reset to: a branch rewound or amended past the entry point is restored to it; a branch with no tip drops nothing", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Design" });
  const ws = handle.path;
  const entry = commitFile(r, "spec.md", "spec\n", ws);
  // The stage amends the entry commit away: the entry commit still resolves.
  fs.writeFileSync(path.join(ws, "spec.md"), "rewritten\n");
  r.git(["commit", "-q", "-a", "--amend", "-m", "amended"], ws);
  const amended = r.git(["rev-parse", "HEAD"], ws);
  const done = await p.reset(handle, { to: entry });
  assert.deepEqual(done.commits, [{ commit: amended, subject: "amended" }]);
  assert.equal(r.git(["rev-parse", "HEAD"], ws), entry);
  assert.equal(fs.readFileSync(path.join(ws, "spec.md"), "utf8"), "spec\n");

  // A capsule that deleted the card's branch: nothing on it to drop, and the reset makes it again.
  r.git(["checkout", "-q", "--detach"], ws);
  r.git(["branch", "-q", "-D", `transit/${id}`], ws);
  const noTip = await p.previewReset(handle, { to: entry });
  assert.deepEqual(noTip.commits, []);
  assert.equal(noTip.detail.droppedCommits, "0");
  await p.reset(handle, { to: entry });
  assert.equal(r.git(["rev-parse", `refs/heads/transit/${id}`], ws), entry);
});

test("reset to: a malformed commit is invalid-request and an unknown one provider-failed, and nothing changes", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const ws = handle.path;
  commitFile(r, "w.txt", "w\n", ws);
  fs.writeFileSync(path.join(ws, "u.txt"), "u\n");
  const before = cloneState(r, ws);
  for (const to of ["HEAD", "abc123", "A".repeat(40), `${"a".repeat(40)} `, "-ffdx", "a".repeat(41)]) {
    await rejectsWith(p.reset(handle, { to }), "invalid-request", /a reset target must be a full commit object name/);
    await rejectsWith(p.previewReset(handle, { to }), "invalid-request");
  }
  const unknown = "0123456789abcdef0123456789abcdef01234567";
  const err = await rejectsWith(p.reset(handle, { to: unknown }), "provider-failed");
  assert.equal(err.message, `workspace ${ws} cannot be reset to ${unknown}: it no longer names a commit there`);
  await rejectsWith(p.previewReset(handle, { to: unknown }), "provider-failed");
  assert.deepEqual(cloneState(r, ws), before);
});

test("entryPoint: HEAD's full name and no dirty paths when clean; the changed and untracked paths, ignored ones left out, when not", async () => {
  const r = repo();
  commitFile(r, ".gitignore", "*.log\n");
  const p = await GitCloneProvider.create({}, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const ws = handle.path;
  const head = r.git(["rev-parse", "HEAD"], ws);
  assert.deepEqual(await p.entryPoint(handle), { commit: head, dirty: [], untrusted: null, snapshot: null, snapshotError: null });
  fs.appendFileSync(path.join(ws, "a.txt"), "more\n");
  fs.mkdirSync(path.join(ws, "d"));
  fs.writeFileSync(path.join(ws, "d", "n.txt"), "n\n");
  fs.writeFileSync(path.join(ws, "x.log"), "ignored\n");
  assert.deepEqual(await p.entryPoint(handle), { commit: head, dirty: ["a.txt", "d/n.txt"], untrusted: null, snapshot: null, snapshotError: null });
  await rejectsWith(p.entryPoint(p.locate({ cardId: card(), stage: "Work" })), "not-provisioned");
});

test("entryPoint and reset to: a clone with a planted fsmonitor or hooks runs none of them; entryPoint reports the refusal", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const ws = handle.path;
  const head = r.git(["rev-parse", "HEAD"], ws);
  const markers = markerDir(r.parent);
  plantHooks(ws, markers);
  plantFsmonitor(ws, markers);
  staleRewrite(path.join(ws, "a.txt"));
  const before = treeState(ws);

  const entry = await p.entryPoint(handle);
  assert.deepEqual(fs.readdirSync(markers), []);
  assert.equal(entry.commit, head);
  assert.equal(entry.dirty, null);
  assert.match(entry.untrusted ?? "", /git config nexus will not run git under: core\.fsmonitor;/);

  await rejectsWith(p.reset(handle, { to: head }), "untrusted", /core\.fsmonitor/);
  await rejectsWith(p.previewReset(handle, { to: head }), "untrusted");
  assert.deepEqual(fs.readdirSync(markers), []);
  assert.deepEqual(treeState(ws), before);
});

test("entryPoint with keep and reset with restore: an untrusted, dirty clone is checked first, saves nothing and runs nothing", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const ws = handle.path;
  const head = r.git(["rev-parse", "HEAD"], ws);
  fs.writeFileSync(path.join(ws, "dirty.txt"), "dirty\n");
  const markers = markerDir(r.parent);
  plantHooks(ws, markers);
  plantFsmonitor(ws, markers);
  staleRewrite(path.join(ws, "a.txt"));
  const before = treeState(ws);

  const entry = await p.entryPoint(handle, { keep: { address: "Work", visit: 1 } });
  assert.equal(entry.commit, head);
  assert.equal(entry.dirty, null);
  assert.equal(entry.snapshot, null);
  assert.equal(entry.snapshotError, null);
  assert.match(entry.untrusted ?? "", /git config nexus will not run git under: core\.fsmonitor;/);

  const restore = { id: head, ref: `refs/worktree/transit/entry/${handle.cardId}/1/Work/${head}` };
  await rejectsWith(p.reset(handle, { to: head, restore }), "untrusted", /core\.fsmonitor/);
  await rejectsWith(p.previewReset(handle, { to: head, restore }), "untrusted");
  assert.deepEqual(fs.readdirSync(markers), []);
  assert.deepEqual(treeState(ws), before, "no ref, object or file was written");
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

/** Whether the repository at `cwd` holds object `id`. */
function holds(r: TestRepo, id: string, cwd: string): boolean {
  try {
    r.git(["cat-file", "-e", id], cwd);
    return true;
  } catch {
    return false;
  }
}

test("fileCommit: committed bytes name their blob and HEAD; edited, untracked and no-commit files say why there is no commit; nothing is written", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const ws = handle.path;
  const c1 = commitFile(r, "build.md", "first\n", ws);
  const blob = r.git(["hash-object", "build.md"], ws);

  let before = storeState(r, ws);
  assert.deepEqual(await p.fileCommit(handle, "build.md"), { blob, commit: c1, note: null });
  assert.deepEqual(storeState(r, ws), before);

  fs.appendFileSync(path.join(ws, "build.md"), "## Git x\n");
  fs.mkdirSync(path.join(ws, "out"));
  fs.writeFileSync(path.join(ws, "out", "new.md"), "untracked\n");
  before = storeState(r, ws);
  const edited = await p.fileCommit(handle, "build.md");
  assert.deepEqual(edited, { blob: r.git(["hash-object", "build.md"], ws), commit: null, note: "not committed: HEAD holds other content at build.md" });
  const untracked = await p.fileCommit(handle, "out/new.md");
  assert.deepEqual(untracked, { blob: r.git(["hash-object", "out/new.md"], ws), commit: null, note: "not committed: out/new.md is not in HEAD" });
  assert.deepEqual(storeState(r, ws), before, "no object, index, ref or file changed");
  assert.equal(holds(r, edited.blob!, ws), false, "the blob id was computed, never written");
  assert.equal(holds(r, untracked.blob!, ws), false);

  r.git(["checkout", "-q", "--orphan", "empty"], ws);
  const orphan = await p.fileCommit(handle, "out/new.md");
  assert.deepEqual(orphan, { blob: untracked.blob, commit: null, note: "not committed: the workspace has no commit yet" });
});

test("readBlob: a blob from the clone, a commit id refused as not a blob, an unknown id missing in both places, and after teardown the source checkout", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const ws = handle.path;
  const base = r.git(["rev-parse", "HEAD"], ws);
  commitFile(r, "build.md", "first\n", ws);
  const blob = r.git(["rev-parse", "HEAD:build.md"], ws);
  const sourceBefore = checkoutState(r);
  const before = storeState(r, ws);

  assert.deepEqual(await p.readBlob(handle, blob), { bytes: Buffer.from("first\n"), from: ws });
  assert.deepEqual(await p.readBlob(handle, base), {
    missing: [`clone ${ws}: ${base} is not a blob`, `source checkout ${r.dir}: ${base} is not a blob`],
  });
  const unknown = "0123456789abcdef0123456789abcdef01234567";
  assert.deepEqual(await p.readBlob(handle, unknown), {
    missing: [`clone ${ws}: does not hold blob 0123456789ab`, `source checkout ${r.dir}: does not hold blob 0123456789ab`],
  });
  assert.deepEqual(await p.readBlob(handle, "--output=/tmp/x"), {
    missing: [`clone ${ws}: --output=/tmp/x is not a blob`, `source checkout ${r.dir}: --output=/tmp/x is not a blob`],
  });
  assert.deepEqual(storeState(r, ws), before);
  assert.deepEqual(checkoutState(r), sourceBefore);

  // A clone whose commits never reached the source: once it is gone, nothing holds them.
  r.git(["reset", "-q", "--hard", base], ws);
  r.git(["reflog", "expire", "--expire=now", "--all"], ws);
  assert.equal((await p.teardown(handle)).outcome, "removed");
  const sourceBlob = r.git(["rev-parse", "HEAD:a.txt"]);
  assert.deepEqual(await p.readBlob(handle, sourceBlob), { bytes: Buffer.from("a\n"), from: r.dir });
  assert.deepEqual(await p.readBlob(handle, blob), {
    missing: [`clone ${ws}: gone`, `source checkout ${r.dir}: does not hold blob ${blob.slice(0, 12)}`],
  });
  assert.deepEqual(await p.fileCommit(handle, "build.md"), { blob: null, commit: null, note: `no commit: workspace ${ws} is absent` });
  assert.deepEqual(checkoutState(r), sourceBefore);
});

test("fileCommit and readBlob: a clone with a planted fsmonitor or hooks runs none of them; fileCommit gives the refusal, readBlob tries the source", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const ws = handle.path;
  const sourceBlob = r.git(["rev-parse", "HEAD:a.txt"]);
  const markers = markerDir(r.parent);
  plantHooks(ws, markers);
  plantFsmonitor(ws, markers);
  staleRewrite(path.join(ws, "a.txt"));
  const before = treeState(ws);

  const found = await p.fileCommit(handle, "a.txt");
  assert.equal(found.blob, null);
  assert.equal(found.commit, null);
  assert.match(found.note ?? "", new RegExp(`^workspace ${ws} has git config nexus will not run git under: core\\.fsmonitor;`));
  const read = await p.readBlob(handle, sourceBlob);
  assert.deepEqual(read, { bytes: Buffer.from("a\n"), from: r.dir });
  const unknown = await p.readBlob(handle, "0123456789abcdef0123456789abcdef01234567");
  assert.ok("missing" in unknown!);
  assert.equal(unknown.missing[0], `clone ${ws}: ${found.note}`);
  assert.deepEqual(fs.readdirSync(markers), []);
  assert.deepEqual(treeState(ws), before);
});

// ── keep branch and start from (1bb37af1) ────────────────────────────────

const KEEP = { keepBranch: "source" } as const;

/**
 * The source checkout's working tree (`treeState` without `.git`, which a fetch
 * writes objects and a ref into), `git status`, HEAD, and its index, HEAD and
 * config files byte for byte: everything but its refs and objects.
 */
function sourceSnapshot(r: TestRepo) {
  const { refs: _refs, ...rest } = checkoutState(r);
  const gitFile = (name: string) => {
    const file = path.join(r.dir, ".git", name);
    return fs.existsSync(file) ? fs.readFileSync(file).toString("base64") : null;
  };
  const git = path.join(r.dir, ".git");
  const tree = (treeState(r.dir) as Array<[string, unknown]>).filter(([p]) => p !== git && !p.startsWith(`${git}${path.sep}`));
  return { ...rest, tree, index: gitFile("index"), headFile: gitFile("HEAD"), config: gitFile("config") };
}

function sourceRef(r: TestRepo, ref: string): string | null {
  try {
    return r.git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  } catch {
    return null;
  }
}

test("keep branch: a clean clone's branch is fetched into the source as refs/heads/<branch> and the clone goes; only that ref changes in the source", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const id = card();
  const h = (await p.provision({ cardId: id, stage: "Work" })).handle;
  commitFile(r, "c.txt", "c\n", h.path);
  const tip = commitFile(r, "d.txt", "d\n", h.path);
  r.git(["tag", "-a", "-m", "t", "clone-tag", "HEAD~1"], h.path);
  r.git(["reset", "-q", "--hard", tip], h.path);
  // The tag holds no commit the branch lacks, so it is no reason to keep the clone; it is not fetched either.
  const before = sourceSnapshot(r);
  const refsBefore = checkoutState(r).refs;

  const result = await p.teardown(h, KEEP);
  const ref = `refs/heads/transit/${id}`;
  assert.deepEqual(result, { outcome: "removed", path: h.path, kept: [], keptBranch: { ref, commit: tip, repo: p.checkout } });
  assert.equal(fs.existsSync(h.path), false);
  assert.equal(fs.existsSync(recordFile(p.base, id)), false);
  assert.equal(sourceRef(r, ref), tip);
  assert.equal(r.git(["log", "--format=%s", "-2", ref]), "d.txt\nc.txt");
  assert.deepEqual(sourceSnapshot(r), before, "the source's working tree, index, HEAD and config are as they were");
  assert.equal(fs.existsSync(path.join(r.dir, ".git", "FETCH_HEAD")), false, "no FETCH_HEAD");
  assert.deepEqual(
    checkoutState(r).refs.split("\n").filter((l) => !refsBefore.split("\n").includes(l)),
    [`${ref} ${tip}`],
  );
  assert.equal(sourceRef(r, "refs/tags/clone-tag"), null, "no tags fetched");

  // A clone with no commits of its own keeps its branch at the base.
  const id2 = card();
  const h2 = (await p.provision({ cardId: id2, stage: "Work" })).handle;
  const base2 = r.git(["rev-parse", "HEAD"], h2.path);
  const r2 = await p.teardown(h2, KEEP);
  assert.ok(r2.outcome === "removed" && r2.keptBranch?.commit === base2, JSON.stringify(r2));
  assert.equal(sourceRef(r, `refs/heads/transit/${id2}`), base2);
});

test("keep branch: without the option teardown is as before; absent is absent, foreign is foreign, missing deletes the record with no keptBranch", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const id = card();
  const h = (await p.provision({ cardId: id, stage: "Work" })).handle;
  commitFile(r, "c.txt", "c\n", h.path);
  const plain = await p.teardown(h);
  assert.ok(plain.outcome === "refused" && plain.reason === "unpushed", JSON.stringify(plain));
  assert.deepEqual(await p.teardown(h, {}), plain);
  assert.equal(sourceRef(r, `refs/heads/transit/${id}`), null);

  const absent = p.locate({ cardId: card(), stage: "Work" });
  assert.deepEqual(await p.teardown(absent, KEEP), { outcome: "absent", path: absent.path });

  const foreign = p.locate({ cardId: card(), stage: "Work" });
  fs.mkdirSync(foreign.path, { recursive: true });
  const f = await p.teardown(foreign, KEEP);
  assert.ok(f.outcome === "refused" && f.reason === "foreign", JSON.stringify(f));
  assert.ok(fs.existsSync(foreign.path));

  const idM = card();
  const hm = (await p.provision({ cardId: idM, stage: "Work" })).handle;
  fs.renameSync(hm.path, `${hm.path}-moved`);
  made.push(`${hm.path}-moved`);
  assert.deepEqual(await p.teardown(hm, KEEP), { outcome: "removed", path: hm.path, kept: [] });
  assert.equal(fs.existsSync(recordFile(p.base, idM)), false);
  assert.equal(sourceRef(r, `refs/heads/transit/${idM}`), null);
});

test("keep branch: uncommitted changes refuse dirty before any fetch", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const id = card();
  const h = (await p.provision({ cardId: id, stage: "Work" })).handle;
  commitFile(r, "c.txt", "c\n", h.path);
  fs.writeFileSync(path.join(h.path, "loose.txt"), "x\n");
  const before = checkoutState(r);
  const result = await p.teardown(h, KEEP);
  assert.ok(result.outcome === "refused" && result.reason === "dirty", JSON.stringify(result));
  assert.deepEqual(result.paths, ["loose.txt"]);
  assert.deepEqual(checkoutState(r), before, "no source ref");
  assert.ok(fs.existsSync(path.join(h.path, "c.txt")));
});

test("keep branch: an untrusted clone is refused before any fetch, and nothing it planted runs; planted hooks alone do not run either", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const markers = markerDir(r.parent);

  const id = card();
  const h = (await p.provision({ cardId: id, stage: "Work" })).handle;
  commitFile(r, "c.txt", "c\n", h.path);
  plantFsmonitor(h.path, markers);
  plantHooks(h.path, markers);
  const before = checkoutState(r);
  const tree = treeState(h.path);
  const result = await p.teardown(h, KEEP);
  assert.ok(result.outcome === "refused" && result.reason === "untrusted", JSON.stringify(result));
  assert.match(result.message, /git config nexus will not run git under: core\.fsmonitor;/);
  assert.deepEqual(fs.readdirSync(markers), [], "nothing planted ran");
  assert.deepEqual(checkoutState(r), before, "the source got no ref");
  assert.deepEqual(treeState(h.path), tree);

  // Hooks set no config, so the clone passes the check; the fetch runs upload-pack there, which runs none of them.
  const id2 = card();
  const h2 = (await p.provision({ cardId: id2, stage: "Work" })).handle;
  const tip = commitFile(r, "c.txt", "c\n", h2.path);
  plantHooks(h2.path, markers);
  const kept = await p.teardown(h2, KEEP);
  assert.ok(kept.outcome === "removed" && kept.keptBranch?.commit === tip, JSON.stringify(kept));
  assert.deepEqual(fs.readdirSync(markers), [], "no hook ran");
});

test("keep branch: a fetch git refuses keeps the clone with keep-branch and git's words: a diverged source ref, and the ref checked out in the source or a worktree", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const id = card();
  const branch = `transit/${id}`;
  const ref = `refs/heads/${branch}`;
  const h = (await p.provision({ cardId: id, stage: "Work" })).handle;
  const tip = commitFile(r, "c.txt", "c\n", h.path);

  const refused = async (gitSays: RegExp) => {
    const before = checkoutState(r);
    const clone = cloneState(r, h.path);
    const result = await p.teardown(h, KEEP);
    assert.ok(result.outcome === "refused", JSON.stringify(result));
    assert.equal(result.reason, "keep-branch");
    assert.deepEqual(result.paths, []);
    const prefix = `workspace ${h.path}: its branch ${branch} could not be kept in ${p.checkout} as ${ref}: `;
    const suffix = `; make ${ref} free to take it (not checked out, and holding no commits ${branch} lacks), then tear it down again`;
    assert.ok(result.message.startsWith(prefix), result.message);
    assert.ok(result.message.endsWith(suffix), result.message);
    assert.match(result.message.slice(prefix.length, -suffix.length), gitSays);
    assert.doesNotMatch(result.message, /\n/);
    assert.deepEqual(checkoutState(r), before, "the source ref is where it was");
    assert.deepEqual(cloneState(r, h.path), clone);
    assert.ok(fs.existsSync(recordFile(p.base, id)));
  };

  // (a) the source ref holds a commit the card's branch lacks.
  r.git(["branch", branch, "HEAD"]);
  const diverged = r.git(["commit-tree", "-p", branch, "-m", "elsewhere", `${branch}^{tree}`]);
  r.git(["update-ref", ref, diverged]);
  await refused(/\[rejected\].*non-fast-forward/);
  assert.equal(sourceRef(r, ref), diverged);

  // (b) checked out in the source itself, even as a fast-forward.
  r.git(["update-ref", ref, r.git(["rev-parse", "main"])]);
  r.git(["checkout", "-q", branch]);
  await refused(/refusing to fetch into branch '.*' checked out at/);
  r.git(["checkout", "-q", "main"]);

  // (c) checked out in a worktree of the source.
  const wt = path.join(r.parent, "wt");
  r.git(["worktree", "add", "-q", wt, branch]);
  await refused(/refusing to fetch into branch '.*' checked out at/);
  r.git(["worktree", "remove", wt]);

  // Free again: the fetch fast-forwards it and the clone goes.
  const done = await p.teardown(h, KEEP);
  assert.deepEqual(done, { outcome: "removed", path: h.path, kept: [], keptBranch: { ref, commit: tip, repo: p.checkout } });
});

test("keep branch: a tag, another branch, a detached HEAD past the tip, or the stash still refuses unpushed with today's message; the kept ref stays", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const unpushed = async (h: WorkspaceHandle, listed: string, total: number, keptTip: string) => {
    const result = await p.teardown(h, KEEP);
    assert.ok(result.outcome === "refused", JSON.stringify(result));
    assert.equal(result.reason, "unpushed");
    assert.equal(
      result.message,
      `workspace ${h.path} has ${total} unpushed commit(s) on ${listed}; ` +
        `push them, or reset the workspace and delete the refs that hold them, then tear it down again`,
    );
    assert.ok(fs.existsSync(h.path));
    assert.equal(sourceRef(r, `refs/heads/transit/${h.cardId}`), keptTip, "the source ref stays where the fetch put it");
  };

  // A tag past the branch's tip.
  const a = card();
  const ha = (await p.provision({ cardId: a, stage: "Work" })).handle;
  const tipA = commitFile(r, "c.txt", "c\n", ha.path);
  commitFile(r, "t.txt", "t\n", ha.path);
  r.git(["tag", "v1"], ha.path);
  r.git(["reset", "-q", "--hard", tipA], ha.path);
  await unpushed(ha, "refs/tags/v1 (1)", 1, tipA);

  // Another branch.
  const b = card();
  const hb = (await p.provision({ cardId: b, stage: "Work" })).handle;
  const tipB = commitFile(r, "c.txt", "c\n", hb.path);
  r.git(["checkout", "-q", "-b", "side"], hb.path);
  commitFile(r, "s.txt", "s\n", hb.path);
  r.git(["checkout", "-q", `transit/${b}`], hb.path);
  await unpushed(hb, "side (1)", 1, tipB);

  // A detached HEAD past the tip.
  const c = card();
  const hc = (await p.provision({ cardId: c, stage: "Work" })).handle;
  const tipC = commitFile(r, "c.txt", "c\n", hc.path);
  r.git(["checkout", "-q", "--detach"], hc.path);
  commitFile(r, "h.txt", "h\n", hc.path);
  await unpushed(hc, "HEAD (1)", 1, tipC);

  // The stash.
  const d = card();
  const hd = (await p.provision({ cardId: d, stage: "Work" })).handle;
  const tipD = commitFile(r, "c.txt", "c\n", hd.path);
  fs.writeFileSync(path.join(hd.path, "a.txt"), "changed\n");
  r.git(["stash", "push", "-q"], hd.path);
  await unpushed(hd, "refs/stash (1)", 1, tipD);

  // Dealt with: the retry finds the ref already there and goes.
  r.git(["tag", "-d", "v1"], ha.path);
  const retry = await p.teardown(ha, KEEP);
  assert.deepEqual(retry, { outcome: "removed", path: ha.path, kept: [], keptBranch: { ref: `refs/heads/transit/${a}`, commit: tipA, repo: p.checkout } });
});

test("keep branch: a clone whose card branch is deleted refuses keep-branch and fetches nothing", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const id = card();
  const branch = `transit/${id}`;
  const h = (await p.provision({ cardId: id, stage: "Work" })).handle;
  r.git(["checkout", "-q", "--detach"], h.path);
  r.git(["branch", "-q", "-D", branch], h.path);
  const before = checkoutState(r);
  const result = await p.teardown(h, KEEP);
  assert.deepEqual(result, {
    outcome: "refused",
    path: h.path,
    reason: "keep-branch",
    message: `workspace ${h.path} has no branch ${branch} to keep in ${p.checkout}; check the card's work out on ${branch}, then tear it down again`,
    paths: [],
  });
  assert.deepEqual(checkoutState(r), before);
  assert.ok(fs.existsSync(h.path));
});

test("keep branch: the card's next clone starts from the kept ref, and keeping it again fast-forwards the ref", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const id = card();
  const ref = `refs/heads/transit/${id}`;
  const h = (await p.provision({ cardId: id, stage: "Work" })).handle;
  const first = commitFile(r, "c.txt", "c\n", h.path);
  const kept = await p.teardown(h, KEEP);
  assert.ok(kept.outcome === "removed" && kept.keptBranch !== undefined);
  // The source moves on meanwhile; the card goes on from its own work, not from the source's HEAD.
  commitFile(r, "z.txt", "z\n");

  const again = await p.provision({ cardId: id, stage: "Work" }, { startFrom: kept.keptBranch });
  assert.equal(again.created, true);
  assert.equal(r.git(["rev-parse", "HEAD"], h.path), first);
  assert.equal(r.git(["symbolic-ref", "HEAD"], h.path), ref);
  const second = commitFile(r, "d.txt", "d\n", h.path);
  const keptAgain = await p.teardown(h, KEEP);
  assert.deepEqual(keptAgain, { outcome: "removed", path: h.path, kept: [], keptBranch: { ref, commit: second, repo: p.checkout } });
  assert.equal(r.git(["log", "--format=%s", "-2", ref]), "d.txt\nc.txt");
});

test("start from: an absent clone starts from where the kept ref is now, recorded as its start point and base", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const id = card();
  const ref = `refs/heads/transit/${id}`;
  const old = r.git(["rev-parse", "HEAD~1"]);
  r.git(["update-ref", ref, old]);
  // A person moved the ref after it was kept.
  const moved = r.git(["rev-parse", "HEAD"]);
  r.git(["update-ref", ref, moved]);
  r.git(["commit", "-q", "--allow-empty", "-m", "source moves on"]);

  const { handle, created } = await p.provision({ cardId: id, stage: "Work" }, { startFrom: { ref, commit: old, repo: p.checkout } });
  assert.equal(created, true);
  assert.equal(r.git(["rev-parse", "HEAD"], handle.path), moved);
  const record = JSON.parse(fs.readFileSync(recordFile(p.base, id), "utf8"));
  assert.equal(record.detail.startPoint, ref);
  assert.equal(record.detail.baseCommit, moved);
  // A reset "to the base" keeps the earlier visits' work.
  commitFile(r, "x.txt", "x\n", handle.path);
  assert.equal((await p.reset(handle)).detail.resetTo, moved);
});

test("start from: a kept ref gone from the source throws provider-failed with the update-ref hint and leaves nothing on disk", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const id = card();
  const ref = `refs/heads/transit/${id}`;
  const commit = r.git(["rev-parse", "HEAD"]);
  const before = checkoutState(r);
  const err = await rejectsWith(p.provision({ cardId: id, stage: "Work" }, { startFrom: { ref, commit, repo: p.checkout } }), "provider-failed");
  assert.equal(
    err.message,
    `card ${id}'s work was kept on ${ref} in ${p.checkout} at ${commit} when its clone was torn down, and ${ref} names no commit there now; ` +
      `create it again (git -C ${p.checkout} update-ref ${ref} ${commit}) to go on from that work, then try again`,
  );
  assert.equal(fs.existsSync(path.join(p.base, id)), false);
  assert.equal(fs.existsSync(recordFile(p.base, id)), false);
  assert.equal(fs.existsSync(path.join(p.base, ".nexus-transit", `${id}.staging`)), false);
  assert.deepEqual(checkoutState(r), before);
});

test("start from: a kept branch of another repo is ignored; present and missing clones ignore it", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const head = r.git(["rev-parse", "HEAD"]);
  const old = r.git(["rev-parse", "HEAD~1"]);
  const id = card();
  const ref = `refs/heads/transit/${id}`;
  r.git(["update-ref", ref, old]);

  const other = await p.provision({ cardId: id, stage: "Work" }, { startFrom: { ref, commit: old, repo: path.join(r.parent, "elsewhere") } });
  assert.equal(r.git(["rev-parse", "HEAD"], other.handle.path), head, "start_point, as without it");
  assert.equal(JSON.parse(fs.readFileSync(recordFile(p.base, id), "utf8")).detail.startPoint, "HEAD");

  // present: nothing happens.
  const present = await p.provision({ cardId: id, stage: "Later" }, { startFrom: { ref, commit: old, repo: p.checkout } });
  assert.equal(present.created, false);
  assert.equal(r.git(["rev-parse", "HEAD"], present.handle.path), head);

  // missing: made again from its record's base.
  fs.renameSync(other.handle.path, `${other.handle.path}-gone`);
  made.push(`${other.handle.path}-gone`);
  const missing = await p.provision({ cardId: id, stage: "Later" }, { startFrom: { ref, commit: old, repo: p.checkout } });
  assert.equal(missing.created, true);
  assert.equal(r.git(["rev-parse", "HEAD"], missing.handle.path), head);
});

test("keep branch and start from: a depth 1 clone keeps its branch in the source and the next clone starts from it", async () => {
  const r = repo();
  commitFile(r, "c.txt", "c\n");
  const p = await GitCloneProvider.create({ depth: 1 }, ctx(r));
  const id = card();
  const ref = `refs/heads/transit/${id}`;
  const h = (await p.provision({ cardId: id, stage: "Work" })).handle;
  assert.equal(r.git(["rev-parse", "--is-shallow-repository"], h.path), "true");
  const tip = commitFile(r, "w.txt", "w\n", h.path);
  const kept = await p.teardown(h, KEEP);
  assert.deepEqual(kept, { outcome: "removed", path: h.path, kept: [], keptBranch: { ref, commit: tip, repo: p.checkout } });
  assert.equal(r.git(["rev-parse", "--is-shallow-repository"]), "false", "the source stays whole");
  assert.equal(r.git(["rev-list", "--count", ref]), "4");
  r.git(["commit", "-q", "--allow-empty", "-m", "source moves on"]);

  const again = await p.provision({ cardId: id, stage: "Work" }, { startFrom: kept.outcome === "removed" ? kept.keptBranch : undefined });
  assert.equal(r.git(["rev-parse", "HEAD"], again.handle.path), tip);
  assert.equal(r.git(["rev-parse", "--is-shallow-repository"], again.handle.path), "true");
  assert.equal(fs.readFileSync(path.join(again.handle.path, "w.txt"), "utf8"), "w\n");
});
