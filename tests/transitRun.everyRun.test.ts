// The engine with a git-clone board whose provider has `fetch: every_run`: each
// dispatch of the stage, a rerun's included, gets a new clone of origin's main
// and a `workspace-entered` marked `source: "every-run"`, which a later rerun
// resets to; a failed fetch waits and launches nothing. Without `every_run` the
// clone is kept and a rerun resets it to where the card entered, as before.
// Real git, real /bin/sh scripts.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { openBoard, type BoardEvent, type BoardService } from "../src/transit/board/index.js";
import { formatEventLine } from "../src/transit/intervene/eventLine.js";
import { createTickEngine, formatEntry, stageEntryOf, type TickEntry } from "../src/transit/run/index.js";
import { GitCloneProvider } from "../src/transit/workspace/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { cli } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProject } from "./support/transitRun.js";

// Every git in this process, the provider's and the test's, runs without the user's own config.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-everyrun-git-")));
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

interface World {
  repo: TestRepo;
  project: RunProject;
  board: BoardService;
  base: string;
  bare: string;
  url: string;
  other: string;
  /** Origin's main at the start, the checkout's HEAD. */
  o1: string;
  config: Record<string, unknown>;
  tick: () => Promise<TickEntry[]>;
  cardId: string;
  clonePath: string;
}

/** Build (a script whose apply exits 1) and Done, on a git-clone board fetching main from a bare origin. */
async function world(name: string, fetch: true | "every_run"): Promise<World> {
  const repo = makeRepo(name);
  made.push(repo.parent);
  const base = path.join(repo.parent, "clones");
  const bare = path.join(repo.parent, "origin.git");
  repo.git(["clone", "-q", "--bare", repo.dir, bare], repo.parent);
  const url = pathToFileURL(bare).href;
  const other = path.join(repo.parent, "other");
  repo.git(["clone", "-q", url, other], repo.parent);
  const config = { start_point: "main", fetch, origin: url };
  const project = makeRunProject({
    stages: [
      { name: "Build", script: { apply: "exit 1" } },
      { name: "Done", roster: null },
    ],
    gitClone: { repo: repo.dir, base, config },
  });
  made.push(project.dir, project.workspaceRoot);
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const engine = await createTickEngine({
    board,
    preset,
    projectDir: project.dir,
    launcher: fakeLauncher(),
    reports: NO_REPORT_STORE,
    daemonId: dmn(1),
    preflight: PASSING_PREFLIGHT,
  });
  const tick = async (): Promise<TickEntry[]> => {
    const entries = (await engine.tick()).entries;
    await engine.drain();
    return entries;
  };
  const [one] = await seedCards(board, [{ title: "Observe main", stage: "Build" }]);
  return {
    repo,
    project,
    board,
    base,
    bare,
    url,
    other,
    o1: repo.git(["rev-parse", "HEAD"]),
    config: { repo: repo.dir, base, ...config },
    tick,
    cardId: one.cardId,
    clonePath: path.join(base, one.cardId),
  };
}

function pushCommit(w: World, name: string): string {
  fs.writeFileSync(path.join(w.other, name), `${name}\n`);
  w.repo.git(["add", name], w.other);
  w.repo.git(["commit", "-q", "-m", name], w.other);
  w.repo.git(["push", "-q", "origin", "HEAD:refs/heads/main"], w.other);
  return w.repo.git(["rev-parse", "HEAD"], w.other);
}

function of<K extends TickEntry["kind"]>(entries: TickEntry[], kind: K): Extract<TickEntry, { kind: K }>[] {
  return entries.filter((e) => e.kind === kind) as Extract<TickEntry, { kind: K }>[];
}

async function entries(w: World): Promise<BoardEvent[]> {
  return (await w.board.listEvents({ cardId: w.cardId })).filter((e) => e.kind === "workspace-entered");
}

async function rerun(w: World): Promise<void> {
  const run = await cli(w.project.dir, ["rerun", "1", "--yes"]);
  assert.equal(run.code, 0, run.out + run.err);
}

async function stalledOnce(w: World): Promise<void> {
  const first = await w.tick();
  assert.equal(of(first, "dispatched").length, 1, first.map(formatEntry).join("\n"));
  assert.equal((await w.board.getCard(w.cardId)).status, "stalled");
}

// ── S2 ──────────────────────────────────────────────────────────────────────

test("S2: an every-run stage dispatched twice judges origin's main as it is each time, with an every-run entry per clone", async () => {
  const w = await world("everyrun-engine", "every_run");
  try {
    await stalledOnce(w);
    assert.equal(w.repo.git(["rev-parse", "HEAD"], w.clonePath), w.o1);

    const o2 = pushCommit(w, "second.txt");
    await rerun(w);
    const second = await w.tick();
    assert.equal(of(second, "dispatched").length, 1, second.map(formatEntry).join("\n"));
    assert.equal(w.repo.git(["rev-parse", "HEAD"], w.clonePath), o2);

    const entered = await entries(w);
    assert.equal(entered.length, 2, entered.map(formatEventLine).join("\n"));
    const payloads = entered.map((e) => e.payload as Record<string, unknown>);
    for (const p of payloads) {
      assert.equal(p.stage, "Build");
      assert.equal(p.visit, 1);
      assert.equal(p.source, "every-run");
      assert.equal(p.startPoint, "main");
    }
    assert.deepEqual([payloads[0].commit, payloads[0].replaced], [w.o1, null]);
    assert.deepEqual([payloads[1].commit, payloads[1].replaced], [o2, w.o1]);
    assert.equal(stageEntryOf(await w.board.listEvents({ cardId: w.cardId }), { stage: "Build", visit: 1, workspace: w.clonePath })?.commit, o2);
    assert.ok(formatEventLine(entered[1]).endsWith(`· new clone of main for this run, replacing ${w.o1.slice(0, 12)}`), formatEventLine(entered[1]));
    assert.ok(formatEventLine(entered[0]).endsWith("· new clone of main for this run"), formatEventLine(entered[0]));
  } finally {
    w.board.close();
  }
});

// ── S3 ──────────────────────────────────────────────────────────────────────

test("S3: with fetch: true the clone is kept; a rerun resets it to where the card entered, dropping a local commit, never to origin's tip", async () => {
  const w = await world("everyrun-control", true);
  try {
    await stalledOnce(w);
    assert.equal(w.repo.git(["rev-parse", "HEAD"], w.clonePath), w.o1);
    fs.writeFileSync(path.join(w.clonePath, "c.txt"), "c\n");
    w.repo.git(["add", "c.txt"], w.clonePath);
    w.repo.git(["commit", "-q", "-m", "C"], w.clonePath);
    const c = w.repo.git(["rev-parse", "HEAD"], w.clonePath);

    const o2 = pushCommit(w, "second.txt");
    await rerun(w);
    const second = await w.tick();
    assert.equal(of(second, "dispatched").length, 1, second.map(formatEntry).join("\n"));
    const head = w.repo.git(["rev-parse", "HEAD"], w.clonePath);
    assert.equal(head, w.o1);
    assert.notEqual(head, o2);
    assert.throws(() => w.repo.git(["merge-base", "--is-ancestor", c, "HEAD"], w.clonePath), "C is dropped");

    const entered = await entries(w);
    assert.equal(entered.length, 1);
    assert.equal((entered[0].payload as Record<string, unknown>).source, undefined);

    // The provider, asked again, keeps the clone.
    const provider = await GitCloneProvider.create(w.config, { projectDir: w.project.dir, env: process.env });
    assert.equal(provider.everyRun, false);
    const again = await provider.provision({ cardId: w.cardId, stage: "Build" });
    assert.equal(again.created, false);
    assert.equal(again.startedOver, undefined);
  } finally {
    w.board.close();
  }
});

// ── S5 (engine) ─────────────────────────────────────────────────────────────

test("S5: an every-run stage whose origin cannot be read waits: no launch, no new entry, the old clone kept", async () => {
  const w = await world("everyrun-fetchfail", "every_run");
  try {
    await stalledOnce(w);
    fs.renameSync(w.bare, `${w.bare}.gone`);
    await rerun(w);
    const next = await w.tick();
    assert.equal(of(next, "fetch-waiting").length, 1, next.map(formatEntry).join("\n"));
    assert.equal(of(next, "dispatched").length, 0);
    assert.equal((await entries(w)).length, 1);
    assert.equal(w.repo.git(["rev-parse", "HEAD"], w.clonePath), w.o1);
    assert.equal(fs.existsSync(path.join(w.base, ".nexus-transit", `${w.cardId}.staging`)), false);
  } finally {
    w.board.close();
  }
});
