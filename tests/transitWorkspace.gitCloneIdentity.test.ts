// f369557b: the git-clone provider with a commit identity. Each clone's config
// names the author; `commitFiles` commits as it with the trailer; and
// `applyCommitIdentity` rewrites the card's commits the remote does not hold
// yet, deterministically, keeping trees and dates and never touching the
// working tree, the index, the base, `refs/remotes/*` or the remote's tip.
// Real temporary git repositories, a bare `origin.git`, no user config.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { NEXUS_CO_AUTHOR, coAuthorTrailer, type ResolvedCommitIdentity } from "../src/transit/commitIdentity.js";
import {
  DirectoryProvider,
  GitCloneProvider,
  GitWorktreeProvider,
  type CommitIdentityResult,
  type WorkspaceContext,
  type WorkspaceHandle,
} from "../src/transit/workspace/index.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const NEXUS_LINE = coAuthorTrailer(NEXUS_CO_AUTHOR);
const BOT = { name: "Board Bot", email: "bot@example.invalid" };
const IDENTITY: ResolvedCommitIdentity = { author: BOT, authorFrom: "preset", coAuthor: NEXUS_CO_AUTHOR, trailer: NEXUS_LINE };

function ctx(r: TestRepo, extra: Partial<WorkspaceContext> = {}): WorkspaceContext {
  return { projectDir: r.dir, env: r.env, clock: () => 1_700_000_000_000, ...extra };
}

let seq = 0;
function card(): string {
  seq += 1;
  return `crd_0193e0b0c0d07a1b8c2d3e4f5a7d${seq.toString(16).padStart(4, "0")}`;
}

/** A repo with a bare origin it is pushed to, as `origin`. */
function withOrigin(name: string): { r: TestRepo; bare: string; url: string } {
  const r = makeRepo(name);
  made.push(r.parent);
  const bare = path.join(r.parent, "origin.git");
  r.git(["clone", "-q", "--bare", r.dir, bare], r.parent);
  const url = pathToFileURL(bare).href;
  r.git(["remote", "add", "origin", url]);
  return { r, bare, url };
}

/** git in `cwd` as `r.env` plus `extra` (an author, a date). */
function gitWith(r: TestRepo, cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}): string {
  return execFileSync("git", args, { cwd, env: { ...r.env, ...extra }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

let clock = 1_700_000_000;
/** Commits `<file>` in `ws` with message `msg` (more `-m` paragraphs in `more`), as `t <t@t>` unless `as` says otherwise; a distinct date each. */
function commitIn(r: TestRepo, ws: string, file: string, msg: string, opts: { as?: { name: string; email: string }; more?: string[] } = {}): string {
  fs.writeFileSync(path.join(ws, file), `${file} ${clock}\n`);
  gitWith(r, ws, ["add", file]);
  clock += 60;
  const who = opts.as ?? { name: "t", email: "t@t" };
  const env = {
    GIT_AUTHOR_NAME: who.name,
    GIT_AUTHOR_EMAIL: who.email,
    GIT_COMMITTER_NAME: who.name,
    GIT_COMMITTER_EMAIL: who.email,
    GIT_AUTHOR_DATE: `@${clock} +0200`,
    GIT_COMMITTER_DATE: `@${clock + 5} -0300`,
  };
  gitWith(r, ws, ["commit", "-q", "-m", msg, ...(opts.more ?? []).flatMap((m) => ["-m", m])], env);
  return gitWith(r, ws, ["rev-parse", "HEAD"]);
}

function show(r: TestRepo, ws: string, rev: string, format: string): string {
  return gitWith(r, ws, ["log", "-1", `--format=${format}`, "--date=raw", rev]);
}

function ofOutcome<K extends CommitIdentityResult["outcome"]>(got: CommitIdentityResult | null, outcome: K): Extract<CommitIdentityResult, { outcome: K }> {
  assert.ok(got !== null);
  assert.equal(got.outcome, outcome, JSON.stringify(got));
  return got as Extract<CommitIdentityResult, { outcome: K }>;
}

function treeState(r: TestRepo, ws: string) {
  return {
    status: gitWith(r, ws, ["status", "--porcelain=v1", "--untracked-files=all"]),
    cached: gitWith(r, ws, ["diff", "--cached"]),
    unstaged: gitWith(r, ws, ["diff"]),
    files: fs.readdirSync(ws).filter((n) => n !== ".git").sort().map((n) => [n, fs.readFileSync(path.join(ws, n), "utf8")]),
  };
}

// ── Clone config ────────────────────────────────────────────────────────────

test("provision writes the author into absent, missing and present clones, and follows a changed identity", async () => {
  const { r } = withOrigin("identity-config");
  r.git(["config", "user.name", "Card Owner"]);
  r.git(["config", "user.email", "owner@example.invalid"]);
  const p = await GitCloneProvider.create({}, ctx(r, { commitIdentity: IDENTITY }));
  const id = card();
  const config = (ws: string) => [gitWith(r, ws, ["config", "--local", "user.name"]), gitWith(r, ws, ["config", "--local", "user.email"])];

  const first = await p.provision({ cardId: id, stage: "Work" });
  assert.equal(first.created, true);
  assert.deepEqual(config(first.handle.path), ["Board Bot", "bot@example.invalid"], "absent");

  gitWith(r, first.handle.path, ["config", "--local", "user.email", "someone@else.invalid"]);
  const again = await p.provision({ cardId: id, stage: "Work" });
  assert.equal(again.created, false);
  assert.deepEqual(config(first.handle.path), ["Board Bot", "bot@example.invalid"], "present");

  fs.rmSync(first.handle.path, { recursive: true, force: true });
  await p.provision({ cardId: id, stage: "Work" });
  assert.deepEqual(config(first.handle.path), ["Board Bot", "bot@example.invalid"], "missing");

  const other: ResolvedCommitIdentity = { ...IDENTITY, author: { name: "Helper", email: "helper@example.invalid" } };
  const p2 = await GitCloneProvider.create({}, ctx(r, { commitIdentity: other }));
  await p2.provision({ cardId: id, stage: "Work" });
  assert.deepEqual(config(first.handle.path), ["Helper", "helper@example.invalid"], "changed identity");

  // Without an identity the checkout's own values are copied, as before, and a present clone is left alone.
  const legacy = await GitCloneProvider.create({}, ctx(r));
  const id2 = card();
  const l = await legacy.provision({ cardId: id2, stage: "Work" });
  assert.deepEqual(config(l.handle.path), ["Card Owner", "owner@example.invalid"]);
  await legacy.provision({ cardId: id, stage: "Work" });
  assert.deepEqual(config(first.handle.path), ["Helper", "helper@example.invalid"]);
});

test("a present clone whose config the trust check refuses is left untouched by provision", async () => {
  const { r } = withOrigin("identity-untrusted");
  const p = await GitCloneProvider.create({}, ctx(r, { commitIdentity: IDENTITY }));
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Work" });
  gitWith(r, handle.path, ["config", "--local", "core.pager", "less"]);
  gitWith(r, handle.path, ["config", "--local", "user.email", "kept@example.invalid"]);
  const before = fs.readFileSync(path.join(handle.path, ".git", "config"), "utf8");
  await p.provision({ cardId: id, stage: "Work" });
  assert.equal(fs.readFileSync(path.join(handle.path, ".git", "config"), "utf8"), before);
  const skipped = ofOutcome(await p.applyCommitIdentity(handle), "skipped");
  assert.equal(skipped.pending, 0);
  assert.match(skipped.reason, /has git config nexus will not run git under: core\.pager/);
});

// ── commitFiles ─────────────────────────────────────────────────────────────

test("commitFiles commits as the author, with the trailer", async () => {
  const { r } = withOrigin("identity-commitfiles");
  const p = await GitCloneProvider.create({}, ctx(r, { commitIdentity: IDENTITY }));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  fs.writeFileSync(path.join(handle.path, "spec.md"), "spec\n");
  const got = await p.commitFiles(handle, ["spec.md"], "transit: Design deliverables for card 1");
  assert.equal(got?.outcome, "committed");
  assert.equal(show(r, handle.path, "HEAD", "%an <%ae>|%cn <%ce>"), "Board Bot <bot@example.invalid>|Board Bot <bot@example.invalid>");
  assert.equal(show(r, handle.path, "HEAD", "%B"), `transit: Design deliverables for card 1\n\n${NEXUS_LINE}`);
  assert.equal(ofOutcome(await p.applyCommitIdentity(handle), "unchanged").branch, `transit/${handle.cardId}`);
});

// ── The rewrite ─────────────────────────────────────────────────────────────

test("the rewrite: only non-conforming commits change, trees and dates are kept, the worktree, index and untracked files are not touched", async () => {
  const { r } = withOrigin("identity-rewrite");
  const p = await GitCloneProvider.create({}, ctx(r, { commitIdentity: IDENTITY }));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const ws = handle.path;
  const branch = `transit/${handle.cardId}`;
  const base = gitWith(r, ws, ["rev-parse", "HEAD"]);
  const good = commitIn(r, ws, "g.txt", "feat: good", { as: BOT, more: [NEXUS_LINE] });
  const one = commitIn(r, ws, "a.txt", "feat: one", { as: { name: "build", email: "build@example.invalid" } });
  const two = commitIn(r, ws, "c.txt", "feat: two", { more: ["Co-authored-by: Claude <noreply@anthropic.com>"] });
  fs.writeFileSync(path.join(ws, "untracked.txt"), "u\n");
  fs.writeFileSync(path.join(ws, "staged.txt"), "s\n");
  gitWith(r, ws, ["add", "staged.txt"]);
  fs.writeFileSync(path.join(ws, "a.txt"), "changed but not staged\n");
  const before = treeState(r, ws);

  const done = ofOutcome(await p.applyCommitIdentity(handle), "rewritten");
  assert.equal(done.branch, branch);
  assert.equal(done.from, two);
  assert.equal(done.rewritten, 2);
  assert.equal(gitWith(r, ws, ["rev-parse", `refs/heads/${branch}`]), done.to);
  assert.equal(gitWith(r, ws, ["symbolic-ref", "HEAD"]), `refs/heads/${branch}`);
  assert.deepEqual(treeState(r, ws), before);

  const list = gitWith(r, ws, ["rev-list", "--reverse", `${base}..${done.to}`]).split("\n");
  assert.equal(list.length, 3);
  assert.equal(list[0], good, "a conforming prefix keeps its hash");
  for (const [i, old] of [one, two].entries()) {
    const now = list[i + 1]!;
    assert.notEqual(now, old);
    assert.equal(show(r, ws, now, "%T"), show(r, ws, old, "%T"), "same tree");
    assert.equal(show(r, ws, now, "%ad|%cd"), show(r, ws, old, "%ad|%cd"), "same dates");
    assert.equal(show(r, ws, now, "%an <%ae>|%cn <%ce>"), "Board Bot <bot@example.invalid>|Board Bot <bot@example.invalid>");
  }
  assert.equal(show(r, ws, list[1]!, "%B"), `feat: one\n\n${NEXUS_LINE}`);
  assert.equal(show(r, ws, list[2]!, "%B"), `feat: two\n\nCo-authored-by: Claude <noreply@anthropic.com>\n${NEXUS_LINE}`);
  assert.equal(gitWith(r, ws, ["rev-parse", `${list[0]}^`]), base, "the base is never rewritten");

  assert.equal(ofOutcome(await p.applyCommitIdentity(handle), "unchanged").branch, branch);

  // A reset back to before the rewrite gives the same hashes again.
  gitWith(r, ws, ["reset", "-q", "--soft", two]);
  assert.equal(ofOutcome(await p.applyCommitIdentity(handle), "rewritten").to, done.to);
});

test("no commit reachable from refs/remotes/* is rewritten", async () => {
  const { r } = withOrigin("identity-remotes");
  const p = await GitCloneProvider.create({}, ctx(r, { commitIdentity: IDENTITY }));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const ws = handle.path;
  const one = commitIn(r, ws, "a.txt", "feat: one");
  gitWith(r, ws, ["update-ref", "refs/remotes/elsewhere/kept", one]);
  const two = commitIn(r, ws, "b.txt", "feat: two");
  const done = ofOutcome(await p.applyCommitIdentity(handle), "rewritten");
  assert.equal(done.rewritten, 1);
  assert.equal(gitWith(r, ws, ["rev-parse", `${done.to}^`]), one);
  assert.notEqual(done.to, two);
});

test("a commit pushed straight to origin from the clone keeps its hash, and the next push is a fast-forward", async () => {
  const { r, bare, url } = withOrigin("identity-pushed");
  const p = await GitCloneProvider.create({ push: "stage" }, ctx(r, { commitIdentity: IDENTITY }));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const ws = handle.path;
  const branch = `transit/${handle.cardId}`;
  const one = commitIn(r, ws, "a.txt", "feat: one");
  // As tool-github does: the commit reaches origin without the clone's remote-tracking refs knowing.
  gitWith(r, ws, ["push", "-q", url, `HEAD:refs/heads/${branch}`]);
  const two = commitIn(r, ws, "b.txt", "feat: two");

  const done = ofOutcome(await p.applyCommitIdentity(handle), "rewritten");
  assert.equal(done.rewritten, 1);
  assert.equal(gitWith(r, ws, ["rev-parse", `${done.to}^`]), one);
  assert.notEqual(done.to, two);
  const pushed = await p.push(handle, { lastPushed: null });
  assert.equal(pushed?.outcome, "pushed", JSON.stringify(pushed));
  assert.equal(pushed?.outcome === "pushed" && pushed.forced, false);
  assert.equal(gitWith(r, bare, ["rev-parse", `refs/heads/${branch}`]), done.to);
  assert.equal(ofOutcome(await p.applyCommitIdentity(handle), "unchanged").branch, branch);
});

test("a merge commit is made again with its parents mapped", async () => {
  const { r } = withOrigin("identity-merge");
  const p = await GitCloneProvider.create({}, ctx(r, { commitIdentity: IDENTITY }));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const ws = handle.path;
  const branch = `transit/${handle.cardId}`;
  gitWith(r, ws, ["checkout", "-q", "-b", "side"]);
  const side = commitIn(r, ws, "side.txt", "feat: side");
  gitWith(r, ws, ["checkout", "-q", branch]);
  const main = commitIn(r, ws, "main.txt", "feat: main");
  gitWith(r, ws, ["merge", "-q", "--no-ff", "-m", "merge side", "side"], { GIT_AUTHOR_DATE: "@1700009999 +0000", GIT_COMMITTER_DATE: "@1700009999 +0000" });
  const merge = gitWith(r, ws, ["rev-parse", "HEAD"]);

  const done = ofOutcome(await p.applyCommitIdentity(handle), "rewritten");
  assert.equal(done.rewritten, 3);
  const parents = show(r, ws, done.to, "%P").split(" ");
  assert.equal(parents.length, 2);
  assert.notEqual(parents[0], main);
  assert.notEqual(parents[1], side);
  assert.equal(show(r, ws, parents[0]!, "%T"), show(r, ws, main, "%T"));
  assert.equal(show(r, ws, parents[1]!, "%T"), show(r, ws, side, "%T"));
  assert.equal(show(r, ws, done.to, "%T"), show(r, ws, merge, "%T"));
  assert.equal(show(r, ws, done.to, "%B"), `merge side\n\n${NEXUS_LINE}`);
});

test("an origin that cannot be read skips the rewrite with the URL redacted, and the branch stays", async () => {
  const r = makeRepo("identity-unreadable");
  made.push(r.parent);
  const p = await GitCloneProvider.create(
    { origin: "https://user:secret@127.0.0.1:9/o/r.git" },
    ctx(r, { commitIdentity: IDENTITY, fetchTimeoutMs: 20_000 }),
  );
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const ws = handle.path;
  commitIn(r, ws, "a.txt", "feat: one");
  const tip = commitIn(r, ws, "b.txt", "feat: two");
  const skipped = ofOutcome(await p.applyCommitIdentity(handle), "skipped");
  assert.equal(skipped.pending, 2);
  assert.ok(skipped.reason.startsWith("the card branch on https://***@127.0.0.1:9/o/r.git could not be read: "), skipped.reason);
  assert.ok(!skipped.reason.includes("secret"));
  assert.ok(!skipped.reason.includes("\n"));
  assert.equal(gitWith(r, ws, ["rev-parse", `refs/heads/transit/${handle.cardId}`]), tip);
});

test("a detached HEAD skips the rewrite", async () => {
  const { r } = withOrigin("identity-detached");
  const p = await GitCloneProvider.create({}, ctx(r, { commitIdentity: IDENTITY }));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const ws = handle.path;
  const tip = commitIn(r, ws, "a.txt", "feat: one");
  gitWith(r, ws, ["checkout", "-q", "--detach"]);
  const skipped = ofOutcome(await p.applyCommitIdentity(handle), "skipped");
  assert.deepEqual(skipped, { outcome: "skipped", branch: `transit/${handle.cardId}`, pending: 1, reason: `HEAD is not on transit/${handle.cardId}` });
  assert.equal(gitWith(r, ws, ["rev-parse", `refs/heads/transit/${handle.cardId}`]), tip);
});

test("a checkout with no origin at all still rewrites", async () => {
  const r = makeRepo("identity-no-origin");
  made.push(r.parent);
  const p = await GitCloneProvider.create({}, ctx(r, { commitIdentity: IDENTITY }));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  commitIn(r, handle.path, "a.txt", "feat: one");
  assert.equal(ofOutcome(await p.applyCommitIdentity(handle), "rewritten").rewritten, 1);
});

test("no identity, tmpdir and git-worktree: applyCommitIdentity is null, and nothing changes", async () => {
  const r = makeRepo("identity-null");
  made.push(r.parent);
  const clone = await GitCloneProvider.create({}, ctx(r));
  const { handle } = await clone.provision({ cardId: card(), stage: "Work" });
  const tip = commitIn(r, handle.path, "a.txt", "feat: one");
  assert.equal(await clone.applyCommitIdentity(handle), null);
  assert.equal(gitWith(r, handle.path, ["rev-parse", "HEAD"]), tip);

  const tmp = await DirectoryProvider.create({ root: path.join(r.parent, "tmpws") }, { projectDir: r.dir, commitIdentity: IDENTITY });
  const t = await tmp.provision({ cardId: card(), stage: "Work" });
  assert.equal(await tmp.applyCommitIdentity(t.handle), null);

  const wt = await GitWorktreeProvider.create({}, ctx(r, { commitIdentity: IDENTITY }));
  const w = await wt.provision({ cardId: card(), stage: "Work" });
  commitIn(r, w.handle.path, "w.txt", "feat: worktree");
  const config = fs.readFileSync(path.join(r.dir, ".git", "config"), "utf8");
  assert.equal(await wt.applyCommitIdentity(w.handle as WorkspaceHandle), null);
  assert.equal(fs.readFileSync(path.join(r.dir, ".git", "config"), "utf8"), config);
  assert.ok(!config.includes("bot@example.invalid"));
});
