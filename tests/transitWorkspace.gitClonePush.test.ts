// The git-clone provider's `push: stage`: the card's branch goes to origin
// through a bare relay with the host's own git, a clone made where none is
// starts from the card's branch on origin, and `commitFiles` commits a run's
// deliverables on the card's branch. Real temporary git repositories: two
// checkouts of one bare `origin.git`, each with its own base, standing in for
// two hosts.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { snapshotPaths } from "../src/dirSnapshot.js";
import {
  createWorkspaceProvider,
  GitCloneProvider,
  WorkspaceError,
  type WorkspaceContext,
  type WorkspaceHandle,
} from "../src/transit/workspace/index.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { markerDir } from "./support/plantedGit.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  r: TestRepo;
  /** `<parent>/origin.git`, a bare repository cloned from the checkout. */
  bare: string;
  /** Its file URL, the checkout's `origin` remote. */
  url: string;
  /** `<parent>/host2`, a second checkout of origin: another host. */
  host2: string;
}

function fixture(): Fixture {
  const r = makeRepo("workspace-clone-push");
  made.push(r.parent);
  const bare = path.join(r.parent, "origin.git");
  r.git(["clone", "-q", "--bare", r.dir, bare], r.parent);
  const url = pathToFileURL(bare).href;
  r.git(["remote", "add", "origin", url]);
  const host2 = path.join(r.parent, "host2");
  r.git(["clone", "-q", url, host2], r.parent);
  return { r, bare, url, host2 };
}

function ctx(r: TestRepo, extra: Partial<WorkspaceContext> = {}): WorkspaceContext {
  return { projectDir: r.dir, env: r.env, clock: () => 1_700_000_000_000, ...extra };
}

let seq = 0;
function card(): string {
  seq += 1;
  return `crd_0193e0b0c0d07a1b8c2d3e4f5a7c${seq.toString(16).padStart(4, "0")}`;
}

function commitIn(r: TestRepo, ws: string, name: string, body = `${name}\n`): string {
  fs.mkdirSync(path.dirname(path.join(ws, name)), { recursive: true });
  fs.writeFileSync(path.join(ws, name), body);
  r.git(["add", name], ws);
  r.git(["commit", "-q", "-m", name], ws);
  return r.git(["rev-parse", "HEAD"], ws);
}

/** The commit `refs/heads/<branch>` names in the bare repository, or null. */
function remoteRef(r: TestRepo, bare: string, branch: string): string | null {
  try {
    return r.git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], bare);
  } catch {
    return null;
  }
}

function record(base: string, id: string): { detail: Record<string, string> } {
  return JSON.parse(fs.readFileSync(path.join(base, ".nexus-transit", `${id}.json`), "utf8"));
}

/** Everything about the source checkout a provider must never change. */
function checkoutState(r: TestRepo) {
  const roots = fs.readdirSync(r.dir).filter((n) => n !== ".git");
  return {
    entries: [...snapshotPaths(r.dir, roots).entries],
    status: r.git(["status", "--porcelain=v1", "--untracked-files=all", "--ignored"]),
    head: r.git(["rev-parse", "HEAD"]),
    refs: r.git(["for-each-ref", "--format=%(refname) %(objectname)"]),
    config: r.git(["config", "--local", "--list"]),
    fetchHead: fs.existsSync(path.join(r.dir, ".git", "FETCH_HEAD")),
  };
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

async function pushed(p: GitCloneProvider, handle: WorkspaceHandle, lastPushed: string | null = null) {
  const result = await p.push(handle, { lastPushed });
  assert.ok(result !== null);
  assert.equal(result.outcome, "pushed", JSON.stringify(result));
  return result as Extract<typeof result, { outcome: "pushed" }>;
}

async function failed(p: GitCloneProvider, handle: WorkspaceHandle, lastPushed: string | null = null) {
  const result = await p.push(handle, { lastPushed });
  assert.ok(result !== null);
  assert.equal(result.outcome, "failed", JSON.stringify(result));
  return result as Extract<typeof result, { outcome: "failed" }>;
}

// ── S3: another host starts from the card's branch on origin ────────────────

test("S3: a clone made on a second host starts from the card's branch the first host pushed; a card with no branch starts from start_point", async () => {
  const f = fixture();
  const { r } = f;
  const before = checkoutState(r);
  const p1 = await GitCloneProvider.create({ push: "stage" }, ctx(r));
  assert.equal(p1.pushMode, "stage");
  const p2 = await GitCloneProvider.create({ push: "stage" }, ctx(r, { projectDir: f.host2 }));
  assert.notEqual(p1.base, p2.base);
  const id = card();
  const branch = `transit/${id}`;

  const first = await p1.provision({ cardId: id, stage: "Design" });
  assert.equal(first.restored, undefined, "origin had no card branch yet");
  const work = commitIn(r, first.handle.path, "design.md");
  const result = await pushed(p1, first.handle);
  assert.deepEqual(result, { outcome: "pushed", branch, url: f.url, commit: work, forced: false, unchanged: false });
  assert.equal(remoteRef(r, f.bare, branch), work);
  assert.equal(r.git(["rev-parse", `refs/remotes/origin/${branch}`], first.handle.path), work);
  // The relay holds no card ref after the push.
  const relay = path.join(p1.base, ".nexus-transit", "push.git");
  assert.equal(r.git(["for-each-ref", "refs/nexus-transit/"], relay), "");
  // A second push of the same tip is already there.
  assert.equal((await pushed(p1, first.handle, work)).unchanged, true);
  // A pushed clone tears down clean: nothing unpushed.
  assert.equal((await p1.teardown(first.handle)).outcome, "removed");

  const second = await p2.provision({ cardId: id, stage: "Work" });
  assert.deepEqual(second.restored, { url: f.url, ref: `refs/heads/${branch}`, commit: work });
  assert.equal(r.git(["rev-parse", "HEAD"], second.handle.path), work);
  assert.equal(r.git(["symbolic-ref", "HEAD"], second.handle.path), `refs/heads/${branch}`);
  assert.ok(fs.existsSync(path.join(second.handle.path, "design.md")));
  assert.deepEqual(record(p2.base, id).detail, {
    repo: f.host2,
    branch,
    baseCommit: work,
    startPoint: `refs/heads/${branch}`,
    origin: f.url,
    fetchedFrom: f.url,
    fetchedRef: `refs/heads/${branch}`,
    restored: "true",
  });
  // origin/HEAD is left where git clone put it.
  assert.equal(r.git(["symbolic-ref", "refs/remotes/origin/HEAD"], second.handle.path), "refs/remotes/origin/main");

  // The first host's deleted clone comes back at the same commit, from origin, with a new record.
  const again = await p1.provision({ cardId: id, stage: "Review" });
  assert.equal(again.restored?.commit, work);
  assert.equal(r.git(["rev-parse", "HEAD"], again.handle.path), work);

  const other = card();
  const fresh = await p2.provision({ cardId: other, stage: "Design" });
  assert.equal(fresh.restored, undefined);
  assert.equal(r.git(["rev-parse", "HEAD"], fresh.handle.path), r.git(["rev-parse", "HEAD"], f.host2));
  assert.equal(record(p2.base, other).detail.restored, undefined);

  assert.deepEqual(checkoutState(r), before, "the source checkout is never written");
});

test("S3: a missing clone (deleted directory, record kept) is made again from the card's branch on origin", async () => {
  const f = fixture();
  const { r } = f;
  const p = await GitCloneProvider.create({ push: "stage" }, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Design" });
  const base = r.git(["rev-parse", "HEAD"], handle.path);
  const work = commitIn(r, handle.path, "a-stage.md");
  await pushed(p, handle);
  fs.rmSync(handle.path, { recursive: true, force: true });
  assert.equal((await p.describe(handle)).state, "missing");
  const again = await p.provision({ cardId: id, stage: "Work" });
  assert.equal(again.created, true);
  assert.equal(again.restored?.commit, work);
  assert.equal(r.git(["rev-parse", "HEAD"], handle.path), work);
  const detail = record(p.base, id).detail;
  assert.equal(detail.baseCommit, work);
  assert.equal(detail.restored, "true");
  assert.notEqual(detail.baseCommit, base);
  // A reset to the base keeps the earlier work.
  assert.equal((await p.previewReset(handle)).detail.resetTo, work);
});

test("fromRemote: false makes the clone as before, without asking origin", async () => {
  const f = fixture();
  const { r } = f;
  const p = await GitCloneProvider.create({ push: "stage" }, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Design" });
  commitIn(r, handle.path, "old.md");
  await pushed(p, handle);
  fs.rmSync(handle.path, { recursive: true, force: true });
  fs.rmSync(path.join(p.base, ".nexus-transit", `${id}.json`));
  const again = await p.provision({ cardId: id, stage: "Design" }, { fromRemote: false });
  assert.equal(again.restored, undefined);
  assert.equal(r.git(["rev-parse", "HEAD"], handle.path), r.git(["rev-parse", "HEAD"]));
});

test("a lookup on an unreachable origin throws fetch-failed with the card-branch wording and leaves no clone, record or staging directory", async () => {
  const f = fixture();
  const { r } = f;
  const gone = pathToFileURL(path.join(r.parent, "no-such-origin.git")).href;
  const p = await GitCloneProvider.create({ push: "stage", origin: gone }, ctx(r));
  const id = card();
  await rejectsWith(
    p.provision({ cardId: id, stage: "Design" }),
    "fetch-failed",
    new RegExp(`^card branch "transit/${id}" could not be looked up on ${gone.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: `),
  );
  assert.equal(fs.existsSync(path.join(p.base, id)), false);
  assert.equal(fs.existsSync(path.join(p.base, ".nexus-transit", `${id}.json`)), false);
  assert.equal(fs.existsSync(path.join(p.base, ".nexus-transit", `${id}.staging`)), false);
});

test("credentials in the origin URL are redacted in a lookup failure and in a push result", async () => {
  const f = fixture();
  const { r } = f;
  const secret = "http://user:hunter2@127.0.0.1:9/nope.git";
  const p = await GitCloneProvider.create({ push: "stage", origin: secret }, ctx(r, { fetchTimeoutMs: 20_000 }));
  const err = await rejectsWith(p.provision({ cardId: card(), stage: "Design" }), "fetch-failed");
  assert.doesNotMatch(err.message, /hunter2/);
  assert.match(err.message, /http:\/\/\*\*\*@127\.0\.0\.1:9\/nope\.git/);
  const q = await GitCloneProvider.create({ push: "stage", origin: secret, base: "<parent>/q-clones" }, ctx(r, { fetchTimeoutMs: 20_000 }));
  const id = card();
  const { handle } = await q.provision({ cardId: id, stage: "Design" }, { fromRemote: false });
  const result = await failed(q, handle);
  assert.equal(result.url, "http://***@127.0.0.1:9/nope.git");
  assert.doesNotMatch(result.reason, /hunter2/);
  assert.match(result.reason, new RegExp(`^card branch "transit/${id}" could not be pushed to http://\\*\\*\\*@127\\.0\\.0\\.1:9/nope\\.git: `));
});

// ── S9: host config, never the clone's ──────────────────────────────────────

test("S9a: the host's global insteadOf applies to the lookup and the push", async () => {
  const f = fixture();
  const { r } = f;
  fs.appendFileSync(r.env.GIT_CONFIG_GLOBAL!, `[url "${f.url}"]\n\tinsteadOf = nexus-alias:origin\n`);
  const p = await GitCloneProvider.create({ push: "stage", origin: "nexus-alias:origin" }, ctx(r));
  const id = card();
  const { handle, restored } = await p.provision({ cardId: id, stage: "Design" });
  assert.equal(restored, undefined);
  const work = commitIn(r, handle.path, "x.md");
  const result = await pushed(p, handle);
  assert.equal(result.url, "nexus-alias:origin");
  assert.equal(remoteRef(r, f.bare, `transit/${id}`), work);
  const q = await GitCloneProvider.create({ push: "stage", origin: "nexus-alias:origin", base: "<parent>/q-clones" }, ctx(r));
  assert.equal((await q.provision({ cardId: id, stage: "Work" })).restored?.commit, work);
});

test("S9b: a pushurl planted in the clone's config is ignored: the push goes to the provider's URL", async () => {
  const f = fixture();
  const { r } = f;
  const decoy = path.join(r.parent, "decoy.git");
  r.git(["init", "-q", "--bare", decoy], r.parent);
  const p = await GitCloneProvider.create({ push: "stage" }, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Design" });
  const work = commitIn(r, handle.path, "y.md");
  r.git(["config", "--local", "remote.origin.pushurl", pathToFileURL(decoy).href], handle.path);
  r.git(["config", "--local", `remote.${f.url}.url`, pathToFileURL(decoy).href], handle.path);
  await pushed(p, handle);
  assert.equal(remoteRef(r, f.bare, `transit/${id}`), work);
  assert.equal(r.git(["for-each-ref"], decoy), "");
});

test("S9c: a pre-push hook planted in the clone does not run", async () => {
  const f = fixture();
  const { r } = f;
  const markers = markerDir(r.parent);
  const p = await GitCloneProvider.create({ push: "stage" }, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Design" });
  commitIn(r, handle.path, "z.md");
  const hooks = path.join(handle.path, ".git", "hooks");
  fs.mkdirSync(hooks, { recursive: true });
  for (const name of ["pre-push", "reference-transaction", "post-update", "pre-receive"]) {
    fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\ntouch '${path.join(markers, name)}'\n`, { mode: 0o755 });
  }
  await pushed(p, handle);
  assert.deepEqual(fs.readdirSync(markers), []);
});

test("S9d: a planted core.sshCommand refuses the push with the trust message, and origin is unchanged", async () => {
  const f = fixture();
  const { r } = f;
  const markers = markerDir(r.parent);
  const p = await GitCloneProvider.create({ push: "stage" }, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Design" });
  commitIn(r, handle.path, "w.md");
  fs.appendFileSync(path.join(handle.path, ".git", "config"), `[core]\n\tsshCommand = "touch ${markers}/ssh; false"\n`);
  const result = await failed(p, handle);
  assert.match(result.reason, /has git config nexus will not run git under: core\.sshcommand/);
  assert.equal(remoteRef(r, f.bare, `transit/${id}`), null);
  assert.deepEqual(fs.readdirSync(markers), []);
});

test("S9e: planted alternates refuse the push, naming the file", async () => {
  const f = fixture();
  const { r } = f;
  const p = await GitCloneProvider.create({ push: "stage" }, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Design" });
  commitIn(r, handle.path, "v.md");
  const file = path.join(handle.path, ".git", "objects", "info", "alternates");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${path.join(r.dir, ".git", "objects")}\n`);
  const result = await failed(p, handle);
  assert.equal(result.reason, `workspace ${handle.path} borrows objects through ${file}; nexus will not push from it`);
  assert.equal(remoteRef(r, f.bare, `transit/${id}`), null);
});

test("a clone that is not present, or has no card branch, is a failed result, not a throw", async () => {
  const f = fixture();
  const { r } = f;
  const p = await GitCloneProvider.create({ push: "stage" }, ctx(r));
  const id = card();
  const handle = p.locate({ cardId: id, stage: "Design" });
  assert.equal((await failed(p, handle)).reason, `card branch "transit/${id}" was not pushed: its clone ${handle.path} is absent on this host`);
  await p.provision({ cardId: id, stage: "Design" });
  r.git(["checkout", "-q", "--detach"], handle.path);
  r.git(["branch", "-q", "-D", `transit/${id}`], handle.path);
  assert.equal((await failed(p, handle)).reason, `workspace ${handle.path} has no branch transit/${id} to push`);
});

// ── The lease ───────────────────────────────────────────────────────────────

test("lease: a rewritten branch is forced over the commit this board last pushed, and refused over anyone else's", async () => {
  const f = fixture();
  const { r } = f;
  const p = await GitCloneProvider.create({ push: "stage" }, ctx(r));
  const id = card();
  const branch = `transit/${id}`;
  const { handle } = await p.provision({ cardId: id, stage: "Design" });
  const c1 = commitIn(r, handle.path, "one.md");
  await pushed(p, handle);
  // A rerun: back to the base, then other work.
  r.git(["reset", "-q", "--hard", "HEAD~1"], handle.path);
  const c2 = commitIn(r, handle.path, "two.md");
  // With no lastPushed the push is refused, and nothing is forced.
  const never = await failed(p, handle, null);
  assert.equal(
    never.reason,
    `card branch "${branch}" on ${f.url} is not where this board last pushed it (never pushed), and ${c2.slice(0, 12)} does not build on it; push or delete that branch there yourself`,
  );
  assert.equal(remoteRef(r, f.bare, branch), c1);
  const forced = await pushed(p, handle, c1);
  assert.equal(forced.forced, true);
  assert.equal(remoteRef(r, f.bare, branch), c2);

  // Someone else moves the branch on origin.
  r.git(["fetch", "-q", "origin", `refs/heads/${branch}:refs/remotes/origin/${branch}`], f.host2);
  r.git(["checkout", "-q", "-b", "theirs", `origin/${branch}`], f.host2);
  const c3 = commitIn(r, f.host2, "theirs.md");
  r.git(["push", "-q", "origin", `HEAD:refs/heads/${branch}`], f.host2);
  r.git(["reset", "-q", "--hard", "HEAD~1"], handle.path);
  const c4 = commitIn(r, handle.path, "four.md");
  const refused = await failed(p, handle, c2);
  assert.equal(
    refused.reason,
    `card branch "${branch}" on ${f.url} is not where this board last pushed it (${c2.slice(0, 12)}), and ${c4.slice(0, 12)} does not build on it; push or delete that branch there yourself`,
  );
  assert.equal(remoteRef(r, f.bare, branch), c3, "nothing was forced");
  // Once that branch is gone from origin, the push goes through.
  r.git(["update-ref", "-d", `refs/heads/${branch}`], f.bare);
  assert.equal((await pushed(p, handle, c2)).forced, false);
  assert.equal(remoteRef(r, f.bare, branch), c4);
});

// ── commitFiles ─────────────────────────────────────────────────────────────

test("commitFiles commits only the listed files, is unchanged the second time, and refuses a detached HEAD", async () => {
  const f = fixture();
  const { r } = f;
  const p = await GitCloneProvider.create({ push: "stage" }, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Design" });
  const ws = handle.path;
  fs.mkdirSync(path.join(ws, "docs"));
  fs.writeFileSync(path.join(ws, "docs", "plan.md"), "plan\n");
  fs.writeFileSync(path.join(ws, "scratch.md"), "scratch\n");
  fs.writeFileSync(path.join(ws, "staged.md"), "staged\n");
  r.git(["add", "staged.md"], ws);
  const result = await p.commitFiles(handle, ["docs/plan.md", "../escape.md", ".git/config", "/abs.md", "missing.md"], "transit: Design deliverables for card 1");
  assert.ok(result !== null && result.outcome === "committed", JSON.stringify(result));
  assert.deepEqual(result.paths, ["docs/plan.md"]);
  assert.equal(r.git(["rev-parse", "HEAD"], ws), result.commit);
  assert.equal(r.git(["log", "-1", "--format=%s"], ws), "transit: Design deliverables for card 1");
  assert.equal(r.git(["show", "--name-only", "--format=", "HEAD"], ws), "docs/plan.md");
  // Other staged and untracked paths are left as they were.
  assert.equal(r.git(["status", "--porcelain=v1", "--untracked-files=all"], ws), "A  staged.md\n?? scratch.md");
  assert.deepEqual(await p.commitFiles(handle, ["docs/plan.md"], "again"), { outcome: "unchanged" });
  r.git(["checkout", "-q", "--detach"], ws);
  const refused = await p.commitFiles(handle, ["scratch.md"], "detached");
  assert.equal(refused?.outcome, "refused");
  assert.match((refused as { reason: string }).reason, new RegExp(`^HEAD is not on transit/${id}`));
});

test("commitFiles commits as nexus transit when the clone has no identity", async () => {
  const f = fixture();
  const { r } = f;
  const env = { ...r.env };
  for (const name of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) delete env[name];
  const p = await GitCloneProvider.create({ push: "stage" }, ctx(r, { env }));
  const { handle } = await p.provision({ cardId: card(), stage: "Design" });
  fs.writeFileSync(path.join(handle.path, "doc.md"), "doc\n");
  const result = await p.commitFiles(handle, ["doc.md"], "m");
  assert.equal(result?.outcome, "committed", JSON.stringify(result));
  assert.equal(r.git(["log", "-1", "--format=%an <%ae> / %cn <%ce>"], handle.path), "nexus transit <transit@nexus.invalid> / nexus transit <transit@nexus.invalid>");
});

// ── S10: config ─────────────────────────────────────────────────────────────

test("S10: push config refusals; without push nothing pushes and origin is never contacted; other providers return null", async () => {
  const f = fixture();
  const { r } = f;
  for (const bad of ["always", true, 1, ""]) {
    await rejectsWith(
      GitCloneProvider.create({ push: bad }, ctx(r)),
      "invalid-config",
      new RegExp(`^git-clone config key "push" must be stage; got ${JSON.stringify(bad).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
    );
  }
  r.git(["remote", "remove", "origin"]);
  await rejectsWith(
    GitCloneProvider.create({ push: "stage" }, ctx(r)),
    "invalid-config",
    new RegExp(`^git-clone config key "push": stage needs an origin to push to: set the "origin" config key, or give ${r.dir} an origin remote$`),
  );

  // An unreachable origin: without push (and without fetch), nothing asks it.
  const gone = pathToFileURL(path.join(r.parent, "no-such-origin.git")).href;
  const p = await GitCloneProvider.create({ origin: gone }, ctx(r));
  assert.equal(p.pushMode, null);
  const { handle, restored } = await p.provision({ cardId: card(), stage: "Design" });
  assert.equal(restored, undefined);
  assert.equal(await p.push(handle, { lastPushed: null }), null);

  const worktree = await createWorkspaceProvider({ type: "git-worktree", config: { base: "<parent>/wt" } }, ctx(r));
  const tmp = await createWorkspaceProvider({ type: "tmpdir", config: { root: path.join(r.parent, "tmp") } }, ctx(r));
  for (const provider of [worktree!, tmp!]) {
    const h = provider.locate({ cardId: card(), stage: "Design" });
    assert.equal(await provider.push(h, { lastPushed: null }), null);
    assert.equal(await provider.commitFiles(h, ["a.txt"], "m"), null);
  }
});
