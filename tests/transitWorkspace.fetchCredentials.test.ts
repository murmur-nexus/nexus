// A `fetch: true` git-clone reads `start_point`'s tip from a private HTTPS
// origin with the person's own git credentials: plain host git fetches into
// the fetch relay `<base>/.nexus-transit/fetch.git`, the hardened clone fetches
// from the relay. When origin still refuses, the refusal names the cause (no
// credentials, credential refused, wrong scope, no access) and never the
// secret. A local smart-HTTP origin with Basic auth stands in for GitHub; the
// person's credential helper is a script set in their global git config.
//
// Nothing here may run git synchronously against the HTTP origin: the server
// runs in this process, so a blocking child would wait on it forever.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import {
  createWorkspaceProvider,
  FETCH_RELAY_REF_PREFIX,
  GitCloneProvider,
  START_POINT_REF,
  WorkspaceError,
  type WorkspaceContext,
  type WorkspaceHandle,
  type WorkspaceProviderSpec,
} from "../src/transit/workspace/index.js";
import { readRecord } from "../src/transit/workspace/records.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { startGitHttpServer, type GitHttpServer } from "./support/gitHttpServer.js";
import { cli, patchPreset, plantEntry, snapshot } from "./support/intervene.js";
import { makeRunProject, seedCards } from "./support/transitRun.js";

const SECRET = "ghp_TESTsecret0123456789";

const made: string[] = [];
const servers: GitHttpServer[] = [];
after(async () => {
  for (const s of servers) await s.close();
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

interface Origin {
  r: TestRepo;
  /** The bare repository the HTTP server serves; tests push to it by path. */
  bare: string;
  /** Its HTTP URL, with no userinfo. */
  url: string;
  srv: GitHttpServer;
  /** Sets the person's global credential helper to answer `user`/`password`; null removes it. */
  helper(user: string | null, password?: string): void;
  /** Pushes a new commit to origin's main (by path) and returns it. */
  advance(name: string): string;
}

async function origin(name: string): Promise<Origin> {
  const r = makeRepo(name);
  made.push(r.parent);
  // An askpass program would answer where the helper is missing; the person here has none.
  delete r.env.GIT_ASKPASS;
  delete r.env.SSH_ASKPASS;
  const root = path.join(r.parent, "srv");
  fs.mkdirSync(root);
  const bare = path.join(root, "origin.git");
  r.git(["clone", "-q", "--bare", r.dir, bare], r.parent);
  const srv = await startGitHttpServer({
    root,
    env: r.env,
    users: {
      alice: { password: SECRET, answer: 200 },
      bob: { password: "bob-pw", answer: 403 },
      carol: { password: "carol-pw", answer: 404 },
    },
  });
  servers.push(srv);
  const gitconfig = r.env.GIT_CONFIG_GLOBAL!;
  let n = 0;
  const helper = (user: string | null, password = "") => {
    if (user === null) {
      fs.writeFileSync(gitconfig, "");
      return;
    }
    n += 1;
    const script = path.join(r.parent, `credential-helper-${n}.sh`);
    fs.writeFileSync(script, `#!/bin/sh\n[ "$1" = get ] || exit 0\necho username=${user}\necho password=${password}\n`, { mode: 0o755 });
    fs.writeFileSync(gitconfig, `[credential]\n\thelper = ${script}\n`);
  };
  const other = path.join(r.parent, "other");
  r.git(["clone", "-q", bare, other], r.parent);
  const advance = (file: string) => {
    fs.writeFileSync(path.join(other, file), `${file}\n`);
    r.git(["add", file], other);
    r.git(["commit", "-q", "-m", file], other);
    r.git(["push", "-q", "origin", "HEAD:refs/heads/main"], other);
    return r.git(["rev-parse", "HEAD"], other);
  };
  helper("alice", SECRET);
  return { r, bare, url: `${srv.url}/origin.git`, srv, helper, advance };
}

function ctx(r: TestRepo): WorkspaceContext {
  return { projectDir: r.dir, env: r.env, clock: () => 1_700_000_000_000 };
}

let seq = 0;
function card(): string {
  seq += 1;
  return `crd_0193e0b0c0d07a1b8c2d3e4f5a8d${seq.toString(16).padStart(4, "0")}`;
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

/** Everything about a clone a refused fetch must leave as it was. */
function cloneState(r: TestRepo, p: { base: string }, handle: WorkspaceHandle) {
  return {
    head: r.git(["rev-parse", "HEAD"], handle.path),
    branch: r.git(["symbolic-ref", "HEAD"], handle.path),
    record: readRecord(p.base, handle.cardId),
    config: fs.readFileSync(path.join(handle.path, ".git", "config"), "utf8"),
    startPoint: spawnSync("git", ["rev-parse", "--verify", "--quiet", START_POINT_REF], { cwd: handle.path, env: r.env, encoding: "utf8" }).stdout,
  };
}

/** The relay's per-card refs, and its `remote.*` config (both must be empty). */
function relayLeftovers(r: TestRepo, relay: string): { refs: string; remotes: string } {
  const remotes = spawnSync("git", ["-C", relay, "config", "--get-regexp", "^remote\\."], { env: r.env, encoding: "utf8" });
  return { refs: r.git(["for-each-ref", FETCH_RELAY_REF_PREFIX], relay), remotes: remotes.stdout };
}

async function fetchingProvider(o: Origin, extra: Record<string, unknown> = {}): Promise<GitCloneProvider> {
  return GitCloneProvider.create({ fetch: true, start_point: "main", origin: o.url, base: "<parent>/clones", ...extra }, ctx(o.r));
}

test("happy path, provider: the person's credential helper reaches origin through the fetch relay; the relay keeps no URL and no ref", async () => {
  const o = await origin("fetch-cred-happy");
  const p = await fetchingProvider(o);
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const newer = o.advance("o2.txt");
  const configBefore = fs.readFileSync(path.join(handle.path, ".git", "config"));
  const seen = o.srv.requests.length;

  const tip = await p.startPointTip(handle);
  assert.equal(tip.commit, newer);
  assert.equal(tip.source, "origin");
  assert.equal(tip.from, o.url);
  assert.equal(o.r.git(["rev-parse", START_POINT_REF], handle.path), newer);
  assert.equal(p.fetchRelay(), path.join(p.base, ".nexus-transit", "fetch.git"));
  assert.ok(fs.existsSync(path.join(p.fetchRelay(), "HEAD")), "the relay is a bare repository");
  assert.deepEqual(relayLeftovers(o.r, p.fetchRelay()), { refs: "", remotes: "" });
  assert.ok(fs.readFileSync(path.join(handle.path, ".git", "config")).equals(configBefore), "the clone's config is byte-identical");
  assert.ok(
    o.srv.requests.slice(seen).some((q) => q.user === "alice" && q.status === 200),
    JSON.stringify(o.srv.requests.slice(seen)),
  );
  // The relay is made without templates: no hooks or sample files.
  assert.equal(fs.existsSync(path.join(p.fetchRelay(), "hooks")), false);
  assert.equal(JSON.stringify(tip).includes(SECRET), false);
});

test("refusals name the cause: no helper, a wrong password, a 403 user and a 404 user; the clone and the relay are left as they were", async () => {
  const o = await origin("fetch-cred-causes");
  const p = await fetchingProvider(o);
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  o.advance("o2.txt");
  const before = cloneState(o.r, p, handle);

  const cases: Array<[string | null, string, RegExp]> = [
    [null, "", /: no credentials: .*gh auth setup-git.*; git said: .*could not read Username/],
    ["alice", "wrong-pw", /: credential refused: .*; git said: .*Authentication failed for/],
    ["bob", "bob-pw", /: wrong scope: .*\(HTTP 403\).*; git said: .*403/],
    ["carol", "carol-pw", /: no access: .*; git said: .*not found/],
  ];
  for (const [user, password, pattern] of cases) {
    o.helper(user, password);
    const err = await rejectsWith(p.startPointTip(handle), "fetch-failed", pattern);
    assert.ok(err.message.startsWith(`workspace ${handle.path} could not fetch start point "main" from ${o.url}: `), err.message);
    assert.equal(err.message.includes(SECRET), false, err.message);
    assert.deepEqual(cloneState(o.r, p, handle), before, `${user}: the clone is unchanged`);
    assert.deepEqual(relayLeftovers(o.r, p.fetchRelay()), { refs: "", remotes: "" });
  }
  assert.ok(o.srv.requests.some((q) => q.user === null && q.status === 401));
  assert.ok(o.srv.requests.some((q) => q.user === "bob" && q.status === 403));
  assert.ok(o.srv.requests.some((q) => q.user === "carol" && q.status === 404));
});

test("a failed copy from the relay into the clone, after origin answered, says so: provider-failed, and the relay keeps no ref", async () => {
  const o = await origin("fetch-cred-copy");
  // A git that refuses only the relay-to-clone fetch (its refspec reads the relay's per-card ref).
  const wrapper = path.join(o.r.parent, "git-wrapper.sh");
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh\nfor a in "$@"; do case "$a" in +${FETCH_RELAY_REF_PREFIX}*) echo "fatal: simulated copy failure" >&2; exit 128;; esac; done\nexec git "$@"\n`,
    { mode: 0o755 },
  );
  const p = await fetchingProvider(o);
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  o.advance("o2.txt");
  const before = cloneState(o.r, p, handle);
  const wrapped = await GitCloneProvider.create(
    { fetch: true, start_point: "main", origin: o.url, base: "<parent>/clones" },
    { ...ctx(o.r), gitBinary: wrapper },
  );
  const seen = o.srv.requests.length;
  const err = await rejectsWith(
    wrapped.startPointTip(handle),
    "provider-failed",
    /could not copy start point "main" from the relay .*fetch\.git: fatal: simulated copy failure$/,
  );
  assert.ok(err.message.startsWith(`workspace ${handle.path} could not copy start point "main" from the relay ${p.fetchRelay()}: `), err.message);
  assert.ok(o.srv.requests.slice(seen).some((q) => q.user === "alice" && q.status === 200), "origin answered");
  assert.deepEqual(cloneState(o.r, p, handle), before);
  assert.deepEqual(relayLeftovers(o.r, p.fetchRelay()), { refs: "", remotes: "" });
});

test("a new clone's fetch from origin names the cause too", async () => {
  const o = await origin("fetch-cred-provision");
  o.helper(null);
  const p = await fetchingProvider(o);
  const err = await rejectsWith(p.provision({ cardId: card(), stage: "Work" }), "fetch-failed", /: no credentials: .*; git said: /);
  assert.equal(err.message.includes(SECRET), false);
});

test("teardown's merge check reads the trunk through the relay: a squash-merged branch lets the clone go with the helper; without it the refusal names the cause", async () => {
  const o = await origin("fetch-cred-merged");
  const merger = path.join(o.r.parent, "merger");
  o.r.git(["clone", "-q", o.bare, merger], o.r.parent);
  const p = await fetchingProvider(o);
  const id = card();
  const { handle } = await p.provision({ cardId: id, stage: "Build" });
  const ws = handle.path;
  fs.writeFileSync(path.join(ws, "work.txt"), "work\n");
  o.r.git(["add", "work.txt"], ws);
  o.r.git(["commit", "-q", "-m", "card work"], ws);
  o.r.git(["fetch", "-q", ws, `transit/${id}`], merger);
  o.r.git(["merge", "-q", "--squash", "FETCH_HEAD"], merger);
  o.r.git(["commit", "-q", "-m", "squash"], merger);
  o.r.git(["push", "-q", "origin", "HEAD:main"], merger);

  o.helper(null);
  const refused = await p.teardown(handle);
  assert.equal(refused.outcome, "refused", JSON.stringify(refused));
  assert.ok(refused.outcome === "refused");
  assert.equal(refused.reason, "unpushed");
  assert.ok(refused.message.includes(`; main could not be read from ${o.url} to look for a merge: no credentials: `), refused.message);
  assert.equal(refused.message.includes(SECRET), false);
  assert.ok(fs.existsSync(ws));

  o.helper("alice", SECRET);
  const removed = await p.teardown(handle);
  assert.equal(removed.outcome, "removed", JSON.stringify(removed));
  assert.ok(removed.outcome === "removed");
  assert.deepEqual(removed.merged, [{ ref: `transit/${id}`, commits: 1, target: o.r.git(["rev-parse", "main"], o.bare), source: "origin" }]);
  assert.equal(fs.existsSync(ws), false);
  assert.deepEqual(relayLeftovers(o.r, p.fetchRelay()), { refs: "", remotes: "" });
});

test("without fetch the start point is read from the checkout and no fetch relay is made", async () => {
  const o = await origin("fetch-cred-nofetch");
  const p = await GitCloneProvider.create({ start_point: "main", base: "<parent>/clones" }, ctx(o.r));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  fs.writeFileSync(path.join(o.r.dir, "c.txt"), "c\n");
  o.r.git(["add", "c.txt"]);
  o.r.git(["commit", "-q", "-m", "c"]);
  const tip = await p.startPointTip(handle);
  assert.equal(tip.commit, o.r.git(["rev-parse", "main"]));
  assert.equal(tip.source, "checkout");
  assert.equal(fs.existsSync(p.fetchRelay()), false);
});

// ── Command level: `nexus transit rerun --from-main` ──────────────────────

interface CommandWorld {
  o: Origin;
  dir: string;
  board: BoardService;
  cardId: string;
  handle: WorkspaceHandle;
  provider: NonNullable<Awaited<ReturnType<typeof createWorkspaceProvider>>>;
  interventions: { workspace: (s: WorkspaceProviderSpec, c: WorkspaceContext) => ReturnType<typeof createWorkspaceProvider> };
}

/** Design, Plan and Done with a `fetch: true` git-clone of the HTTP origin; card 1 entered Plan, committed and stalled. */
async function commandWorld(name: string): Promise<CommandWorld> {
  const o = await origin(name);
  const p = makeRunProject({ stages: [{ name: "Design" }, { name: "Plan" }, { name: "Done", roster: null, advanceOn: "manual" }] });
  made.push(p.dir, p.workspaceRoot);
  const spec = { type: "git-clone", config: { repo: o.r.dir, fetch: true, origin: o.url, start_point: "main" } };
  patchPreset(p.presetFile, (_stages, preset) => {
    preset.workspace_provider = spec;
  });
  const workspace = (s: WorkspaceProviderSpec, c: WorkspaceContext) => createWorkspaceProvider(s, { ...c, env: o.r.env });
  const board = await openBoard({ projectDir: p.dir });
  const [seeded] = await seedCards(board, [{ title: "Rate limits", stage: "Plan" }]);
  const provider = (await workspace(spec, { projectDir: p.dir }))!;
  const { handle } = await provider.provision({ cardId: seeded.cardId, stage: "Plan" });
  const entered = o.r.git(["rev-parse", "HEAD"], handle.path);
  await plantEntry(board, seeded.cardId, { stage: "Plan", visit: 1, workspace: handle.path, commit: entered });
  await board.write((tx) => {
    tx.setCardStatus(seeded.cardId, "stalled");
    tx.appendEvent({ cardId: seeded.cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed" });
  });
  return { o, dir: p.dir, board, cardId: seeded.cardId, handle, provider, interventions: { workspace } };
}

test("happy path, command: rerun --from-main resets the clone to origin's newer main read with the person's credential helper", async () => {
  const w = await commandWorld("fetch-cred-cmd-happy");
  try {
    const newer = w.o.advance("o2.txt");
    const done = await cli(w.dir, ["rerun", "1", "--from-main", "--yes"], { interventions: w.interventions });
    assert.equal(done.code, 0, done.err + done.out);
    assert.equal(w.o.r.git(["rev-parse", "HEAD"], w.handle.path), newer);
    assert.equal((await w.provider.describe(w.handle)).detail.baseCommit, newer);
    const rerun = (await w.board.listEvents({ cardId: w.cardId })).find((e) => e.kind === "card-rerun");
    assert.ok(rerun !== undefined);
    const fromMain = (rerun.payload as { fromMain: { commit: string; source: string; from: string } }).fromMain;
    assert.equal(fromMain.commit, newer);
    assert.equal(fromMain.source, "origin");
    assert.equal(fromMain.from, w.o.url);
    const events = JSON.stringify(await w.board.listEvents({ cardId: w.cardId }));
    for (const text of [done.out, done.err, events]) assert.equal(text.includes(SECRET), false);
  } finally {
    await w.board.close();
  }
});

test("no helper, command: rerun --from-main refuses naming no credentials, and nothing is reset", async () => {
  const w = await commandWorld("fetch-cred-cmd-none");
  try {
    w.o.advance("o2.txt");
    w.o.helper(null);
    const headBefore = w.o.r.git(["rev-parse", "HEAD"], w.handle.path);
    const baseBefore = (await w.provider.describe(w.handle)).detail.baseCommit;
    const boardBefore = await snapshot(w.board, w.cardId);
    const refused = await cli(w.dir, ["rerun", "1", "--from-main", "--yes"], { interventions: w.interventions });
    assert.notEqual(refused.code, 0);
    assert.match(refused.err + refused.out, /no credentials: /);
    assert.match(refused.err + refused.out, /git said: /);
    assert.equal(w.o.r.git(["rev-parse", "HEAD"], w.handle.path), headBefore);
    assert.equal((await w.provider.describe(w.handle)).detail.baseCommit, baseBefore);
    assert.deepEqual(await snapshot(w.board, w.cardId), boardBefore);
    const events = JSON.stringify(await w.board.listEvents({ cardId: w.cardId }));
    for (const text of [refused.out, refused.err, events]) assert.equal(text.includes(SECRET), false);
  } finally {
    await w.board.close();
  }
});

test("the origin URL given on the command line is never stored in the relay, even when the checkout's origin is a file URL", async () => {
  // A control on the relay's hygiene with a plain file origin: same rules, no HTTP.
  const o = await origin("fetch-cred-file");
  o.r.git(["remote", "add", "origin", pathToFileURL(o.bare).href]);
  const p = await GitCloneProvider.create({ fetch: true, start_point: "main", base: "<parent>/clones" }, ctx(o.r));
  const { handle } = await p.provision({ cardId: card(), stage: "Work" });
  const newer = o.advance("o3.txt");
  assert.equal((await p.startPointTip(handle)).commit, newer);
  assert.deepEqual(relayLeftovers(o.r, p.fetchRelay()), { refs: "", remotes: "" });
  assert.equal(fs.readFileSync(path.join(p.fetchRelay(), "config"), "utf8").includes(o.bare), false);
});
