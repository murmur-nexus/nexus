// A git-worktree workspace whose `.git` file no longer names the admin directory
// git registers for it is not one the provider made, and nexus runs no git in it;
// nor does nexus run git inside a submodule a capsule populated in its worktree.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { runGit, STATUS_ARGS } from "../src/transit/workspace/git.js";
import { GitWorktreeProvider, WorkspaceError, type WorkspaceContext, type WorkspaceHandle } from "../src/transit/workspace/index.js";
import { addSubmodule, makeRepo, type TestRepo } from "./support/gitRepo.js";
import { markerDir, plantSubmoduleRepo, staleRewrite, treeState } from "./support/plantedGit.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function repo(): TestRepo {
  const r = makeRepo("workspace-gitdir");
  made.push(r.parent);
  return r;
}

function ctx(r: TestRepo): WorkspaceContext {
  return { projectDir: r.dir, env: r.env, clock: () => 1_700_000_000_000 };
}

let seq = 0;
function card(): string {
  seq += 1;
  return `crd_0193e0b0c0d07a1b8c2d3e4f5a6c${seq.toString(16).padStart(4, "0")}`;
}

function worktreePaths(r: TestRepo): string[] {
  return r
    .git(["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length));
}

async function rejectsWith(p: Promise<unknown>, reason: string): Promise<void> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof WorkspaceError, `expected WorkspaceError, got ${String(err)}`);
    assert.equal(err.reason, reason, err.message);
    return;
  }
  assert.fail(`expected a ${reason} rejection`);
}

async function provisioned(r: TestRepo): Promise<{ p: GitWorktreeProvider; handle: WorkspaceHandle; dotGit: string; original: string }> {
  const p = await GitWorktreeProvider.create({}, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const dotGit = path.join(handle.path, ".git");
  return { p, handle, dotGit, original: fs.readFileSync(dotGit, "utf8") };
}

async function assertForeign(p: GitWorktreeProvider, handle: WorkspaceHandle): Promise<void> {
  assert.equal((await p.describe(handle)).state, "foreign");
  await rejectsWith(p.provision({ cardId: handle.cardId, stage: "Work" }), "foreign");
  await rejectsWith(p.previewReset(handle), "foreign");
  await rejectsWith(p.reset(handle), "foreign");
  const torn = await p.teardown(handle);
  assert.ok(torn.outcome === "refused" && torn.reason === "foreign", JSON.stringify(torn));
}

test("S16: a .git file pointing at a repository inside the workspace is foreign, and its config never runs", async () => {
  const r = repo();
  const { p, handle, dotGit } = await provisioned(r);
  const ws = handle.path;
  const markers = path.join(r.parent, "markers");
  fs.mkdirSync(markers);

  const fresh = path.join(r.parent, "fresh");
  r.git(["init", "-q", fresh], r.parent);
  const evil = path.join(ws, "evil");
  fs.cpSync(path.join(fresh, ".git"), evil, { recursive: true });
  r.git(["config", "--file", path.join(evil, "config"), "core.fsmonitor", `touch ${markers}/fsmonitor; false`], r.parent);
  fs.writeFileSync(dotGit, `gitdir: ${evil}\n`);
  staleRewrite(path.join(ws, "a.txt"));

  await assertForeign(p, handle);
  assert.deepEqual(fs.readdirSync(markers), []);
  assert.ok(worktreePaths(r).includes(ws), "the source still lists the worktree");
  assert.equal(fs.readFileSync(dotGit, "utf8"), `gitdir: ${evil}\n`);
});

test("S16: a .git directory or a .git symlink in a git-worktree workspace is foreign", async () => {
  const r = repo();

  const asDir = await provisioned(r);
  const gitdir = asDir.original.trim().slice("gitdir: ".length);
  fs.rmSync(asDir.dotGit);
  fs.cpSync(gitdir, asDir.dotGit, { recursive: true });
  await assertForeign(asDir.p, asDir.handle);
  assert.ok(fs.lstatSync(asDir.dotGit).isDirectory());

  const asLink = await provisioned(r);
  fs.rmSync(asLink.dotGit);
  fs.symlinkSync(asLink.original.trim().slice("gitdir: ".length), asLink.dotGit);
  await assertForeign(asLink.p, asLink.handle);
  assert.ok(fs.lstatSync(asLink.dotGit).isSymbolicLink());
});

test("S16: a .git file rewritten with its own content, or as a relative gitdir to the same place, is still present", async () => {
  const r = repo();

  const same = await provisioned(r);
  fs.writeFileSync(same.dotGit, same.original);
  assert.equal((await same.p.describe(same.handle)).state, "present");
  fs.writeFileSync(path.join(same.handle.path, "u.txt"), "u\n");
  assert.deepEqual((await same.p.reset(same.handle)).discarded, ["u.txt"]);
  assert.equal(fs.existsSync(path.join(same.handle.path, "u.txt")), false);

  const relative = await provisioned(r);
  const gitdir = relative.original.trim().slice("gitdir: ".length);
  fs.writeFileSync(relative.dotGit, `gitdir: ${path.relative(relative.handle.path, gitdir)}\n`);
  assert.equal((await relative.p.describe(relative.handle)).state, "present");
  assert.deepEqual((await relative.p.teardown(relative.handle)).outcome, "removed");
});

/** A repository with `sm` committed as a submodule, and a card's worktree of it, whose `sm/` is empty. */
async function withSubmodule(): Promise<{ r: TestRepo; p: GitWorktreeProvider; handle: WorkspaceHandle }> {
  const r = repo();
  const sub = makeRepo("workspace-gitdir-sub");
  made.push(sub.parent);
  addSubmodule(r, sub);
  const { p, handle } = await provisioned(r);
  assert.deepEqual(fs.readdirSync(path.join(handle.path, "sm")), [], "the worktree's submodule starts empty");
  return { r, p, handle };
}

/** What `p` rejected with, or a note that it resolved. */
async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  return "resolved";
}

function untrustedMessage(err: unknown): string {
  assert.ok(err instanceof WorkspaceError, `expected an untrusted WorkspaceError, got ${String(err)}`);
  assert.equal(err.reason, "untrusted", err.message);
  return err.message;
}

test("S1/S2: a worktree with a populated submodule is refused as untrusted, its fsmonitor never runs, and nothing changes", async () => {
  const { r, p, handle } = await withSubmodule();
  const ws = handle.path;
  const markers = markerDir(r.parent);
  plantSubmoduleRepo(r.git, ws, markers);

  assert.equal((await p.describe(handle)).state, "present");
  assert.deepEqual(fs.readdirSync(markers), []);
  const before = { tree: treeState(ws), head: r.git(["rev-parse", "HEAD"], ws), worktrees: worktreePaths(r) };

  const expected =
    `workspace ${ws} has a populated submodule at sm; nexus does not run git inside a repository nested in a worktree, ` +
    `so it cannot tell whether one holds work; remove it, then try again`;
  // Each call's markers are checked before its outcome, so a git that ran the fsmonitor is what fails first.
  const previewErr = await rejection(p.previewReset(handle));
  assert.deepEqual(fs.readdirSync(markers), []);
  const previewed = untrustedMessage(previewErr);
  assert.equal(previewed, expected);
  const resetErr = await rejection(p.reset(handle));
  assert.deepEqual(fs.readdirSync(markers), []);
  assert.equal(untrustedMessage(resetErr), previewed);
  const torn = await p.teardown(handle);
  assert.deepEqual(fs.readdirSync(markers), []);
  assert.deepEqual(torn, { outcome: "refused", path: ws, reason: "untrusted", message: expected, paths: [] });

  assert.deepEqual({ tree: treeState(ws), head: r.git(["rev-parse", "HEAD"], ws), worktrees: worktreePaths(r) }, before);
  assert.deepEqual(fs.readdirSync(markers), []);

  // S2: the plant is live: the status nexus used to run recurses into the submodule and runs its fsmonitor.
  r.git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], ws);
  assert.ok(fs.existsSync(path.join(markers, "sub-fsmonitor")), "plain git status ran the submodule's fsmonitor");
});

test("entryPoint and reset to: a populated submodule is never entered; entryPoint reports the refusal with dirty null", async () => {
  const { r, p, handle } = await withSubmodule();
  const ws = handle.path;
  const markers = markerDir(r.parent);
  plantSubmoduleRepo(r.git, ws, markers);
  const head = r.git(["rev-parse", "HEAD"], ws);
  const before = treeState(ws);

  const entry = await p.entryPoint(handle);
  assert.deepEqual(fs.readdirSync(markers), []);
  assert.equal(entry.commit, head);
  assert.equal(entry.dirty, null);
  assert.match(entry.untrusted ?? "", /has a populated submodule at sm;/);

  untrustedMessage(await rejection(p.reset(handle, { to: head })));
  untrustedMessage(await rejection(p.previewReset(handle, { to: head })));
  assert.deepEqual(fs.readdirSync(markers), []);
  assert.deepEqual(treeState(ws), before);
});

test("entryPoint with keep and reset with restore: a dirty worktree with a populated submodule is checked first and saves nothing", async () => {
  const { r, p, handle } = await withSubmodule();
  const ws = handle.path;
  const markers = markerDir(r.parent);
  plantSubmoduleRepo(r.git, ws, markers);
  fs.writeFileSync(path.join(ws, "dirty.txt"), "dirty\n");
  const head = r.git(["rev-parse", "HEAD"], ws);
  const before = { tree: treeState(ws), common: treeState(path.join(r.dir, ".git")) };

  const entry = await p.entryPoint(handle, { keep: { address: "Work", visit: 1 } });
  assert.deepEqual(fs.readdirSync(markers), []);
  assert.equal(entry.commit, head);
  assert.equal(entry.dirty, null);
  assert.equal(entry.snapshot, null);
  assert.equal(entry.snapshotError, null);
  assert.match(entry.untrusted ?? "", /has a populated submodule at sm;/);

  const restore = { id: head, ref: `refs/worktree/transit/entry/${handle.cardId}/1/Work/${head}` };
  untrustedMessage(await rejection(p.reset(handle, { to: head, restore })));
  untrustedMessage(await rejection(p.previewReset(handle, { to: head, restore })));
  assert.deepEqual(fs.readdirSync(markers), []);
  assert.deepEqual({ tree: treeState(ws), common: treeState(path.join(r.dir, ".git")) }, before, "no ref, object or file was written");
});

test("S3: STATUS_ARGS never runs git in a populated submodule", async () => {
  const { r, handle } = await withSubmodule();
  const ws = handle.path;
  const markers = markerDir(r.parent);
  plantSubmoduleRepo(r.git, ws, markers);

  assert.ok((STATUS_ARGS as readonly string[]).includes("--ignore-submodules=dirty"));
  const status = await runGit({ env: r.env }, ws, STATUS_ARGS);
  assert.equal(status.code, 0, status.stderr);
  assert.deepEqual(fs.readdirSync(markers), []);
});

test("S4: a .git file naming another card's gitdir is foreign, and the other card's worktree is untouched", async () => {
  const r = repo();
  const p = await GitWorktreeProvider.create({}, ctx(r));
  const a = (await p.provision({ cardId: card(), stage: "Work" })).handle;
  const b = (await p.provision({ cardId: card(), stage: "Work" })).handle;
  const aDotGit = path.join(a.path, ".git");
  const bGitdir = fs.readFileSync(path.join(b.path, ".git"), "utf8").trim().slice("gitdir: ".length);
  assert.equal(fs.realpathSync(path.dirname(bGitdir)), path.join(p.commonDir, "worktrees"), "the old rule accepted it");

  const bState = () => ({
    head: r.git(["rev-parse", "HEAD"], b.path),
    tip: r.git(["rev-parse", `refs/heads/${p.branchFor(b.cardId)}`]),
    index: fs.readFileSync(path.join(bGitdir, "index")).toString("base64"),
    tree: treeState(b.path),
  });
  const before = bState();

  fs.writeFileSync(aDotGit, `gitdir: ${bGitdir}\n`);
  staleRewrite(path.join(a.path, "a.txt"));
  fs.writeFileSync(path.join(a.path, "u.txt"), "u\n");
  await assertForeign(p, a);

  assert.deepEqual(bState(), before);
  assert.equal((await p.describe(b)).state, "present");
  assert.equal(fs.readFileSync(aDotGit, "utf8"), `gitdir: ${bGitdir}\n`);
  const listed = worktreePaths(r);
  assert.ok(listed.includes(a.path) && listed.includes(b.path), listed.join(", "));

  const c = (await p.provision({ cardId: card(), stage: "Work" })).handle;
  const d = (await p.provision({ cardId: card(), stage: "Work" })).handle;
  const cText = fs.readFileSync(path.join(c.path, ".git"), "utf8");
  const dText = fs.readFileSync(path.join(d.path, ".git"), "utf8");
  fs.writeFileSync(path.join(c.path, ".git"), dText);
  fs.writeFileSync(path.join(d.path, ".git"), cText);
  await assertForeign(p, c);
  await assertForeign(p, d);
});

test("S5: a worktree whose admin directory git gave a suffixed name is still present, and resets and tears down", async () => {
  const r = repo();
  const id = card();
  const first = await GitWorktreeProvider.create({}, ctx(r));
  const second = await GitWorktreeProvider.create({ base: path.join(r.parent, "other"), branch_prefix: "alt/" }, ctx(r));
  const one = (await first.provision({ cardId: id, stage: "Work" })).handle;
  const two = (await second.provision({ cardId: id, stage: "Work" })).handle;
  const admin = fs.readFileSync(path.join(two.path, ".git"), "utf8").trim().slice("gitdir: ".length);
  assert.notEqual(path.basename(admin), id, "git suffixed the second worktree's admin directory");

  assert.equal((await second.describe(two)).state, "present");
  fs.writeFileSync(path.join(two.path, "u.txt"), "u\n");
  assert.deepEqual((await second.reset(two)).discarded, ["u.txt"]);
  assert.equal((await second.teardown(two)).outcome, "removed");
  assert.equal((await first.describe(one)).state, "present");
});

test("S6: a worktree whose committed submodule is empty previews a reset and tears down", async () => {
  const { p, handle } = await withSubmodule();
  const preview = await p.previewReset(handle);
  assert.deepEqual(preview.discarded, []);
  assert.equal((await p.teardown(handle)).outcome, "removed");
  assert.equal(fs.existsSync(handle.path), false);
});
