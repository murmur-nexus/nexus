// The git-clone provider's `fetch: true`: a new clone starts from origin's
// start point as origin has it now, fetched into the staging directory with the
// host's own git, and the source checkout is never written. Real temporary git
// repositories: a checkout, a bare `origin.git` beside it reached by its file
// URL, and a second clone that pushes newer commits to it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { snapshotPaths } from "../src/dirSnapshot.js";
import {
  DEFAULT_FETCH_TIMEOUT_MS,
  GitCloneProvider,
  redactUrl,
  WorkspaceError,
  type WorkspaceContext,
} from "../src/transit/workspace/index.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";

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
  /** `<parent>/other`, a clone of origin that pushes to it. */
  other: string;
  /** The commit pushed to origin's main that the checkout has never seen. */
  newer: string;
}

/** A checkout whose `origin` is a bare repository one commit ahead of it on `main`. */
function fixture(opts: { remote?: boolean } = {}): Fixture {
  const r = makeRepo("workspace-clone-fetch");
  made.push(r.parent);
  r.git(["config", "--local", "user.name", "Source Name"]);
  r.git(["config", "--local", "user.email", "source@example.invalid"]);
  const bare = path.join(r.parent, "origin.git");
  r.git(["clone", "-q", "--bare", r.dir, bare], r.parent);
  const url = pathToFileURL(bare).href;
  if (opts.remote !== false) r.git(["remote", "add", "origin", url]);
  const other = path.join(r.parent, "other");
  r.git(["clone", "-q", url, other], r.parent);
  const newer = pushCommit(r, other, "merged.txt");
  return { r, bare, url, other, newer };
}

/** Commits `name` in `other` on its current branch and pushes it to origin. */
function pushCommit(r: TestRepo, other: string, name: string, branch = "main"): string {
  fs.writeFileSync(path.join(other, name), `${name}\n`);
  r.git(["add", name], other);
  r.git(["commit", "-q", "-m", name], other);
  r.git(["push", "-q", "origin", `HEAD:refs/heads/${branch}`], other);
  return r.git(["rev-parse", "HEAD"], other);
}

function commitFile(r: TestRepo, name: string, body: string, cwd: string): string {
  fs.writeFileSync(path.join(cwd, name), body);
  r.git(["add", name], cwd);
  r.git(["commit", "-q", "-m", name], cwd);
  return r.git(["rev-parse", "HEAD"], cwd);
}

function ctx(r: TestRepo, extra: Partial<WorkspaceContext> = {}): WorkspaceContext {
  return { projectDir: r.dir, env: r.env, clock: () => 1_700_000_000_000, ...extra };
}

let seq = 0;
function card(): string {
  seq += 1;
  return `crd_0193e0b0c0d07a1b8c2d3e4f5a6c${seq.toString(16).padStart(4, "0")}`;
}

/** Everything about the source checkout a provider must never change, FETCH_HEAD included. */
function checkoutState(r: TestRepo) {
  const roots = fs.readdirSync(r.dir).filter((n) => n !== ".git");
  return {
    entries: [...snapshotPaths(r.dir, roots).entries],
    status: r.git(["status", "--porcelain=v1", "--untracked-files=all", "--ignored"]),
    head: r.git(["rev-parse", "HEAD"]),
    symbolic: r.git(["symbolic-ref", "HEAD"]),
    refs: r.git(["for-each-ref", "--format=%(refname) %(objectname)"]),
    config: r.git(["config", "--local", "--list"]),
    fetchHead: fs.existsSync(path.join(r.dir, ".git", "FETCH_HEAD")),
    index: fs.readFileSync(path.join(r.dir, ".git", "index")).toString("base64"),
  };
}

function hasObject(r: TestRepo, dir: string, sha: string): boolean {
  try {
    r.git(["cat-file", "-e", `${sha}^{commit}`], dir);
    return true;
  } catch {
    return false;
  }
}

function recordFile(base: string, id: string): string {
  return path.join(base, ".nexus-transit", `${id}.json`);
}

function record(base: string, id: string): { detail: Record<string, string> } {
  return JSON.parse(fs.readFileSync(recordFile(base, id), "utf8"));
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

/** Nothing of card `id` is left under `base`: no clone, no record, no staging directory. */
function nothingLeft(base: string, id: string): void {
  assert.equal(fs.existsSync(path.join(base, id)), false, "no clone");
  assert.equal(fs.existsSync(recordFile(base, id)), false, "no record");
  assert.equal(fs.existsSync(path.join(base, ".nexus-transit", `${id}.staging`)), false, "no staging directory");
}

// ── S1, S2: the happy path and its control ──────────────────────────────────

test("S1: fetch: true clones at origin's newer commit, records where it came from, and leaves the checkout untouched", async () => {
  const f = fixture();
  const { r } = f;
  const before = checkoutState(r);
  const p = await GitCloneProvider.create({ fetch: true }, ctx(r));
  assert.equal(p.fetch, true);
  const id = card();
  const { handle, created } = await p.provision({ cardId: id, stage: "Work" });
  assert.equal(created, true);
  const ws = handle.path;

  assert.equal(r.git(["rev-parse", "HEAD"], ws), f.newer);
  assert.equal(r.git(["symbolic-ref", "HEAD"], ws), `refs/heads/transit/${id}`);
  assert.ok(fs.existsSync(path.join(ws, "merged.txt")));
  assert.equal(r.git(["symbolic-ref", "refs/remotes/origin/HEAD"], ws), "refs/remotes/origin/main");
  assert.equal(r.git(["rev-parse", "origin/HEAD"], ws), f.newer);
  assert.equal(r.git(["rev-parse", "--abbrev-ref", "origin/HEAD"], ws), "origin/main");
  assert.equal(r.git(["diff", "origin/HEAD"], ws), "");
  assert.equal(r.git(["remote", "get-url", "origin"], ws), f.url);
  assert.equal(r.git(["status", "--porcelain", "--untracked-files=all"], ws), "");

  assert.deepEqual(record(p.base, id).detail, {
    repo: r.dir,
    branch: `transit/${id}`,
    baseCommit: f.newer,
    startPoint: "HEAD",
    origin: f.url,
    fetchedFrom: f.url,
    fetchedRef: "refs/heads/main",
  });
  const d = await p.describe(handle);
  assert.equal(d.state, "present");
  assert.equal(d.detail.fetchedFrom, f.url);
  assert.equal(d.detail.head, f.newer);

  assert.deepEqual(checkoutState(r), before);
  assert.equal(hasObject(r, r.dir, f.newer), false, "the checkout never got origin's commit");
  // A later trust check passes: the fetch left no url.* or other config in the clone.
  assert.doesNotMatch(fs.readFileSync(path.join(ws, ".git", "config"), "utf8"), /\[url/);
  assert.equal((await p.previewReset(handle)).detail.resetTo, f.newer);
});

test("S2: control: without fetch the clone starts at the checkout's commit, with no fetched keys", async () => {
  const f = fixture();
  const { r } = f;
  const p = await GitCloneProvider.create({}, ctx(r));
  assert.equal(p.fetch, false);
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Work" });
  const head = r.git(["rev-parse", "HEAD"]);
  assert.equal(r.git(["rev-parse", "HEAD"], handle.path), head);
  assert.notEqual(head, f.newer);
  const detail = record(p.base, id).detail;
  assert.equal("fetchedFrom" in detail, false);
  assert.equal("fetchedRef" in detail, false);
  assert.equal(detail.baseCommit, head);
  // fetch: false is the same as leaving it out.
  const q = await GitCloneProvider.create({ fetch: false, base: "<parent>/other-clones" }, ctx(r));
  const h2 = (await q.provision({ cardId: card(), stage: "Work" })).handle;
  assert.equal(r.git(["rev-parse", "HEAD"], h2.path), head);
});

// ── S3: start-point forms ───────────────────────────────────────────────────

test("S3: accepted start points: HEAD (origin's symbolic HEAD), main, origin/main, refs/heads/main, refs/remotes/origin/main", async () => {
  const f = fixture();
  const { r } = f;
  const before = checkoutState(r);
  const forms: Array<string | undefined> = [undefined, "HEAD", "main", "origin/main", "refs/heads/main", "refs/remotes/origin/main"];
  for (const [i, form] of forms.entries()) {
    const config = { fetch: true, base: `<parent>/clones-${i}`, ...(form === undefined ? {} : { start_point: form }) };
    const p = await GitCloneProvider.create(config, ctx(r));
    const id = card();
    const { handle } = await p.provision({ cardId: id, stage: "Work" });
    assert.equal(r.git(["rev-parse", "HEAD"], handle.path), f.newer, String(form));
    const detail = record(p.base, id).detail;
    assert.equal(detail.startPoint, form ?? "HEAD");
    assert.equal(detail.fetchedRef, "refs/heads/main");
    assert.equal(r.git(["symbolic-ref", "refs/remotes/origin/HEAD"], handle.path), "refs/remotes/origin/main");
  }
  assert.deepEqual(checkoutState(r), before);
});

test("S3: a branch only origin has is accepted and fetched; origin's HEAD naming another branch is followed", async () => {
  const f = fixture();
  const { r } = f;
  const feature = pushCommit(r, f.other, "feature.txt", "feature");
  const before = checkoutState(r);
  const p = await GitCloneProvider.create({ fetch: true, start_point: "feature" }, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Work" });
  assert.equal(r.git(["rev-parse", "HEAD"], handle.path), feature);
  assert.equal(r.git(["symbolic-ref", "refs/remotes/origin/HEAD"], handle.path), "refs/remotes/origin/feature");
  assert.equal(r.git(["rev-parse", "--abbrev-ref", "origin/HEAD"], handle.path), "origin/feature");
  assert.equal(record(p.base, id).detail.fetchedRef, "refs/heads/feature");

  // Origin's HEAD moved to feature: start_point HEAD follows it.
  r.git(["--git-dir", f.bare, "symbolic-ref", "HEAD", "refs/heads/feature"], r.parent);
  const q = await GitCloneProvider.create({ fetch: true, base: "<parent>/head-clones" }, ctx(r));
  const id2 = card();
  const h2 = (await q.provision({ cardId: id2, stage: "Work" })).handle;
  assert.equal(r.git(["rev-parse", "HEAD"], h2.path), feature);
  assert.equal(record(q.base, id2).detail.fetchedRef, "refs/heads/feature");
  assert.deepEqual(checkoutState(r), before);
});

test("S3: origin's detached HEAD is fetched as a plain origin/HEAD at the base", async () => {
  const f = fixture();
  const { r } = f;
  r.git(["--git-dir", f.bare, "update-ref", "--no-deref", "HEAD", f.newer], r.parent);
  const p = await GitCloneProvider.create({ fetch: true }, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Work" });
  assert.equal(r.git(["rev-parse", "HEAD"], handle.path), f.newer);
  assert.equal(record(p.base, id).detail.fetchedRef, "HEAD");
  assert.equal(r.git(["rev-parse", "refs/remotes/origin/HEAD"], handle.path), f.newer);
  assert.throws(() => r.git(["symbolic-ref", "-q", "refs/remotes/origin/HEAD"], handle.path));
});

test("S3: refused at create: a commit id, revision expressions, tags and other refs, a leading -, a non-boolean fetch, no origin", async () => {
  const f = fixture();
  const { r } = f;
  const create = (config: Record<string, unknown>) => GitCloneProvider.create(config, ctx(r));
  const sha = r.git(["rev-parse", "HEAD"]);
  for (const sp of [sha, "HEAD~1", "main^", "refs/tags/v1", "a..b", "main@{1}", "main:a.txt", "refs/notes/x", "refs/heads/HEAD"]) {
    await rejectsWith(
      create({ fetch: true, start_point: sp }),
      "invalid-config",
      new RegExp(`^git-clone config key "start_point": "${sp.replace(/[.^${}]/g, "\\$&")}" .*; with "fetch": true it must be one of HEAD, <branch>, origin/<branch>, refs/heads/<branch> or refs/remotes/origin/<branch>$`),
    );
  }
  await rejectsWith(create({ fetch: true, start_point: "bad..name/x" }), "invalid-config", /start_point/);
  await rejectsWith(create({ fetch: true, start_point: "has space" }), "invalid-config", /^git-clone config key "start_point": "has space" does not name a valid branch/);
  await rejectsWith(create({ fetch: true, start_point: "-x" }), "invalid-config", /^git-clone config key "start_point": "-x" must not start with "-"$/);
  await rejectsWith(create({ fetch: "yes" }), "invalid-config", /^git-clone config key "fetch" must be true, false or every_run; got "yes"$/);
  await rejectsWith(create({ fetch: 1 }), "invalid-config", /^git-clone config key "fetch" must be true, false or every_run; got 1$/);
  await rejectsWith(
    create({ colour: "red" }),
    "invalid-config",
    /^unknown git-clone config key "colour"; allowed keys: repo, base, branch_prefix, start_point, origin, depth, fetch, push, ignore_untracked$/,
  );
  // Without fetch, a start point only origin has is still refused, as before.
  await rejectsWith(create({ start_point: "feature-only-on-origin" }), "invalid-config", /does not name a commit in/);

  const lone = makeRepo("workspace-clone-fetch-lone");
  made.push(lone.parent);
  await rejectsWith(
    GitCloneProvider.create({ fetch: true }, ctx(lone)),
    "invalid-config",
    new RegExp(`^git-clone config key "fetch": true needs an origin to fetch from: set the "origin" config key, or give ${lone.dir} an origin remote$`),
  );
  // The origin key alone is enough.
  const ok = await GitCloneProvider.create({ fetch: true, origin: f.url }, ctx(lone));
  assert.equal(ok.fetch, true);
});

// ── S4: shallow ─────────────────────────────────────────────────────────────

test("S4: depth 1 with fetch gives a shallow clone at origin's commit, one commit deep", async () => {
  const f = fixture();
  const { r } = f;
  const before = checkoutState(r);
  const p = await GitCloneProvider.create({ fetch: true, depth: 1 }, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Work" });
  assert.equal(r.git(["rev-parse", "HEAD"], handle.path), f.newer);
  assert.equal(r.git(["rev-parse", "--is-shallow-repository"], handle.path), "true");
  assert.equal(r.git(["rev-list", "--count", "HEAD"], handle.path), "1");
  assert.equal(r.git(["rev-parse", "origin/HEAD"], handle.path), f.newer);
  assert.equal(record(p.base, id).detail.depth, "1");
  assert.deepEqual(checkoutState(r), before);
});

// ── S5: failures ────────────────────────────────────────────────────────────

/** A git that sleeps instead of running `fetch` or `ls-remote`, and runs real git for everything else. */
function slowGit(r: TestRepo): string {
  const file = path.join(r.parent, "slow-git");
  fs.writeFileSync(
    file,
    ['#!/bin/sh', 'for a in "$@"; do case "$a" in fetch|ls-remote) exec sleep 30;; esac; done', 'exec git "$@"', ""].join("\n"),
    { mode: 0o755 },
  );
  return file;
}

test("S5: an unreachable origin, a branch origin lacks, and a timeout are fetch-failed and leave nothing behind", async () => {
  const f = fixture();
  const { r } = f;
  const before = checkoutState(r);
  const gone = pathToFileURL(path.join(r.parent, "no-such.git")).href;
  const cases: Array<{ config: Record<string, unknown>; extra?: Partial<WorkspaceContext>; message: RegExp }> = [
    {
      config: { fetch: true, origin: gone },
      message: new RegExp(`^start point "HEAD" could not be fetched from ${gone}: .*no-such\\.git`),
    },
    {
      config: { fetch: true, start_point: "nosuch" },
      message: new RegExp(`^start point "nosuch" could not be fetched from ${f.url}: .*couldn't find remote ref refs/heads/nosuch`),
    },
    {
      config: { fetch: true },
      extra: { gitBinary: slowGit(r), fetchTimeoutMs: 200 },
      message: new RegExp(`^start point "HEAD" could not be fetched from ${f.url}: git did not finish in 0\\.2 s$`),
    },
    {
      config: { fetch: true, start_point: "main" },
      extra: { gitBinary: slowGit(r), fetchTimeoutMs: 200 },
      message: new RegExp(`^start point "main" could not be fetched from ${f.url}: git did not finish in 0\\.2 s$`),
    },
  ];
  for (const [i, c] of cases.entries()) {
    const p = await GitCloneProvider.create({ ...c.config, base: `<parent>/fail-${i}` }, ctx(r, c.extra));
    const id = card();
    const started = Date.now();
    const err = await rejectsWith(p.provision({ cardId: id, stage: "Work" }), "fetch-failed", c.message);
    assert.ok(Date.now() - started < 20_000, `case ${i} took ${Date.now() - started} ms`);
    assert.doesNotMatch(err.message, /\n/);
    nothingLeft(p.base, id);
    assert.equal((await p.describe(p.locate({ cardId: id, stage: "Work" }))).state, "absent");
    assert.deepEqual(checkoutState(r), before, `case ${i}`);
    // Nothing falls back to the checkout's commit: a second try fails the same way.
    await rejectsWith(p.provision({ cardId: id, stage: "Work" }), "fetch-failed", c.message);
    nothingLeft(p.base, id);
  }
  assert.equal(DEFAULT_FETCH_TIMEOUT_MS, 300_000);
});

// ── S6: redaction ───────────────────────────────────────────────────────────

test("S6: redactUrl replaces the userinfo of every scheme://userinfo@ and leaves scp-style and plain paths alone", () => {
  assert.equal(redactUrl("https://u:p@h/x"), "https://***@h/x");
  assert.equal(redactUrl("https://token@github.com/o/r.git"), "https://***@github.com/o/r.git");
  assert.equal(redactUrl("ssh://git@host:22/o/r.git"), "ssh://***@host:22/o/r.git");
  assert.equal(redactUrl("fatal: https://a:b@h/x and http://c:d@k/y failed"), "fatal: https://***@h/x and http://***@k/y failed");
  assert.equal(redactUrl("git@github.com:o/r.git"), "git@github.com:o/r.git");
  assert.equal(redactUrl("/srv/git/o/r.git"), "/srv/git/o/r.git");
  assert.equal(redactUrl("https://github.com/o/r.git"), "https://github.com/o/r.git");
  assert.equal(redactUrl("file:///tmp/a@b/r.git"), "file:///tmp/a@b/r.git");
  assert.equal(redactUrl("see a@b.c"), "see a@b.c");
});

test("S6: credentials in the origin URL never appear in a fetch-failed message", async () => {
  const f = fixture();
  const { r } = f;
  const secret = "https://alice:s3cr3t-pw@127.0.0.1:1/o/r.git";
  const p = await GitCloneProvider.create({ fetch: true, origin: secret }, ctx(r));
  const id = card();
  const err = await rejectsWith(p.provision({ cardId: id, stage: "Work" }), "fetch-failed", /^start point "HEAD" could not be fetched from https:\/\/\*\*\*@127\.0\.0\.1:1\/o\/r\.git: /);
  assert.doesNotMatch(err.message, /s3cr3t|alice/);
  nothingLeft(p.base, id);
});

// ── S7: reset and teardown with a base the checkout never saw ───────────────

test("S7: reset to the fetched base and to an entry point, then teardown of the clean clone, all with an unchanged checkout", async () => {
  const f = fixture();
  const { r } = f;
  const before = checkoutState(r);
  const p = await GitCloneProvider.create({ fetch: true }, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Design" });
  const ws = handle.path;
  const design = commitFile(r, "spec.md", "spec\n", ws);
  const entry = await p.entryPoint(handle);
  assert.equal(entry.commit, design);
  const work = commitFile(r, "work.txt", "w\n", ws);

  const preview = await p.previewReset(handle, { to: entry.commit });
  assert.deepEqual(preview.commits, [{ commit: work, subject: "work.txt" }]);
  assert.deepEqual(preview.detail, { baseCommit: f.newer, resetTo: design, droppedCommits: "1" });
  assert.deepEqual(await p.reset(handle, { to: entry.commit }), preview);
  assert.equal(r.git(["rev-parse", "HEAD"], ws), design);

  const full = await p.previewReset(handle);
  assert.equal(full.detail.resetTo, f.newer);
  assert.deepEqual(full.commits, [{ commit: design, subject: "spec.md" }]);
  await p.reset(handle);
  assert.equal(r.git(["rev-parse", "HEAD"], ws), f.newer);
  assert.deepEqual(checkoutState(r), before);

  // The clean clone at the fetched base tears down: the base counts as reached.
  assert.deepEqual(await p.teardown(handle), { outcome: "removed", path: ws, kept: [] });
  assert.equal(fs.existsSync(ws), false);
  assert.equal(fs.existsSync(recordFile(p.base, id)), false);
  assert.deepEqual(checkoutState(r), before);
});

// ── S8: recreate ────────────────────────────────────────────────────────────

test("S8a: a missing fetched clone comes back at its recorded base after origin moved on, origin/HEAD at the base", async () => {
  const f = fixture();
  const { r } = f;
  const before = checkoutState(r);
  const p = await GitCloneProvider.create({ fetch: true }, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Work" });
  const recorded = fs.readFileSync(recordFile(p.base, id), "utf8");
  fs.rmSync(handle.path, { recursive: true, force: true });
  const later = pushCommit(r, f.other, "later.txt");
  assert.equal((await p.describe(handle)).state, "missing");

  const again = await p.provision({ cardId: id, stage: "Work" });
  assert.equal(again.created, true);
  assert.equal(r.git(["rev-parse", "HEAD"], handle.path), f.newer);
  assert.notEqual(f.newer, later);
  assert.equal(r.git(["symbolic-ref", "refs/remotes/origin/HEAD"], handle.path), "refs/remotes/origin/main");
  assert.equal(r.git(["rev-parse", "origin/HEAD"], handle.path), f.newer);
  assert.equal(fs.readFileSync(recordFile(p.base, id), "utf8"), recorded, "the record is left as it is");
  assert.deepEqual(checkoutState(r), before);
});

test("S8a: a shallow fetched clone comes back at its recorded base after origin moved on", async () => {
  const f = fixture();
  const { r } = f;
  const p = await GitCloneProvider.create({ fetch: true, depth: 1 }, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Work" });
  fs.rmSync(handle.path, { recursive: true, force: true });
  pushCommit(r, f.other, "later.txt");
  pushCommit(r, f.other, "later2.txt");
  await p.provision({ cardId: id, stage: "Work" });
  assert.equal(r.git(["rev-parse", "HEAD"], handle.path), f.newer);
  assert.equal(r.git(["rev-parse", "origin/HEAD"], handle.path), f.newer);
});

test("S8b: an origin replaced by one lacking the base is provider-failed, no longer there, and leaves only the record", async () => {
  const f = fixture();
  const { r } = f;
  const p = await GitCloneProvider.create({ fetch: true }, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Work" });
  fs.rmSync(handle.path, { recursive: true, force: true });

  // origin.git again, at the same path, with an unrelated main.
  fs.rmSync(f.bare, { recursive: true, force: true });
  r.git(["init", "-q", "--bare", "-b", "main", f.bare], r.parent);
  const fresh = path.join(r.parent, "fresh");
  r.git(["init", "-q", "-b", "main", fresh], r.parent);
  commitFile(r, "unrelated.txt", "u\n", fresh);
  r.git(["push", "-q", f.url, "main"], fresh);

  const before = checkoutState(r);
  await rejectsWith(
    p.provision({ cardId: id, stage: "Work" }),
    "provider-failed",
    new RegExp(`^workspace ${handle.path} cannot be made again: its base ${f.newer}, fetched from ${f.url}, is no longer there$`),
  );
  assert.equal(fs.existsSync(handle.path), false);
  assert.equal(fs.existsSync(path.join(p.base, ".nexus-transit", `${id}.staging`)), false);
  assert.ok(fs.existsSync(recordFile(p.base, id)), "the record stays");
  assert.deepEqual(checkoutState(r), before);
});

test("S8c: a missing fetched clone whose origin is gone is fetch-failed", async () => {
  const f = fixture();
  const { r } = f;
  const p = await GitCloneProvider.create({ fetch: true }, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Work" });
  fs.rmSync(handle.path, { recursive: true, force: true });
  fs.rmSync(f.bare, { recursive: true, force: true });
  const before = checkoutState(r);
  await rejectsWith(p.provision({ cardId: id, stage: "Work" }), "fetch-failed", new RegExp(`^start point "HEAD" could not be fetched from ${f.url}: `));
  assert.equal(fs.existsSync(handle.path), false);
  assert.equal(fs.existsSync(path.join(p.base, ".nexus-transit", `${id}.staging`)), false);
  assert.equal((await p.describe(handle)).state, "missing");
  assert.deepEqual(checkoutState(r), before);
});

test("S8: a missing clone whose fetched base the checkout has is made from the checkout, origin/HEAD at the base", async () => {
  const f = fixture();
  const { r } = f;
  const p = await GitCloneProvider.create({ fetch: true }, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Work" });
  fs.rmSync(handle.path, { recursive: true, force: true });
  // The checkout catches up with origin, and origin itself goes away.
  r.git(["pull", "-q", "--ff-only", f.url, "main"]);
  fs.rmSync(f.bare, { recursive: true, force: true });
  await p.provision({ cardId: id, stage: "Work" });
  assert.equal(r.git(["rev-parse", "HEAD"], handle.path), f.newer);
  assert.equal(r.git(["symbolic-ref", "refs/remotes/origin/HEAD"], handle.path), "refs/remotes/origin/main");
  assert.equal(r.git(["rev-parse", "origin/HEAD"], handle.path), f.newer);
});

// ── S9: a kept branch wins ──────────────────────────────────────────────────

test("S9: startFrom with fetch: true and an unreachable origin starts from the kept ref without fetching", async () => {
  const f = fixture();
  const { r } = f;
  const gone = pathToFileURL(path.join(r.parent, "no-such.git")).href;
  const p = await GitCloneProvider.create({ fetch: true, origin: gone }, ctx(r));
  const id = card();
  const ref = `refs/heads/transit/${id}`;
  const kept = r.git(["rev-parse", "HEAD~1"]);
  r.git(["update-ref", ref, kept]);
  const before = checkoutState(r);
  const { handle, created } = await p.provision({ cardId: id, stage: "Work" }, { startFrom: { ref, commit: kept, repo: p.checkout } });
  assert.equal(created, true);
  assert.equal(r.git(["rev-parse", "HEAD"], handle.path), kept);
  const detail = record(p.base, id).detail;
  assert.equal(detail.startPoint, ref);
  assert.equal(detail.baseCommit, kept);
  assert.equal("fetchedFrom" in detail, false);
  assert.deepEqual(checkoutState(r), before);
});

// ── S11: the host's own git config ──────────────────────────────────────────

test("S11: the fetch honours the host's global url.insteadOf, and the clone's own config gets no url key", async () => {
  const f = fixture({ remote: false });
  const { r } = f;
  const hostOnly = "https://host-only.invalid/o/r.git";
  fs.writeFileSync(r.env.GIT_CONFIG_GLOBAL!, `[url "${f.url}"]\n\tinsteadOf = ${hostOnly}\n`);
  const before = checkoutState(r);
  const p = await GitCloneProvider.create({ fetch: true, origin: hostOnly }, ctx(r));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Work" });
  assert.equal(r.git(["rev-parse", "HEAD"], handle.path), f.newer);
  const detail = record(p.base, id).detail;
  assert.equal(detail.fetchedFrom, hostOnly);
  // `git remote get-url` applies insteadOf, so the record's origin is the rewritten URL; the config keeps it as given.
  assert.equal(detail.origin, f.url);
  assert.equal(r.git(["config", "--file", path.join(handle.path, ".git", "config"), "remote.origin.url"], handle.path), hostOnly);
  const local = fs.readFileSync(path.join(handle.path, ".git", "config"), "utf8");
  assert.doesNotMatch(local, /\[url/);
  assert.doesNotMatch(local, /insteadOf/i);
  // The trust check passes on the clone as made.
  assert.equal((await p.previewReset(handle)).detail.resetTo, f.newer);
  assert.deepEqual(checkoutState(r), before);
});
