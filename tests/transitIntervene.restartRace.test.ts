// `restart` against a driver that never stops ticking: 20 rounds of main
// moving on, the card stalling at Ship, and `restart 1 Plan`. Plan never
// starts on the old base: the first `workspace-entered` after each
// `card-restarted` is Plan's, at that round's main, and no run is claimed in
// between. Real git, real `/bin/sh` scripts, one engine in this process.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardEvent } from "../src/transit/board/index.js";
import { defaultRunScript } from "../src/transit/intervene/context.js";
import { createTickEngine } from "../src/transit/run/index.js";
import { createWorkspaceProvider, type WorkspaceContext, type WorkspaceProviderSpec } from "../src/transit/workspace/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { cli } from "./support/intervene.js";
import { makeRepo } from "./support/gitRepo.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";

// The engine's scripts run git with this process's environment: keep the user's config out.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-restart-race-git-")));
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

const ROUNDS = 20;
const PLAN = "date +%s%N > plan.txt && git add plan.txt && git -c user.name=t -c user.email=t@t commit -qm plan";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("S3: 20 restarts against an engine that keeps ticking; Plan always enters at that round's main", async () => {
  const repo = makeRepo("restart-race");
  made.push(repo.parent);
  const clones = path.join(repo.parent, "clones");
  const p = makeRunProject({
    stages: [
      { name: "Plan", script: { apply: PLAN }, reverseUnattended: true },
      { name: "Ship", script: { apply: "echo 'pull request conflicts with main' >&2; exit 1" }, reverseUnattended: true },
      { name: "Done", roster: null, advanceOn: "manual" },
    ],
    gitClone: { repo: repo.dir, base: clones },
  });
  made.push(p.dir, p.workspaceRoot);
  const workspace = (s: WorkspaceProviderSpec, ctx: WorkspaceContext) => createWorkspaceProvider(s, { ...ctx, env: repo.env });
  const board = await openBoard({ projectDir: p.dir });
  const [card] = await seedCards(board, [{ title: "conflicting card", stage: "Plan" }]);
  const engine = await createTickEngine({
    board,
    preset: await loadTestPreset(p.presetFile),
    projectDir: p.dir,
    launcher: fakeLauncher(),
    reports: NO_REPORT_STORE,
    daemonId: dmn(1),
    preflight: PASSING_PREFLIGHT,
    workspace,
  });

  // The driver: one tick after another until stopped.
  const driver = new AbortController();
  const ticking = (async () => {
    while (!driver.signal.aborted) {
      await engine.tick();
      await sleep(10);
    }
  })();

  const stalledAtShip = async (): Promise<void> => {
    for (let i = 0; i < 1500; i++) {
      const now = await board.getCard(card.cardId);
      if (now.stage === "Ship" && now.status === "stalled" && !now.running) return;
      await sleep(10);
    }
    const now = await board.getCard(card.cardId);
    assert.fail(`the card did not stall at Ship; it is ${now.status} in ${now.stage}`);
  };

  const mains: string[] = [];
  try {
    await stalledAtShip();
    for (let r = 1; r <= ROUNDS; r++) {
      fs.writeFileSync(path.join(repo.dir, "main.txt"), `${r}\n`);
      repo.git(["add", "main.txt"]);
      repo.git(["commit", "-qm", `main ${r}`]);
      mains.push(repo.git(["rev-parse", "HEAD"]));
      const run = await cli(p.dir, ["restart", "1", "Plan", "--yes"], { interventions: { workspace, runScript: defaultRunScript } });
      assert.equal(run.code, 0, `round ${r}: ${run.err}`);
      assert.ok(run.out.includes(`starts over from ${mains[r - 1]}, the tip of HEAD; 1 commit(s)`), `round ${r}: ${run.out}`);
      await stalledAtShip();
    }
  } finally {
    driver.abort();
    await ticking;
  }

  try {
    const events = await board.listEvents({ cardId: card.cardId });
    const restarts = events.map((e, i) => [e, i] as [BoardEvent, number]).filter(([e]) => e.kind === "card-restarted");
    assert.equal(restarts.length, ROUNDS);
    restarts.forEach(([e, i], r) => {
      const payload = e.payload as { base: { commit: string }; discarded: { count: number } };
      assert.equal(payload.base.commit, mains[r], `round ${r + 1}: base`);
      assert.equal(payload.discarded.count, 1, `round ${r + 1}: discarded`);
      const rest = events.slice(i + 1);
      const entry = rest.findIndex((x) => x.kind === "workspace-entered");
      assert.ok(entry >= 0, `round ${r + 1}: Plan never entered`);
      const entered = rest[entry].payload as { stage: string; commit: string };
      assert.deepEqual([entered.stage, entered.commit], ["Plan", mains[r]], `round ${r + 1}: Plan's entry`);
      const claim = rest.findIndex((x) => x.kind === "card-claimed");
      assert.ok(claim < 0 || claim > entry, `round ${r + 1}: a run was claimed before Plan entered at the new base`);
    });
  } finally {
    await board.close();
  }
});
