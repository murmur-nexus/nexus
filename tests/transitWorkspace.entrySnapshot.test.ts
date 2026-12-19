// Entry snapshots: `entryPoint(h, { keep })` saves the uncommitted paths a card
// entered a stage with, inside the workspace's own git, and a reset to that
// entry point with `restore` puts them back exactly. One table over the two git
// providers, against real temporary repositories.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  DirectoryProvider,
  GitCloneProvider,
  GitWorktreeProvider,
  WorkspaceError,
  type WorkspaceContext,
  type WorkspaceHandle,
  type WorkspaceSnapshot,
} from "../src/transit/workspace/index.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function ctx(r: TestRepo): WorkspaceContext {
  return { projectDir: r.dir, env: r.env, clock: () => 1_700_000_000_000 };
}

let seq = 0;
function card(): string {
  seq += 1;
  return `crd_0193e0b0c0d07a1b8c2d3e4f5a6c${seq.toString(16).padStart(4, "0")}`;
}

interface Kind {
  kind: "git-clone" | "git-worktree";
  make(r: TestRepo): Promise<GitCloneProvider | GitWorktreeProvider>;
  /** Where a person might run `git gc`: the clone itself, or the worktree and the source checkout. */
  gcDirs(r: TestRepo, ws: string): string[];
}

const KINDS: Kind[] = [
  { kind: "git-clone", make: (r) => GitCloneProvider.create({}, ctx(r)), gcDirs: (_r, ws) => [ws] },
  { kind: "git-worktree", make: (r) => GitWorktreeProvider.create({}, ctx(r)), gcDirs: (r, ws) => [r.dir, ws] },
];

/** A source repository with `.gitignore` (`*.log`) and more files to change, and a card's workspace provisioned from it. */
async function world(k: Kind, name: string): Promise<{ r: TestRepo; p: GitCloneProvider | GitWorktreeProvider; handle: WorkspaceHandle; ws: string; x: string }> {
  const r = makeRepo(`entry-snapshot-${name}`);
  made.push(r.parent);
  fs.writeFileSync(path.join(r.dir, ".gitignore"), "*.log\n");
  for (const f of ["c.txt", "d.txt", "e.txt", "run.sh"]) fs.writeFileSync(path.join(r.dir, f), `${f}\n`);
  r.git(["add", "-A"]);
  r.git(["commit", "-qm", "more files"]);
  const p = await k.make(r);
  const { handle } = await p.provision({ cardId: card(), stage: "Design" });
  return { r, p, handle, ws: handle.path, x: r.git(["rev-parse", "HEAD"], handle.path) };
}

/** Every kind of uncommitted change git keeps, and an ignored file it does not. */
function makeDirty(r: TestRepo, ws: string): void {
  fs.appendFileSync(path.join(ws, "a.txt"), "tracked edit\n");
  fs.writeFileSync(path.join(ws, "b.txt"), "staged edit\n");
  r.git(["add", "b.txt"], ws);
  fs.writeFileSync(path.join(ws, "c.txt"), "staged\n");
  r.git(["add", "c.txt"], ws);
  fs.writeFileSync(path.join(ws, "c.txt"), "staged, then edited again\n");
  fs.unlinkSync(path.join(ws, "d.txt"));
  r.git(["rm", "-q", "e.txt"], ws);
  fs.mkdirSync(path.join(ws, "notes"));
  fs.writeFileSync(path.join(ws, "notes", "n.txt"), "untracked in a new directory\n");
  fs.chmodSync(path.join(ws, "run.sh"), 0o755);
  fs.symlinkSync("a.txt", path.join(ws, "link"));
  fs.writeFileSync(path.join(ws, "x.log"), "ignored\n");
}

/** Every path under `ws` but `.git`: kind, executable bit and bytes (a symlink's target). */
function files(ws: string, dir = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(path.join(ws, dir)).sort()) {
    const rel = dir === "" ? name : `${dir}/${name}`;
    if (rel === ".git") continue;
    const full = path.join(ws, rel);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) out[rel] = `link ${fs.readlinkSync(full)}`;
    else if (st.isDirectory()) Object.assign(out, files(ws, rel));
    else out[rel] = `${st.mode & 0o111 ? "x" : "-"} ${fs.readFileSync(full, "utf8")}`;
  }
  return out;
}

/** What a restore must give back: status, the index's entries, and every file. */
function state(r: TestRepo, ws: string) {
  return {
    status: r.git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], ws),
    index: r.git(["ls-files", "--stage"], ws),
    head: r.git(["rev-parse", "HEAD"], ws),
    files: files(ws),
  };
}

function snapshotRefs(r: TestRepo, dir: string): string[] {
  return r
    .git(["for-each-ref", "--format=%(refname)"], dir)
    .split("\n")
    .filter((ref) => ref.includes("transit/entry"));
}

async function rejectsWith(p: Promise<unknown>, reason: string, message?: string | RegExp): Promise<WorkspaceError> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof WorkspaceError, `expected WorkspaceError, got ${String(err)}`);
    assert.equal(err.reason, reason, err.message);
    if (typeof message === "string") assert.equal(err.message, message);
    else if (message) assert.match(err.message, message);
    return err;
  }
  assert.fail(`expected a ${reason} rejection`);
}

const KEEP = { keep: { address: "Work", visit: 1 } };

for (const k of KINDS) {
  test(`${k.kind}: a clean workspace saves nothing and writes no ref`, async () => {
    const { r, p, handle, ws, x } = await world(k, "clean");
    fs.writeFileSync(path.join(ws, "x.log"), "only ignored\n");
    assert.deepEqual(await p.entryPoint(handle, KEEP), { commit: x, dirty: [], untrusted: null, snapshot: null, snapshotError: null });
    assert.deepEqual(snapshotRefs(r, ws), []);
  });

  test(`${k.kind}: a dirty workspace is saved without changing it, survives gc, and a reset with restore gives it back exactly`, async () => {
    const { r, p, handle, ws, x } = await world(k, "dirty");
    makeDirty(r, ws);
    const entered = state(r, ws);

    const entry = await p.entryPoint(handle, KEEP);
    assert.equal(entry.commit, x);
    assert.deepEqual(entry.dirty, ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt", "link", "notes/n.txt", "run.sh"]);
    assert.equal(entry.snapshotError, null);
    const snapshot = entry.snapshot!;
    assert.match(snapshot.id, /^[0-9a-f]{40}([0-9a-f]{24})?$/);
    assert.equal(snapshot.ref, `refs/worktree/transit/entry/${handle.cardId}/1/Work/${snapshot.id}`);
    assert.deepEqual(state(r, ws), entered, "entryPoint changes no file, index entry, status or HEAD");
    assert.equal(r.git(["show-ref", "--verify", "--hash", snapshot.ref], ws), snapshot.id);
    assert.equal(r.git(["log", "-1", "--format=%an <%ae>|%cn <%ce>", snapshot.id], ws), "nexus transit <transit@nexus.invalid>|nexus transit <transit@nexus.invalid>");

    for (const dir of k.gcDirs(r, ws)) r.git(["gc", "-q", "--prune=now"], dir);
    assert.equal(r.git(["cat-file", "-t", snapshot.id], ws), "commit");
    assert.equal(r.git(["cat-file", "-t", `${snapshot.id}^2`], ws), "commit");

    // The stage commits, then changes more.
    r.git(["add", "-A"], ws);
    r.git(["commit", "-qm", "Y"], ws);
    const y = r.git(["rev-parse", "HEAD"], ws);
    fs.appendFileSync(path.join(ws, "a.txt"), "after entry\n");
    fs.writeFileSync(path.join(ws, "later.txt"), "untracked after entry\n");
    fs.mkdirSync(path.join(ws, "later"));
    fs.writeFileSync(path.join(ws, "later", "deep.txt"), "untracked directory after entry\n");
    fs.writeFileSync(path.join(ws, "later.log"), "ignored after entry\n");
    fs.unlinkSync(path.join(ws, "notes", "n.txt"));
    fs.writeFileSync(path.join(ws, "b.txt"), "staged after entry\n");
    r.git(["add", "b.txt"], ws);

    const restore: WorkspaceSnapshot = snapshot;
    const preview = await p.previewReset(handle, { to: x, restore });
    assert.equal(preview.detail.restoredFrom, snapshot.id);
    assert.equal(preview.detail.resetTo, x);
    assert.deepEqual(preview.commits, [{ commit: y, subject: "Y" }]);
    assert.deepEqual(preview.discarded, ["a.txt", "b.txt", "later", "later.txt", "later/deep.txt", "notes/n.txt"]);
    assert.equal(r.git(["rev-parse", "HEAD"], ws), y, "the preview changes nothing");
    assert.deepEqual(await p.reset(handle, { to: x, restore }), preview);

    const after = state(r, ws);
    assert.equal(after.head, x);
    assert.equal(r.git(["symbolic-ref", "HEAD"], ws), `refs/heads/transit/${handle.cardId}`);
    assert.equal(after.status, entered.status);
    assert.equal(after.index, entered.index);
    const { "later.log": later, ...rest } = after.files;
    assert.equal(later, "- ignored after entry\n", "an ignored file added after entry stays");
    assert.deepEqual(rest, entered.files, "every path's bytes and mode are the entry's; nothing added after entry remains");
    assert.equal(r.git(["show-ref", "--verify", "--hash", snapshot.ref], ws), snapshot.id, "the ref stays for another rerun");
  });

  test(`${k.kind}: restore is checked before anything changes`, async () => {
    const { r, p, handle, ws, x } = await world(k, "checks");
    makeDirty(r, ws);
    const snapshot = (await p.entryPoint(handle, KEEP)).snapshot!;
    r.git(["add", "-A"], ws);
    r.git(["commit", "-qm", "Y"], ws);
    const y = r.git(["rev-parse", "HEAD"], ws);
    fs.writeFileSync(path.join(ws, "later.txt"), "later\n");
    const before = state(r, ws);
    const gone = (why: string) => `workspace ${ws} no longer holds the uncommitted paths saved at ${snapshot.ref} (${why}); it was not reset`;

    await rejectsWith(p.reset(handle, { restore: snapshot }), "invalid-request");
    await rejectsWith(p.previewReset(handle, { restore: snapshot }), "invalid-request");
    for (const ref of ["refs/heads/main", "refs/transit/entry/x", "refs/worktree/transit/entry/../../heads/main", "HEAD"]) {
      await rejectsWith(p.reset(handle, { to: x, restore: { id: snapshot.id, ref } }), "invalid-request", /saved entry points live under refs\/worktree\/transit\/entry\//);
    }
    await rejectsWith(p.reset(handle, { to: x, restore: { id: "HEAD", ref: snapshot.ref } }), "invalid-request");

    await rejectsWith(p.reset(handle, { to: y, restore: snapshot }), "snapshot-gone", gone(`it is not a saved entry point of ${y.slice(0, 12)}`));
    await rejectsWith(p.previewReset(handle, { to: y, restore: snapshot }), "snapshot-gone");

    r.git(["update-ref", snapshot.ref, "HEAD"], ws);
    const moved = await rejectsWith(p.reset(handle, { to: x, restore: snapshot }), "snapshot-gone", gone(`the ref names ${y.slice(0, 12)}, not ${snapshot.id.slice(0, 12)}`));
    assert.equal(moved.detail, `the ref names ${y.slice(0, 12)}, not ${snapshot.id.slice(0, 12)}`);

    r.git(["update-ref", "-d", snapshot.ref], ws);
    const deleted = await rejectsWith(p.reset(handle, { to: x, restore: snapshot }), "snapshot-gone", gone("the ref is gone"));
    assert.equal(deleted.detail, "the ref is gone");
    await rejectsWith(p.previewReset(handle, { to: x, restore: snapshot }), "snapshot-gone", gone("the ref is gone"));
    assert.deepEqual(state(r, ws), before, "nothing changed");
  });

  test(`${k.kind}: an address git will not take as one ref segment is written in hex`, async () => {
    const { r, p, handle, ws } = await world(k, "segment");
    fs.writeFileSync(path.join(ws, "n.txt"), "n\n");
    const snapshot = (await p.entryPoint(handle, { keep: { address: "Check it.a", visit: 3 } })).snapshot!;
    const hex = Buffer.from("Check it.a", "utf8").toString("hex");
    assert.equal(snapshot.ref, `refs/worktree/transit/entry/${handle.cardId}/3/x${hex}/${snapshot.id}`);
    assert.deepEqual(snapshotRefs(r, ws), [snapshot.ref]);
    const dotted = (await p.entryPoint(handle, { keep: { address: "Work.api", visit: 1 } })).snapshot!;
    assert.equal(dotted.ref, `refs/worktree/transit/entry/${handle.cardId}/1/Work.api/${dotted.id}`);
  });

  test(`${k.kind}: an index with unmerged paths gives the dirty paths, no snapshot and why`, async () => {
    const { r, p, handle, ws, x } = await world(k, "unmerged");
    r.git(["checkout", "-q", "-b", `side-${handle.cardId}`], ws);
    fs.writeFileSync(path.join(ws, "a.txt"), "side\n");
    r.git(["commit", "-qam", "side"], ws);
    r.git(["checkout", "-q", `transit/${handle.cardId}`], ws);
    fs.writeFileSync(path.join(ws, "a.txt"), "main\n");
    r.git(["commit", "-qam", "main"], ws);
    assert.throws(() => r.git(["merge", "-q", `side-${handle.cardId}`], ws));
    const head = r.git(["rev-parse", "HEAD"], ws);
    assert.notEqual(head, x);
    const before = state(r, ws);

    const entry = await p.entryPoint(handle, KEEP);
    assert.equal(entry.commit, head);
    assert.deepEqual(entry.dirty, ["a.txt"]);
    assert.equal(entry.snapshot, null);
    assert.equal(entry.snapshotError, "the index has unmerged paths: a.txt");
    assert.deepEqual(snapshotRefs(r, ws), []);
    assert.deepEqual(state(r, ws), before);
  });
}

test("git-worktree: the source checkout never sees a snapshot ref, before or after teardown", async () => {
  const k = KINDS[1];
  const { r, p, handle, ws } = await world(k, "worktree-refs");
  makeDirty(r, ws);
  const snapshot = (await p.entryPoint(handle, KEEP)).snapshot!;
  assert.deepEqual(snapshotRefs(r, ws), [snapshot.ref]);
  assert.deepEqual(snapshotRefs(r, r.dir), []);
  assert.ok(!r.git(["log", "--all", "--format=%H"]).includes(snapshot.id), "the person's git log --all does not show it");
  await p.reset(handle);
  assert.deepEqual(await p.teardown(handle), { outcome: "removed", path: ws, kept: [] });
  assert.deepEqual(snapshotRefs(r, r.dir), []);
});

test("git-clone: a snapshot ref does not make teardown refuse as unpushed", async () => {
  const k = KINDS[0];
  const { r, p, handle, ws } = await world(k, "clone-teardown");
  r.git(["commit", "-q", "--allow-empty", "-m", "Design"], ws);
  makeDirty(r, ws);
  const snapshot = (await p.entryPoint(handle, KEEP)).snapshot!;
  await p.reset(handle);
  assert.equal(r.git(["show-ref", "--verify", "--hash", snapshot.ref], ws), snapshot.id, "the base reset keeps the ref");
  assert.deepEqual(await p.teardown(handle), { outcome: "removed", path: ws, kept: [] });
  assert.equal(fs.existsSync(ws), false);
});

test("directory provider: entryPoint with keep is null", async () => {
  const r = makeRepo("entry-snapshot-dir");
  made.push(r.parent);
  const p = await DirectoryProvider.create({ root: path.join(r.parent, "tmpws") }, { projectDir: r.dir });
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  fs.writeFileSync(path.join(handle.path, "n.txt"), "n\n");
  assert.equal(await p.entryPoint(handle, KEEP), null);
});
