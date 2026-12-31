// What the merge queue tests share: a git-clone board at Wait, Build, Land and Done over a bare file:// origin.
import { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { openBoard, type BoardService, type StoredCard } from "../../src/transit/board/index.js";
import { createTickEngine, type TickEngine, type TickEntry } from "../../src/transit/run/index.js";
import { GitCloneProvider } from "../../src/transit/workspace/index.js";
import { fakeLauncher } from "./fakeLauncher.js";
import { makeRepo, type TestRepo } from "./gitRepo.js";
import { patchPreset } from "./intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type SeedCard } from "./transitRun.js";

const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-queue-git-")));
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
const worlds: World[] = [];
after(async () => {
  for (const w of worlds) {
    // Whatever a failed test left waiting on a gate ends.
    for (const n of [1, 2, 3]) w.go(n);
    w.holdTrunk(false);
    await w.engine.drain().catch(() => undefined);
    await w.board.close();
  }
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

export interface World {
  repo: TestRepo;
  projectDir: string;
  board: BoardService;
  engine: TickEngine;
  newEngine: () => Promise<TickEngine>;
  cards: StoredCard[];
  clone: (i: number) => string;
  /** Every entry of every tick so far. */
  entries: TickEntry[];
  tick: () => Promise<void>;
  /** Ticks until `done`, failing after a while. */
  until: (done: () => boolean | Promise<boolean>, what: string) => Promise<void>;
  go: (n: number) => void;
  /** Makes card `n`'s check fail once released. */
  fail: (n: number) => void;
  /** The commits card `n`'s check was run on, oldest first. */
  tested: (n: number) => string[];
  /** The commits the check was run on alone, oldest first. */
  trunkChecks: () => string[];
  /** Keeps the trunk's check running until called with false. */
  holdTrunk: (on: boolean) => void;
  /** Origin's main. */
  main: () => string;
  /** The files of origin's main. */
  files: () => string[];
  commit: (i: number, name: string, text?: string) => void;
  card: (i: number) => Promise<StoredCard>;
  other: (name: string, remove?: boolean) => string;
}

export interface WorldOptions {
  cards?: SeedCard[];
  depth?: number;
  /** Extra shell run by the check once released. */
  check?: string;
  precheck?: string;
  timeoutSecs?: number;
  /** A further change to the preset. */
  patch?: (land: Record<string, unknown>, preset: Record<string, unknown>) => void;
}

/**
 * Wait (manual), Build, Land (merge_queue to main) and Done. Each card is seeded
 * at Land with a clone holding one commit of `<number>.txt`. The check of card
 * `n` waits for the file `go.<n>`, then fails when `fail.<n>` is there.
 */
export async function world(name: string, opts: WorldOptions = {}): Promise<World> {
  const repo = makeRepo(name);
  made.push(repo.parent);
  const base = path.join(repo.parent, "clones");
  const bare = path.join(repo.parent, "origin.git");
  repo.git(["clone", "-q", "--bare", repo.dir, bare], repo.parent);
  const url = pathToFileURL(bare).href;
  const otherDir = path.join(repo.parent, "other");
  repo.git(["clone", "-q", url, otherDir], repo.parent);
  const gates = path.join(repo.parent, "gates");
  fs.mkdirSync(gates);

  const config = { start_point: "main", fetch: true, origin: url };
  // Build merges the target after a conflict, keeping both sides' lines; otherwise it does nothing.
  const build =
    'cd "$workspace" && if git rev-parse -q --verify refs/remotes/nexus-transit/queue-target >/dev/null; then ' +
    "git merge -q refs/remotes/nexus-transit/queue-target || { echo resolved > same.txt; git add same.txt; git commit -qm resolved; }; fi";
  const project = makeRunProject({
    stages: [
      { name: "Wait", script: { apply: "exit 0" }, advanceOn: "manual" },
      { name: "Build", script: { apply: build }, rebaseOnStart: true },
      { name: "Land", script: true },
      { name: "Done", roster: null },
    ],
    gitClone: { repo: repo.dir, base, config },
  });
  made.push(project.dir, project.workspaceRoot);
  const check =
    // The trunk alone: recorded apart, held while `hold-trunk` is there, and red while it holds red.txt.
    `if [ "$TRANSIT_CANDIDATE" = "$TRANSIT_TARGET_COMMIT" ]; then echo "$(git rev-parse HEAD)" >> ${gates}/trunk; ` +
    `while [ -e ${gates}/hold-trunk ]; do sleep 0.05; done; [ ! -e red.txt ] || { echo "the trunk is red" >&2; exit 1; }; exit 0; fi; ` +
    `echo "$(git rev-parse HEAD)" >> ${gates}/tested.$number; ` +
    `while [ ! -e ${gates}/go.$number ]; do sleep 0.05; done; ` +
    `[ ! -e ${gates}/fail.$number ] || { echo "card $number is broken" >&2; exit 1; }; ` +
    `[ ! -e red.txt ] || { echo "red.txt is here" >&2; exit 1; }` +
    (opts.check === undefined ? "" : `; ${opts.check}`);
  patchPreset(project.presetFile, (stages, doc) => {
    const land = stages.find((s) => s.name === "Land")!;
    land.executor = {
      type: "merge_queue",
      target: "main",
      check,
      ...(opts.precheck === undefined ? {} : { precheck: opts.precheck }),
      ...(opts.timeoutSecs === undefined ? {} : { timeout_secs: opts.timeoutSecs }),
    };
    land.concurrency = opts.depth ?? 3;
    land.on_outcome = { rejected: { return_to: "Build" } };
    opts.patch?.(land, doc as Record<string, unknown>);
  });
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const newEngine = () =>
    createTickEngine({
      board,
      preset,
      projectDir: project.dir,
      launcher: fakeLauncher(),
      reports: NO_REPORT_STORE,
      daemonId: dmn(1),
      preflight: PASSING_PREFLIGHT,
      trunkPollMs: 0,
    });
  const cards = await seedCards(board, opts.cards ?? [1, 2, 3].map((n) => ({ title: `card ${n}`, stage: "Land" })));
  const provider = await GitCloneProvider.create({ repo: repo.dir, base, ...config }, { projectDir: project.dir });
  const clone = (i: number) => path.join(base, cards[i].cardId);
  const commit = (i: number, file: string, text = `${file}\n`) => {
    fs.writeFileSync(path.join(clone(i), file), text);
    repo.git(["add", file], clone(i));
    repo.git(["commit", "-q", "-m", file], clone(i));
  };
  for (const [i, card] of cards.entries()) {
    await provider.provision({ cardId: card.cardId, stage: "Land" });
    commit(i, `${card.number}.txt`);
  }
  const entries: TickEntry[] = [];
  const w: World = {
    repo,
    projectDir: project.dir,
    board,
    engine: await newEngine(),
    newEngine,
    cards,
    clone,
    entries,
    tick: async () => void entries.push(...(await w.engine.tick()).entries),
    until: async (done, what) => {
      const end = Date.now() + 30_000;
      while (!(await done())) {
        assert.ok(Date.now() < end, `timed out waiting for ${what}: ${JSON.stringify(entries.slice(-12))}`);
        await new Promise((r) => setTimeout(r, 40));
        await w.tick();
      }
    },
    go: (n) => fs.writeFileSync(path.join(gates, `go.${n}`), ""),
    fail: (n) => fs.writeFileSync(path.join(gates, `fail.${n}`), ""),
    tested: (n) => {
      try {
        return fs.readFileSync(path.join(gates, `tested.${n}`), "utf8").split("\n").filter((l) => l !== "");
      } catch {
        return [];
      }
    },
    trunkChecks: () => (fs.existsSync(path.join(gates, "trunk")) ? fs.readFileSync(path.join(gates, "trunk"), "utf8").trim().split("\n") : []),
    holdTrunk: (on) => (on ? fs.writeFileSync(path.join(gates, "hold-trunk"), "") : fs.rmSync(path.join(gates, "hold-trunk"), { force: true })),
    main: () => repo.git(["rev-parse", "main"], bare),
    files: () => repo.git(["ls-tree", "--name-only", "main"], bare).split("\n"),
    commit,
    card: async (i) => (await board.findCard({ cardId: cards[i].cardId }))!,
    other: (file, remove = false) => {
      repo.git(["pull", "-q", "origin", "main"], otherDir);
      if (remove) repo.git(["rm", "-q", file], otherDir);
      else {
        fs.writeFileSync(path.join(otherDir, file), `${file}\n`);
        repo.git(["add", file], otherDir);
      }
      repo.git(["commit", "-q", "-m", file], otherDir);
      repo.git(["push", "-q", "origin", "HEAD:refs/heads/main"], otherDir);
      return repo.git(["rev-parse", "HEAD"], otherDir);
    },
  };
  worlds.push(w);
  return w;
}

export const landed = (w: World) => w.entries.flatMap((e) => (e.kind === "landed" ? [e.number] : []));
export const allTesting = (w: World, ...numbers: number[]) => () => numbers.every((n) => w.tested(n).length > 0);
export const inStage = (w: World, i: number, stage: string) => async () => (await w.card(i)).stage === stage;

export const realScripts = {
  stopScript: async (scriptId: string) => (await import("../../src/transit/run/script.js")).stopScriptGroup(scriptId),
};
