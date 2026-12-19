// 4c1dcc69 on a real board: a script stage that stalls and names
// `nexus transit restart <n> <stage>` in its first stderr line gets that line
// first in `needs`, `needs --json` and `show`, and running the printed line
// succeeds. Without a named line, every `restart` the list offers succeeds
// when run. Real git (a local git-clone board, no network), real /bin/sh
// scripts, the tick engine and the CLI.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardService, type StoredCard } from "../src/transit/board/index.js";
import { defaultRunScript } from "../src/transit/intervene/context.js";
import { readNeeds } from "../src/transit/needs.js";
import { createTickEngine } from "../src/transit/run/index.js";
import { createWorkspaceProvider, type WorkspaceContext, type WorkspaceProviderSpec } from "../src/transit/workspace/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { cli } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProject, type StageSpec } from "./support/transitRun.js";

// The engine's provider and its scripts run git with this process's environment: keep the user's config out.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-restart-offer-git-")));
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

const COMMIT = (file: string) => `echo ${file} > ${file} && git add ${file} && git commit -qm ${file}`;
const NAMING_VERIFY = 'echo "Verify refused: re-plan it: nexus transit restart $number Plan" >&2; exit 1';

interface World {
  repo: TestRepo;
  p: RunProject;
  board: BoardService;
  card: StoredCard;
  workspace: (s: WorkspaceProviderSpec, ctx: WorkspaceContext) => ReturnType<typeof createWorkspaceProvider>;
}

/** Backlog → `stages` → Done on a git-clone of a local repository, the card in the first of `stages`, ticked until it stalls. */
async function stalledWorld(name: string, stages: StageSpec[]): Promise<World> {
  const repo = makeRepo(name);
  made.push(repo.parent);
  const clones = path.join(repo.parent, "clones");
  const all: StageSpec[] = [{ name: "Backlog", roster: null }, ...stages, { name: "Done", roster: null }];
  const p = makeRunProject({ stages: all, gitClone: { repo: repo.dir, base: clones } });
  made.push(p.dir, p.workspaceRoot);
  const workspace = (s: WorkspaceProviderSpec, ctx: WorkspaceContext) => createWorkspaceProvider(s, { ...ctx, env: repo.env });
  const board = await openBoard({ projectDir: p.dir });
  const [card] = await seedCards(board, [{ title: "Rate limits", stage: stages[0].name }]);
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
  for (let i = 0; i < 20; i++) {
    await engine.tick();
    await engine.drain();
    const now = await board.findCard({ cardId: card.cardId });
    if (now?.status === "stalled") return { repo, p, board, card, workspace };
  }
  assert.fail(`card 1 did not stall: ${JSON.stringify(await board.findCard({ cardId: card.cardId }))}`);
}

async function needs(w: World) {
  return readNeeds(w.board, { projectDir: w.p.dir, presetFile: w.p.presetFile, now: Date.now() });
}

/** Runs a printed `nexus transit …` line through the CLI, confirming at the prompt. */
async function runLine(w: World, line: string) {
  const words = line.split(" ");
  assert.deepEqual(words.slice(0, 2), ["nexus", "transit"]);
  return cli(w.p.dir, words.slice(2), {
    interactive: true,
    confirm: async () => true,
    interventions: { workspace: w.workspace, runScript: defaultRunScript },
  });
}

test("a script that names restart <n> Plan gets that line first, and running it restarts the card at Plan", async () => {
  const w = await stalledWorld("restart-offer-named", [
    { name: "Plan", script: { apply: COMMIT("plan.txt") }, reverseUnattended: true },
    { name: "Verify", script: { apply: NAMING_VERIFY }, reverseUnattended: true },
  ]);
  try {
    const view = await needs(w);
    assert.equal(view.items.length, 1);
    const [item] = view.items;
    assert.equal(item.kind, "stalled");
    assert.match(item.why, /nexus transit restart 1 Plan/);
    assert.equal(item.commands[0], "nexus transit restart 1 Plan");
    assert.equal(item.effects[0], "drops the commits the start point's tip lacks and the deliverables of Plan and every stage after it; Plan starts over from that tip");
    assert.deepEqual(item.notOffered, []);
    // Plan committed, so Verify entered past the workspace's base: only the named Plan is offered.
    assert.deepEqual(
      item.commands.filter((c) => c.includes(" restart ")),
      ["nexus transit restart 1 Plan"],
    );

    const json = await cli(w.p.dir, ["needs", "--json"]);
    assert.equal(json.code, 0, json.err);
    const doc = JSON.parse(json.out) as { needs: { commands: string[]; effects: string[]; notOffered: unknown[] }[] };
    assert.deepEqual(doc.needs[0].commands, item.commands);
    assert.deepEqual(doc.needs[0].effects, item.effects);

    const show = await cli(w.p.dir, ["show", "1"]);
    assert.equal(show.code, 0, show.err);
    const firstWay = show.out.split("\n").find((l) => l.startsWith("    $ "));
    assert.equal(firstWay, "    $ nexus transit restart 1 Plan");

    const run = await runLine(w, item.commands[0]);
    assert.equal(run.code, 0, run.out + run.err);
    const card = await w.board.findCard({ cardId: w.card.cardId });
    assert.equal(card?.stage, "Plan");
    assert.equal(card?.status, "idle");
    const restarted = await w.board.listEvents({ cardId: w.card.cardId, kinds: ["card-restarted"] });
    assert.equal(restarted.length, 1);
    assert.equal((restarted[0].payload as { to: string }).to, "Plan");
    assert.deepEqual((await needs(w)).items, []);
  } finally {
    await w.board.close();
  }
});

test("with no named line, every restart the list offers succeeds when run", async () => {
  const stages: StageSpec[] = [
    // Plan commits nothing, so Build enters at the base too; Build commits, so Verify does not.
    { name: "Plan", script: { apply: "true" }, reverseUnattended: true },
    { name: "Build", script: { apply: COMMIT("build.txt") }, reverseUnattended: true },
    { name: "Verify", script: { apply: "echo 'it broke' >&2; exit 1" }, reverseUnattended: true },
  ];
  const first = await stalledWorld("restart-offer-plain", stages);
  let offered: string[];
  try {
    const [item] = (await needs(first)).items;
    assert.deepEqual(item.notOffered, []);
    offered = item.commands.filter((c) => c.startsWith("nexus transit restart "));
    assert.deepEqual(offered, ["nexus transit restart 1 Build", "nexus transit restart 1 Plan"]);
    assert.equal(item.commands[0], "nexus transit retry 1", "no named line: retry leads");
  } finally {
    await first.board.close();
  }
  for (const line of offered) {
    const w = await stalledWorld("restart-offer-plain", stages);
    try {
      const run = await runLine(w, line);
      assert.equal(run.code, 0, `${line}\n${run.out}${run.err}`);
      const card = await w.board.findCard({ cardId: w.card.cardId });
      assert.equal(card?.stage, line.split(" ").at(-1));
      assert.equal(card?.status, "idle");
    } finally {
      await w.board.close();
    }
  }
});
