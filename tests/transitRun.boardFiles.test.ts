// The engine with a git-clone board whose preset lists board_files (ade67059):
// every stage start copies the board's current files into the card's clone
// after the rebase and before the stage entry, writing a board-files-refreshed
// event only when something changed; a tracked destination or a missing board
// file stalls the card before anything runs; a preset without board_files and a
// tmpdir board are left as they were. Real git, real /bin/sh scripts.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardEvent, type BoardService } from "../src/transit/board/index.js";
import { formatEventLine } from "../src/transit/intervene/eventLine.js";
import { createTickEngine, formatEntry, type TickEntry } from "../src/transit/run/index.js";
import { BOARD_FILES_EVENT, BOARD_FILES_STALL_PREFIX, boardFilesStallReason } from "../src/transit/run/boardFiles.js";
import { GitCloneProvider } from "../src/transit/workspace/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { cli, patchPreset } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProject } from "./support/transitRun.js";

// Every git in this process, the provider's and the test's, runs without the user's own config.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-board-files-git-")));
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
const BOARD_FILES = [{ from: "scripts/check.sh", to: ".transit/check.sh" }];

interface World {
  repo: TestRepo;
  project: RunProject;
  board: BoardService;
  base: string;
  /** Build's apply copies the clone's `.transit/check.sh` here. */
  marker: string;
  /** The board file, beside the preset. */
  source: string;
  tick: () => Promise<TickEntry[]>;
  cardId: string;
  clonePath: string;
  provider: GitCloneProvider;
}

/**
 * Wait (manual, `exit 0`), Build (copies `.transit/check.sh` to `marker`, then
 * commits everything with `git add -A`) and Done, on a git-clone board starting
 * from the checkout's main. The card is seeded at Wait. `boardFiles: false`
 * leaves `board_files` out.
 */
async function world(name: string, opts: { boardFiles?: boolean; clone?: boolean } = {}): Promise<World> {
  const repo = makeRepo(name);
  made.push(repo.parent);
  const base = path.join(repo.parent, "clones");
  const marker = path.join(repo.parent, "marker");
  const config = { start_point: "main" };
  const project = makeRunProject({
    stages: [
      { name: "Wait", script: { apply: "exit 0" }, advanceOn: "manual" },
      {
        name: "Build",
        script: { apply: `cp .transit/check.sh ${marker} && echo work > work.txt && git add -A && git commit -q -m build` },
      },
      { name: "Done", roster: null },
    ],
    gitClone: { repo: repo.dir, base, config },
  });
  made.push(project.dir, project.workspaceRoot);
  const source = path.join(path.dirname(project.presetFile), "scripts", "check.sh");
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, "v1\n");
  fs.chmodSync(source, 0o755);
  if (opts.boardFiles !== false) patchPreset(project.presetFile, (_stages, preset) => void (preset.board_files = BOARD_FILES));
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
  const [one] = await seedCards(board, [{ title: "Board files", stage: "Wait" }]);
  const provider = await GitCloneProvider.create({ repo: repo.dir, base, ...config }, { projectDir: project.dir });
  if (opts.clone === true) await provider.provision({ cardId: one.cardId, stage: "Wait" });
  return { repo, project, board, base, marker, source, tick, cardId: one.cardId, clonePath: path.join(base, one.cardId), provider };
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

function entered(all: BoardEvent[], stage: string): BoardEvent[] {
  return all.filter((e) => e.kind === "workspace-entered" && payload(e).stage === stage);
}

async function moveTo(w: World, stage: string): Promise<void> {
  const moved = await cli(w.project.dir, ["mv", "1", stage, "--yes"]);
  assert.equal(moved.code, 0, moved.out + moved.err);
}

// ── A board update reaches a card in flight ─────────────────────────────────

test("a changed board file reaches the card at its next stage start: created at Wait, updated at Build", async () => {
  const w = await world("board-files-flow");
  const first = await w.tick();
  assert.equal(of(first, "dispatched").length, 1, first.map(formatEntry).join("\n"));
  const dest = path.join(w.clonePath, ".transit", "check.sh");
  assert.equal(fs.readFileSync(dest, "utf8"), "v1\n");
  assert.equal(fs.statSync(dest).mode & 0o777, 0o755);
  assert.equal(w.repo.git(["status", "--porcelain", "--untracked-files=all"], w.clonePath), "");
  assert.ok(fs.readFileSync(path.join(w.clonePath, ".git", "info", "exclude"), "utf8").endsWith("\n/.transit/check.sh\n"));

  let all = await events(w);
  const [wait] = all.filter((e) => e.kind === BOARD_FILES_EVENT);
  assert.ok(wait !== undefined);
  assert.equal(wait.needsHuman, false);
  assert.deepEqual(payload(wait), {
    stage: "Wait",
    track: "Wait",
    path: w.clonePath,
    files: [{ to: ".transit/check.sh", from: "scripts/check.sh", change: "created" }],
    count: 1,
    actor: DAEMON,
  });
  assert.ok(all.indexOf(entered(all, "Wait")[0]!) > all.indexOf(wait), "the stage entry comes after the refresh");
  assert.ok(
    formatEventLine(wait).endsWith(`board-files-refreshed  Wait · refreshed 1 board file(s) in ${w.clonePath}: .transit/check.sh (created)  by ${DAEMON}`),
    formatEventLine(wait),
  );
  const [note] = of(first, "refreshed");
  assert.deepEqual(note, { kind: "refreshed", cardId: w.cardId, number: 1, stage: "Wait", address: "Wait", files: [".transit/check.sh"] });
  assert.equal(formatEntry(note!), "refreshed  card 1  Wait  1 board file(s): .transit/check.sh");

  // The board's script changes while the card waits.
  fs.writeFileSync(w.source, "v2\n");
  await moveTo(w, "Build");
  const second = await w.tick();
  assert.equal(of(second, "dispatched").length, 1, second.map(formatEntry).join("\n"));
  assert.equal(fs.readFileSync(w.marker, "utf8"), "v2\n");
  assert.equal(fs.readFileSync(dest, "utf8"), "v2\n");

  all = await events(w);
  const refreshed = all.filter((e) => e.kind === BOARD_FILES_EVENT);
  assert.equal(refreshed.length, 2);
  const build = refreshed[1]!;
  assert.deepEqual(payload(build), {
    stage: "Build",
    track: "Build",
    path: w.clonePath,
    files: [{ to: ".transit/check.sh", from: "scripts/check.sh", change: "updated" }],
    count: 1,
    actor: DAEMON,
  });
  assert.ok(all.indexOf(entered(all, "Build")[0]!) > all.indexOf(build));
  assert.ok(
    formatEventLine(build).endsWith(`board-files-refreshed  Build · refreshed 1 board file(s) in ${w.clonePath}: .transit/check.sh (updated)  by ${DAEMON}`),
    formatEventLine(build),
  );
  assert.equal(formatEntry(of(second, "refreshed")[0]!), "refreshed  card 1  Build  1 board file(s): .transit/check.sh");

  // Build's `git add -A && git commit` left the board file out.
  const committed = w.repo.git(["ls-tree", "-r", "--name-only", "HEAD"], w.clonePath).split("\n");
  assert.ok(committed.includes("work.txt"), committed.join(","));
  assert.ok(!committed.some((f) => f.startsWith(".transit")), committed.join(","));
  assert.equal((await w.board.getCard(w.cardId)).stage, "Done");
});

test("an unchanged board on re-entry writes no event and no tick line", async () => {
  const w = await world("board-files-same");
  await w.tick();
  assert.equal((await events(w, BOARD_FILES_EVENT)).length, 1);
  const exclude = fs.readFileSync(path.join(w.clonePath, ".git", "info", "exclude"));
  await moveTo(w, "Build");
  const again = await w.tick();
  assert.equal(of(again, "dispatched").length, 1, again.map(formatEntry).join("\n"));
  assert.deepEqual(of(again, "refreshed"), []);
  assert.equal((await events(w, BOARD_FILES_EVENT)).length, 1);
  assert.equal(fs.readFileSync(w.marker, "utf8"), "v1\n");
  assert.deepEqual(fs.readFileSync(path.join(w.clonePath, ".git", "info", "exclude")), exclude);
});

test("formatEntry names at most five board files, then how many more", () => {
  const files = Array.from({ length: 7 }, (_, i) => `.transit/f${i + 1}.sh`);
  assert.equal(
    formatEntry({ kind: "refreshed", cardId: "crd_x", number: 4, stage: "Build", address: "Build.a", files }),
    "refreshed  card 4  Build.a  7 board file(s): .transit/f1.sh, .transit/f2.sh, .transit/f3.sh, .transit/f4.sh, .transit/f5.sh, and 2 more",
  );
});

// ── Stalls ──────────────────────────────────────────────────────────────────

test("a tracked destination stalls the card before anything runs; untracked in the clone, a retry runs", async () => {
  const w = await world("board-files-tracked", { clone: true });
  const ws = w.clonePath;
  fs.mkdirSync(path.join(ws, ".transit"));
  fs.writeFileSync(path.join(ws, ".transit", "check.sh"), "card's own\n");
  w.repo.git(["add", ".transit/check.sh"], ws);
  w.repo.git(["commit", "-q", "-m", "track it"], ws);
  const exclude = fs.readFileSync(path.join(ws, ".git", "info", "exclude"));

  const entries = await w.tick();
  assert.equal(of(entries, "dispatched").length, 0, entries.map(formatEntry).join("\n"));
  const reason = boardFilesStallReason(
    `.transit/check.sh is tracked in the card's clone, so a refreshed copy would be committed with the card's work; remove it from the card's branch (git rm --cached .transit/check.sh in ${ws}, then commit) or drop it from board_files`,
    1,
  );
  assert.equal(
    reason,
    `the board's files could not be refreshed in the card's clone: .transit/check.sh is tracked in the card's clone, so a refreshed copy would be committed with the card's work; remove it from the card's branch (git rm --cached .transit/check.sh in ${ws}, then commit) or drop it from board_files; nothing ran. Fix it, then run nexus transit retry 1`,
  );
  assert.deepEqual(of(entries, "stalled").map((e) => e.reason), [reason]);
  const card = await w.board.getCard(w.cardId);
  assert.equal(card.status, "stalled");
  const [stalled] = await events(w, "card-stalled");
  assert.equal(stalled!.reason, reason);
  assert.deepEqual(await events(w, "script-started"), []);
  assert.deepEqual(entered(await events(w), "Wait"), []);
  assert.deepEqual(await events(w, BOARD_FILES_EVENT), []);
  assert.equal(fs.readFileSync(path.join(ws, ".transit", "check.sh"), "utf8"), "card's own\n");
  assert.deepEqual(fs.readFileSync(path.join(ws, ".git", "info", "exclude")), exclude);

  // Fixed in the clone as the reason says, then retried.
  w.repo.git(["rm", "-q", "--cached", ".transit/check.sh"], ws);
  w.repo.git(["commit", "-q", "-m", "untrack it"], ws);
  const retry = await cli(w.project.dir, ["retry", "1", "--yes"]);
  assert.equal(retry.code, 0, retry.out + retry.err);
  const again = await w.tick();
  assert.equal(of(again, "dispatched").length, 1, again.map(formatEntry).join("\n"));
  assert.equal(fs.readFileSync(path.join(ws, ".transit", "check.sh"), "utf8"), "v1\n");
  const [refreshed] = await events(w, BOARD_FILES_EVENT);
  assert.deepEqual(payload(refreshed!).files, [{ to: ".transit/check.sh", from: "scripts/check.sh", change: "updated" }]);
  assert.equal(entered(await events(w), "Wait").length, 1);
});

test("a board file gone missing after load stalls the card before anything runs", async () => {
  const w = await world("board-files-missing");
  fs.unlinkSync(w.source);
  const entries = await w.tick();
  assert.equal(of(entries, "dispatched").length, 0, entries.map(formatEntry).join("\n"));
  const reason = `${BOARD_FILES_STALL_PREFIX}: ${w.source} (board_files from "scripts/check.sh") is missing; nothing ran. Fix it, then run nexus transit retry 1`;
  assert.deepEqual(of(entries, "stalled").map((e) => e.reason), [reason]);
  assert.deepEqual(await events(w, "script-started"), []);
  assert.deepEqual(entered(await events(w), "Wait"), []);
  assert.ok(!fs.existsSync(path.join(w.clonePath, ".transit")));
});

// ── Nothing to do ───────────────────────────────────────────────────────────

test("a preset without board_files writes no event and leaves .git/info/exclude as it was", async () => {
  const w = await world("board-files-none", { boardFiles: false, clone: true });
  const exclude = fs.readFileSync(path.join(w.clonePath, ".git", "info", "exclude"));
  const entries = await w.tick();
  assert.equal(of(entries, "dispatched").length, 1, entries.map(formatEntry).join("\n"));
  assert.deepEqual(of(entries, "refreshed"), []);
  assert.deepEqual(await events(w, BOARD_FILES_EVENT), []);
  assert.deepEqual(fs.readFileSync(path.join(w.clonePath, ".git", "info", "exclude")), exclude);
  assert.ok(!fs.existsSync(path.join(w.clonePath, ".transit")));
});

test("a tmpdir board with board_files runs on, with no event", async () => {
  const project = makeRunProject({ stages: [{ name: "Build", script: { apply: "exit 0" } }, { name: "Done", roster: null }] });
  made.push(project.dir, project.workspaceRoot);
  const source = path.join(path.dirname(project.presetFile), "scripts", "check.sh");
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, "v1\n");
  patchPreset(project.presetFile, (_stages, preset) => void (preset.board_files = BOARD_FILES));
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  assert.equal(preset.boardFiles.length, 1);
  const engine = await createTickEngine({ board, preset, projectDir: project.dir, launcher: fakeLauncher(), reports: NO_REPORT_STORE, daemonId: DAEMON, preflight: PASSING_PREFLIGHT });
  const [one] = await seedCards(board, [{ title: "tmpdir", stage: "Build" }]);
  const entries = (await engine.tick()).entries;
  await engine.drain();
  assert.equal(of(entries, "dispatched").length, 1, entries.map(formatEntry).join("\n"));
  assert.deepEqual(of(entries, "refreshed"), []);
  assert.deepEqual((await board.listEvents({ cardId: one!.cardId })).filter((e) => e.kind === BOARD_FILES_EVENT), []);
  assert.equal((await board.getCard(one!.cardId)).stage, "Done");
});
