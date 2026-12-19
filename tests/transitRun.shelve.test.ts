// The shelve pass: each tick shelves the git-clone workspace of every parked
// card nothing holds, so its budget place is free for a dispatch in the same
// tick, and the card's next run builds the clone back from the shelf. Real
// /bin/sh scripts and real git.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardEvent, type BoardService, type Card } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import {
  createTickEngine,
  formatEntry,
  keptReason,
  shelveCandidates,
  shelveWorkspaces,
  WORKSPACE_KEPT,
  type TickEngine,
  type TickEntry,
} from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { cli } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProjectSpec, type StageSpec } from "./support/transitRun.js";

const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-shelve-git-")));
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

/**
 * Build's apply. A card titled `park` commits, leaves a modified tracked file
 * and an untracked one, and fails; run again, it succeeds only when all of
 * that came back. `stash` leaves a stash and fails. Anything else succeeds.
 */
const BUILD = [
  'cd "$workspace" || exit 2',
  'case "$title" in',
  "  park)",
  "    if [ -f wip.txt ]; then",
  '      grep -qx kept wip.txt && git log --format=%s | grep -qx park && ! git diff --quiet -- a.txt',
  "      exit $?",
  "    fi",
  '    echo one > card.txt; git add card.txt; git commit -qm park; echo kept > wip.txt; echo changed >> a.txt',
  "    exit 1 ;;",
  "  stash) echo changed >> a.txt; git stash -q; exit 1 ;;",
  "  *) : ;;",
  "esac",
].join("\n");

const STAGES = (): StageSpec[] => [
  { name: "Backlog", roster: null },
  { name: "Build", script: { apply: BUILD }, reverseUnattended: true },
  { name: "Ship", roster: null, advanceOn: "manual" },
  { name: "Done", roster: null, releaseWorkspace: true },
];

async function setup(spec: Partial<RunProjectSpec> & { stages: StageSpec[] }) {
  const project = makeRunProject(spec);
  made.push(project.dir, project.workspaceRoot);
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const engine = (opts: { preset?: Preset } = {}) =>
    createTickEngine({
      board,
      preset: opts.preset ?? preset,
      projectDir: project.dir,
      launcher: fakeLauncher(),
      reports: NO_REPORT_STORE,
      daemonId: dmn(1),
      preflight: PASSING_PREFLIGHT,
    });
  return { project, board, preset, engine };
}

function source(): { repo: TestRepo; base: string } {
  const repo = makeRepo("shelve");
  made.push(repo.parent);
  return { repo, base: path.join(repo.parent, "clones") };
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

const has = (kind: TickEntry["kind"], cardId?: string) => (all: TickEntry[]) =>
  all.some((e) => e.kind === kind && (cardId === undefined || ("cardId" in e && e.cardId === cardId)));

function of<K extends TickEntry["kind"]>(entries: TickEntry[], kind: K): Extract<TickEntry, { kind: K }>[] {
  return entries.filter((e) => e.kind === kind) as Extract<TickEntry, { kind: K }>[];
}

async function eventsOf(board: BoardService, cardId: string, kind: string): Promise<BoardEvent[]> {
  return (await board.listEvents({ cardId })).filter((e) => e.kind === kind);
}

test("budget 1: a parked card's clone is shelved and the waiting card dispatched in the same tick; retry restores it", async () => {
  const { repo, base } = source();
  const { project, board, engine } = await setup({ stages: STAGES(), gitClone: { repo: repo.dir, base }, workspaceBudget: 1 });
  try {
    const [one, two] = await seedCards(board, [
      { title: "park", stage: "Build" },
      { title: "plain", stage: "Build" },
    ]);
    const e = await engine();
    await tickUntil(e, has("stalled", one.cardId), "stall");
    const waiting = of((await e.tick()).entries, "waiting");
    assert.equal(waiting[0]?.cardId, two.cardId);
    assert.equal(waiting[0]?.rule, "workspace-budget");
    const ws = path.join(base, one.cardId);
    const status = repo.git(["status", "--porcelain=v1"], ws);
    const head = repo.git(["rev-parse", "HEAD"], ws);

    assert.equal((await cli(project.dir, ["park", "1"])).code, 0);
    const tick = (await e.tick()).entries;
    const shelved = of(tick, "shelved");
    assert.deepEqual(shelved, [
      {
        kind: "shelved",
        cardId: one.cardId,
        number: 1,
        stage: "Build",
        path: ws,
        provider: "git-clone",
        store: path.join(base, ".nexus-transit", "shelf.git"),
        changed: 2,
      },
    ]);
    assert.equal(formatEntry(shelved[0]), `shelved    card 1  Build  workspace ${ws} shelved in ${shelved[0].store} (2 uncommitted path(s) kept)`);
    assert.equal(of(tick, "dispatched")[0]?.cardId, two.cardId, tick.map(formatEntry).join("\n"));
    assert.equal(fs.existsSync(ws), false);
    const [event] = await eventsOf(board, one.cardId, "workspace-shelved");
    const payload = event!.payload as Record<string, unknown>;
    assert.equal(event!.needsHuman, false);
    assert.deepEqual(
      { stage: payload.stage, path: payload.path, kind: payload.kind, head: payload.head, changed: payload.changed, changedPaths: payload.changedPaths },
      { stage: "Build", path: ws, kind: "git-clone", head, changed: 2, changedPaths: ["a.txt", "wip.txt"] },
    );
    assert.equal(payload.name, `refs/nexus-transit/shelf/${one.cardId}/`);

    // Card 2 leaves for Done, freeing the place; retry runs card 1 again from its shelf.
    await tickUntil(e, has("advanced", two.cardId), "advance");
    assert.equal((await cli(project.dir, ["mv", "2", "Done", "--yes"])).code, 0);
    await tickUntil(e, has("released", two.cardId), "release");
    const retried = await cli(project.dir, ["retry", "1", "--yes"]);
    assert.equal(retried.code, 0, retried.err);
    assert.ok(
      retried.out.includes(`card 1 is idle in Build; its workspace ${ws} stays shelved in ${payload.store}, and the next tick restores it as it was and runs the stage from the start\n`),
      retried.out,
    );
    const all = await tickUntil(e, has("advanced", one.cardId), "card 1 to advance");
    assert.ok(!has("stalled", one.cardId)(all), all.map(formatEntry).join("\n"));
    assert.equal(repo.git(["rev-parse", "HEAD"], ws), head);
    assert.equal(repo.git(["status", "--porcelain=v1"], ws), status);
    const [unshelved] = await eventsOf(board, one.cardId, "workspace-unshelved");
    assert.deepEqual(
      { ...(unshelved!.payload as Record<string, unknown>), actor: null },
      { stage: "Build", path: ws, kind: "git-clone", store: payload.store, name: payload.name, head, actor: null, source: "dispatch" },
    );
  } finally {
    await board.close();
  }
});

function card(over: Partial<Card> & { cardId: string }): Card {
  return {
    number: 1,
    title: "t",
    stage: "Build",
    status: "parked",
    position: 0,
    archivedAt: null,
    running: false,
    ...over,
  } as Card;
}

test("shelveCandidates passes over every parked card something holds, and cards that are not parked or are being released", async () => {
  const { repo, base } = source();
  const { board, preset } = await setup({ stages: STAGES(), gitClone: { repo: repo.dir, base } });
  await board.close();
  const cards = [
    card({ cardId: "free-b", number: 2, position: 1 }),
    card({ cardId: "free-a", number: 1, position: 0 }),
    card({ cardId: "free-ship", number: 3, stage: "Ship" }),
    card({ cardId: "running", running: true }),
    card({ cardId: "leased" }),
    card({ cardId: "flight" }),
    card({ cardId: "chat" }),
    card({ cardId: "kept" }),
    card({ cardId: "push" }),
    card({ cardId: "archived", archivedAt: 1 }),
    card({ cardId: "stalled", status: "stalled" }),
    card({ cardId: "idle", status: "idle" }),
    card({ cardId: "done", stage: "Done" }),
  ];
  const picked = shelveCandidates({
    preset,
    cards,
    live: [{ cardId: "leased" } as never],
    open: [{ cardId: "kept", kind: WORKSPACE_KEPT }, { cardId: "free-a", kind: "something-else" }],
    chatHeld: new Map([["chat", {} as never]]),
    inFlight: new Set(["flight"]),
    pushPending: new Set(["push"]),
  });
  assert.deepEqual(
    picked.map((c) => c.cardId),
    ["free-a", "free-b", "free-ship"],
  );
});

test("a refused shelve raises workspace-kept once, and the clone keeps its budget place", async () => {
  const { repo, base } = source();
  const { project, board, engine } = await setup({ stages: STAGES(), gitClone: { repo: repo.dir, base }, workspaceBudget: 1 });
  try {
    const [one, two] = await seedCards(board, [
      { title: "stash", stage: "Build" },
      { title: "plain", stage: "Build" },
    ]);
    const e = await engine();
    await tickUntil(e, has("stalled", one.cardId), "stall");
    assert.equal((await cli(project.dir, ["park", "1"])).code, 0);
    const tick = (await e.tick()).entries;
    const ws = path.join(base, one.cardId);
    const kept = of(tick, "kept");
    assert.equal(kept.length, 1);
    assert.equal(kept[0].refusal, "stash");
    assert.ok(fs.existsSync(ws));
    assert.equal(of(tick, "waiting")[0]?.cardId, two.cardId);
    const [event] = await eventsOf(board, one.cardId, "workspace-kept");
    assert.equal(event!.needsHuman, true);
    assert.equal(event!.reason, keptReason({ number: 1, kind: "git-clone", path: ws, stage: "Build", message: kept[0].message, during: "shelve" }));
    assert.match(event!.reason!, /was kept when it was parked in Build: .*the next pass shelves it again\.$/);
    assert.equal((event!.payload as Record<string, unknown>).during, "shelve");
    // The open item keeps the card out of the pass: no second raise.
    const next = (await e.tick()).entries;
    assert.equal(of(next, "kept").length, 0);
    assert.equal((await eventsOf(board, one.cardId, "workspace-kept")).length, 1);
    assert.equal(of(next, "waiting")[0]?.cardId, two.cardId);
  } finally {
    await board.close();
  }
});

test("a parked card in a release_workspace stage is torn down by the release pass, not shelved", async () => {
  const { repo, base } = source();
  const { project, board, engine } = await setup({ stages: STAGES(), gitClone: { repo: repo.dir, base } });
  try {
    const [one] = await seedCards(board, [{ title: "plain", stage: "Build" }]);
    const e = await engine();
    await tickUntil(e, has("advanced", one.cardId), "advance");
    // Moved to Done and parked there before any tick sees it.
    assert.equal((await cli(project.dir, ["mv", "1", "Done", "--yes"])).code, 0);
    assert.equal((await cli(project.dir, ["park", "1"])).code, 0);
    assert.equal((await board.getCard(one.cardId)).status, "parked");
    const all = (await e.tick()).entries;
    assert.equal(of(all, "shelved").length, 0, all.map(formatEntry).join("\n"));
    assert.equal(of(all, "released")[0]?.cardId, one.cardId, all.map(formatEntry).join("\n"));
    assert.equal(fs.existsSync(path.join(base, ".nexus-transit", "shelf", `${one.cardId}.json`)), false);
    assert.equal(fs.existsSync(path.join(base, one.cardId)), false);
  } finally {
    await board.close();
  }
});

test("with no git-clone provider, or no parked card, the shelve pass asks no provider anything", async () => {
  const tmp = await setup({ stages: STAGES() });
  try {
    await seedCards(tmp.board, [{ title: "plain", stage: "Build" }]);
    await tmp.board.write((tx) => {
      const [c] = tx.listCards();
      tx.setCardStatus(c!.cardId, "parked");
    });
    let asked = 0;
    const entries = await shelveWorkspaces({
      board: tmp.board,
      preset: tmp.preset,
      providerFor: async () => {
        asked += 1;
        return null;
      },
      actor: "test",
      inFlight: new Set(),
    });
    assert.deepEqual(entries, []);
    assert.equal(asked, 0);
  } finally {
    await tmp.board.close();
  }

  const { repo, base } = source();
  const clone = await setup({ stages: STAGES(), gitClone: { repo: repo.dir, base } });
  try {
    await seedCards(clone.board, [{ title: "plain", stage: "Build" }]);
    let asked = 0;
    const entries = await shelveWorkspaces({
      board: clone.board,
      preset: clone.preset,
      providerFor: async () => {
        asked += 1;
        return null;
      },
      actor: "test",
      inFlight: new Set(),
    });
    assert.deepEqual(entries, []);
    assert.equal(asked, 0);
  } finally {
    await clone.board.close();
  }
});
