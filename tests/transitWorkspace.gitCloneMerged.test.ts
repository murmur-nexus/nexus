// The git-clone teardown's merge check: commits no remote-tracking ref reaches
// still let the clone go when the trunk (`start_point`'s tip) already holds
// them, whether they arrived by a squash, a merge commit or a rebase. Real
// temporary repositories: a checkout, a bare `origin.git` it pushes to, and a
// `merger` clone of origin that merges the card's work the way a forge would.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { GitCloneProvider, START_POINT_REF, type WorkspaceContext, type WorkspaceHandle } from "../src/transit/workspace/index.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  r: TestRepo;
  bare: string;
  url: string;
  merger: string;
}

function fixture(): Fixture {
  const r = makeRepo("workspace-clone-merged");
  made.push(r.parent);
  const bare = path.join(r.parent, "origin.git");
  r.git(["clone", "-q", "--bare", r.dir, bare], r.parent);
  const url = pathToFileURL(bare).href;
  r.git(["remote", "add", "origin", url]);
  r.git(["fetch", "-q", "origin"]);
  const merger = path.join(r.parent, "merger");
  r.git(["clone", "-q", url, merger], r.parent);
  return { r, bare, url, merger };
}

function ctx(r: TestRepo): WorkspaceContext {
  return { projectDir: r.dir, env: r.env, clock: () => 1_700_000_000_000 };
}

let seq = 0;
function card(): string {
  seq += 1;
  return `crd_0193e0b0c0d07a1b8c2d3e4f5a7d${seq.toString(16).padStart(4, "0")}`;
}

function write(dir: string, name: string, body: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), body);
}

function commit(r: TestRepo, dir: string, name: string, body: string, message = name): string {
  write(dir, name, body);
  r.git(["add", name], dir);
  r.git(["commit", "-q", "-m", message], dir);
  return r.git(["rev-parse", "HEAD"], dir);
}

async function provider(f: Fixture, config: Record<string, unknown> = {}): Promise<GitCloneProvider> {
  return GitCloneProvider.create({ start_point: "main", fetch: true, ...config }, ctx(f.r));
}

async function cloneWithWork(p: GitCloneProvider, f: Fixture): Promise<{ handle: WorkspaceHandle; ws: string; branch: string }> {
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Build" });
  const ws = handle.path;
  commit(f.r, ws, `${id}.txt`, "one\n", "card 1");
  write(ws, `${id}.txt`, "one\ntwo\n");
  f.r.git(["commit", "-q", "-am", "card 2"], ws);
  return { handle, ws, branch: `transit/${id}` };
}

/** Squashes `ref` of the clone at `ws` into origin's main through the merger, then pushes. */
function squashIntoMain(f: Fixture, ws: string, ref: string): void {
  f.r.git(["fetch", "-q", ws, ref], f.merger);
  f.r.git(["merge", "-q", "--squash", "FETCH_HEAD"], f.merger);
  f.r.git(["commit", "-q", "-m", "squash"], f.merger);
  f.r.git(["push", "-q", "origin", "HEAD:main"], f.merger);
}

function originMain(f: Fixture): string {
  return f.r.git(["rev-parse", "refs/heads/main"], f.bare);
}

test("a branch squashed into origin's main, with a later commit on main, is torn down and named as merged", async () => {
  const f = fixture();
  const p = await provider(f);
  const { handle, ws, branch } = await cloneWithWork(p, f);
  squashIntoMain(f, ws, branch);
  commit(f.r, f.merger, "later.txt", "later\n");
  f.r.git(["push", "-q", "origin", "HEAD:main"], f.merger);

  const result = await p.teardown(handle);
  assert.equal(result.outcome, "removed", JSON.stringify(result));
  assert.ok(result.outcome === "removed");
  assert.deepEqual(result.merged, [{ ref: branch, commits: 2, target: originMain(f), source: "origin" }]);
  assert.equal(fs.existsSync(ws), false);
});

test("a merge commit and a rebase merge both count as merged", async () => {
  const f = fixture();
  const p = await provider(f);
  // Merge commit.
  const a = await cloneWithWork(p, f);
  commit(f.r, f.merger, "first.txt", "first\n");
  f.r.git(["fetch", "-q", a.ws, a.branch], f.merger);
  f.r.git(["merge", "-q", "--no-ff", "-m", "merge card", "FETCH_HEAD"], f.merger);
  f.r.git(["push", "-q", "origin", "HEAD:main"], f.merger);
  const merged = await p.teardown(a.handle);
  assert.equal(merged.outcome, "removed", JSON.stringify(merged));
  // A merge commit makes the tip reachable from the trunk: still listed, as the trunk holds it.
  assert.ok(merged.outcome === "removed" && merged.merged?.[0]?.ref === a.branch);

  // Rebase merge: the card's commits replayed one by one onto a moved main.
  const b = await cloneWithWork(p, f);
  commit(f.r, f.merger, "second.txt", "second\n");
  f.r.git(["fetch", "-q", b.ws, b.branch], f.merger);
  const base = f.r.git(["merge-base", "HEAD", "FETCH_HEAD"], f.merger);
  f.r.git(["cherry-pick", `${base}..FETCH_HEAD`], f.merger);
  f.r.git(["push", "-q", "origin", "HEAD:main"], f.merger);
  const rebased = await p.teardown(b.handle);
  assert.equal(rebased.outcome, "removed", JSON.stringify(rebased));
  assert.ok(rebased.outcome === "removed");
  assert.deepEqual(rebased.merged, [{ ref: b.branch, commits: 2, target: originMain(f), source: "origin" }]);
});

test("nothing merged: refused unpushed with today's message, and the clone stays", async () => {
  const f = fixture();
  const p = await provider(f);
  const { handle, ws, branch } = await cloneWithWork(p, f);
  const result = await p.teardown(handle);
  assert.deepEqual(result, {
    outcome: "refused",
    path: ws,
    reason: "unpushed",
    message:
      `workspace ${ws} has 2 unpushed commit(s) on ${branch} (2); ` +
      `push them, or reset the workspace and delete the refs that hold them, then tear it down again`,
    paths: [],
  });
  assert.ok(fs.existsSync(ws));
});

test("half merged: only the first of two commits squashed in refuses, and another unmerged branch is the only one listed", async () => {
  const f = fixture();
  const p = await provider(f);
  const { handle, ws, branch } = await cloneWithWork(p, f);
  f.r.git(["update-ref", "refs/heads/first", `${branch}~1`], ws);
  squashIntoMain(f, ws, "refs/heads/first");
  f.r.git(["branch", "-q", "-D", "first"], ws);
  const half = await p.teardown(handle);
  assert.equal(half.outcome, "refused");
  assert.ok(half.outcome === "refused" && half.message.startsWith(`workspace ${ws} has 2 unpushed commit(s) on ${branch} (2);`), JSON.stringify(half));

  // Another card: its whole branch merged, and another branch with work of its own beside it.
  const other = await cloneWithWork(p, f);
  squashIntoMain(f, other.ws, other.branch);
  f.r.git(["checkout", "-q", "-b", "extra"], other.ws);
  commit(f.r, other.ws, "extra.txt", "extra\n");
  f.r.git(["checkout", "-q", other.branch], other.ws);
  const result = await p.teardown(other.handle);
  assert.equal(result.outcome, "refused");
  assert.ok(result.outcome === "refused");
  assert.match(result.message, new RegExp(`^workspace ${other.ws} has 3 unpushed commit\\(s\\) on extra \\(3\\);`));
  assert.ok(!result.message.includes(`${other.branch} (`), result.message);
});

test("a trunk that later rewrote the merged lines refuses: the merge would change it", async () => {
  const f = fixture();
  const p = await provider(f);
  const { handle, ws, branch } = await cloneWithWork(p, f);
  squashIntoMain(f, ws, branch);
  const name = `${handle.cardId}.txt`;
  commit(f.r, f.merger, name, "rewritten\n");
  f.r.git(["push", "-q", "origin", "HEAD:main"], f.merger);
  const result = await p.teardown(handle);
  assert.equal(result.outcome, "refused");
  assert.ok(result.outcome === "refused" && result.reason === "unpushed");
  assert.ok(fs.existsSync(ws));
});

test("a merged detached HEAD with no branch left is torn down", async () => {
  const f = fixture();
  const p = await provider(f);
  const { handle, ws, branch } = await cloneWithWork(p, f);
  squashIntoMain(f, ws, branch);
  f.r.git(["checkout", "-q", "--detach"], ws);
  f.r.git(["branch", "-q", "-D", branch], ws);
  const result = await p.teardown(handle);
  assert.equal(result.outcome, "removed", JSON.stringify(result));
  assert.ok(result.outcome === "removed");
  assert.deepEqual(result.merged?.map((m) => [m.ref, m.commits]), [["HEAD", 2]]);
});

test("a stash refuses whatever the trunk holds", async () => {
  const f = fixture();
  const p = await provider(f);
  const { handle, ws, branch } = await cloneWithWork(p, f);
  squashIntoMain(f, ws, branch);
  write(ws, "a.txt", "changed\n");
  f.r.git(["stash", "-q"], ws);
  const result = await p.teardown(handle);
  assert.equal(result.outcome, "refused");
  assert.ok(result.outcome === "refused");
  assert.match(result.message, new RegExp(`^workspace ${ws} has 1 unpushed commit\\(s\\) on refs/stash \\(1\\);`));
  assert.ok(fs.existsSync(ws));
});

test("fetch: true with an origin that cannot be read refuses, naming the trunk read failure", async () => {
  const f = fixture();
  const p = await provider(f);
  const { handle, ws, branch } = await cloneWithWork(p, f);
  fs.renameSync(f.bare, `${f.bare}.gone`);
  const result = await p.teardown(handle);
  assert.equal(result.outcome, "refused");
  assert.ok(result.outcome === "refused");
  assert.ok(result.message.startsWith(`workspace ${ws} has 2 unpushed commit(s) on ${branch} (2); push them,`), result.message);
  assert.ok(result.message.includes(`; main could not be read from ${f.url} to look for a merge: `), result.message);
});

test("without fetch, the trunk is start_point in the source checkout", async () => {
  const f = fixture();
  const p = await provider(f, { fetch: false });
  const { handle, ws, branch } = await cloneWithWork(p, f);
  // The checkout squashes the card's work itself; origin never sees it.
  f.r.git(["fetch", "-q", ws, branch]);
  f.r.git(["merge", "-q", "--squash", "FETCH_HEAD"]);
  f.r.git(["commit", "-q", "-m", "squash in checkout"]);
  const result = await p.teardown(handle);
  assert.equal(result.outcome, "removed", JSON.stringify(result));
  assert.ok(result.outcome === "removed");
  assert.deepEqual(result.merged, [{ ref: branch, commits: 2, target: f.r.git(["rev-parse", "main"]), source: "checkout" }]);
});

test("nothing unpushed: the trunk is never read (an unreadable origin changes nothing)", async () => {
  const f = fixture();
  const p = await provider(f);
  const { handle } = await p.provision({ cardId: card(), stage: "Build" });
  fs.renameSync(f.bare, `${f.bare}.gone`);
  const result = await p.teardown(handle);
  assert.deepEqual(result, { outcome: "removed", path: handle.path, kept: [] });
});

test("the merge check leaves the trunk tip in the kept clone under START_POINT_REF", async () => {
  const f = fixture();
  const p = await provider(f);
  const { handle, ws } = await cloneWithWork(p, f);
  const result = await p.teardown(handle);
  assert.equal(result.outcome, "refused");
  assert.equal(f.r.git(["rev-parse", START_POINT_REF], ws), originMain(f));
});
