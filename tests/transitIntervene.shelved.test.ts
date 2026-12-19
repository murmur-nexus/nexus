// Interventions on a parked card whose git-clone workspace is shelved: rerun,
// clear and delete make it again from its shelf and then reset (and remove)
// it; archive leaves the shelf and says so; shell refuses; show says where the
// work is. Real git, a real board, the CLI as a person runs it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardEvent, type BoardService } from "../src/transit/board/index.js";
import { defaultInterventionDeps, type InterventionContext } from "../src/transit/intervene/context.js";
import { formatPlan, planArchive } from "../src/transit/intervene/plan.js";
import { utcMinute } from "../src/transit/intervene/read.js";
import { createTickEngine, formatEntry, type TickEngine, type TickEntry } from "../src/transit/run/index.js";
import { createWorkspaceProvider, type WorkspaceHandle, type WorkspaceProvider } from "../src/transit/workspace/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { cli, NO_EFFECTS } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type StageSpec } from "./support/transitRun.js";

const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-shelved-git-")));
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

/** Build's apply: a commit, a modified tracked file and an untracked one, then a failure that stalls the card. */
const FAILING_BUILD = ['cd "$workspace" || exit 2', "echo one > card.txt; git add card.txt; git commit -qm work", "echo changed >> a.txt; echo wip > wip.txt", "exit 1"].join("\n");

const STAGES = (): StageSpec[] => [
  { name: "Backlog", roster: null },
  { name: "Build", script: { apply: FAILING_BUILD }, reverseUnattended: true },
  { name: "Done", roster: null },
];

async function setup() {
  const repo: TestRepo = makeRepo("shelved");
  made.push(repo.parent);
  const base = path.join(repo.parent, "clones");
  const project = makeRunProject({ stages: STAGES(), gitClone: { repo: repo.dir, base } });
  made.push(project.dir, project.workspaceRoot);
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const provider = (await createWorkspaceProvider({ type: "git-clone", config: { repo: repo.dir, base } }, { projectDir: project.dir }))!;
  return { repo, base, project, board, preset, provider };
}

/** A card parked in Build (it never ran) whose clone, with a commit and uncommitted work, is shelved. */
async function parkedShelved(s: Awaited<ReturnType<typeof setup>>): Promise<{ cardId: string; handle: WorkspaceHandle; store: string }> {
  const [card] = await seedCards(s.board, [{ title: "parked", stage: "Build" }]);
  await s.board.write((tx) => tx.setCardStatus(card!.cardId, "parked"));
  const { handle } = await s.provider.provision({ cardId: card!.cardId, stage: "Build" });
  fs.writeFileSync(path.join(handle.path, "card.txt"), "one\n");
  s.repo.git(["add", "card.txt"], handle.path);
  s.repo.git(["commit", "-q", "-m", "work"], handle.path);
  fs.writeFileSync(path.join(handle.path, "wip.txt"), "wip\n");
  const shelved = await s.provider.shelve(handle);
  assert.equal(shelved?.outcome, "shelved");
  assert.ok(shelved?.outcome === "shelved");
  return { cardId: card!.cardId, handle, store: shelved.shelf.store };
}

async function eventsOf(board: BoardService, cardId: string, kind: string): Promise<BoardEvent[]> {
  return (await board.listEvents({ cardId })).filter((e) => e.kind === kind);
}

function shelfRecord(base: string, cardId: string): string {
  return path.join(base, ".nexus-transit", "shelf", `${cardId}.json`);
}

async function tickUntil(engine: TickEngine, done: (all: TickEntry[]) => boolean, what: string, max = 20): Promise<TickEntry[]> {
  const all: TickEntry[] = [];
  for (let i = 0; i < max; i++) {
    all.push(...(await engine.tick()).entries);
    if (done(all)) return all;
    if (engine.inFlight().length > 0) await engine.whenAnyRunEnds();
  }
  assert.fail(`no ${what} after ${max} ticks: ${all.map(formatEntry).join("\n")}`);
}

test("rerun of a parked card restores its shelved clone, then resets it to where the card entered the stage", async () => {
  const s = await setup();
  try {
    const [card] = await seedCards(s.board, [{ title: "work", stage: "Build" }]);
    const engine = await createTickEngine({
      board: s.board,
      preset: s.preset,
      projectDir: s.project.dir,
      launcher: fakeLauncher(),
      reports: NO_REPORT_STORE,
      daemonId: dmn(1),
      preflight: PASSING_PREFLIGHT,
    });
    await tickUntil(engine, (all) => all.some((e) => e.kind === "stalled"), "stall");
    const ws = path.join(s.base, card!.cardId);
    const [entered] = await eventsOf(s.board, card!.cardId, "workspace-entered");
    const entry = (entered!.payload as { commit: string }).commit;
    assert.equal((await cli(s.project.dir, ["park", "1"])).code, 0);
    await tickUntil(engine, (all) => all.some((e) => e.kind === "shelved"), "shelve");
    assert.equal(fs.existsSync(ws), false);

    const preview = await cli(s.project.dir, ["rerun", "1"], { confirm: async () => false, interactive: true });
    assert.ok(preview.out.includes(`  restore workspace ${ws} from its shelf in ${path.join(s.base, ".nexus-transit", "shelf.git")}, then\n`), preview.out);
    assert.ok(preview.out.includes(`  reset workspace ${ws} to ${entry} — where the card entered Build: discard every changed path and commit made since\n`), preview.out);
    assert.equal(fs.existsSync(ws), false, "nothing restored before confirmation");

    const done = await cli(s.project.dir, ["rerun", "1", "--yes"]);
    assert.equal(done.code, 0, done.err);
    assert.equal(s.repo.git(["rev-parse", "HEAD"], ws), entry);
    assert.equal(s.repo.git(["status", "--porcelain"], ws), "");
    assert.equal(fs.existsSync(shelfRecord(s.base, card!.cardId)), false);
    const [unshelved] = await eventsOf(s.board, card!.cardId, "workspace-unshelved");
    assert.equal((unshelved!.payload as Record<string, unknown>).source, "rerun");
    assert.equal((await s.board.getCard(card!.cardId)).status, "idle");
  } finally {
    await s.board.close();
  }
});

test("delete restores the shelved clone, reset it and remove it", async () => {
  for (const command of ["delete"]) {
    const s = await setup();
    try {
      const { cardId, handle, store } = await parkedShelved(s);
      const preview = await cli(s.project.dir, [command, "1"], { confirm: async () => false, interactive: true });
      assert.ok(preview.out.includes(`  restore workspace ${handle.path} from its shelf in ${store}, then\n`), preview.out);
      assert.ok(preview.out.includes(`  reset workspace ${handle.path}: discard every changed path and commit since its base\n`), preview.out);
      assert.ok(preview.out.includes(`  remove workspace ${handle.path} (git-clone)\n`), preview.out);
      const done = await cli(s.project.dir, [command, "1", "--yes"]);
      assert.equal(done.code, 0, done.err);
      assert.equal(fs.existsSync(handle.path), false);
      assert.equal(fs.existsSync(shelfRecord(s.base, cardId)), false);
      assert.equal((await s.provider.describe(handle)).state, "absent");
      assert.equal(await s.board.findCard({ cardId }), null);
    } finally {
      await s.board.close();
    }
  }
});

test("archive leaves the shelf alone and says it keeps the shelved work", async () => {
  const s = await setup();
  try {
    const { cardId, handle, store } = await parkedShelved(s);
    const ctx: InterventionContext = {
      board: s.board,
      preset: s.preset,
      projectDir: s.project.dir,
      command: "archive",
      actor: "test",
      deps: { ...defaultInterventionDeps(), ...NO_EFFECTS },
    };
    const planned = await planArchive(ctx, { card: await s.board.getCard(cardId) });
    assert.equal(planned.kind, "plan");
    const lines = planned.kind === "plan" ? formatPlan(planned.plan) : [];
    assert.ok(lines.at(-1)!.endsWith(`, and the shelved work of workspace ${handle.path} (in ${store}).`), lines.join("\n"));
    const done = await cli(s.project.dir, ["archive", "1", "--yes"]);
    assert.equal(done.code, 0, done.err);
    assert.ok(done.out.includes(`workspace ${handle.path} stays shelved in ${store}; it holds no place in the workspace budget\n`), done.out);
    assert.equal((await s.provider.describe(handle)).state, "shelved");
    assert.ok(fs.existsSync(shelfRecord(s.base, cardId)));
    assert.notEqual((await s.board.getCard(cardId)).archivedAt, null);
  } finally {
    await s.board.close();
  }
});

test("shell refuses a shelved workspace; show says where its work is", async () => {
  const s = await setup();
  try {
    const { handle, store } = await parkedShelved(s);
    const shell = await cli(s.project.dir, ["shell", "1"]);
    assert.equal(shell.code, 1);
    assert.equal(
      shell.err,
      `nexus transit shell: card 1's workspace ${handle.path} is shelved while the card is parked; nexus transit retry 1 restores it when the card next runs\n`,
    );
    const shown = await cli(s.project.dir, ["show", "1"]);
    assert.ok(shown.out.includes(`workspace ${handle.path} · shelved ${utcMinute(Number((await describeOf(s.provider, handle)).shelvedAt))} in ${store}\n`), shown.out);
  } finally {
    await s.board.close();
  }
});

async function describeOf(provider: WorkspaceProvider, handle: WorkspaceHandle): Promise<Readonly<Record<string, string>>> {
  return (await provider.describe(handle)).detail;
}
