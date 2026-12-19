// The git-clone provider's `fetch: every_run`: every provision makes a new clone
// of `start_point` fetched from origin, replacing the one there, so a run always
// starts at origin's tip with nothing a previous run left; a failed fetch keeps
// the old clone. A provider without `every_run` keeps its clone, and a clone is
// never shared across the switch except by the stage that made it. Real
// temporary git repositories: a checkout, a bare `origin.git` beside it reached
// by its file URL, and a second clone that pushes newer commits to it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { GitCloneProvider, WorkspaceError, type WorkspaceContext } from "../src/transit/workspace/index.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  r: TestRepo;
  bare: string;
  url: string;
  other: string;
  /** Origin's `main` when the fixture is made: O1. */
  o1: string;
  base: string;
}

/** A checkout (optionally with a committed `.gitignore` of `.observe/`), its bare origin one commit ahead on main, and a pushing clone. */
function fixture(opts: { gitignore?: boolean } = {}): Fixture {
  const r = makeRepo("workspace-every-run");
  made.push(r.parent);
  if (opts.gitignore === true) {
    fs.writeFileSync(path.join(r.dir, ".gitignore"), ".observe/\n");
    r.git(["add", ".gitignore"]);
    r.git(["commit", "-q", "-m", "ignore .observe"]);
  }
  const bare = path.join(r.parent, "origin.git");
  r.git(["clone", "-q", "--bare", r.dir, bare], r.parent);
  const url = pathToFileURL(bare).href;
  r.git(["remote", "add", "origin", url]);
  const other = path.join(r.parent, "other");
  r.git(["clone", "-q", url, other], r.parent);
  const o1 = pushCommit(r, other, "merged.txt");
  return { r, bare, url, other, o1, base: path.join(r.parent, "clones") };
}

function pushCommit(r: TestRepo, other: string, name: string): string {
  fs.writeFileSync(path.join(other, name), `${name}\n`);
  r.git(["add", name], other);
  r.git(["commit", "-q", "-m", name], other);
  r.git(["push", "-q", "origin", "HEAD:refs/heads/main"], other);
  return r.git(["rev-parse", "HEAD"], other);
}

function ctx(r: TestRepo): WorkspaceContext {
  return { projectDir: r.dir, env: r.env, clock: () => 1_700_000_000_000 };
}

function provider(f: Fixture, config: Record<string, unknown> = {}): Promise<GitCloneProvider> {
  return GitCloneProvider.create({ base: f.base, start_point: "main", fetch: "every_run", ...config }, ctx(f.r));
}

let seq = 0;
function card(): string {
  seq += 1;
  return `crd_0193e0b0c0d07a1b8c2d3e4f5a7d${seq.toString(16).padStart(4, "0")}`;
}

function recordFile(base: string, id: string): string {
  return path.join(base, ".nexus-transit", `${id}.json`);
}

function record(base: string, id: string): { provisionedBy: string; detail: Record<string, string> } {
  return JSON.parse(fs.readFileSync(recordFile(base, id), "utf8"));
}

function staging(base: string, id: string): string {
  return path.join(base, ".nexus-transit", `${id}.staging`);
}

/** What a provider must never change in the source checkout. */
function checkoutState(r: TestRepo) {
  return {
    status: r.git(["status", "--porcelain=v1", "--untracked-files=all", "--ignored"]),
    head: r.git(["rev-parse", "HEAD"]),
    symbolic: r.git(["symbolic-ref", "HEAD"]),
    refs: r.git(["for-each-ref", "--format=%(refname) %(objectname)"]),
    config: r.git(["config", "--local", "--list"]),
    fetchHead: fs.existsSync(path.join(r.dir, ".git", "FETCH_HEAD")),
  };
}

async function rejectsWith(p: Promise<unknown>, reason: string, message?: string | RegExp): Promise<WorkspaceError> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof WorkspaceError, `expected WorkspaceError, got ${String(err)}`);
    assert.equal(err.reason, reason, err.message);
    if (typeof message === "string") assert.equal(err.message, message);
    else if (message !== undefined) assert.match(err.message, message);
    return err;
  }
  assert.fail(`expected a ${reason} rejection`);
}

// ── S1 ──────────────────────────────────────────────────────────────────────

test("S1: a new commit on origin's main is what the second provision's clone starts at; the checkout is untouched", async () => {
  const f = fixture();
  const { r } = f;
  const before = checkoutState(r);
  const p = await provider(f);
  assert.equal(p.everyRun, true);
  assert.equal(p.fetch, true, "every_run fetches as fetch: true does");
  const id = card();

  const first = await p.provision({ cardId: id, stage: "Observe" });
  assert.equal(first.created, true);
  assert.deepEqual(first.startedOver, { startPoint: "main", ref: "refs/heads/main", url: f.url, commit: f.o1, replaced: null });
  assert.equal(first.restored, undefined);
  const ws = first.handle.path;
  assert.equal(r.git(["rev-parse", "HEAD"], ws), f.o1);

  const o2 = pushCommit(r, f.other, "second.txt");
  const second = await p.provision({ cardId: id, stage: "Observe" });
  assert.equal(second.created, true);
  assert.equal(second.handle.path, ws);
  assert.deepEqual(second.startedOver, { startPoint: "main", ref: "refs/heads/main", url: f.url, commit: o2, replaced: f.o1 });
  assert.equal(r.git(["rev-parse", "HEAD"], ws), o2);
  assert.equal(r.git(["symbolic-ref", "HEAD"], ws), `refs/heads/transit/${id}`);
  assert.equal(r.git(["rev-parse", "refs/remotes/origin/main"], ws), o2);
  const rec = record(f.base, id);
  assert.equal(rec.provisionedBy, "Observe");
  assert.equal(rec.detail.baseCommit, o2);
  assert.equal(rec.detail.everyRun, "true");
  assert.equal(rec.detail.startPoint, "main");
  assert.equal(rec.detail.fetchedFrom, f.url);
  assert.equal(rec.detail.fetchedRef, "refs/heads/main");
  assert.equal(fs.existsSync(staging(f.base, id)), false);
  assert.deepEqual(checkoutState(r), before);
});

test("S1: a missing every-run clone is made again from origin's tip, replacing its record; opts are ignored", async () => {
  const f = fixture();
  const p = await provider(f);
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Observe" });
  fs.rmSync(handle.path, { recursive: true, force: true });
  const o2 = pushCommit(f.r, f.other, "second.txt");
  const again = await p.provision(
    { cardId: id, stage: "Observe" },
    { startFrom: { repo: f.r.dir, ref: "refs/heads/main", commit: f.o1 }, fromRemote: true },
  );
  assert.equal(again.created, true);
  assert.deepEqual(again.startedOver, { startPoint: "main", ref: "refs/heads/main", url: f.url, commit: o2, replaced: f.o1 });
  assert.equal(f.r.git(["rev-parse", "HEAD"], handle.path), o2);
  assert.equal(record(f.base, id).detail.baseCommit, o2);
});

// ── S4 ──────────────────────────────────────────────────────────────────────

test("S4: nothing a run left survives: no edit, untracked or ignored file, no local commit, no staging directory", async () => {
  const f = fixture({ gitignore: true });
  const { r } = f;
  const p = await provider(f);
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Observe" });
  const ws = handle.path;
  const branch = `transit/${id}`;

  fs.writeFileSync(path.join(ws, "local.txt"), "local\n");
  r.git(["add", "local.txt"], ws);
  r.git(["commit", "-q", "-m", "local"], ws);
  const local = r.git(["rev-parse", "HEAD"], ws);
  fs.writeFileSync(path.join(ws, "a.txt"), "edited\n");
  fs.writeFileSync(path.join(ws, "scratch.txt"), "scratch\n");
  fs.mkdirSync(path.join(ws, ".observe"));
  fs.writeFileSync(path.join(ws, ".observe", "observation.md"), "# Results\n");
  assert.match(r.git(["status", "--porcelain", "--ignored"], ws), /\.observe/);

  const again = await p.provision({ cardId: id, stage: "Observe" });
  assert.equal(again.startedOver?.replaced, f.o1);
  assert.equal(fs.readFileSync(path.join(ws, "a.txt"), "utf8"), "a\n");
  for (const gone of ["scratch.txt", "local.txt", path.join(".observe", "observation.md"), ".observe"]) {
    assert.equal(fs.existsSync(path.join(ws, gone)), false, gone);
  }
  assert.equal(r.git(["status", "--porcelain", "--ignored"], ws), "");
  assert.equal(r.git(["rev-parse", "HEAD"], ws), f.o1);
  assert.equal(r.git(["rev-parse", "refs/remotes/origin/main"], ws), f.o1);
  assert.throws(() => r.git(["merge-base", "--is-ancestor", local, branch], ws), "the card's branch lacks the local commit");
  assert.equal(fs.existsSync(staging(f.base, id)), false);
});

// ── S5 ──────────────────────────────────────────────────────────────────────

test("S5: a fetch that fails keeps the old clone, its HEAD and its record's bytes, and leaves no staging directory", async () => {
  const f = fixture();
  const p = await provider(f);
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Observe" });
  fs.writeFileSync(path.join(handle.path, "scratch.txt"), "kept\n");
  const recordBytes = fs.readFileSync(recordFile(f.base, id));
  fs.renameSync(f.bare, `${f.bare}.gone`);

  await rejectsWith(p.provision({ cardId: id, stage: "Observe" }), "fetch-failed", new RegExp(`^start point "main" could not be fetched from ${f.url}: `));
  assert.equal(f.r.git(["rev-parse", "HEAD"], handle.path), f.o1);
  assert.equal(fs.readFileSync(path.join(handle.path, "scratch.txt"), "utf8"), "kept\n");
  assert.deepEqual(fs.readFileSync(recordFile(f.base, id)), recordBytes);
  assert.equal(fs.existsSync(staging(f.base, id)), false);

  fs.renameSync(`${f.bare}.gone`, f.bare);
  const again = await p.provision({ cardId: id, stage: "Observe" });
  assert.equal(again.startedOver?.commit, f.o1);
  assert.equal(fs.existsSync(path.join(handle.path, "scratch.txt")), false);
});

// ── S7: refusals ────────────────────────────────────────────────────────────

test("S7: fetch must be true, false or every_run, and every_run is refused with push: stage", async () => {
  const f = fixture();
  await rejectsWith(provider(f, { fetch: "always" }), "invalid-config", 'git-clone config key "fetch" must be true, false or every_run; got "always"');
  await rejectsWith(
    provider(f, { push: "stage" }),
    "invalid-config",
    'git-clone config key "fetch": every_run makes a new clone from start_point before every run, and "push": stage makes a clone ' +
      "from the card's branch on origin; one clone cannot do both: give the stage that starts over a workspace_provider of its own without push",
  );
  const plain = await provider(f, { fetch: true });
  assert.equal(plain.everyRun, false);
  assert.equal((await provider(f, { fetch: false })).fetch, false);
});

test("S7: a fetch: true provider refuses a clone an every-run stage made (config-mismatch)", async () => {
  const f = fixture();
  const every = await provider(f);
  const keeps = await provider(f, { fetch: true });
  const id = card();
  const { handle } = await every.provision({ cardId: id, stage: "Observe" });
  await rejectsWith(
    keeps.provision({ cardId: id, stage: "Work" }),
    "config-mismatch",
    `workspace ${handle.path} was made by stage "Observe" with fetch: every_run, which replaces it before every run; ` +
      "this stage's provider does not, and a stage that builds on the card's work cannot share a clone with one that starts over: give one of them a base of its own",
  );
});

test("S7: an every-run provider refuses a kept clone another stage made (config-mismatch), leaving it as it was", async () => {
  const f = fixture();
  const every = await provider(f);
  const keeps = await provider(f, { fetch: true });
  const id = card();
  const { handle } = await keeps.provision({ cardId: id, stage: "Work" });
  fs.writeFileSync(path.join(handle.path, "work.txt"), "work\n");
  const bytes = fs.readFileSync(recordFile(f.base, id));
  await rejectsWith(
    every.provision({ cardId: id, stage: "Observe" }),
    "config-mismatch",
    `workspace ${handle.path} was made by stage "Work", whose provider keeps its clone between runs; ` +
      "this stage's provider has fetch: every_run and would replace it before every run: give this stage's workspace_provider a base of its own",
  );
  assert.ok(fs.existsSync(path.join(handle.path, "work.txt")));
  assert.deepEqual(fs.readFileSync(recordFile(f.base, id)), bytes);
});

test("S7: an every-run provider adopts a kept clone its own stage made: replaced, and the record marked", async () => {
  const f = fixture();
  const keeps = await provider(f, { fetch: true });
  const id = card();
  const { handle } = await keeps.provision({ cardId: id, stage: "Observe" });
  assert.equal(record(f.base, id).detail.everyRun, undefined);
  fs.writeFileSync(path.join(handle.path, "old.txt"), "old\n");
  const o2 = pushCommit(f.r, f.other, "second.txt");

  const every = await provider(f);
  const adopted = await every.provision({ cardId: id, stage: "Observe" });
  assert.equal(adopted.created, true);
  assert.deepEqual(adopted.startedOver, { startPoint: "main", ref: "refs/heads/main", url: f.url, commit: o2, replaced: f.o1 });
  assert.equal(fs.existsSync(path.join(handle.path, "old.txt")), false);
  assert.equal(record(f.base, id).detail.everyRun, "true");
  // And from now on the kept-clone provider refuses it.
  await rejectsWith(keeps.provision({ cardId: id, stage: "Observe" }), "config-mismatch", /with fetch: every_run, which replaces it before every run/);
});

test("without every_run a present clone is kept: created false, no startedOver, its work in place", async () => {
  const f = fixture();
  const keeps = await provider(f, { fetch: true });
  const id = card();
  const first = await keeps.provision({ cardId: id, stage: "Work" });
  assert.equal(first.startedOver, undefined);
  fs.writeFileSync(path.join(first.handle.path, "work.txt"), "work\n");
  pushCommit(f.r, f.other, "second.txt");
  const second = await keeps.provision({ cardId: id, stage: "Work" });
  assert.deepEqual(second, { handle: first.handle, created: false });
  assert.equal(f.r.git(["rev-parse", "HEAD"], first.handle.path), f.o1);
  assert.ok(fs.existsSync(path.join(first.handle.path, "work.txt")));
});
