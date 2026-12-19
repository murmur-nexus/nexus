// The git-clone shelf: `shelve` puts a clone's refs, HEAD and uncommitted work
// into `<base>/.nexus-transit/shelf.git` and removes the clone; provisioning
// (or `unshelve`) builds it again at the same path, exactly as it was. Real
// temporary repositories.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { GitCloneProvider, WorkspaceError, type WorkspaceContext, type WorkspaceHandle } from "../src/transit/workspace/index.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function repo(withOrigin = false): TestRepo {
  const r = makeRepo("workspace-clone-shelf");
  made.push(r.parent);
  fs.writeFileSync(path.join(r.dir, ".gitignore"), "*.log\n");
  r.git(["add", ".gitignore"]);
  r.git(["commit", "-q", "-m", "ignore logs"]);
  if (withOrigin) {
    const bare = path.join(r.parent, "origin.git");
    r.git(["clone", "-q", "--bare", r.dir, bare], r.parent);
    r.git(["remote", "add", "origin", pathToFileURL(bare).href]);
  }
  return r;
}

function ctx(r: TestRepo): WorkspaceContext {
  return { projectDir: r.dir, env: r.env, clock: () => 1_700_000_000_000 };
}

let seq = 0;
function card(): string {
  seq += 1;
  return `crd_0193e0b0c0d07a1b8c2d3e4f5a7f${seq.toString(16).padStart(4, "0")}`;
}

function write(dir: string, name: string, body = "x\n"): void {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), body);
}

function commit(r: TestRepo, dir: string, name: string, body = `${name}\n`): string {
  write(dir, name, body);
  r.git(["add", name], dir);
  r.git(["commit", "-q", "-m", name], dir);
  return r.git(["rev-parse", "HEAD"], dir);
}

/** Every ref of the clone with the object it names, and where HEAD points. */
function cloneState(r: TestRepo, ws: string) {
  const symbolic = (() => {
    try {
      return r.git(["symbolic-ref", "-q", "HEAD"], ws);
    } catch {
      return null;
    }
  })();
  return {
    refs: r.git(["for-each-ref", "--format=%(refname) %(objectname) %(symref)"], ws),
    head: r.git(["rev-parse", "HEAD"], ws),
    symbolic,
    status: r.git(["status", "--porcelain=v1", "--untracked-files=all"], ws),
  };
}

function shelfPaths(handle: WorkspaceHandle) {
  const records = path.join(path.dirname(handle.path), ".nexus-transit");
  return { store: path.join(records, "shelf.git"), record: path.join(records, "shelf", `${handle.cardId}.json`) };
}

function shelfRefs(r: TestRepo, handle: WorkspaceHandle): string {
  const { store } = shelfPaths(handle);
  if (!fs.existsSync(store)) return "";
  return r.git(["for-each-ref", "--format=%(refname)", `refs/nexus-transit/shelf/${handle.cardId}`], store);
}

/** A clone holding every kind of work a shelf must keep. */
async function busyClone(r: TestRepo, p: GitCloneProvider) {
  const { handle } = await p.provision({ cardId: card(), stage: "Build" });
  const ws = handle.path;
  commit(r, ws, "one.txt");
  write(ws, "staged.txt", "staged\n");
  r.git(["add", "staged.txt"], ws);
  write(ws, "a.txt", "modified\n");
  write(ws, "untracked.txt", "new\n");
  // Entry snapshot of this state, as a stage entry saves it.
  const entry = await p.entryPoint(handle, { keep: { address: "Build", visit: 1 } });
  assert.ok(entry.snapshot !== null);
  commit(r, ws, "two.txt");
  write(ws, "staged.txt", "staged again\n");
  r.git(["add", "staged.txt"], ws);
  write(ws, "a.txt", "modified again\n");
  write(ws, "build.log", "ignored\n");
  write(ws, "cov/default.profraw", "raw\n");
  r.git(["update-ref", `refs/remotes/origin/transit/${handle.cardId}`, "HEAD~1"], ws);
  r.git(["tag", "card-tag"], ws);
  return { handle, ws, entry };
}

test("round trip: commits, staged, modified, untracked, ignored, an ignore_untracked match, an entry snapshot and a remote-tracking ref", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({ ignore_untracked: ["*.profraw"] }, ctx(r));
  const { handle, ws, entry } = await busyClone(r, p);
  const before = cloneState(r, ws);
  const described = await p.describe(handle);

  const shelved = await p.shelve(handle);
  assert.equal(shelved.outcome, "shelved", JSON.stringify(shelved));
  assert.ok(shelved.outcome === "shelved");
  assert.deepEqual(shelved.changed, ["a.txt", "staged.txt", "untracked.txt"]);
  assert.equal(shelved.shelf.head, before.head);
  assert.equal(shelved.shelf.store, shelfPaths(handle).store);
  assert.equal(shelved.shelf.name, `refs/nexus-transit/shelf/${handle.cardId}/`);
  assert.equal(shelved.tip, before.head);
  assert.equal(fs.existsSync(ws), false);
  assert.ok(fs.existsSync(shelfPaths(handle).record));

  const asShelved = await p.describe(handle);
  assert.equal(asShelved.state, "shelved");
  assert.equal(asShelved.detail.shelfHead, before.head);
  assert.equal(asShelved.detail.shelvedAt, "1700000000000");
  assert.equal(asShelved.detail.baseCommit, described.detail.baseCommit);

  const back = await p.provision({ cardId: handle.cardId, stage: "Build" });
  assert.equal(back.created, true);
  assert.deepEqual(back.unshelved, shelved.shelf);
  assert.equal(back.handle.path, ws);
  const after = cloneState(r, ws);
  assert.equal(after.refs, before.refs);
  assert.equal(after.head, before.head);
  assert.equal(after.symbolic, `refs/heads/transit/${handle.cardId}`);
  // The profraw file went with the clone, as ignored files do; everything else is as it was.
  assert.equal(after.status, before.status.split("\n").filter((l) => !l.includes("profraw")).join("\n"));
  assert.equal(fs.readFileSync(path.join(ws, "a.txt"), "utf8"), "modified again\n");
  assert.equal(fs.existsSync(path.join(ws, "build.log")), false);
  assert.equal(fs.existsSync(path.join(ws, "cov", "default.profraw")), false);
  assert.equal(r.git(["diff", "--cached", "--name-only"], ws), "staged.txt");
  r.git(["reflog", "exists", entry.snapshot!.ref], ws);
  assert.deepEqual((await p.describe(handle)).detail, { ...described.detail });
  assert.equal(fs.existsSync(path.join(ws, ".git", "objects", "info", "alternates")), false);
  const hooks = path.join(ws, ".git", "hooks");
  assert.deepEqual(fs.existsSync(hooks) ? fs.readdirSync(hooks).filter((n) => !n.endsWith(".sample")) : [], []);
  // The shelf entry is gone; a teardown sees an ordinary clone.
  assert.equal(shelfRefs(r, handle), "");
  assert.equal(fs.existsSync(shelfPaths(handle).record), false);
  assert.equal((await p.teardown(handle)).outcome, "refused");
});

test("a detached HEAD comes back detached at the same commit", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Build" });
  commit(r, handle.path, "one.txt");
  r.git(["checkout", "-q", "--detach"], handle.path);
  commit(r, handle.path, "two.txt");
  const before = cloneState(r, handle.path);
  assert.equal((await p.shelve(handle))?.outcome, "shelved");
  const shelf = await p.unshelve(handle);
  assert.ok(shelf !== null);
  const after = cloneState(r, handle.path);
  assert.deepEqual(after, before);
  assert.equal(after.symbolic, null);
  assert.equal(await p.unshelve(handle), null);
});

test("a rerun-style reset after the rebuild restores its entry snapshot", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const { handle, ws, entry } = await busyClone(r, p);
  assert.equal((await p.shelve(handle))?.outcome, "shelved");
  await p.provision({ cardId: handle.cardId, stage: "Build" });
  const reset = await p.reset(handle, { to: entry.commit, restore: entry.snapshot! });
  assert.equal(reset.detail.restoredFrom, entry.snapshot!.id);
  assert.equal(r.git(["rev-parse", "HEAD"], ws), entry.commit);
  // As the clone was when the entry snapshot was saved (git()'s trim takes the first line's leading space).
  assert.equal(r.git(["status", "--porcelain=v1", "--untracked-files=all"], ws), "M a.txt\nA  staged.txt\n?? untracked.txt");
  assert.equal(fs.readFileSync(path.join(ws, "a.txt"), "utf8"), "modified\n");
});

test("stash, conflicted and untrusted clones are refused, untouched, with nothing in the shelf", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));

  const stashed = (await p.provision({ cardId: card(), stage: "Build" })).handle;
  write(stashed.path, "a.txt", "stash me\n");
  r.git(["stash", "-q"], stashed.path);
  const stashBefore = cloneState(r, stashed.path);
  const stash = await p.shelve(stashed);
  assert.ok(stash?.outcome === "refused" && stash.reason === "stash", JSON.stringify(stash));
  assert.match(stash.message, /holds a stash \(refs\/stash\), which a shelf does not keep; apply or drop it/);
  assert.deepEqual(cloneState(r, stashed.path), stashBefore);
  assert.equal(shelfRefs(r, stashed), "");
  assert.equal(fs.existsSync(shelfPaths(stashed).record), false);

  const conflicted = (await p.provision({ cardId: card(), stage: "Build" })).handle;
  const ws = conflicted.path;
  r.git(["checkout", "-q", "-b", "side"], ws);
  commit(r, ws, "a.txt", "side\n");
  r.git(["checkout", "-q", `transit/${conflicted.cardId}`], ws);
  commit(r, ws, "a.txt", "main\n");
  assert.throws(() => r.git(["merge", "-q", "side"], ws));
  const conflictBefore = cloneState(r, ws);
  const conflict = await p.shelve(conflicted);
  assert.ok(conflict?.outcome === "refused" && conflict.reason === "conflicted", JSON.stringify(conflict));
  assert.deepEqual(conflict.paths, ["a.txt"]);
  assert.deepEqual(cloneState(r, ws), conflictBefore);
  assert.equal(shelfRefs(r, conflicted), "");

  const untrusted = (await p.provision({ cardId: card(), stage: "Build" })).handle;
  r.git(["config", "--file", path.join(untrusted.path, ".git", "config"), "core.fsmonitor", "true"]);
  const refused = await p.shelve(untrusted);
  assert.ok(refused?.outcome === "refused" && refused.reason === "untrusted", JSON.stringify(refused));
  assert.ok(fs.existsSync(untrusted.path));
  assert.equal(shelfRefs(r, untrusted), "");
  assert.equal(fs.existsSync(shelfPaths(untrusted).record), false);
});

test("every_run discards the clone; a missing one forgets its record; an absent one is absent", async () => {
  const r = repo(true);
  const every = await GitCloneProvider.create({ fetch: "every_run", start_point: "main" }, ctx(r));
  const { handle } = await every.provision({ cardId: card(), stage: "Observe" });
  write(handle.path, "notes.md");
  assert.deepEqual(await every.shelve(handle), { outcome: "discarded", path: handle.path, why: "every-run" });
  assert.equal(fs.existsSync(handle.path), false);
  assert.equal((await every.describe(handle)).state, "absent");

  const p = await GitCloneProvider.create({}, ctx(r));
  const gone = (await p.provision({ cardId: card(), stage: "Build" })).handle;
  fs.rmSync(gone.path, { recursive: true, force: true });
  assert.deepEqual(await p.shelve(gone), { outcome: "discarded", path: gone.path, why: "missing" });
  assert.equal((await p.describe(gone)).state, "absent");
  assert.deepEqual(await p.shelve(gone), { outcome: "absent", path: gone.path });
});

test("a rebuild that fails throws, leaves nothing at the path and keeps the shelf", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Build" });
  const head = commit(r, handle.path, "one.txt");
  assert.equal((await p.shelve(handle))?.outcome, "shelved");
  const { store, record } = shelfPaths(handle);
  fs.renameSync(store, `${store}.away`);
  await assert.rejects(
    p.provision({ cardId: handle.cardId, stage: "Build" }),
    (err: unknown) => err instanceof WorkspaceError && /could not be made again from its shelf/.test(err.message) && /still holds its work/.test(err.message),
  );
  assert.equal(fs.existsSync(handle.path), false);
  assert.ok(fs.existsSync(record));
  assert.equal((await p.describe(handle)).state, "shelved");
  fs.renameSync(`${store}.away`, store);
  await p.provision({ cardId: handle.cardId, stage: "Build" });
  assert.equal(r.git(["rev-parse", "HEAD"], handle.path), head);
});

test("provisioning a shelved clone ignores startFrom and fromRemote", async () => {
  const r = repo(true);
  const p = await GitCloneProvider.create({ push: "stage" }, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Build" });
  const head = commit(r, handle.path, "one.txt");
  assert.equal((await p.shelve(handle))?.outcome, "shelved");
  r.git(["branch", "elsewhere", "HEAD~1"]);
  const elsewhere = r.git(["rev-parse", "elsewhere"]);
  const back = await p.provision(
    { cardId: handle.cardId, stage: "Build" },
    { startFrom: { ref: "refs/heads/elsewhere", commit: elsewhere, repo: p.checkout }, fromRemote: true },
  );
  assert.ok(back.unshelved !== undefined);
  assert.equal(back.restored, undefined);
  assert.equal(r.git(["rev-parse", "HEAD"], handle.path), head);
});
