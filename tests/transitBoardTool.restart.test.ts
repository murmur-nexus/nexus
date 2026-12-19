// The board tool's `restart` verb (314c17a9): granted by name or through
// `act`, it runs `nexus transit restart` as the capsule; the reference grant
// does not hold it; `protect` refuses a restart into a protected stage. Real git, as the clone is what restart resets.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardEvent, type BoardService } from "../src/transit/board/index.js";
import { boardToolActor } from "../src/transit/boardTool/call.js";
import { OPERATOR_VERBS } from "../src/transit/operator/grant.js";
import { createWorkspaceProvider } from "../src/transit/workspace/index.js";
import { SES, boardCounts, serve, type Served } from "./support/boardTool.js";
import { plantEntry, produce, snapshot } from "./support/intervene.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { makeRunProject, seedCards } from "./support/transitRun.js";

// The served commands make their providers with this process's environment: keep the user's git config out.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-restart-tool-git-")));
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
const servers: Served[] = [];
after(async () => {
  for (const s of servers) await s.close();
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

interface World {
  dir: string;
  repo: TestRepo;
  clone: string;
  cardId: string;
  /** main's tip after it moved on. */
  main: string;
}

/**
 * Plan → Build → Done (rosters, so a reverse runs no script) on a git-clone of
 * a real repository. Card 1 entered Plan at the base and committed, entered
 * Build, produced a deliverable and stalled; then main moved on.
 */
async function world(name: string, opts: { stalled?: boolean } = {}): Promise<World> {
  const repo = makeRepo(name);
  made.push(repo.parent);
  const clones = path.join(repo.parent, "clones");
  const p = makeRunProject({
    stages: [{ name: "Plan" }, { name: "Build", reverseUnattended: true }, { name: "Done", roster: null, advanceOn: "manual" }],
    gitClone: { repo: repo.dir, base: clones },
  });
  made.push(p.dir, p.workspaceRoot);
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [card] = await seedCards(board, [{ title: "Rate limits", stage: "Plan" }]);
    const provider = (await createWorkspaceProvider({ type: "git-clone", config: { repo: repo.dir, base: clones } }, { projectDir: p.dir, env: repo.env }))!;
    const { handle } = await provider.provision({ cardId: card.cardId, stage: "Plan" });
    const base = repo.git(["rev-parse", "HEAD"], handle.path);
    await plantEntry(board, card.cardId, { stage: "Plan", visit: 1, workspace: handle.path, commit: base });
    fs.writeFileSync(path.join(handle.path, "plan.md"), "plan\n");
    repo.git(["add", "plan.md"], handle.path);
    repo.git(["commit", "-qm", "Plan: the plan"], handle.path);
    const planned = repo.git(["rev-parse", "HEAD"], handle.path);
    await board.write((tx) => {
      tx.moveCard(card.cardId, { stage: "Build" });
      tx.recordTransition({ cardId: card.cardId, fromStage: "Plan", toStage: "Build", outcome: "advanced", actor: "test" });
    });
    await plantEntry(board, card.cardId, { stage: "Build", visit: 1, workspace: handle.path, commit: planned });
    await produce(board, card.cardId, "Build", [{ name: "build-record" }]);
    if (opts.stalled !== false) await stall(board, card.cardId);
    fs.writeFileSync(path.join(repo.dir, "main.txt"), "main\n");
    repo.git(["add", "main.txt"]);
    repo.git(["commit", "-qm", "main moved on"]);
    return { dir: p.dir, repo, clone: handle.path, cardId: card.cardId, main: repo.git(["rev-parse", "HEAD"]) };
  } finally {
    await board.close();
  }
}

async function stall(board: BoardService, cardId: string): Promise<void> {
  await board.write((tx) => {
    tx.setCardStatus(cardId, "stalled");
    tx.appendEvent({ cardId, kind: "card-stalled", needsHuman: true, reason: "pull request conflicts with main" });
  });
}

async function served(dir: string): Promise<Served> {
  const s = await serve(dir);
  servers.push(s);
  return s;
}

async function withBoard<T>(dir: string, fn: (board: BoardService) => Promise<T>): Promise<T> {
  const board = await openBoard({ projectDir: dir, mustExist: true });
  try {
    return await fn(board);
  } finally {
    await board.close();
  }
}

async function restartedEvent(w: World): Promise<BoardEvent | undefined> {
  return withBoard(w.dir, async (b) => (await b.listEvents({ cardId: w.cardId })).find((e) => e.kind === "card-restarted"));
}

async function assertRestarted(w: World, actor: RegExp | string): Promise<void> {
  const card = await withBoard(w.dir, (b) => b.getCard(w.cardId));
  assert.deepEqual([card.stage, card.status], ["Plan", "idle"]);
  assert.equal(w.repo.git(["rev-parse", "HEAD"], w.clone), w.main);
  const event = await restartedEvent(w);
  assert.ok(event !== undefined, "no card-restarted");
  const payload = event.payload as { actor: string; base: { commit: string } };
  assert.equal(payload.base.commit, w.main);
  if (typeof actor === "string") assert.equal(payload.actor, actor);
  else assert.match(payload.actor, actor);
}

test("granted by name or through act, restart runs as the capsule and names it on the event", async () => {
  for (const verbs of [["read", "restart"], ["act"]]) {
    const w = await world(`restart-tool-${verbs.join("-")}`);
    const s = await served(w.dir);
    const answer = await s.call({ board: w.dir, verbs }, { verb: "restart", card: 1, to: "Plan", reason: "the pull request no longer rebases" });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.ok(answer.ok && "output" in answer);
    assert.match(String(answer.output), new RegExp(`card 1 moved back from Build to Plan and starts over from ${w.main}, the tip of HEAD; 1 commit\\(s\\)`));
    assert.match(String(answer.output), /Nexus did not close the card's pull request/);
    await assertRestarted(w, boardToolActor("ops-1", SES, "restart"));
  }
});

test("the reference grant does not hold restart; OPERATOR_VERBS is unchanged", async () => {
  assert.deepEqual(OPERATOR_VERBS, ["read", "retry", "rerun", "park", "resolve", "log add"]);
  const w = await world("restart-tool-reference");
  const s = await served(w.dir);
  const before = boardCounts(w.dir);
  const snap = await withBoard(w.dir, (b) => snapshot(b, w.cardId));
  const answer = await s.call({ board: w.dir, verbs: [...OPERATOR_VERBS] }, { verb: "restart", card: 1, to: "Plan", reason: "x" });
  assert.ok(!answer.ok, JSON.stringify(answer));
  assert.equal(answer.error.code, "not-granted");
  assert.match(answer.error.message, /restart is not granted to capsule ops-1/);
  assert.deepEqual(boardCounts(w.dir), before);
  assert.deepEqual(await withBoard(w.dir, (b) => snapshot(b, w.cardId)), snap);
});

test("protect: [Plan] refuses a restart into Plan with protected-stage, nothing changed", async () => {
  const w = await world("restart-tool-protect");
  const s = await served(w.dir);
  const before = boardCounts(w.dir);
  const head = w.repo.git(["rev-parse", "HEAD"], w.clone);
  const answer = await s.call({ board: w.dir, verbs: ["read", "act"], protect: ["Plan"] }, { verb: "restart", card: 1, to: "Plan", reason: "x" });
  assert.ok(!answer.ok, JSON.stringify(answer));
  assert.equal(answer.error.code, "protected-stage");
  assert.match(answer.error.message, /^nexus transit restart: card 1 cannot enter Plan: Plan is a protected stage in this capsule's grant/);
  assert.deepEqual(boardCounts(w.dir), before);
  assert.equal(w.repo.git(["rev-parse", "HEAD"], w.clone), head);
});
