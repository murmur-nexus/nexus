// createWorkspaceProvider's dispatch, every refusal at creation, and the launch option.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import type { FormationLaunchOptions } from "murmur-sdk-ts";

import {
  createWorkspaceProvider,
  DirectoryProvider,
  GitCloneProvider,
  GitWorktreeProvider,
  workdirLaunchOption,
  WorkspaceError,
  type WorkspaceHandle,
} from "../src/transit/workspace/index.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { makeProject } from "./support/transitBoard.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function repo(): TestRepo {
  const r = makeRepo("workspace-factory");
  made.push(r.parent);
  return r;
}

async function rejectsWith(p: Promise<unknown>, reason: string, pattern?: RegExp): Promise<void> {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof WorkspaceError, String(err));
    assert.equal(err.reason, reason, err.message);
    assert.equal(err.name, "WorkspaceError");
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

test("git-worktree, tmpdir and none are accepted", async () => {
  const r = repo();
  const ctx = { projectDir: r.dir, env: r.env };
  const g = await createWorkspaceProvider({ type: "git-worktree" }, ctx);
  assert.ok(g instanceof GitWorktreeProvider);
  assert.equal(g.kind, "git-worktree");
  assert.equal(g.base, path.join(r.parent, "proj-worktrees"));
  const g2 = await createWorkspaceProvider({ type: "git-worktree", config: null }, ctx);
  assert.ok(g2 instanceof GitWorktreeProvider);
  const t = await createWorkspaceProvider({ type: "tmpdir", config: { root: path.join(r.parent, "scratch") } }, ctx);
  assert.ok(t instanceof DirectoryProvider);
  assert.equal(t.kind, "tmpdir");
  assert.equal(await createWorkspaceProvider({ type: "none", config: { anything: 1 } }, ctx), null);
  assert.deepEqual(fs.readdirSync(r.parent).sort(), ["gitconfig", "home", "proj"]);
});

test("object-prefix, dolt-branch and unknown types are unsupported-kind", async () => {
  const ctx = { projectDir: makeProject("workspace-factory-kinds") };
  made.push(ctx.projectDir);
  await rejectsWith(createWorkspaceProvider({ type: "object-prefix" }, ctx), "unsupported-kind", /^object-prefix has no supplier in this build$/);
  await rejectsWith(
    createWorkspaceProvider({ type: "dolt-branch" }, ctx),
    "unsupported-kind",
    /^dolt-branch has no supplier in Transit 4a \(ADR 0017 e\)$/,
  );
  await rejectsWith(createWorkspaceProvider({ type: "s3" }, ctx), "unsupported-kind", /git-worktree, git-clone, tmpdir, none/);
});

test("git-clone is accepted, and creating it writes nothing", async () => {
  const r = repo();
  const ctx = { projectDir: r.dir, env: r.env };
  const c = await createWorkspaceProvider({ type: "git-clone", config: { depth: 1, origin: "https://example.invalid/o/r.git" } }, ctx);
  assert.ok(c instanceof GitCloneProvider);
  assert.equal(c.kind, "git-clone");
  assert.equal(c.base, path.join(r.parent, "proj-clones"));
  assert.equal(c.depth, 1);
  assert.equal(c.origin, "https://example.invalid/o/r.git");
  const c2 = await createWorkspaceProvider({ type: "git-clone" }, ctx);
  assert.ok(c2 instanceof GitCloneProvider);
  assert.equal(c2.depth, null);
  assert.equal(c2.origin, null);
  assert.deepEqual(fs.readdirSync(r.parent).sort(), ["gitconfig", "home", "proj"]);
});

test("tmpdir config refusals", async () => {
  const project = makeProject("workspace-factory-tmp");
  made.push(project);
  const ctx = { projectDir: project };
  await rejectsWith(createWorkspaceProvider({ type: "tmpdir", config: { colour: "red" } }, ctx), "invalid-config", /"colour".*allowed keys: root/);
  await rejectsWith(createWorkspaceProvider({ type: "tmpdir", config: { root: 7 } }, ctx), "invalid-config", /"root" must be a string/);
  await rejectsWith(createWorkspaceProvider({ type: "tmpdir", config: { root: "~/ws" } }, ctx), "invalid-config", /"root" starts with "~"/);
  await rejectsWith(createWorkspaceProvider({ type: "tmpdir", config: { root: "sub" } }, ctx), "inside-checkout", /inside the project directory/);
  assert.deepEqual(fs.readdirSync(project), []);
});

test("git-worktree config refusals leave the checkout as it was", async () => {
  const r = repo();
  const ctx = { projectDir: r.dir, env: r.env };
  const git = (config: Record<string, unknown>) => createWorkspaceProvider({ type: "git-worktree", config }, ctx);

  await rejectsWith(git({ base: "wt" }), "inside-checkout", new RegExp(`${r.dir}/wt.*inside the checkout`));
  await rejectsWith(git({ base: "<parent>/<repo-name>/.git/wt" }), "inside-checkout");
  await rejectsWith(git({ base: "<parent>/<repo-name>" }), "inside-checkout");
  await rejectsWith(git({ colour: "red" }), "invalid-config", /"colour".*allowed keys: repo, base, branch_prefix, start_point/);
  await rejectsWith(git({ base: 3 }), "invalid-config", /"base" must be a string/);
  await rejectsWith(git({ base: "~/wt" }), "invalid-config", /"base" starts with "~"/);
  await rejectsWith(git({ base: "<home>/wt" }), "invalid-config", /"base" uses <home>/);
  await rejectsWith(git({ branch_prefix: "bad..x/" }), "invalid-config", /"branch_prefix"/);
  await rejectsWith(git({ start_point: "no-such-ref" }), "invalid-config", /"start_point"/);
  await rejectsWith(git({ start_point: "--all" }), "invalid-config", /"start_point"/);
  await rejectsWith(git({ repo: "../home" }), "invalid-config", /"repo".*not inside a git working tree/);
  await rejectsWith(
    createWorkspaceProvider({ type: "git-worktree" }, { projectDir: r.parent, env: r.env }),
    "invalid-config",
    /"repo".*not inside a git working tree/,
  );
  assert.deepEqual(fs.readdirSync(r.dir).sort(), [".git", "a.txt", "b.txt"]);
  assert.equal(r.git(["status", "--porcelain", "--ignored", "--untracked-files=all"]), "");
  assert.deepEqual(fs.readdirSync(r.parent).sort(), ["gitconfig", "home", "proj"]);
});

test("git-worktree: base inside the git common directory of a linked checkout, or inside the project directory", async () => {
  const r = repo();
  const linked = path.join(r.parent, "linked");
  r.git(["worktree", "add", "-q", "-b", "side", linked]);
  // From the linked checkout, the main checkout's .git is the common directory but not inside the checkout.
  await rejectsWith(
    createWorkspaceProvider({ type: "git-worktree", config: { base: path.join(r.dir, ".git", "wt") } }, { projectDir: linked, env: r.env }),
    "inside-checkout",
    /inside the git common directory/,
  );
  const g = await createWorkspaceProvider({ type: "git-worktree" }, { projectDir: linked, env: r.env });
  assert.ok(g instanceof GitWorktreeProvider);
  assert.equal(g.checkout, linked);
  assert.equal(g.base, path.join(r.parent, "linked-worktrees"));

  // A project directory that is not the checkout, pointing at it with `repo`.
  const project = path.join(r.parent, "project");
  fs.mkdirSync(project);
  await rejectsWith(
    createWorkspaceProvider({ type: "git-worktree", config: { repo: "../proj", base: "wt" } }, { projectDir: project, env: r.env }),
    "inside-checkout",
    /inside the project directory/,
  );
  const viaRepo = await createWorkspaceProvider({ type: "git-worktree", config: { repo: "../proj" } }, { projectDir: project, env: r.env });
  assert.ok(viaRepo instanceof GitWorktreeProvider);
  assert.equal(viaRepo.checkout, r.dir);
  assert.deepEqual(fs.readdirSync(project), []);
});

test("workdirLaunchOption gives a single-capsule stage its --workdir, for either kind", async () => {
  const r = repo();
  const ctx = { projectDir: r.dir, env: r.env };
  const g = await createWorkspaceProvider({ type: "git-worktree" }, ctx);
  const t = await createWorkspaceProvider({ type: "tmpdir", config: { root: path.join(r.parent, "scratch") } }, ctx);
  assert.ok(g && t);
  const req = { cardId: "crd_0193e0b0c0d07a1b8c2d3e4f5a6b7c8d", stage: "Work" };
  const gh = g.locate(req);
  const th = t.locate(req);
  assert.deepEqual(workdirLaunchOption(gh), { workdir: path.join(r.parent, "proj-worktrees", req.cardId) });
  assert.deepEqual(workdirLaunchOption(th), { workdir: path.join(r.parent, "scratch", req.cardId) });
  const relative: WorkspaceHandle = { ...th, path: "scratch/x" };
  assert.throws(() => workdirLaunchOption(relative), TypeError);
});

test("a formation launch has no workdir to give", () => {
  const handle: WorkspaceHandle = { kind: "tmpdir", cardId: "c1", stage: "Work", path: "/tmp/c1" };
  // This line stops compiling if the SDK ever gives `mur run --roster` a workdir;
  // ADR 0017 d's gap is then closed and this module can offer one.
  // @ts-expect-error FormationLaunchOptions has no workdir
  const f: FormationLaunchOptions = { workdir: handle.path };
  assert.equal(typeof f, "object");
});
