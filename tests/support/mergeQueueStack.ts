// The board, repository and `world` shared by the tests of `stack_dependencies` and `touch_lock.stack`.
// A real board, real git, real /bin/sh stages; each check is held until a file releases it.
import { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { openBoard, type BoardService, type StoredCard } from "../../src/transit/board/index.js";
import { createTickEngine, type TickEngine, type TickEntry } from "../../src/transit/run/index.js";
import { fakeLauncher, type FakeLauncher } from "./fakeLauncher.js";
import { makeRepo } from "./gitRepo.js";
import { patchPreset } from "./intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./transitRun.js";

const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-stack-git-")));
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
const cleanups: (() => Promise<void>)[] = [];
after(async () => {
  for (const clean of cleanups) await clean();
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

interface Options {
  titles: string[];
  /** Card index to the indexes it depends on. */
  deps?: Record<number, number[]>;
  /** Every card declares this path, and `touch_lock.stack` is on. */
  lock?: boolean;
  /** Build runs a model instead of a script. */
  model?: FakeLauncher;
}

/** Build, Review (scripts), Land (merge_queue to main, stacking) and Done, with every card seeded at Build. */
export async function world(name: string, opts: Options) {
  const repo = makeRepo(name);
  made.push(repo.parent);
  const base = path.join(repo.parent, "clones");
  const bare = path.join(repo.parent, "origin.git");
  repo.git(["clone", "-q", "--bare", repo.dir, bare], repo.parent);
  const url = pathToFileURL(bare).href;
  const gates = path.join(repo.parent, "gates");
  const work = path.join(repo.parent, "work");
  fs.mkdirSync(gates);
  fs.mkdirSync(work);

  const project = makeRunProject({
    stages: [
      opts.model ? { name: "Build" } : { name: "Build", script: { apply: `sh ${work}/\${card_id}` } },
      { name: "Review", script: true },
      { name: "Land", script: true },
      { name: "Done", roster: null },
    ],
    parentReset: {},
    ...(opts.lock ? { touchLock: { from: "Build", until: "Land" } } : {}),
    gitClone: { repo: repo.dir, base, config: { start_point: "main", fetch: true, origin: url, push: "stage" } },
  });
  made.push(project.dir, project.workspaceRoot);
  const check =
    `echo "$(git rev-parse HEAD)" >> ${gates}/tested.$number; ` +
    `while [ ! -e ${gates}/go.$number ]; do sleep 0.05; done; ` +
    `[ ! -e bad.txt ] || { echo "bad.txt is here" >&2; exit 1; }`;
  patchPreset(project.presetFile, (stages, doc) => {
    const preset = doc as Record<string, unknown>;
    preset.commit_identity = false;
    preset.on_dropped_dependency = "rebuild";
    stages[0].merge_dependencies = true;
    stages[2].executor = { type: "merge_queue", target: "main", check, stack_dependencies: true };
    stages[2].concurrency = 4;
    stages[2].on_outcome = { rejected: { return_to: "Build" } };
    if (opts.lock) Object.assign(preset.touch_lock as object, { pass_dependencies: true, stack: true });
  });
  const board: BoardService = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const newEngine = () =>
    createTickEngine({ board, preset, projectDir: project.dir, launcher: opts.model ?? fakeLauncher(), reports: NO_REPORT_STORE, daemonId: dmn(1), preflight: PASSING_PREFLIGHT, trunkPollMs: 0 });
  const cards = await seedCards(
    board,
    opts.titles.map((title, i) => ({ title, stage: "Build", dependsOn: opts.deps?.[i] })),
  );
  if (opts.lock) await board.write((tx) => cards.forEach((c) => tx.setCardTouches(c.cardId, ["shared.txt"])));
  // Each Build appends the card's title to the shared file, or to a file of its own.
  const does = (i: number, sh: string) => fs.writeFileSync(path.join(work, cards[i].cardId), `set -e\n${sh}\n`);
  const writes = (i: number, file: string) =>
    `grep -qx ${opts.titles[i]} ${file} 2>/dev/null || { echo ${opts.titles[i]} >> ${file}; git add ${file}; git commit -qm ${opts.titles[i]}; }`;
  opts.titles.forEach((title, i) => does(i, writes(i, opts.lock ? "shared.txt" : `card-${title}.txt`)));

  const entries: TickEntry[] = [];
  const go = (n: number) => fs.writeFileSync(path.join(gates, `go.${n}`), "");
  const w = {
    board,
    presetFile: project.presetFile,
    cards,
    does,
    writes,
    go,
    entries,
    engine: (await newEngine()) as TickEngine,
    newEngine,
    repo,
    bare,
    clone: (i: number) => path.join(base, cards[i].cardId),
    tested: (n: number) => fs.existsSync(path.join(gates, `tested.${n}`)),
    files: () => repo.git(["ls-tree", "--name-only", "main"], bare).split("\n"),
    show: (file: string) => repo.git(["show", `main:${file}`], bare).split("\n"),
    card: async (i: number): Promise<StoredCard> => (await board.getCard(cards[i].cardId))!,
    events: async (i: number, kind: string) => (await board.listEvents({ cardId: cards[i].cardId })).filter((e) => e.kind === kind),
    landed: () => entries.flatMap((e) => (e.kind === "landed" ? [e.number] : [])),
    tick: async () => void entries.push(...(await w.engine.tick()).entries),
    until: async (done: () => boolean | Promise<boolean>, what: string) => {
      const end = Date.now() + 30_000;
      while (!(await done())) {
        assert.ok(Date.now() < end, `timed out waiting for ${what}: ${JSON.stringify(entries.filter((e) => e.kind !== "queued").slice(-12))} ${JSON.stringify((await board.listCards()).map((c) => [c.number, c.stage, c.status]))}`);
        await new Promise((r) => setTimeout(r, 40));
        await w.tick();
      }
    },
  };
  cleanups.push(async () => {
    for (const c of cards) go(c.number);
    await w.engine.drain().catch(() => undefined);
    await board.close();
  });
  return w;
}

export const done = (w: Awaited<ReturnType<typeof world>>, ...is: number[]) => async () => {
  for (const i of is) if ((await w.card(i)).stage !== "Done") return false;
  return true;
};
