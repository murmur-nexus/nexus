// ddeef8b7: a git-clone's work packed for a board backup (`packWork`) and taken into
// another provider's shelf (`receiveWork`), from a clone on disk and from a shelved one.
// The target provider has a base of its own, as another host would; its next provision
// rebuilds the clone as it was. Real temporary repositories.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { GitCloneProvider, type WorkspaceContext, type WorkspaceHandle } from "../src/transit/workspace/index.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function repo(): TestRepo {
  const r = makeRepo("workspace-clone-pack");
  made.push(r.parent);
  fs.writeFileSync(path.join(r.dir, ".gitignore"), "*.log\n");
  r.git(["add", ".gitignore"]);
  r.git(["commit", "-q", "-m", "ignore logs"]);
  return r;
}

function ctx(r: TestRepo): WorkspaceContext {
  return { projectDir: r.dir, env: r.env, clock: () => 1_700_000_000_000 };
}

let seq = 0;
function card(): string {
  seq += 1;
  return `crd_0193e0b0c0d07a1b8c2d3e4f5a8f${seq.toString(16).padStart(4, "0")}`;
}

function commit(r: TestRepo, dir: string, name: string): string {
  fs.writeFileSync(path.join(dir, name), `${name}\n`);
  r.git(["add", name], dir);
  r.git(["commit", "-q", "-m", name], dir);
  return r.git(["rev-parse", "HEAD"], dir);
}

/** Every ref with its object (remote-tracking refs left out: each clone's own), HEAD, where it points, and the status. */
function cloneState(r: TestRepo, ws: string) {
  let symbolic: string | null;
  try {
    symbolic = r.git(["symbolic-ref", "-q", "HEAD"], ws);
  } catch {
    symbolic = null;
  }
  return {
    refs: r
      .git(["for-each-ref", "--format=%(refname) %(objectname)"], ws)
      .split("\n")
      .filter((l) => !l.startsWith("refs/remotes/"))
      .join("\n"),
    head: r.git(["rev-parse", "HEAD"], ws),
    symbolic,
    status: r.git(["status", "--porcelain=v1", "--untracked-files=all"], ws),
  };
}

/** Each file under `dir` (relative) with its bytes, for "nothing changed". */
function tree(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!fs.existsSync(dir)) return out;
  const visit = (rel: string) => {
    for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
      const r = rel === "" ? name : `${rel}/${name}`;
      const st = fs.lstatSync(path.join(dir, r));
      if (st.isDirectory()) visit(r);
      else out.set(r, st.isFile() ? fs.readFileSync(path.join(dir, r)).toString("base64") : "special");
    }
  };
  visit("");
  return out;
}

async function setup() {
  const r = repo();
  const from = await GitCloneProvider.create({ base: path.join(r.parent, "clonesA") }, ctx(r));
  const to = await GitCloneProvider.create({ base: path.join(r.parent, "clonesB") }, ctx(r));
  const work = path.join(r.parent, "backup", "work");
  fs.mkdirSync(work, { recursive: true });
  return { r, from, to, work };
}

/** A clone at Build with a commit, a changed tracked file, an untracked file and an ignored one. */
async function workedClone(s: Awaited<ReturnType<typeof setup>>): Promise<{ handle: WorkspaceHandle; tip: string }> {
  const { handle } = await s.from.provision({ cardId: card(), stage: "Build" });
  const tip = commit(s.r, handle.path, "card.txt");
  fs.appendFileSync(path.join(handle.path, "a.txt"), "changed\n");
  fs.writeFileSync(path.join(handle.path, "wip.txt"), "wip\n");
  fs.writeFileSync(path.join(handle.path, "debug.log"), "SECRET-IGNORED\n");
  return { handle, tip };
}

function assertNoHostPath(s: Awaited<ReturnType<typeof setup>>, text: string): void {
  for (const bad of [s.r.parent, s.r.dir, "file:", "://", path.join(s.r.parent, "clonesA")]) assert.ok(!text.includes(bad), `the pack record names ${bad}: ${text}`);
  const record = JSON.parse(text) as Record<string, unknown>;
  for (const key of ["path", "repo", "origin", "fetchedFrom", "fetchedRef"]) assert.equal(key in record, false, key);
}

test("a present clone packs without changing it, and another provider rebuilds it from its shelf", async () => {
  const s = await setup();
  const { handle, tip } = await workedClone(s);
  const recordFile = path.join(s.r.parent, "clonesA", ".nexus-transit", `${handle.cardId}.json`);
  const before = { state: cloneState(s.r, handle.path), record: fs.readFileSync(recordFile, "utf8"), files: tree(handle.path) };

  const packed = await s.from.packWork(handle, s.work, { address: "Build" });
  assert.equal(packed.record.from, "present");
  assert.equal(packed.record.head, tip);
  assert.notEqual(packed.record.snapshot, null, "the uncommitted work is a snapshot");
  assert.equal(packed.record.address, "Build");
  assert.equal(packed.repo, path.join(s.work, `${handle.cardId}.git`));
  assertNoHostPath(s, fs.readFileSync(packed.recordFile, "utf8"));
  // The bare repository holds the shelf's layout and no remote.
  const refs = s.r.git(["for-each-ref", "--format=%(refname)"], packed.repo).split("\n");
  assert.ok(refs.includes(`refs/nexus-transit/shelf/${handle.cardId}/HEAD`), refs.join("\n"));
  assert.ok(refs.includes(`refs/nexus-transit/shelf/${handle.cardId}/snapshot`), refs.join("\n"));
  assert.ok(refs.includes(`refs/nexus-transit/shelf/${handle.cardId}/refs/heads/transit/${handle.cardId}`), refs.join("\n"));
  assert.equal(packed.saved, refs.length);
  assert.doesNotMatch(fs.readFileSync(path.join(packed.repo, "config"), "utf8"), /remote|url/);

  // The source is as it was: clone, record, no shelf, no temporary ref.
  assert.deepEqual(cloneState(s.r, handle.path), before.state);
  assert.equal(fs.readFileSync(recordFile, "utf8"), before.record);
  assert.deepEqual(tree(path.join(handle.path)).get("a.txt"), before.files.get("a.txt"));
  assert.equal(fs.existsSync(path.join(s.r.parent, "clonesA", ".nexus-transit", "shelf.git")), false);
  assert.equal(s.r.git(["for-each-ref", "refs/nexus-transit/shelve"], handle.path), "");

  const target = s.to.locate({ cardId: handle.cardId, stage: "Build" });
  const received = await s.to.receiveWork(target, s.work);
  assert.equal(received.shelf.head, tip);
  const described = await s.to.describe(target);
  assert.equal(described.state, "shelved");
  assert.equal(described.detail.repo, s.r.dir);
  const rebuilt = await s.to.provision({ cardId: handle.cardId, stage: "Build" });
  assert.ok(rebuilt.unshelved, "the next provision rebuilds it from the shelf");
  const after = cloneState(s.r, target.path);
  assert.equal(after.head, before.state.head);
  assert.equal(after.symbolic, before.state.symbolic);
  assert.equal(after.refs, before.state.refs);
  assert.equal(after.status, before.state.status);
  assert.equal(fs.readFileSync(path.join(target.path, "a.txt"), "utf8"), "a\nchanged\n");
  assert.equal(fs.readFileSync(path.join(target.path, "wip.txt"), "utf8"), "wip\n");
  assert.equal(fs.existsSync(path.join(target.path, "debug.log")), false, "an ignored file is not carried");
  assert.equal((await s.to.describe(target)).state, "present");
});

test("a shelved clone packs from the shelf, which stays as it was", async () => {
  const s = await setup();
  const { handle, tip } = await workedClone(s);
  const before = cloneState(s.r, handle.path);
  const shelved = await s.from.shelve(handle);
  assert.equal(shelved.outcome, "shelved");
  const records = path.join(s.r.parent, "clonesA", ".nexus-transit");
  const shelfBefore = { refs: s.r.git(["for-each-ref", "--format=%(refname) %(objectname)"], path.join(records, "shelf.git")), record: tree(path.join(records, "shelf")) };

  const packed = await s.from.packWork(handle, s.work, { address: "Build" });
  assert.equal(packed.record.from, "shelved");
  assert.equal(packed.record.head, tip);
  assertNoHostPath(s, fs.readFileSync(packed.recordFile, "utf8"));
  assert.equal(s.r.git(["for-each-ref", "--format=%(refname) %(objectname)"], path.join(records, "shelf.git")), shelfBefore.refs);
  assert.deepEqual(tree(path.join(records, "shelf")), shelfBefore.record);
  assert.equal((await s.from.describe(handle)).state, "shelved");

  const target = s.to.locate({ cardId: handle.cardId, stage: "Build" });
  await s.to.receiveWork(target, s.work);
  await s.to.provision({ cardId: handle.cardId, stage: "Build" });
  const after = cloneState(s.r, target.path);
  assert.equal(after.head, before.head);
  assert.equal(after.refs, before.refs);
  assert.equal(after.status, before.status);
});

test("a detached HEAD travels detached", async () => {
  const s = await setup();
  const { handle } = await s.from.provision({ cardId: card(), stage: "Build" });
  const first = commit(s.r, handle.path, "one.txt");
  commit(s.r, handle.path, "two.txt");
  s.r.git(["checkout", "-q", "--detach", first], handle.path);
  await s.from.packWork(handle, s.work, { address: "Build" });
  const target = s.to.locate({ cardId: handle.cardId, stage: "Build" });
  await s.to.receiveWork(target, s.work);
  await s.to.provision({ cardId: handle.cardId, stage: "Build" });
  const after = cloneState(s.r, target.path);
  assert.equal(after.symbolic, null);
  assert.equal(after.head, first);
  assert.equal(after.refs, cloneState(s.r, handle.path).refs);
});

test("receiveWork refuses a target that is not absent, and writes nothing to its shelf", async () => {
  const s = await setup();
  const { handle } = await workedClone(s);
  await s.from.packWork(handle, s.work, { address: "Build" });
  // Something is already there: a clone of the same card made by the target provider.
  await s.to.provision({ cardId: handle.cardId, stage: "Build" });
  const target = s.to.locate({ cardId: handle.cardId, stage: "Build" });
  await assert.rejects(s.to.receiveWork(target, s.work), /is not empty here \(present\)/);
  assert.equal(fs.existsSync(path.join(s.r.parent, "clonesB", ".nexus-transit", "shelf", `${handle.cardId}.json`)), false);
});

test("receiveWork refuses a tampered pack: a ref the record does not list, or a record that names another id", async () => {
  const s = await setup();
  const { handle, tip } = await workedClone(s);
  const packed = await s.from.packWork(handle, s.work, { address: "Build" });
  const target = s.to.locate({ cardId: handle.cardId, stage: "Build" });
  const shelfRecord = path.join(s.r.parent, "clonesB", ".nexus-transit", "shelf", `${handle.cardId}.json`);

  s.r.git(["update-ref", `refs/nexus-transit/shelf/${handle.cardId}/refs/heads/extra`, tip], packed.repo);
  await assert.rejects(s.to.receiveWork(target, s.work), /does not match its record: .*refs\/heads\/extra, which the record does not list/);
  assert.equal(fs.existsSync(shelfRecord), false);
  assert.equal((await s.to.describe(target)).state, "absent");
  s.r.git(["update-ref", "-d", `refs/nexus-transit/shelf/${handle.cardId}/refs/heads/extra`], packed.repo);

  const record = JSON.parse(fs.readFileSync(packed.recordFile, "utf8")) as { head: string };
  const base = s.r.git(["rev-parse", "HEAD~1"], handle.path);
  fs.writeFileSync(packed.recordFile, JSON.stringify({ ...record, head: base }));
  await assert.rejects(s.to.receiveWork(target, s.work), /does not match its record/);
  assert.equal(fs.existsSync(shelfRecord), false);
  assert.equal((await s.to.describe(target)).state, "absent");
});

test("packWork refuses a clone shelve would refuse, and writes nothing", async () => {
  const s = await setup();
  const { handle } = await workedClone(s);
  s.r.git(["stash", "push", "-q"], handle.path);
  const refused = await s.from.workCheck(handle);
  assert.equal(refused?.reason, "stash");
  await assert.rejects(s.from.packWork(handle, s.work, { address: "Build" }), /holds a stash/);
  assert.deepEqual(fs.readdirSync(s.work), []);
});
