// `startPointTip` and `reset({ to, asBase: true })`: what `rerun --from-main`
// asks a workspace provider for. The tip of `start_point` now (fetched from
// origin with `fetch: true`, else read in the source checkout), made available
// in the workspace, the commits a reset there would drop that it lacks, and a
// reset that makes it the workspace's base. Real temporary git repositories.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  DirectoryProvider,
  GitCloneProvider,
  GitWorktreeProvider,
  START_POINT_REF,
  WorkspaceError,
  type WorkspaceContext,
  type WorkspaceHandle,
  type WorkspaceProvider,
} from "../src/transit/workspace/index.js";
import { readRecord } from "../src/transit/workspace/records.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function ctx(r: TestRepo, extra: Partial<WorkspaceContext> = {}): WorkspaceContext {
  return { projectDir: r.dir, env: r.env, clock: () => 1_700_000_000_000, ...extra };
}

let seq = 0;
function card(): string {
  seq += 1;
  return `crd_0193e0b0c0d07a1b8c2d3e4f5a6d${seq.toString(16).padStart(4, "0")}`;
}

function commitIn(r: TestRepo, cwd: string, name: string, subject = name): string {
  fs.writeFileSync(path.join(cwd, name), `${name}\n`);
  r.git(["add", name], cwd);
  r.git(["commit", "-q", "-m", subject], cwd);
  return r.git(["rev-parse", "HEAD"], cwd);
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

/** Everything about a clone a refused `startPointTip` must leave as it was. */
function cloneState(r: TestRepo, p: { base: string }, handle: WorkspaceHandle) {
  return {
    head: r.git(["rev-parse", "HEAD"], handle.path),
    branch: r.git(["symbolic-ref", "HEAD"], handle.path),
    record: readRecord(p.base, handle.cardId),
  };
}

test("git-clone with fetch: true: the tip of origin's start_point branch, not the checkout's, becomes the base; teardown then succeeds", async () => {
  const r = makeRepo("start-point-fetch");
  made.push(r.parent);
  const bare = path.join(r.parent, "origin.git");
  r.git(["clone", "-q", "--bare", r.dir, bare], r.parent);
  const url = pathToFileURL(bare).href;
  r.git(["remote", "add", "origin", url]);
  const p = await GitCloneProvider.create({ fetch: true, start_point: "main", base: "<parent>/clones" }, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const previousBase = r.git(["rev-parse", "HEAD"], handle.path);

  // Origin's main moves to O; the checkout's main moves to C, which origin lacks.
  const other = path.join(r.parent, "other");
  r.git(["clone", "-q", url, other], r.parent);
  const o = commitIn(r, other, "merged.txt");
  r.git(["push", "-q", "origin", "HEAD:refs/heads/main"], other);
  const c = commitIn(r, r.dir, "local.txt");
  assert.notEqual(o, c);

  const tip = await p.startPointTip(handle);
  assert.ok(tip !== null);
  assert.deepEqual(tip, {
    commit: o,
    startPoint: "main",
    source: "origin",
    from: url,
    ref: "refs/heads/main",
    previousBase,
    unmerged: [],
  });
  assert.equal(r.git(["rev-parse", START_POINT_REF], handle.path), o);
  // The fetch moved nothing the card works on.
  assert.equal(r.git(["rev-parse", "HEAD"], handle.path), previousBase);
  assert.equal(readRecord(p.base, handle.cardId)!.detail.baseCommit, previousBase);

  const done = await p.reset(handle, { to: o, asBase: true });
  assert.equal(done.detail.resetTo, o);
  assert.equal(done.detail.newBase, o);
  assert.equal(r.git(["rev-parse", "HEAD"], handle.path), o);
  assert.equal(r.git(["symbolic-ref", "HEAD"], handle.path), `refs/heads/${p.branchFor(handle.cardId)}`);
  const record = readRecord(p.base, handle.cardId)!;
  assert.equal(record.detail.baseCommit, o);
  assert.equal(record.detail.startPoint, "main");
  assert.equal(record.detail.fetchedRef, "refs/heads/main");
  assert.equal((await p.describe(handle)).detail.baseCommit, o);

  // A reset to the base now goes to O, and main's commits are not counted unpushed.
  assert.deepEqual((await p.previewReset(handle)).commits, []);
  const torn = await p.teardown(handle);
  assert.equal(torn.outcome, "removed", JSON.stringify(torn));
});

test("git-clone with fetch: true: an unreachable origin is fetch-failed, and HEAD, branch and record stay", async () => {
  const r = makeRepo("start-point-fetch-gone");
  made.push(r.parent);
  const bare = path.join(r.parent, "origin.git");
  r.git(["clone", "-q", "--bare", r.dir, bare], r.parent);
  const url = pathToFileURL(bare).href;
  r.git(["remote", "add", "origin", url]);
  const p = await GitCloneProvider.create({ fetch: true, base: "<parent>/clones" }, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  commitIn(r, handle.path, "work.txt");
  const before = cloneState(r, p, handle);
  fs.renameSync(bare, `${bare}.away`);
  try {
    const err = await rejectsWith(
      p.startPointTip(handle),
      "fetch-failed",
      new RegExp(`^workspace ${handle.path} could not fetch start point "HEAD" from ${url}: `),
    );
    assert.doesNotMatch(err.message, /\n/);
  } finally {
    fs.renameSync(`${bare}.away`, bare);
  }
  assert.deepEqual(cloneState(r, p, handle), before);
  assert.equal((await p.startPointTip(handle))!.ref, "HEAD");
});

test("git-clone without fetch: the checkout's start point is fetched into the clone, and unmerged is exact", async () => {
  const r = makeRepo("start-point-checkout-2");
  made.push(r.parent);
  const p = await GitCloneProvider.create({ base: "<parent>/clones" }, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Design" });
  const previousBase = r.git(["rev-parse", "HEAD"], handle.path);
  const design = commitIn(r, handle.path, "spec.md", "Design: spec");
  const work = commitIn(r, handle.path, "work.txt", "Work: half");
  const m = commitIn(r, r.dir, "main.txt", "main moved");
  assert.throws(() => r.git(["cat-file", "-e", `${m}^{commit}`], handle.path));

  // Since the card's branch: Design's and Work's commits, newest first.
  const all = await p.startPointTip(handle);
  assert.deepEqual(all, {
    commit: m,
    startPoint: "HEAD",
    source: "checkout",
    from: r.dir,
    ref: "HEAD",
    previousBase,
    unmerged: [
      { commit: work, subject: "Work: half" },
      { commit: design, subject: "Design: spec" },
    ],
  });
  assert.equal(r.git(["rev-parse", START_POINT_REF], handle.path), m);
  assert.equal(r.git(["cat-file", "-t", m], handle.path), "commit");
  assert.equal(r.git(["rev-parse", "HEAD"], handle.path), work);

  // Since the entry into Work (Design's commit): only Design's.
  assert.deepEqual((await p.startPointTip(handle, { since: design }))!.unmerged, [{ commit: design, subject: "Design: spec" }]);

  // Once main has Design's commit, nothing before Work is unmerged.
  r.git(["fetch", "-q", handle.path, `refs/heads/${p.branchFor(handle.cardId)}`]);
  r.git(["merge", "-q", "--no-edit", design]);
  const merged = r.git(["rev-parse", "HEAD"]);
  const again = await p.startPointTip(handle, { since: design });
  assert.equal(again!.commit, merged);
  assert.deepEqual(again!.unmerged, []);

  // `since` must be a full commit name.
  await rejectsWith(p.startPointTip(handle, { since: "HEAD" }), "invalid-request");
});

test("git-worktree: the checkout's start point, and a reset with asBase moves HEAD and baseCommit", async () => {
  const r = makeRepo("start-point-worktree");
  made.push(r.parent);
  const p = await GitWorktreeProvider.create({ base: "<parent>/worktrees" }, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const previousBase = r.git(["rev-parse", "HEAD"], handle.path);
  const work = commitIn(r, handle.path, "work.txt", "Work: half");
  const m = commitIn(r, r.dir, "main.txt", "main moved");

  const tip = await p.startPointTip(handle, { since: previousBase });
  assert.deepEqual(tip, { commit: m, startPoint: "HEAD", source: "checkout", from: r.dir, ref: "HEAD", previousBase, unmerged: [] });
  assert.deepEqual((await p.startPointTip(handle))!.unmerged, [{ commit: work, subject: "Work: half" }]);

  const preview = await p.previewReset(handle, { to: m, asBase: true });
  assert.equal(preview.detail.newBase, m);
  assert.deepEqual(preview.commits, [{ commit: work, subject: "Work: half" }]);
  const done = await p.reset(handle, { to: m, asBase: true });
  assert.equal(done.detail.newBase, m);
  assert.equal(r.git(["rev-parse", "HEAD"], handle.path), m);
  assert.equal(r.git(["symbolic-ref", "HEAD"], handle.path), `refs/heads/${p.branchFor(handle.cardId)}`);
  const record = readRecord(p.base, handle.cardId)!;
  assert.equal(record.detail.baseCommit, m);
  assert.equal(record.detail.startPoint, "HEAD");
  assert.equal(record.detail.createdBranch, "true");
});

test("tmpdir: startPointTip is null, and a reset ignores asBase", async () => {
  const r = makeRepo("start-point-tmpdir");
  made.push(r.parent);
  const root = path.join(r.parent, "tmp");
  const p = await DirectoryProvider.create({ root }, { projectDir: r.dir });
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  assert.equal(await p.startPointTip(handle), null);
  fs.writeFileSync(path.join(handle.path, "x.txt"), "x\n");
  const done = await p.reset(handle, { asBase: true });
  assert.deepEqual(done.discarded, ["x.txt"]);
});

test("asBase without a reset target is invalid-request, before anything changes", async () => {
  const r = makeRepo("start-point-asbase");
  made.push(r.parent);
  const providers: WorkspaceProvider[] = [
    await GitCloneProvider.create({ base: "<parent>/clones" }, ctx(r)),
    await GitWorktreeProvider.create({ base: "<parent>/worktrees" }, ctx(r)),
  ];
  for (const p of providers) {
    const { handle } = await p.provision({ cardId: card(), stage: "Work" });
    fs.writeFileSync(path.join(handle.path, "x.txt"), "x\n");
    await rejectsWith(p.reset(handle, { asBase: true }), "invalid-request", /cannot make a new base without a reset target/);
    await rejectsWith(p.previewReset(handle, { asBase: true }), "invalid-request");
    assert.ok(fs.existsSync(path.join(handle.path, "x.txt")), p.kind);
  }
});

test("S9: with fetch: true the start point is fetched with the user's own git config (url.insteadOf) through the fetch relay", async () => {
  const r = makeRepo("start-point-insteadof");
  made.push(r.parent);
  const bare = path.join(r.parent, "origin.git");
  r.git(["clone", "-q", "--bare", r.dir, bare], r.parent);
  const url = pathToFileURL(bare).href;
  const alias = "https://example.invalid/r.git";
  // Only the user's global config knows where the alias really is.
  fs.writeFileSync(r.env.GIT_CONFIG_GLOBAL!, `[url "${url}"]\n\tinsteadOf = ${alias}\n`);
  const p = await GitCloneProvider.create({ fetch: true, start_point: "main", origin: alias, base: "<parent>/clones" }, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });

  const other = path.join(r.parent, "other");
  r.git(["clone", "-q", url, other], r.parent);
  const o2 = commitIn(r, other, "o2.txt");
  r.git(["push", "-q", "origin", "HEAD:refs/heads/main"], other);

  const tip = await p.startPointTip(handle);
  assert.ok(tip !== null);
  assert.equal(tip.commit, o2);
  assert.equal(tip.source, "origin");
  assert.equal(tip.from, alias);
  assert.equal(r.git(["rev-parse", START_POINT_REF], handle.path), o2);
  const relay = path.join(p.base, ".nexus-transit", "fetch.git");
  assert.ok(fs.existsSync(path.join(relay, "HEAD")), "the fetch relay is a bare repository");
  assert.equal(r.git(["for-each-ref", "refs/nexus-transit/start/"], relay), "");
});
