// The world of the `merge_dependencies` tests: a parent and a child card on a git-clone board that pushes
// to a bare file:// origin, with /bin/sh stages Build, Review, Hold, Ship and Done.
import { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { openBoard, type BoardService, type StoredCard } from "../../src/transit/board/index.js";
import { createTickEngine, formatEntry, type TickEngine, type TickEntry } from "../../src/transit/run/index.js";
import { fakeLauncher, type FakeLauncher } from "./fakeLauncher.js";
import { makeRepo, type TestRepo } from "./gitRepo.js";
import { cli, patchPreset } from "./intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./transitRun.js";

const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-merge-deps-git-")));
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

interface Options {
  /** False: the preset has neither key. */
  stacked?: boolean;
  /** Build runs a model instead of a script. */
  model?: FakeLauncher;
  touchLock?: boolean;
  /** `on_dropped_dependency: rebuild`, with this `max_resets`. */
  rebuild?: number;
}

export async function world(name: string, opts: Options = {}) {
  const { stacked = true } = opts;
  const repo: TestRepo = makeRepo(name);
  made.push(repo.parent);
  const base = path.join(repo.parent, "clones");
  const bare = path.join(repo.parent, "origin.git");
  repo.git(["clone", "-q", "--bare", repo.dir, bare], repo.parent);
  const origin = pathToFileURL(bare).href;
  // What each card's Build run does, by card id.
  const work = path.join(repo.parent, "work");
  fs.mkdirSync(work);
  const project = makeRunProject({
    stages: [
      opts.model === undefined ? { name: "Build", script: { apply: `sh ${work}/\${card_id}` } } : { name: "Build" },
      { name: "Review", script: true },
      // A parent waits here: past Review, and not merged.
      { name: "Hold", script: true, advanceOn: "manual" },
      {
        name: "Ship",
        depsMustReachTerminal: true,
        script: {
          apply: `git fetch -q ${origin} main && git merge -q --no-edit FETCH_HEAD && git push -q ${origin} HEAD:main`,
        },
      },
      { name: "Done", roster: null },
    ],
    parentReset: {},
    ...(opts.touchLock ? { touchLock: { from: "Build" } } : {}),
    gitClone: { repo: repo.dir, base, config: { start_point: "main", fetch: true, origin, push: "stage" } },
  });
  made.push(project.dir, project.workspaceRoot);
  patchPreset(project.presetFile, (stages, preset) => {
    preset.commit_identity = false;
    if (!stacked) return;
    stages[0].merge_dependencies = true;
    if (opts.rebuild !== undefined) {
      preset.on_dropped_dependency = "rebuild";
      preset.parent_reset = { max_resets: opts.rebuild };
    }
    if (opts.touchLock) (preset.touch_lock as Record<string, unknown>).pass_dependencies = true;
  });
  const board = await openBoard({ projectDir: project.dir });
  boards.push(board);
  const preset = await loadTestPreset(project.presetFile);
  const launcher = opts.model ?? fakeLauncher();
  const engine: TickEngine = await createTickEngine({ board, preset, projectDir: project.dir, launcher, reports: NO_REPORT_STORE, daemonId: dmn(1), preflight: PASSING_PREFLIGHT });
  const [parent, child] = await seedCards(board, [
    { title: "parent", stage: "Build" },
    { title: "child", stage: "Build", dependsOn: [0] },
  ]);
  const does = (card: StoredCard, sh: string) => fs.writeFileSync(path.join(work, card.cardId), `set -e\n${sh}\n`);
  const commit = (file: string, text: string) => `echo ${text} > ${file}; git add ${file}; git diff --cached --quiet || git commit -q -m ${file}-${text}`;
  does(parent, commit("parent.txt", "v1"));
  does(child, commit("child.txt", "mine"));

  const clone = (card: StoredCard) => path.join(base, card.cardId);
  const main = () => repo.git(["ls-tree", "--name-only", "main"], bare).split("\n");
  const at = async (card: StoredCard) => {
    const now = (await board.getCard(card.cardId))!;
    return `${now.stage} ${now.status}`;
  };
  const tick = async (): Promise<TickEntry[]> => [...(await engine.tick()).entries, ...(await engine.drain()).entries];
  const until = async (card: StoredCard, where: string): Promise<void> => {
    const entries: TickEntry[] = [];
    for (let n = 0; n < 12 && (await at(card)) !== where; n++) entries.push(...(await tick()));
    assert.equal(await at(card), where, entries.map(formatEntry).join("\n"));
  };
  const run = async (...argv: string[]) => {
    const done = await cli(project.dir, argv);
    assert.equal(done.code, 0, done.out + done.err);
  };
  const reason = async (card: StoredCard) => (await board.needsHuman()).find((n) => n.cardId === card.cardId && n.reason.includes("may not ship"))?.reason ?? "";
  /** Moves a card waiting at Hold on into Ship. */
  const ship = async (card: StoredCard) => {
    await board.write((tx) => {
      tx.moveCard(card.cardId, { stage: "Ship" });
      tx.setCardStatus(card.cardId, "idle");
      tx.recordTransition({ cardId: card.cardId, fromStage: "Hold", toStage: "Ship", outcome: "manual", actor: "test" });
    });
  };
  const read = (card: StoredCard, file: string) => fs.readFileSync(path.join(clone(card), file), "utf8").trim();
  return { repo, bare, project, board, engine, launcher, parent, child, does, commit, clone, main, at, tick, until, run, reason, ship, read };
}

