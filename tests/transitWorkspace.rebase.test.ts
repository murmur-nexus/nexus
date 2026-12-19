// `rebase(handle, { onto })`: what a `rebase_on_start` stage asks a workspace
// provider for before each run. A git-clone moves the card's line of work onto
// the start point's tip, its own commits replayed and its uncommitted changes
// carried across; a refusal or a conflict leaves the clone exactly as it was.
// tmpdir and git-worktree do not rebase. Real temporary git repositories.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  DirectoryProvider,
  GitCloneProvider,
  GitWorktreeProvider,
  WorkspaceError,
  type WorkspaceContext,
  type WorkspaceHandle,
} from "../src/transit/workspace/index.js";
import { REBASE_CARRY_MESSAGE } from "../src/transit/workspace/gitClone.js";
import { readRecord, recordPath } from "../src/transit/workspace/records.js";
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
  return `crd_0193e0b0c0d07a1b8c2d3e4f5a6e${seq.toString(16).padStart(4, "0")}`;
}

function write(cwd: string, name: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
  fs.writeFileSync(path.join(cwd, name), text);
}

function commitIn(r: TestRepo, cwd: string, name: string, subject = name, text = `${name}\n`): string {
  write(cwd, name, text);
  r.git(["add", name], cwd);
  r.git(["commit", "-q", "-m", subject], cwd);
  return r.git(["rev-parse", "HEAD"], cwd);
}

interface World {
  r: TestRepo;
  p: GitCloneProvider;
  handle: WorkspaceHandle;
  ws: string;
  branch: string;
  /** The clone's base when it was made: the checkout's main. */
  o1: string;
}

/** A git-clone provider starting from the checkout's main (no fetch), and one provisioned clone. */
async function world(name: string): Promise<World> {
  const r = makeRepo(name);
  made.push(r.parent);
  const p = await GitCloneProvider.create({ start_point: "main", base: "<parent>/clones" }, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Build" });
  return { r, p, handle, ws: handle.path, branch: p.branchFor(handle.cardId), o1: r.git(["rev-parse", "HEAD"]) };
}

/** Moves the checkout's main on by one commit and makes it available in the clone; returns the new tip. */
async function moveMain(w: World, name: string, text = `${name}\n`): Promise<string> {
  const o2 = commitIn(w.r, w.r.dir, name, name, text);
  const tip = await w.p.startPointTip(w.handle);
  assert.equal(tip?.commit, o2);
  return o2;
}

/** Everything a refused or conflicting rebase must leave as it was. */
function state(w: World) {
  const files: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" && dir === w.ws) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else files[path.relative(w.ws, full)] = fs.readFileSync(full, "utf8");
    }
  };
  walk(w.ws);
  const head = w.r.git(["rev-parse", "HEAD"], w.ws);
  let symbolic = "";
  try {
    symbolic = w.r.git(["symbolic-ref", "-q", "HEAD"], w.ws);
  } catch {
    symbolic = "(detached)";
  }
  return {
    head,
    symbolic,
    branches: w.r.git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"], w.ws),
    remotes: w.r.git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes"], w.ws),
    index: w.r.git(["ls-files", "-s"], w.ws),
    status: w.r.git(["status", "--porcelain=v1", "--untracked-files=all"], w.ws),
    files,
    record: readRecord(w.p.base, w.handle.cardId),
    rebaseDirs: fs.readdirSync(path.join(w.ws, ".git")).filter((n) => n.startsWith("rebase-")),
  };
}

/** How many entries the clone's reflog for `ref` holds; 0 when it has none. */
function reflogLines(ws: string, ref: string): number {
  const file = path.join(ws, ".git", "logs", ref);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter((l) => l !== "").length : 0;
}

const ORIGIN_MAIN = "refs/remotes/origin/main";

async function rejectsWith(p: Promise<unknown>, reason: string, pattern?: RegExp): Promise<void> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof WorkspaceError, `expected WorkspaceError, got ${String(err)}`);
    assert.equal(err.reason, reason, err.message);
    if (pattern) assert.match(err.message, pattern);
    return;
  }
  assert.fail(`expected a ${reason} rejection`);
}

// ── S7: refusals ────────────────────────────────────────────────────────────

test("S7: a detached HEAD is refused not-on-branch, and nothing changes", async () => {
  const w = await world("rebase-detached");
  commitIn(w.r, w.ws, "c1.txt");
  const o2 = await moveMain(w, "o2.txt");
  w.r.git(["checkout", "-q", "--detach"], w.ws);
  const before = state(w);
  const result = await w.p.rebase(w.handle, { onto: o2 });
  assert.deepEqual(result, { outcome: "refused", reason: "not-on-branch", message: `HEAD is not on ${w.branch} in workspace ${w.ws}` });
  assert.deepEqual(state(w), before);
});

test("S7: a rebase in progress (.git/rebase-merge) is refused in-progress, and nothing changes", async () => {
  const w = await world("rebase-inprogress");
  commitIn(w.r, w.ws, "c1.txt");
  const o2 = await moveMain(w, "o2.txt");
  fs.mkdirSync(path.join(w.ws, ".git", "rebase-merge"));
  const before = state(w);
  const result = await w.p.rebase(w.handle, { onto: o2 });
  assert.deepEqual(result, { outcome: "refused", reason: "in-progress", message: `workspace ${w.ws} has a rebase in progress` });
  assert.deepEqual(state(w), before);
});

test("S7: a cherry-pick in progress is refused in-progress and named", async () => {
  const w = await world("rebase-cherry");
  const o2 = await moveMain(w, "o2.txt");
  fs.writeFileSync(path.join(w.ws, ".git", "CHERRY_PICK_HEAD"), `${o2}\n`);
  const result = await w.p.rebase(w.handle, { onto: o2 });
  assert.equal(result.outcome, "refused");
  assert.equal(result.outcome === "refused" && result.message, `workspace ${w.ws} has a cherry-pick in progress`);
});

test("S7: core.fsmonitor in the clone's config is refused untrusted, and nothing changes", async () => {
  const w = await world("rebase-untrusted");
  commitIn(w.r, w.ws, "c1.txt");
  const o2 = await moveMain(w, "o2.txt");
  fs.appendFileSync(path.join(w.ws, ".git", "config"), "[core]\n\tfsmonitor = false\n");
  const before = state(w);
  const result = await w.p.rebase(w.handle, { onto: o2 });
  assert.equal(result.outcome, "refused");
  if (result.outcome !== "refused") return;
  assert.equal(result.reason, "untrusted");
  assert.match(result.message, /git config nexus will not run git under: core\.fsmonitor/);
  assert.deepEqual(state(w), before);
});

test("S7: own commits on a start point that was rewritten are refused rewritten; with no own commits the clone moves", async () => {
  const w = await world("rebase-rewritten");
  commitIn(w.r, w.ws, "c1.txt");
  write(w.ws, "dirty.txt", "dirty\n");
  // The checkout's main is rewritten: it no longer holds the clone's base.
  w.r.git(["reset", "-q", "--hard", "HEAD~1"]);
  const rewritten = await moveMain(w, "rewritten.txt");
  assert.notEqual(w.r.git(["merge-base", w.o1, rewritten]), w.o1);
  const before = state(w);
  const result = await w.p.rebase(w.handle, { onto: rewritten });
  assert.deepEqual(result, {
    outcome: "refused",
    reason: "rewritten",
    message:
      `start point moved to ${rewritten.slice(0, 12)}, which does not contain the card's base ${w.o1.slice(0, 12)}; ` +
      `the card's commits cannot be told apart from the old start point's`,
  });
  assert.deepEqual(state(w), before);

  // Without commits of its own, the clone moves there and keeps its uncommitted file.
  w.r.git(["reset", "-q", "--hard", w.o1], w.ws);
  write(w.ws, "dirty.txt", "dirty\n");
  const moved = await w.p.rebase(w.handle, { onto: rewritten });
  assert.equal(moved?.outcome, "moved", JSON.stringify(moved));
  assert.equal(w.r.git(["rev-parse", "HEAD"], w.ws), rewritten);
  assert.equal(fs.readFileSync(path.join(w.ws, "dirty.txt"), "utf8"), "dirty\n");
  assert.equal(w.r.git(["status", "--porcelain"], w.ws), "?? dirty.txt");
  assert.equal(readRecord(w.p.base, w.handle.cardId)!.detail.baseCommit, rewritten);
});

test("S7: an onto that is malformed or names no commit in the clone is invalid-request, and nothing changes", async () => {
  const w = await world("rebase-unknown");
  commitIn(w.r, w.ws, "c1.txt");
  const before = state(w);
  await rejectsWith(w.p.rebase(w.handle, { onto: "main" }), "invalid-request", /full commit object name/);
  await rejectsWith(w.p.rebase(w.handle, { onto: "a".repeat(40) }), "invalid-request", /names no commit there/);
  assert.deepEqual(state(w), before);
});

test("S7: a clone that is not present throws as reset does", async () => {
  const w = await world("rebase-missing");
  const o1 = w.o1;
  fs.renameSync(w.ws, `${w.ws}.aside`);
  made.push(`${w.ws}.aside`);
  await rejectsWith(w.p.rebase(w.handle, { onto: o1 }), "not-provisioned");
});

// ── S8: the provider contract ───────────────────────────────────────────────

test("S8: current writes nothing (record mtime and HEAD unchanged); adopted only records the base", async () => {
  const w = await world("rebase-current");
  const o2 = await moveMain(w, "o2.txt");
  const moved = await w.p.rebase(w.handle, { onto: o2 });
  assert.equal(moved?.outcome, "moved");
  commitIn(w.r, w.ws, "c1.txt");
  const head = w.r.git(["rev-parse", "HEAD"], w.ws);
  const file = recordPath(w.p.base, w.handle.cardId);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(file, old, old);
  const mtime = fs.statSync(file).mtimeMs;
  const trunk = w.r.git(["rev-parse", ORIGIN_MAIN], w.ws);
  const trunkLog = reflogLines(w.ws, ORIGIN_MAIN);
  const current = await w.p.rebase(w.handle, { onto: o2 });
  assert.deepEqual(current, { outcome: "current", base: o2, head });
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  assert.equal(w.r.git(["rev-parse", "HEAD"], w.ws), head);
  // origin/<trunk>: current moves no ref either.
  assert.equal(w.r.git(["rev-parse", ORIGIN_MAIN], w.ws), trunk);
  assert.equal(reflogLines(w.ws, ORIGIN_MAIN), trunkLog);

  // A person put HEAD on a newer tip by hand: only the base is recorded.
  const o3 = await moveMain(w, "o3.txt");
  w.r.git(["reset", "-q", "--hard", o3], w.ws);
  write(w.ws, "notes.txt", "n\n");
  const adopted = await w.p.rebase(w.handle, { onto: o3 });
  assert.deepEqual(adopted, { outcome: "adopted", previousBase: o2, base: o3, head: o3, tracking: { ref: ORIGIN_MAIN, previous: o2 } });
  assert.equal(w.r.git(["rev-parse", ORIGIN_MAIN], w.ws), o3);
  assert.equal(readRecord(w.p.base, w.handle.cardId)!.detail.baseCommit, o3);
  assert.equal(w.r.git(["status", "--porcelain"], w.ws), "?? notes.txt");
});

test("S8: a card commit already on the start point lands in skipped; author and message are kept, the committer falls back", async () => {
  const w = await world("rebase-skipped");
  const env = { ...w.r.env, GIT_AUTHOR_NAME: "Ada Author", GIT_AUTHOR_EMAIL: "ada@example.invalid" };
  const commitAs = (name: string, subject: string, body: string): string => {
    write(w.ws, name, `${name}\n`);
    w.r.git(["add", name], w.ws);
    execGit(env, w.ws, ["commit", "-q", "-m", subject, "-m", body]);
    return w.r.git(["rev-parse", "HEAD"], w.ws);
  };
  const dup = commitAs("shared.txt", "shared change", "already upstream");
  const mine = commitAs("mine.txt", "my change", "with a body line");
  // The start point gets the same change as `dup`.
  const o2 = await moveMain(w, "shared.txt", "shared.txt\n");
  const result = await w.p.rebase(w.handle, { onto: o2 });
  assert.equal(result?.outcome, "rebased", JSON.stringify(result));
  if (result?.outcome !== "rebased") return;
  assert.deepEqual(result.skipped, [{ commit: dup, subject: "shared change" }]);
  assert.equal(result.commits.length, 1);
  assert.equal(result.commits[0]!.from, mine);
  assert.equal(result.commits[0]!.subject, "my change");
  assert.equal(result.commits[0]!.commit, result.head);
  assert.equal(result.previousHead, mine);
  assert.deepEqual(result.carried, []);
  assert.equal(w.r.git(["log", "--format=%an <%ae>", "-1"], w.ws), "Ada Author <ada@example.invalid>");
  assert.equal(w.r.git(["log", "--format=%B", "-1"], w.ws), "my change\n\nwith a body line");
  assert.equal(w.r.git(["log", "--format=%cn <%ce>", "-1"], w.ws), "nexus transit <transit@nexus.invalid>");
  assert.equal(w.r.git(["log", "--format=%s", `${o2}..HEAD`], w.ws), "my change");
});

test("S8: a pre-rebase hook planted in the clone does not run", async () => {
  const w = await world("rebase-hook");
  commitIn(w.r, w.ws, "c1.txt");
  const o2 = await moveMain(w, "o2.txt");
  const marker = path.join(w.r.parent, "hook-ran");
  for (const hook of ["pre-rebase", "post-rewrite", "post-checkout", "pre-commit"]) {
    const file = path.join(w.ws, ".git", "hooks", hook);
    fs.writeFileSync(file, `#!/bin/sh\necho ${hook} >> ${marker}\nexit 1\n`);
    fs.chmodSync(file, 0o755);
  }
  write(w.ws, "dirty.txt", "d\n");
  const result = await w.p.rebase(w.handle, { onto: o2 });
  assert.equal(result?.outcome, "rebased", JSON.stringify(result));
  assert.equal(fs.existsSync(marker), false, fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "");
});

test("S8: a merge commit in the card's own work is linearised and counted skipped", async () => {
  const w = await world("rebase-merge");
  w.r.git(["checkout", "-q", "-b", "side"], w.ws);
  const side = commitIn(w.r, w.ws, "side.txt", "side work");
  w.r.git(["checkout", "-q", w.branch], w.ws);
  const c1 = commitIn(w.r, w.ws, "c1.txt", "c1");
  w.r.git(["merge", "-q", "--no-ff", "-m", "merge side", "side"], w.ws);
  const merge = w.r.git(["rev-parse", "HEAD"], w.ws);
  const o2 = await moveMain(w, "o2.txt");
  const result = await w.p.rebase(w.handle, { onto: o2 });
  assert.equal(result?.outcome, "rebased", JSON.stringify(result));
  if (result?.outcome !== "rebased") return;
  assert.equal(w.r.git(["log", "--merges", "--format=%H", `${o2}..HEAD`], w.ws), "");
  assert.deepEqual(w.r.git(["log", "--format=%s", `${o2}..HEAD`], w.ws).split("\n").sort(), ["c1", "side work"]);
  assert.deepEqual(result.commits.map((c) => c.from).sort(), [c1, side].sort());
  assert.deepEqual(result.skipped, [{ commit: merge, subject: "merge side" }]);
  assert.ok(fs.existsSync(path.join(w.ws, "side.txt")) && fs.existsSync(path.join(w.ws, "c1.txt")));
});

test("S8: a staged path ends unstaged with its bytes intact; a staged new file is untracked again", async () => {
  const w = await world("rebase-staged");
  commitIn(w.r, w.ws, "c1.txt");
  const o2 = await moveMain(w, "o2.txt");
  write(w.ws, "a.txt", "staged edit\n");
  write(w.ws, "new.txt", "staged new\n");
  w.r.git(["add", "a.txt", "new.txt"], w.ws);
  assert.equal(w.r.git(["status", "--porcelain"], w.ws), "M  a.txt\nA  new.txt");
  const result = await w.p.rebase(w.handle, { onto: o2 });
  assert.equal(result?.outcome, "rebased", JSON.stringify(result));
  assert.deepEqual(result?.outcome === "rebased" && result.carried, ["a.txt", "new.txt"]);
  assert.equal(w.r.git(["diff", "--cached", "--name-only"], w.ws), "");
  assert.equal(w.r.git(["diff", "--name-only"], w.ws), "a.txt");
  assert.equal(w.r.git(["ls-files", "--others", "--exclude-standard"], w.ws), "new.txt");
  assert.equal(fs.readFileSync(path.join(w.ws, "a.txt"), "utf8"), "staged edit\n");
  assert.equal(fs.readFileSync(path.join(w.ws, "new.txt"), "utf8"), "staged new\n");
  assert.equal(w.r.git(["log", "--format=%s", "-1"], w.ws), "c1.txt");
  assert.ok(!w.r.git(["log", "--format=%s"], w.ws).includes(REBASE_CARRY_MESSAGE));
  assert.equal(w.r.git(["symbolic-ref", "HEAD"], w.ws), `refs/heads/${w.branch}`);
});

test("S8: a commit conflict leaves HEAD, branch, files, untracked files and record as they were, with nothing under .git/rebase-*", async () => {
  const w = await world("rebase-conflict");
  const c1 = commitIn(w.r, w.ws, "conflict.txt", "c1", "card\n");
  write(w.ws, "scratch.txt", "scratch\n");
  write(w.ws, "a.txt", "edited\n");
  const o2 = await moveMain(w, "conflict.txt", "main\n");
  const before = state(w);
  const result = await w.p.rebase(w.handle, { onto: o2 });
  assert.equal(result?.outcome, "conflict", JSON.stringify(result));
  if (result?.outcome !== "conflict") return;
  assert.equal(result.previousBase, w.o1);
  assert.equal(result.tip, o2);
  assert.deepEqual(result.at, { commit: c1, subject: "c1" });
  assert.deepEqual(result.paths, ["conflict.txt"]);
  assert.match(result.message, /CONFLICT|could not apply/);
  const afterState = state(w);
  // The index no longer tells staged from unstaged; everything else is as it was.
  assert.deepEqual({ ...afterState, index: null }, { ...before, index: null });
  assert.deepEqual(afterState.rebaseDirs, []);
});

test("S8: only the uncommitted changes conflicting is a conflict with at null, and their bytes are intact", async () => {
  const w = await world("rebase-dirty-conflict");
  write(w.ws, "a.txt", "card edit\n");
  write(w.ws, "conflict.txt", "card new\n");
  const o2 = await moveMain(w, "a.txt", "main edit\n");
  const before = state(w);
  const result = await w.p.rebase(w.handle, { onto: o2 });
  assert.equal(result?.outcome, "conflict", JSON.stringify(result));
  if (result?.outcome !== "conflict") return;
  assert.equal(result.at, null);
  assert.deepEqual(result.paths, ["a.txt"]);
  assert.deepEqual(state(w), before);
});

test("S8: with push: stage, the push after a rebase goes through the lease, forced", async () => {
  const r = makeRepo("rebase-push");
  made.push(r.parent);
  const bare = path.join(r.parent, "origin.git");
  r.git(["clone", "-q", "--bare", r.dir, bare], r.parent);
  const url = pathToFileURL(bare).href;
  const p = await GitCloneProvider.create({ start_point: "main", base: "<parent>/clones", fetch: true, push: "stage", origin: url }, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Build" });
  const c1 = commitIn(r, handle.path, "c1.txt");
  const first = await p.push(handle, { lastPushed: null });
  assert.equal(first?.outcome, "pushed", JSON.stringify(first));
  assert.equal(first?.outcome === "pushed" && first.forced, false);

  const other = path.join(r.parent, "other");
  r.git(["clone", "-q", url, other], r.parent);
  const o2 = commitIn(r, other, "o2.txt");
  r.git(["push", "-q", "origin", "HEAD:refs/heads/main"], other);
  const tip = await p.startPointTip(handle);
  assert.equal(tip?.commit, o2);
  const result = await p.rebase(handle, { onto: o2 });
  assert.equal(result?.outcome, "rebased", JSON.stringify(result));

  const second = await p.push(handle, { lastPushed: c1 });
  assert.equal(second?.outcome, "pushed", JSON.stringify(second));
  assert.equal(second?.outcome === "pushed" && second.forced, true);
  assert.equal(r.git(["rev-parse", `refs/heads/${p.branchFor(handle.cardId)}`], bare), r.git(["rev-parse", "HEAD"], handle.path));
});

// ── origin/<trunk>: the clone's remote-tracking ref follows the new base ────

test("origin/<trunk>: no fetch, start_point main — moved points refs/remotes/origin/main at the new base", async () => {
  const w = await world("trunk-moved");
  assert.equal(w.r.git(["rev-parse", ORIGIN_MAIN], w.ws), w.o1);
  const o2 = await moveMain(w, "o2.txt");
  const result = await w.p.rebase(w.handle, { onto: o2 });
  assert.equal(result?.outcome, "moved", JSON.stringify(result));
  assert.deepEqual(result?.outcome === "moved" && result.tracking, { ref: ORIGIN_MAIN, previous: w.o1 });
  assert.equal(w.r.git(["rev-parse", ORIGIN_MAIN], w.ws), o2);
  assert.equal(readRecord(w.p.base, w.handle.cardId)!.detail.baseCommit, o2);
});

test("origin/<trunk>: no fetch, start_point main — after rebased, origin/main..HEAD lists only the card's commits", async () => {
  const w = await world("trunk-rebased");
  commitIn(w.r, w.ws, "c1.txt", "card one");
  commitIn(w.r, w.ws, "c2.txt", "card two");
  const o2 = await moveMain(w, "o2.txt");
  const result = await w.p.rebase(w.handle, { onto: o2 });
  assert.equal(result?.outcome, "rebased", JSON.stringify(result));
  assert.deepEqual(result?.outcome === "rebased" && result.tracking, { ref: ORIGIN_MAIN, previous: w.o1 });
  assert.equal(w.r.git(["rev-parse", ORIGIN_MAIN], w.ws), o2);
  assert.equal(w.r.git(["log", "--format=%s", `${ORIGIN_MAIN}..HEAD`], w.ws), "card two\ncard one");
  assert.equal(w.r.git(["diff", "--name-only", `${ORIGIN_MAIN}...HEAD`], w.ws), "c1.txt\nc2.txt");
});

test("origin/<trunk>: a tag start point names no branch — moved with tracking null, no refs/remotes/origin/* touched", async () => {
  const r = makeRepo("trunk-tag");
  made.push(r.parent);
  r.git(["tag", "v1", "HEAD"]);
  const p = await GitCloneProvider.create({ start_point: "v1", base: "<parent>/clones" }, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Build" });
  const ws = handle.path;
  const origin = () => r.git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes/origin"], ws);
  const before = origin();
  assert.notEqual(before, "");
  const o2 = commitIn(r, r.dir, "o2.txt");
  r.git(["tag", "-f", "v1", "HEAD"]);
  const tip = await p.startPointTip(handle);
  assert.equal(tip?.commit, o2);
  const result = await p.rebase(handle, { onto: o2 });
  assert.equal(result?.outcome, "moved", JSON.stringify(result));
  assert.equal(result?.outcome === "moved" && result.tracking, null);
  assert.equal(origin(), before);
  assert.equal(r.git(["rev-parse", "HEAD"], ws), o2);
});

test("origin/<trunk>: fetch with start_point HEAD moves the branch origin/HEAD names, keeping origin/HEAD symbolic", async () => {
  const r = makeRepo("trunk-origin-head");
  made.push(r.parent);
  const bare = path.join(r.parent, "origin.git");
  r.git(["clone", "-q", "--bare", r.dir, bare], r.parent);
  const url = pathToFileURL(bare).href;
  const p = await GitCloneProvider.create({ start_point: "HEAD", base: "<parent>/clones", fetch: true, origin: url }, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Build" });
  const ws = handle.path;
  const o1 = r.git(["rev-parse", ORIGIN_MAIN], ws);
  assert.equal(r.git(["symbolic-ref", "refs/remotes/origin/HEAD"], ws), ORIGIN_MAIN);

  const other = path.join(r.parent, "other");
  r.git(["clone", "-q", url, other], r.parent);
  const o2 = commitIn(r, other, "o2.txt");
  r.git(["push", "-q", "origin", "HEAD:refs/heads/main"], other);
  const tip = await p.startPointTip(handle);
  assert.equal(tip?.commit, o2);
  const result = await p.rebase(handle, { onto: o2 });
  assert.equal(result?.outcome, "moved", JSON.stringify(result));
  assert.deepEqual(result?.outcome === "moved" && result.tracking, { ref: ORIGIN_MAIN, previous: o1 });
  assert.equal(r.git(["symbolic-ref", "refs/remotes/origin/HEAD"], ws), ORIGIN_MAIN);
  assert.equal(r.git(["rev-parse", "origin/main"], ws), o2);
});

test("origin/<trunk>: a ref that cannot be written throws provider-failed before the record; the next rebase adopts and writes both", async () => {
  const w = await world("trunk-locked");
  const o2 = await moveMain(w, "o2.txt");
  const lockDir = path.join(w.ws, ".git", "refs", "remotes", "origin");
  fs.mkdirSync(lockDir, { recursive: true });
  const lock = path.join(lockDir, "main.lock");
  fs.writeFileSync(lock, "");
  await rejectsWith(w.p.rebase(w.handle, { onto: o2 }), "provider-failed", new RegExp(`refs/remotes/origin/main could not be moved to ${o2}`));
  assert.equal(readRecord(w.p.base, w.handle.cardId)!.detail.baseCommit, w.o1);
  assert.equal(w.r.git(["rev-parse", ORIGIN_MAIN], w.ws), w.o1);

  fs.unlinkSync(lock);
  const again = await w.p.rebase(w.handle, { onto: o2 });
  assert.deepEqual(again, { outcome: "adopted", previousBase: w.o1, base: o2, head: o2, tracking: { ref: ORIGIN_MAIN, previous: w.o1 } });
  assert.equal(w.r.git(["rev-parse", ORIGIN_MAIN], w.ws), o2);
  assert.equal(readRecord(w.p.base, w.handle.cardId)!.detail.baseCommit, o2);
});

test("tmpdir and git-worktree do not rebase: null", async () => {
  const r = makeRepo("rebase-others");
  made.push(r.parent);
  const head = r.git(["rev-parse", "HEAD"]);
  const wt = await GitWorktreeProvider.create({ base: "<parent>/worktrees" }, ctx(r));
  const wh = (await wt.provision({ cardId: card(), stage: "Build" })).handle;
  assert.equal(await wt.rebase(wh, { onto: head }), null);
  const tmp = await DirectoryProvider.create({ root: path.join(r.parent, "tmp") }, ctx(r));
  const th = (await tmp.provision({ cardId: card(), stage: "Build" })).handle;
  assert.equal(await tmp.rebase(th, { onto: head }), null);
});

/** A commit (or any git) under `env`, for an author other than the test repository's. */
function execGit(env: NodeJS.ProcessEnv, cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
}
