// The engine with a git-clone board (fetch: true, start_point: main, a bare
// file:// origin) whose Build stage has `rebase_on_start: true`: each dispatch
// of Build reads origin's main now and moves the card's clone onto it before
// the script runs, its own commits and uncommitted changes kept; a conflict
// stalls the card with the clone as it was; a failed fetch waits; a fresh
// clone or one already on the tip is left alone. Real git, real /bin/sh scripts.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { openBoard, type BoardEvent, type BoardService } from "../src/transit/board/index.js";
import { formatEventLine } from "../src/transit/intervene/eventLine.js";
import { createTickEngine, formatEntry, type TickEntry } from "../src/transit/run/index.js";
import { GitCloneProvider } from "../src/transit/workspace/index.js";
import { readRecord } from "../src/transit/workspace/records.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { cli, patchPreset } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProject } from "./support/transitRun.js";

// Every git in this process, the provider's and the test's, runs without the user's own config.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-rebase-git-")));
fs.writeFileSync(path.join(GIT_HOME, "gitconfig"), "");
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: path.join(GIT_HOME, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
});
const made: string[] = [GIT_HOME];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const DAEMON = dmn(1);

interface World {
  repo: TestRepo;
  project: RunProject;
  board: BoardService;
  base: string;
  bare: string;
  other: string;
  /** Origin's main when the clone was made. */
  o1: string;
  marker: string;
  /** Where Build's apply writes the clone's `origin/main`, with `trunkMarker`. */
  trunk: string;
  tick: () => Promise<TickEntry[]>;
  cardId: string;
  clonePath: string;
  branch: string;
}

/**
 * Wait (manual), Build (rebase_on_start; its apply writes HEAD to `marker`)
 * and Done, on a git-clone board fetching main from a bare origin. The card is
 * seeded at Build; with `clone` its clone is made first, at origin's main as it
 * is now, as an earlier stage would have made it. With `trunkMarker` the
 * apply also writes the clone's `origin/main` to `trunk`.
 */
async function world(name: string, opts: { clone?: boolean; trunkMarker?: boolean } = {}): Promise<World> {
  const repo = makeRepo(name);
  made.push(repo.parent);
  const base = path.join(repo.parent, "clones");
  const bare = path.join(repo.parent, "origin.git");
  repo.git(["clone", "-q", "--bare", repo.dir, bare], repo.parent);
  const url = pathToFileURL(bare).href;
  const other = path.join(repo.parent, "other");
  repo.git(["clone", "-q", url, other], repo.parent);
  const marker = path.join(repo.parent, "marker");
  const trunk = path.join(repo.parent, "trunk");
  const apply = `git rev-parse HEAD > ${marker}` + (opts.trunkMarker === true ? ` && git rev-parse origin/main > ${trunk}` : "");
  const config = { start_point: "main", fetch: true, origin: url };
  const project = makeRunProject({
    stages: [
      { name: "Wait", script: { apply: "exit 0" }, advanceOn: "manual" },
      { name: "Build", script: { apply }, rebaseOnStart: true },
      { name: "Done", roster: null },
    ],
    gitClone: { repo: repo.dir, base, config },
  });
  made.push(project.dir, project.workspaceRoot);
  // The tests compare the rebase's own commit names with the branch after the run; commit_identity's after-run rewrite would rename them.
  patchPreset(project.presetFile, (_stages, preset) => void (preset.commit_identity = false));
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const engine = await createTickEngine({
    board,
    preset,
    projectDir: project.dir,
    launcher: fakeLauncher(),
    reports: NO_REPORT_STORE,
    daemonId: DAEMON,
    preflight: PASSING_PREFLIGHT,
  });
  const tick = async (): Promise<TickEntry[]> => {
    const entries = (await engine.tick()).entries;
    await engine.drain();
    return entries;
  };
  const [one] = await seedCards(board, [{ title: "Build on main", stage: "Build" }]);
  const provider = await GitCloneProvider.create({ repo: repo.dir, base, ...config }, { projectDir: project.dir });
  if (opts.clone === true) await provider.provision({ cardId: one.cardId, stage: "Wait" });
  return {
    repo,
    project,
    board,
    base,
    bare,
    other,
    o1: repo.git(["rev-parse", "HEAD"]),
    marker,
    trunk,
    tick,
    cardId: one.cardId,
    clonePath: path.join(base, one.cardId),
    branch: provider.branchFor(one.cardId),
  };
}

function write(cwd: string, name: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
  fs.writeFileSync(path.join(cwd, name), text);
}

function commitIn(w: World, cwd: string, name: string, subject: string, text = `${name}\n`): string {
  write(cwd, name, text);
  w.repo.git(["add", name], cwd);
  w.repo.git(["commit", "-q", "-m", subject], cwd);
  return w.repo.git(["rev-parse", "HEAD"], cwd);
}

function pushMain(w: World, name: string, text = `${name}\n`): string {
  const sha = commitIn(w, w.other, name, name === "conflict.txt" ? "o2" : name, text);
  w.repo.git(["push", "-q", "origin", "HEAD:refs/heads/main"], w.other);
  return sha;
}

function of<K extends TickEntry["kind"]>(entries: TickEntry[], kind: K): Extract<TickEntry, { kind: K }>[] {
  return entries.filter((e) => e.kind === kind) as Extract<TickEntry, { kind: K }>[];
}

async function events(w: World, kind?: string): Promise<BoardEvent[]> {
  const all = await w.board.listEvents({ cardId: w.cardId });
  return kind === undefined ? all : all.filter((e) => e.kind === kind);
}

function payload(e: BoardEvent): Record<string, unknown> {
  return e.payload as Record<string, unknown>;
}

function baseOf(w: World): string {
  return readRecord(w.base, w.cardId)!.detail.baseCommit;
}

const ORIGIN_MAIN = "refs/remotes/origin/main";

/** The clone's `refs/remotes/origin/main`. */
function trunkOf(w: World): string {
  return w.repo.git(["rev-parse", ORIGIN_MAIN], w.clonePath);
}

/** How many entries the clone's reflog for `refs/remotes/origin/main` holds; 0 when it has none. */
function trunkLogLines(w: World): number {
  const file = path.join(w.clonePath, ".git", "logs", ORIGIN_MAIN);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter((l) => l !== "").length : 0;
}

function rebaseDirs(w: World): string[] {
  return fs.readdirSync(path.join(w.clonePath, ".git")).filter((n) => n.startsWith("rebase-"));
}

const conflictReason = (w: World, tip: string, work: string) =>
  `the card's work does not rebase onto start point "main" at ${tip.slice(0, 12)} (${pathToFileURL(w.bare).href}): ` +
  `${work} in conflict.txt; the clone is as it was. Rebase it by hand in ${w.clonePath} ` +
  `(git rebase refs/remotes/nexus-transit/start-point) and run nexus transit retry 1, or send it back with nexus transit restart 1 Build`;

// ── S1 ──────────────────────────────────────────────────────────────────────

test("S1: a clone with no work of its own moves to origin's main as it is at dispatch, before the stage entry", async () => {
  const w = await world("rebase-s1", { clone: true });
  const o2 = pushMain(w, "o2.txt");
  const entries = await w.tick();
  assert.equal(of(entries, "dispatched").length, 1, entries.map(formatEntry).join("\n"));
  assert.equal(fs.readFileSync(w.marker, "utf8").trim(), o2);
  assert.equal(baseOf(w), o2);

  const all = await events(w);
  const rebased = all.filter((e) => e.kind === "workspace-rebased");
  assert.equal(rebased.length, 1);
  const p = payload(rebased[0]!);
  assert.equal(p.outcome, "moved");
  assert.equal(p.previousBase, w.o1);
  assert.equal(p.base, o2);
  assert.equal(p.previousHead, w.o1);
  assert.equal(p.head, o2);
  assert.equal(p.commits, 0);
  assert.equal(p.skipped, 0);
  assert.deepEqual(p.carried, []);
  assert.deepEqual(p.rewritten, []);
  assert.equal(p.stage, "Build");
  assert.equal(p.track, "Build");
  assert.equal(p.path, w.clonePath);
  assert.equal(p.startPoint, "main");
  assert.equal(p.source, "origin");
  assert.equal(p.from, pathToFileURL(w.bare).href);
  assert.equal(p.ref, "refs/heads/main");
  assert.equal(p.actor, DAEMON);
  // origin/<trunk>: moved points the clone's origin/main at the new base.
  assert.deepEqual(p.tracking, { ref: ORIGIN_MAIN, previous: w.o1 });
  assert.equal(trunkOf(w), o2);

  const entered = all.filter((e) => e.kind === "workspace-entered" && payload(e).stage === "Build");
  assert.equal(entered.length, 1);
  assert.equal(payload(entered[0]!).commit, o2);
  assert.ok(all.indexOf(entered[0]!) > all.indexOf(rebased[0]!), "the stage entry comes after the rebase");

  const [entry] = of(entries, "rebased");
  assert.ok(entry !== undefined, entries.map(formatEntry).join("\n"));
  assert.equal(formatEntry(entry), `rebased    card 1  Build  onto main ${o2.slice(0, 12)} (was ${w.o1.slice(0, 12)})`);
  assert.ok(
    formatEventLine(rebased[0]!).endsWith(
      `workspace-rebased  Build · rebased onto main ${o2.slice(0, 12)} (was ${w.o1.slice(0, 12)}) from ${pathToFileURL(w.bare).href}  by ${DAEMON}`,
    ),
    formatEventLine(rebased[0]!),
  );
  assert.equal((await w.board.getCard(w.cardId)).stage, "Done");
});

// ── S2 ──────────────────────────────────────────────────────────────────────

test("S2: own commits and uncommitted changes are rebased onto origin's main and kept", async () => {
  const w = await world("rebase-s2", { clone: true });
  const ws = w.clonePath;
  const c1 = commitIn(w, ws, "plan.md", "c1");
  const c2 = commitIn(w, ws, "src/a.txt", "c2", "a1\n");
  write(ws, "src/a.txt", "a2 uncommitted\n");
  write(ws, "notes.txt", "notes\n");
  const o2 = pushMain(w, "o2.txt");

  const entries = await w.tick();
  assert.equal(of(entries, "dispatched").length, 1, entries.map(formatEntry).join("\n"));
  assert.equal(w.repo.git(["log", "--format=%s", `${o2}..HEAD`], ws), "c2\nc1");
  w.repo.git(["merge-base", "--is-ancestor", o2, "HEAD"], ws);
  assert.equal(fs.readFileSync(path.join(ws, "src/a.txt"), "utf8"), "a2 uncommitted\n");
  assert.equal(w.repo.git(["diff", "--name-only"], ws), "src/a.txt");
  assert.equal(w.repo.git(["ls-files", "--others", "--exclude-standard"], ws), "notes.txt");
  assert.equal(w.repo.git(["symbolic-ref", "HEAD"], ws), `refs/heads/${w.branch}`);

  const [rebased] = await events(w, "workspace-rebased");
  const p = payload(rebased!);
  assert.equal(p.outcome, "rebased");
  assert.equal(p.commits, 2);
  assert.equal(p.skipped, 0);
  assert.deepEqual(p.carried, ["notes.txt", "src/a.txt"]);
  assert.equal(p.previousHead, c2);
  const rewritten = p.rewritten as Array<{ from: string; commit: string; subject: string }>;
  assert.deepEqual(rewritten.map((c) => [c.from, c.subject]), [[c1, "c1"], [c2, "c2"]]);
  assert.equal(rewritten[1]!.commit, w.repo.git(["rev-parse", "HEAD"], ws));

  const [entry] = of(entries, "rebased");
  assert.equal(formatEntry(entry!), `rebased    card 1  Build  onto main ${o2.slice(0, 12)} (was ${w.o1.slice(0, 12)}), 2 commit(s) of its own replayed`);
  assert.ok(
    formatEventLine(rebased!).includes(`; 2 commit(s) replayed; 2 uncommitted path(s) carried  by ${DAEMON}`),
    formatEventLine(rebased!),
  );
});

test("origin/<trunk>: after a rebase, origin/main is the card's base, so origin/main...HEAD holds only the card's own work, in the run too", async () => {
  const w = await world("rebase-trunk", { clone: true, trunkMarker: true });
  const ws = w.clonePath;
  commitIn(w, ws, "plan.md", "card plan");
  commitIn(w, ws, "src/a.txt", "card code", "a1\n");
  write(ws, "src/a.txt", "a2 uncommitted\n");
  const o2 = pushMain(w, "o2.txt");
  assert.equal(trunkOf(w), w.o1);

  const entries = await w.tick();
  assert.equal(of(entries, "dispatched").length, 1, entries.map(formatEntry).join("\n"));
  assert.equal(trunkOf(w), o2);
  assert.equal(baseOf(w), o2);
  assert.equal(w.repo.git(["merge-base", "origin/main", "HEAD"], ws), o2);
  assert.equal(w.repo.git(["diff", "--name-only", "origin/main...HEAD"], ws), "plan.md\nsrc/a.txt");
  assert.equal(w.repo.git(["log", "--format=%s", "origin/main..HEAD"], ws), "card code\ncard plan");
  // The stage's run saw it before it started.
  assert.equal(fs.readFileSync(w.trunk, "utf8").trim(), o2);

  const [rebased] = await events(w, "workspace-rebased");
  const p = payload(rebased!);
  assert.equal(p.outcome, "rebased");
  assert.deepEqual(p.tracking, { ref: ORIGIN_MAIN, previous: w.o1 });
  assert.deepEqual(Object.keys(p), [
    "stage", "track", "path", "startPoint", "source", "from", "ref",
    "outcome", "previousBase", "base", "previousHead", "head", "commits", "rewritten", "skipped", "carried", "tracking", "actor",
  ]);
});

test("changelog: with the union driver in the clone's attributes, two entries added at the same place are both kept and Build runs", async () => {
  const w = await world("rebase-changelog", { clone: true });
  const ws = w.clonePath;
  const log = (...entries: string[]) => `# Changelog\n\n${entries.map((e) => `- ${e}\n`).join("")}`;
  // Origin's main has the changelog before the card adds to it.
  pushMain(w, "CHANGELOG.md", log("Old."));
  w.repo.git(["fetch", "-q", pathToFileURL(w.bare).href, "main"], ws);
  w.repo.git(["reset", "-q", "--hard", "FETCH_HEAD"], ws);
  write(ws, ".git/info/attributes", "# changelogs: begin\nCHANGELOG.md merge=union\n# changelogs: end\n");   // as runtime-rust-sdlc's Route writes it
  commitIn(w, ws, "CHANGELOG.md", "card entry", log("Card.", "Old."));
  const o3 = pushMain(w, "CHANGELOG.md", log("Trunk.", "Old."));

  const entries = await w.tick();
  assert.equal(of(entries, "dispatched").length, 1, entries.map(formatEntry).join("\n"));
  assert.equal(fs.readFileSync(w.marker, "utf8").trim(), w.repo.git(["rev-parse", "HEAD"], ws));
  w.repo.git(["merge-base", "--is-ancestor", o3, "HEAD"], ws);
  assert.deepEqual((await events(w, "workspace-rebased")).map((e) => payload(e).outcome), ["rebased"]);
  assert.deepEqual(await events(w, "workspace-rebase-conflict"), []);
  assert.equal(fs.readFileSync(path.join(ws, "CHANGELOG.md"), "utf8"), log("Trunk.", "Card.", "Old."));
});

// ── S3 and S4 ───────────────────────────────────────────────────────────────

test("S3/S4: a conflicting commit stalls the card with the clone as it was; settled by hand, a retry adopts the tip and runs", async () => {
  const w = await world("rebase-s3", { clone: true });
  const ws = w.clonePath;
  const c1 = commitIn(w, ws, "conflict.txt", "c1", "card\n");
  write(ws, "scratch.txt", "scratch\n");
  const o2 = pushMain(w, "conflict.txt", "main\n");
  const trunkLog = trunkLogLines(w);

  const entries = await w.tick();
  assert.equal(of(entries, "dispatched").length, 0, entries.map(formatEntry).join("\n"));
  assert.equal(fs.existsSync(w.marker), false);
  // origin/<trunk>: a conflict moves no ref.
  assert.equal(trunkOf(w), w.o1);
  assert.equal(trunkLogLines(w), trunkLog);
  assert.deepEqual(await events(w, "script-started"), []);
  const card = await w.board.getCard(w.cardId);
  assert.equal(card.stage, "Build");
  assert.equal(card.status, "stalled");
  const reason = conflictReason(w, o2, `commit ${c1.slice(0, 12)} "c1" conflicts`);
  assert.deepEqual(of(entries, "stalled").map((e) => e.reason), [reason]);
  const [stalled] = await events(w, "card-stalled");
  assert.equal(stalled!.reason, reason);
  assert.equal(stalled!.needsHuman, true);

  const [conflict] = await events(w, "workspace-rebase-conflict");
  const p = payload(conflict!);
  assert.equal(p.tip, o2);
  assert.equal(p.previousBase, w.o1);
  assert.deepEqual(p.at, { commit: c1, subject: "c1" });
  assert.deepEqual(p.paths, ["conflict.txt"]);
  assert.equal(p.actor, DAEMON);
  assert.ok(
    formatEventLine(conflict!).endsWith(
      `workspace-rebase-conflict  Build · does not rebase onto main ${o2.slice(0, 12)}: commit ${c1.slice(0, 12)} "c1" conflicts in conflict.txt  by ${DAEMON}`,
    ),
    formatEventLine(conflict!),
  );

  assert.equal(w.repo.git(["rev-parse", "HEAD"], ws), c1);
  assert.equal(w.repo.git(["rev-parse", `refs/heads/${w.branch}`], ws), c1);
  assert.equal(w.repo.git(["symbolic-ref", "HEAD"], ws), `refs/heads/${w.branch}`);
  assert.equal(fs.readFileSync(path.join(ws, "scratch.txt"), "utf8"), "scratch\n");
  assert.equal(w.repo.git(["status", "--porcelain"], ws), "?? scratch.txt");
  assert.equal(baseOf(w), w.o1);
  assert.deepEqual(rebaseDirs(w), []);
  assert.deepEqual((await events(w, "workspace-entered")).filter((e) => payload(e).stage === "Build"), []);

  const needs = await cli(w.project.dir, ["needs"]);
  assert.equal(needs.code, 0, needs.out + needs.err);
  assert.ok(needs.out.includes("conflict.txt"), needs.out);
  assert.ok(needs.out.includes("nexus transit retry 1"), needs.out);
  assert.ok(needs.out.includes("nexus transit restart 1 Build"), needs.out);

  // S4: a person settles it by taking main's side, then retries.
  w.repo.git(["reset", "-q", "--hard", "refs/remotes/nexus-transit/start-point"], ws);
  const retry = await cli(w.project.dir, ["retry", "1", "--yes"]);
  assert.equal(retry.code, 0, retry.out + retry.err);
  const again = await w.tick();
  assert.equal(of(again, "dispatched").length, 1, again.map(formatEntry).join("\n"));
  assert.equal(fs.readFileSync(w.marker, "utf8").trim(), o2);
  const [adopted] = await events(w, "workspace-rebased");
  const a = payload(adopted!);
  assert.equal(a.outcome, "adopted");
  assert.equal(a.head, o2);
  assert.equal(a.previousHead, o2);
  assert.equal(a.base, o2);
  assert.equal(a.previousBase, w.o1);
  assert.equal(baseOf(w), o2);
  // origin/<trunk>: adopted points the clone's origin/main at the base too.
  assert.deepEqual(a.tracking, { ref: ORIGIN_MAIN, previous: w.o1 });
  assert.equal(trunkOf(w), o2);
  assert.notEqual((await w.board.getCard(w.cardId)).status, "stalled");
  const [entry] = of(again, "rebased");
  assert.equal(formatEntry(entry!), `rebased    card 1  Build  onto main ${o2.slice(0, 12)} (was ${w.o1.slice(0, 12)}), already on it`);
  assert.ok(formatEventLine(adopted!).includes(`already on main ${o2.slice(0, 12)}; base recorded (was ${w.o1.slice(0, 12)})`), formatEventLine(adopted!));
});

test("S3: uncommitted changes alone that conflict stall the card naming them, with their bytes intact", async () => {
  const w = await world("rebase-s3b", { clone: true });
  const ws = w.clonePath;
  write(ws, "conflict.txt", "card, uncommitted\n");
  const o2 = pushMain(w, "conflict.txt", "main\n");
  const entries = await w.tick();
  assert.equal(of(entries, "dispatched").length, 0, entries.map(formatEntry).join("\n"));
  assert.deepEqual(of(entries, "stalled").map((e) => e.reason), [conflictReason(w, o2, "its uncommitted changes conflict")]);
  const [conflict] = await events(w, "workspace-rebase-conflict");
  assert.equal(payload(conflict!).at, null);
  assert.deepEqual(payload(conflict!).paths, ["conflict.txt"]);
  assert.ok(formatEventLine(conflict!).includes(": its uncommitted changes conflicts in conflict.txt"), formatEventLine(conflict!));
  assert.equal(fs.readFileSync(path.join(ws, "conflict.txt"), "utf8"), "card, uncommitted\n");
  assert.equal(w.repo.git(["rev-parse", "HEAD"], ws), w.o1);
  assert.equal(w.repo.git(["status", "--porcelain"], ws), "?? conflict.txt");
  assert.deepEqual(rebaseDirs(w), []);
});

// ── S5 ──────────────────────────────────────────────────────────────────────

test("S5: a clone made by this dispatch is not rebased, and the fetch relay is never used", async () => {
  const w = await world("rebase-s5-fresh");
  pushMain(w, "o2.txt");
  const entries = await w.tick();
  assert.equal(of(entries, "dispatched").length, 1, entries.map(formatEntry).join("\n"));
  assert.deepEqual(of(entries, "rebased"), []);
  assert.deepEqual(await events(w, "workspace-rebased"), []);
  // startPointTip is the relay's only user: no relay, no start-point fetch.
  assert.equal(fs.existsSync(path.join(w.base, ".nexus-transit", "fetch.git")), false);
  assert.equal(fs.readFileSync(w.marker, "utf8").trim(), w.repo.git(["rev-parse", "main"], w.bare));
  // origin/<trunk>: a fresh clone's origin/main already is its base.
  assert.equal(trunkOf(w), baseOf(w));
});

test("S5: a clone whose base is the tip, with HEAD on top of it, is left alone with no event", async () => {
  const w = await world("rebase-s5-current", { clone: true });
  const c1 = commitIn(w, w.clonePath, "c1.txt", "c1");
  const entries = await w.tick();
  assert.equal(of(entries, "dispatched").length, 1, entries.map(formatEntry).join("\n"));
  assert.deepEqual(of(entries, "rebased"), []);
  assert.deepEqual(await events(w, "workspace-rebased"), []);
  assert.equal(fs.readFileSync(w.marker, "utf8").trim(), c1);
  assert.equal(baseOf(w), w.o1);
  // origin/<trunk>: current moves no ref.
  assert.equal(trunkOf(w), w.o1);
});

// ── S6 ──────────────────────────────────────────────────────────────────────

test("S6: a fetch that fails waits, once logged, launching nothing; once origin is back the next tick rebases and launches", async () => {
  const w = await world("rebase-s6", { clone: true });
  const o2 = pushMain(w, "o2.txt");
  const aside = `${w.bare}.aside`;
  fs.renameSync(w.bare, aside);
  for (let i = 0; i < 2; i++) {
    const entries = await w.tick();
    assert.deepEqual(entries.map((e) => [e.kind, "address" in e ? e.address : null]), [["fetch-waiting", "Build"]], entries.map(formatEntry).join("\n"));
  }
  assert.equal((await events(w, "workspace-fetch-failed")).length, 1);
  const card = await w.board.getCard(w.cardId);
  assert.deepEqual([card.stage, card.status], ["Build", "idle"]);
  assert.equal(fs.existsSync(w.marker), false);
  assert.deepEqual(await events(w, "script-started"), []);
  assert.equal(w.repo.git(["rev-parse", "HEAD"], w.clonePath), w.o1);
  assert.equal(baseOf(w), w.o1);

  fs.renameSync(aside, w.bare);
  const entries = await w.tick();
  assert.equal(of(entries, "rebased").length, 1, entries.map(formatEntry).join("\n"));
  assert.equal(of(entries, "dispatched").length, 1);
  assert.equal(fs.readFileSync(w.marker, "utf8").trim(), o2);
});

// ── S7 (engine) ─────────────────────────────────────────────────────────────

test("S7: a refusal (a rebase in progress) stalls the card naming the start point, launching nothing", async () => {
  const w = await world("rebase-s7", { clone: true });
  pushMain(w, "o2.txt");
  fs.mkdirSync(path.join(w.clonePath, ".git", "rebase-merge"));
  const entries = await w.tick();
  assert.equal(of(entries, "dispatched").length, 0, entries.map(formatEntry).join("\n"));
  assert.deepEqual(of(entries, "stalled").map((e) => e.reason), [
    `the card's clone could not be rebased onto start point "main": workspace ${w.clonePath} has a rebase in progress`,
  ]);
  assert.equal((await w.board.getCard(w.cardId)).status, "stalled");
  assert.equal(fs.existsSync(w.marker), false);
  assert.equal(w.repo.git(["rev-parse", "HEAD"], w.clonePath), w.o1);
});
