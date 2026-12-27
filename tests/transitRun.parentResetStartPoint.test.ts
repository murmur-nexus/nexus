// `parent_reset` on a git-clone board that fetches main from a bare file:// origin: before a reset
// card's work is redone, each of its clones takes the start point as it is now, at the first run in
// that clone. A conflict stalls a script stage and leaves a model stage a note. Real git, real /bin/sh.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { openBoard, type BoardService, type StoredCard } from "../src/transit/board/index.js";
import { createTickEngine, formatEntry, type TickEngine, type TickEntry } from "../src/transit/run/index.js";
import { owesStartPoint } from "../src/transit/run/parentPins.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { cli, patchPreset } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type StageSpec } from "./support/transitRun.js";

// Every git in this process, the provider's and the test's, runs without the user's own config.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-parent-reset-git-")));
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
const boards: BoardService[] = [];
after(async () => {
  for (const board of boards) await board.close();
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

interface World {
  dir: string;
  repo: TestRepo;
  board: BoardService;
  engine: TickEngine;
  parent: StoredCard;
  child: StoredCard;
  /** The child's clone from the board's provider. */
  clone: string;
  /** What each Build run found in `parent.txt`, in order. */
  seen: () => string[];
  /** Pushes `parent.txt` with `text` to origin's main; returns the commit. */
  push: (text: string) => string;
}

/**
 * A parent at Done and a child at the first stage. `stages` is given the file Build writes what it saw to.
 * `ownClone`: a stage that works in a clone of its own, and what its provider's config sets besides `base`.
 */
async function world(
  name: string,
  stages: (seen: string) => StageSpec[],
  launcher: FakeLauncher = fakeLauncher(),
  ownClone?: { stage: string; config?: Record<string, unknown> },
): Promise<World> {
  const repo = makeRepo(name);
  made.push(repo.parent);
  const base = path.join(repo.parent, "clones");
  const bare = path.join(repo.parent, "origin.git");
  repo.git(["clone", "-q", "--bare", repo.dir, bare], repo.parent);
  const origin = pathToFileURL(bare).href;
  const other = path.join(repo.parent, "other");
  repo.git(["clone", "-q", origin, other], repo.parent);
  const seen = path.join(repo.parent, "seen");
  const specs = stages(seen);
  const project = makeRunProject({
    stages: specs,
    parentReset: {},
    gitClone: { repo: repo.dir, base, config: { start_point: "main", fetch: true, origin } },
  });
  made.push(project.dir, project.workspaceRoot);
  patchPreset(project.presetFile, (stages, preset) => {
    preset.commit_identity = false;
    if (ownClone === undefined) return;
    const provider = preset.workspace_provider as { config: Record<string, unknown> };
    const config = { ...provider.config, base: ownBase(repo), ...ownClone.config };
    stages.find((s) => s.name === ownClone.stage)!.workspace_provider = { ...provider, config };
  });
  const board = await openBoard({ projectDir: project.dir });
  boards.push(board);
  const preset = await loadTestPreset(project.presetFile);
  const engine = await createTickEngine({ board, preset, projectDir: project.dir, launcher, reports: NO_REPORT_STORE, daemonId: dmn(1), preflight: PASSING_PREFLIGHT });
  const [parent, child] = await seedCards(board, [
    { title: "parent", stage: "Done" },
    { title: "child", stage: specs[0].name, dependsOn: [0] },
  ]);
  return {
    dir: project.dir,
    repo,
    board,
    engine,
    parent,
    child,
    clone: path.join(base, child.cardId),
    seen: () => fs.readFileSync(seen, "utf8").trim().split("\n"),
    push: (text) => {
      fs.writeFileSync(path.join(other, "parent.txt"), text);
      repo.git(["add", "parent.txt"], other);
      repo.git(["commit", "-q", "-m", "parent"], other);
      repo.git(["push", "-q", "origin", "HEAD:refs/heads/main"], other);
      return repo.git(["rev-parse", "HEAD"], other);
    },
  };
}

/** Where the clones of a stage with a clone of its own are. */
const ownBase = (repo: TestRepo) => path.join(repo.parent, "own-clones");

/** Plan waits for the parent to be done; Build records `parent.txt` and commits `own` once. */
const scriptStages =
  (own: string, plan: Partial<StageSpec> = {}) =>
  (seen: string): StageSpec[] => [
    { name: "Plan", script: true, depsMustReachTerminal: true, ...plan },
    {
      name: "Build",
      script: {
        apply:
          `if [ -e parent.txt ]; then cat parent.txt >> ${seen}; else echo none >> ${seen}; fi; ` +
          `if [ ! -e own.txt ]; then echo own > own.txt && echo mine > ${own} && git add own.txt ${own} && git commit -q -m own; fi`,
      },
    },
    { name: "Ship", script: true, advanceOn: "manual" },
    { name: "Done", roster: null },
  ];

async function move(w: World, to: string, status: "idle" | "parked"): Promise<void> {
  await w.board.write((tx) => {
    const card = tx.getCard(w.parent.cardId)!;
    tx.moveCard(card.cardId, { stage: to });
    tx.setCardStatus(card.cardId, status);
    tx.recordTransition({ cardId: card.cardId, fromStage: card.stage, toStage: to, outcome: "manual", actor: "test" });
  });
}

async function tick(w: World): Promise<TickEntry[]> {
  const entries = (await w.engine.tick()).entries;
  return [...entries, ...(await w.engine.drain()).entries];
}

const at = async (w: World) => {
  const card = await w.board.getCard(w.child.cardId);
  return `${card.stage} ${card.status}`;
};

const owes = async (w: World, clone = w.clone) => owesStartPoint(await w.board.listEvents({ cardId: w.child.cardId }), clone);

/** Ticks until the child is at `where`. */
async function until(w: World, where: string): Promise<void> {
  const entries: TickEntry[] = [];
  for (let n = 0; n < 10 && (await at(w)) !== where; n++) entries.push(...(await tick(w)));
  assert.equal(await at(w), where, entries.map(formatEntry).join("\n"));
}

/** Takes the child to Ship, moves the parent back, pushes `v2` to origin and finishes the parent again. */
async function redoParent(w: World): Promise<string> {
  await until(w, "Ship complete");
  assert.equal(await owes(w), false);
  await move(w, "Build", "parked");
  const entries = await tick(w);
  assert.ok(entries.some((e) => e.kind === "parent-reset" && e.to === "Plan"), entries.map(formatEntry).join("\n"));
  assert.equal(await at(w), "Plan idle");
  assert.equal(await owes(w), true);
  const tip = w.push("v2\n");
  await move(w, "Done", "idle");
  return tip;
}

test("the clone is rebased onto the updated start point before the work is redone", async () => {
  const w = await world("parent-reset-clean", scriptStages("mine.txt"));
  const tip = await redoParent(w);
  await until(w, "Ship complete");
  assert.deepEqual(w.seen(), ["none", "v2"]);
  assert.equal(await owes(w), false);
  // The card's own commit sits on the new start point.
  assert.equal(w.repo.git(["rev-parse", "HEAD~1"], w.clone), tip);
});

test("a run without a workspace leaves the updated start point to the next run that has one", async () => {
  const w = await world("parent-reset-none", scriptStages("mine.txt", { workspace: "none" }));
  await redoParent(w);
  await until(w, "Ship complete");
  assert.deepEqual(w.seen(), ["none", "v2"]);
  assert.equal(await owes(w), false);
});

for (const [what, ownClone] of [
  ["a stage with a clone of its own takes the updated start point there too", { stage: "Build" }],
  ["a clone made new for every run does not settle the updated start point for the one that is kept", { stage: "Plan", config: { fetch: "every_run" } }],
] as const) {
  test(what, async () => {
    const w = await world(`parent-reset-own-${ownClone.stage.toLowerCase()}`, scriptStages("mine.txt"), undefined, ownClone);
    const own = path.join(ownBase(w.repo), w.child.cardId);
    await redoParent(w);
    assert.equal(await owes(w, own), true);
    await until(w, "Ship complete");
    assert.ok(fs.existsSync(own));
    assert.deepEqual(w.seen(), ["none", "v2"]);
    assert.equal(await owes(w), false);
    assert.equal(await owes(w, own), false);
  });
}

test("a conflict on a script stage stalls the card; rebased by hand and retried, it goes on with the merged content", async () => {
  const w = await world("parent-reset-conflict", scriptStages("parent.txt"));
  await redoParent(w);
  const head = w.repo.git(["rev-parse", "HEAD"], w.clone);
  await until(w, "Plan stalled");
  assert.deepEqual(w.seen(), ["none"]);
  assert.equal(await owes(w), true);
  assert.equal(w.repo.git(["rev-parse", "HEAD"], w.clone), head);
  assert.match((await w.board.needsHuman()).find((n) => n.cardId === w.child.cardId)!.reason, /parent\.txt/);

  assert.throws(() => execFileSync("git", ["rebase", "refs/remotes/nexus-transit/start-point"], { cwd: w.clone, stdio: "pipe" }));
  fs.writeFileSync(path.join(w.clone, "parent.txt"), "merged\n");
  w.repo.git(["add", "parent.txt"], w.clone);
  w.repo.git(["-c", "core.editor=true", "rebase", "--continue"], w.clone);
  const retry = await cli(w.dir, ["retry", "2"]);
  assert.equal(retry.code, 0, retry.out + retry.err);
  await until(w, "Ship complete");
  assert.deepEqual(w.seen(), ["none", "merged"]);
  assert.equal(await owes(w), false);
});

test("a conflict on a model stage starts the run on the clone as it was with a note to merge, kept until a run succeeds", async () => {
  let first = true;
  const launcher = fakeLauncher({
    onLaunch: (request) => {
      if (!first) return;
      first = false;
      fs.writeFileSync(path.join(request.workdir!, "parent.txt"), "mine\n");
      execFileSync("git", ["add", "parent.txt"], { cwd: request.workdir! });
      execFileSync("git", ["commit", "-q", "-m", "mine"], { cwd: request.workdir! });
    },
  });
  // The fake runs end only when told to, so nothing here drains the engine while one is going.
  const w = await world("parent-reset-note", () => [{ name: "Build" }, { name: "Ship", script: true, advanceOn: "manual" }, { name: "Done", roster: null }], launcher);
  await w.engine.tick();
  assert.equal(launcher.launches.length, 1);
  const head = w.repo.git(["rev-parse", "HEAD"], w.clone);

  await move(w, "Build", "parked");
  await w.engine.tick();
  assert.equal(launcher.launches[0].stopped, true);
  assert.equal(await at(w), "Build idle");
  const tip = w.push("v2\n");
  await move(w, "Done", "idle");
  for (let n = 0; n < 5 && launcher.launches.length < 2; n++) await w.engine.tick();
  assert.equal(launcher.launches.length, 2);
  const told = /merge that commit.*resolve the conflicts in parent\.txt/;
  assert.match(launcher.launches[1].briefing, told);
  assert.ok(launcher.launches[1].briefing.includes(tip));
  assert.equal(w.repo.git(["rev-parse", "HEAD"], w.clone), head);
  assert.equal(fs.readFileSync(path.join(w.clone, "parent.txt"), "utf8"), "mine\n");
  assert.equal(w.repo.git(["status", "--porcelain"], w.clone), "");
  assert.equal(await owes(w), false);

  // The run fails: a run started again in its place is told too.
  launcher.endAll({ exitCode: 1 });
  for (let n = 0; n < 5 && (await at(w)) !== "Build stalled"; n++) await w.engine.tick();
  assert.equal(await at(w), "Build stalled");
  await w.board.write((tx) => tx.setCardStatus(w.child.cardId, "idle"));
  for (let n = 0; n < 5 && launcher.launches.length < 3; n++) await w.engine.tick();
  assert.match(launcher.launches[2].briefing, told);
  launcher.endAll({ exitCode: 1 });
  await w.engine.tick();
});
