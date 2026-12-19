// A visit's first dispatch into a git workspace records where the card entered
// the stage (`workspace-entered`), before anything runs there: the commit a
// rerun of the stage resets to. Real git for the git-clone provider; the
// launcher is in process.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardEvent, type BoardService, type Transition } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import {
  createTickEngine,
  dispatchedInVisit,
  entryAfterCrossing,
  entryRestore,
  formatEntry,
  rerunVisit,
  visitEntryTransition,
  STAGE_ENTRY_EVENT,
  stageEntryOf,
  type TickEngine,
  type TickEntry,
} from "../src/transit/run/index.js";
import { createWorkspaceProvider } from "../src/transit/workspace/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { makeRepo } from "./support/gitRepo.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProjectSpec, type StageSpec } from "./support/transitRun.js";

// Every git in this process, the provider's and the test's, runs without the user's own config.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-stage-entry-git-")));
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

const STAGES: StageSpec[] = [
  { name: "Backlog", roster: null },
  { name: "Work", reverseUnattended: true },
  { name: "Done", roster: null },
];

interface Setup {
  board: BoardService;
  preset: Preset;
  launcher: FakeLauncher;
  engine: (opts?: { workspace?: typeof createWorkspaceProvider }) => Promise<TickEngine>;
  repo: ReturnType<typeof makeRepo>;
}

async function setup(spec: Partial<RunProjectSpec> = {}, onLaunch?: NonNullable<Parameters<typeof fakeLauncher>[0]>["onLaunch"]): Promise<Setup> {
  const repo = makeRepo("stage-entry");
  made.push(repo.parent);
  const project = makeRunProject({ stages: STAGES, gitClone: { repo: repo.dir, base: path.join(repo.parent, "clones") }, ...spec });
  made.push(project.dir, project.workspaceRoot);
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const launcher = fakeLauncher(onLaunch === undefined ? {} : { onLaunch });
  const engine = (opts: { workspace?: typeof createWorkspaceProvider } = {}) =>
    createTickEngine({
      board,
      preset,
      projectDir: project.dir,
      launcher,
      reports: NO_REPORT_STORE,
      daemonId: dmn(1),
      preflight: PASSING_PREFLIGHT,
      ...(opts.workspace === undefined ? {} : { workspace: opts.workspace }),
    });
  return { board, preset, launcher, engine, repo };
}

async function eventsOf(board: BoardService, cardId: string, kind: string): Promise<BoardEvent[]> {
  return (await board.listEvents({ cardId })).filter((e) => e.kind === kind);
}

function of<K extends TickEntry["kind"]>(entries: TickEntry[], kind: K): Extract<TickEntry, { kind: K }>[] {
  return entries.filter((e) => e.kind === kind) as Extract<TickEntry, { kind: K }>[];
}

test("a dispatch on git-clone records HEAD before the launch, before card-claimed, even though the run commits at once", async () => {
  let commitInRun = (_workdir: string): void => {};
  const s = await setup({}, (request) => {
    if ("workdir" in request && request.workdir !== null) commitInRun(request.workdir);
  });
  let runs = 0;
  commitInRun = (workdir) => {
    runs += 1;
    fs.writeFileSync(path.join(workdir, "run.txt"), `run ${runs}\n`);
    s.repo.git(["add", "run.txt"], workdir);
    s.repo.git(["commit", "-qm", "the run's commit"], workdir);
  };
  try {
    const [card] = await seedCards(s.board, [{ title: "one", stage: "Work" }]);
    const engine = await s.engine();
    const entries = (await engine.tick()).entries;
    const [dispatched] = of(entries, "dispatched");
    assert.ok(dispatched, entries.map(formatEntry).join("\n"));
    const ws = dispatched.workspace!;
    const base = s.repo.git(["rev-parse", "HEAD"]);
    assert.notEqual(s.repo.git(["rev-parse", "HEAD"], ws), base, "the run committed");

    const events = await s.board.listEvents({ cardId: card.cardId });
    const entered = events.filter((e) => e.kind === STAGE_ENTRY_EVENT);
    assert.equal(entered.length, 1);
    assert.equal(entered[0].needsHuman, false);
    assert.deepEqual(entered[0].payload, {
      stage: "Work",
      track: "Work",
      visit: 1,
      workspace: ws,
      kind: "git-clone",
      commit: base,
      dirty: 0,
      dirtyPaths: [],
      untrusted: null,
      snapshot: null,
      snapshotRef: null,
      snapshotError: null,
    });
    const claimedAt = events.findIndex((e) => e.kind === "card-claimed");
    assert.ok(claimedAt > events.indexOf(entered[0]), "workspace-entered precedes card-claimed");
    assert.equal(stageEntryOf(events, { stage: "Work", visit: 1, workspace: ws })?.commit, base);

    // A second dispatch in the same visit (the run failed, a person set it idle) writes none.
    s.launcher.end(0, { exitCode: 1 });
    await engine.whenAnyRunEnds();
    await engine.tick();
    await s.board.write((tx) => tx.setCardStatus(card.cardId, "idle"));
    const again = (await engine.tick()).entries;
    assert.equal(of(again, "dispatched").length, 1, again.map(formatEntry).join("\n"));
    assert.equal(s.launcher.launches.length, 2);
    assert.equal((await eventsOf(s.board, card.cardId, STAGE_ENTRY_EVENT)).length, 1);
    s.launcher.endAll();
    await engine.whenAnyRunEnds();
    await engine.tick();
  } finally {
    await s.board.close();
  }
});

/** A git-clone provider factory that records every `entryPoint` options argument. */
function recordingEntryPoints(seen: unknown[]): typeof createWorkspaceProvider {
  return async (spec, ctx) => {
    const real = await createWorkspaceProvider(spec, ctx);
    if (real === null) return null;
    return Object.assign(Object.create(Object.getPrototypeOf(real)) as typeof real, real, {
      entryPoint: (h: Parameters<typeof real.entryPoint>[0], o: Parameters<typeof real.entryPoint>[1]) => {
        seen.push(o);
        return real.entryPoint(h, o);
      },
    });
  };
}

function snapshotRefs(s: Setup, ws: string): string[] {
  return s.repo
    .git(["for-each-ref", "--format=%(refname)", "refs/worktree/transit/"], ws)
    .split("\n")
    .filter((r) => r !== "");
}

test("a card entering with uncommitted work records the count and the paths, sorted, and saves them before card-claimed", async () => {
  let launches = 0;
  const s = await setup({}, () => {
    launches += 1;
  });
  try {
    const [card] = await seedCards(s.board, [{ title: "dirty", stage: "Work" }]);
    // The card's clone exists already, as an earlier stage left it.
    const provider = await createWorkspaceProvider(
      { type: "git-clone", config: { repo: s.repo.dir, base: path.join(s.repo.parent, "clones") } },
      { projectDir: s.repo.dir },
    );
    const { handle } = await provider!.provision({ cardId: card.cardId, stage: "Design" });
    fs.writeFileSync(path.join(handle.path, "z.md"), "z\n");
    fs.appendFileSync(path.join(handle.path, "a.txt"), "more\n");
    const seen: unknown[] = [];
    const engine = await s.engine({ workspace: recordingEntryPoints(seen) });
    await engine.tick();
    assert.deepEqual(seen, [{ keep: { address: "Work", visit: 1 } }]);
    const events = await s.board.listEvents({ cardId: card.cardId });
    const entered = events.find((e) => e.kind === STAGE_ENTRY_EVENT)!;
    const payload = entered.payload as { dirty: number; dirtyPaths: string[]; snapshot: string; snapshotRef: string; snapshotError: null };
    assert.equal(payload.dirty, 2);
    assert.deepEqual(payload.dirtyPaths, ["a.txt", "z.md"]);
    assert.match(payload.snapshot, /^[0-9a-f]{40}([0-9a-f]{24})?$/);
    assert.equal(payload.snapshotRef, `refs/worktree/transit/entry/${card.cardId}/1/Work/${payload.snapshot}`);
    assert.equal(payload.snapshotError, null);
    assert.ok(events.findIndex((e) => e.kind === "card-claimed") > events.indexOf(entered), "workspace-entered precedes card-claimed");
    assert.deepEqual(snapshotRefs(s, handle.path), [payload.snapshotRef]);
    assert.equal(launches, 1);

    // A second dispatch in the same visit writes no event and saves nothing more.
    s.launcher.end(0, { exitCode: 1 });
    await engine.whenAnyRunEnds();
    await engine.tick();
    await s.board.write((tx) => tx.setCardStatus(card.cardId, "idle"));
    await engine.tick();
    assert.equal(launches, 2);
    assert.equal(seen.length, 1);
    assert.equal((await eventsOf(s.board, card.cardId, STAGE_ENTRY_EVENT)).length, 1);
    assert.deepEqual(snapshotRefs(s, handle.path), [payload.snapshotRef]);
    s.launcher.endAll();
    await engine.whenAnyRunEnds();
    await engine.tick();
  } finally {
    await s.board.close();
  }
});

test("an index with unmerged paths records why nothing was saved, and the run still launches", async () => {
  const s = await setup();
  try {
    const [card] = await seedCards(s.board, [{ title: "conflict", stage: "Work" }]);
    const provider = await createWorkspaceProvider(
      { type: "git-clone", config: { repo: s.repo.dir, base: path.join(s.repo.parent, "clones") } },
      { projectDir: s.repo.dir },
    );
    const { handle } = await provider!.provision({ cardId: card.cardId, stage: "Design" });
    const ws = handle.path;
    s.repo.git(["checkout", "-q", "-b", "side"], ws);
    fs.writeFileSync(path.join(ws, "a.txt"), "side\n");
    s.repo.git(["commit", "-qam", "side"], ws);
    s.repo.git(["checkout", "-q", `transit/${card.cardId}`], ws);
    fs.writeFileSync(path.join(ws, "a.txt"), "main\n");
    s.repo.git(["commit", "-qam", "main"], ws);
    assert.throws(() => s.repo.git(["merge", "-q", "side"], ws));

    const engine = await s.engine();
    await engine.tick();
    const [entered] = await eventsOf(s.board, card.cardId, STAGE_ENTRY_EVENT);
    const payload = entered.payload as { dirty: number; snapshot: null; snapshotRef: null; snapshotError: string };
    assert.ok(payload.dirty > 0);
    assert.equal(payload.snapshot, null);
    assert.equal(payload.snapshotRef, null);
    assert.equal(payload.snapshotError, "the index has unmerged paths: a.txt");
    assert.equal(s.launcher.launches.length, 1);
    assert.deepEqual(snapshotRefs(s, ws), []);
    s.launcher.endAll();
    await engine.whenAnyRunEnds();
    await engine.tick();
  } finally {
    await s.board.close();
  }
});

test("a tmpdir workspace writes no workspace-entered", async () => {
  const project = makeRunProject({ stages: STAGES });
  made.push(project.dir, project.workspaceRoot);
  const board = await openBoard({ projectDir: project.dir });
  try {
    const launcher = fakeLauncher();
    const engine = await createTickEngine({
      board,
      preset: await loadTestPreset(project.presetFile),
      projectDir: project.dir,
      launcher,
      reports: NO_REPORT_STORE,
      daemonId: dmn(1),
      preflight: PASSING_PREFLIGHT,
    });
    const [card] = await seedCards(board, [{ title: "tmp", stage: "Work" }]);
    assert.equal(of((await engine.tick()).entries, "dispatched").length, 1);
    assert.deepEqual(await eventsOf(board, card.cardId, STAGE_ENTRY_EVENT), []);
    assert.equal((await eventsOf(board, card.cardId, "card-claimed")).length, 1);
    launcher.endAll();
    await engine.whenAnyRunEnds();
    await engine.tick();
  } finally {
    await board.close();
  }
});

test("an entry point that cannot be read stalls the claim with the reason and launches nothing", async () => {
  const s = await setup();
  try {
    const [card] = await seedCards(s.board, [{ title: "broken", stage: "Work" }]);
    const workspace: typeof createWorkspaceProvider = async (spec, ctx) => {
      const real = await createWorkspaceProvider(spec, ctx);
      if (real === null) return null;
      return Object.assign(Object.create(Object.getPrototypeOf(real)) as typeof real, real, {
        entryPoint: async () => {
          throw new Error("boom");
        },
      });
    };
    const engine = await s.engine({ workspace });
    const entries = (await engine.tick()).entries;
    const reason = "the workspace's entry point could not be read: boom";
    assert.deepEqual(
      of(entries, "stalled").map((e) => e.reason),
      [reason],
      entries.map(formatEntry).join("\n"),
    );
    assert.equal(s.launcher.launches.length, 0);
    assert.equal((await s.board.getCard(card.cardId)).status, "stalled");
    assert.deepEqual(await eventsOf(s.board, card.cardId, STAGE_ENTRY_EVENT), []);
    assert.deepEqual(await eventsOf(s.board, card.cardId, "card-claimed"), []);
    assert.deepEqual(await s.board.liveLeases(), []);
  } finally {
    await s.board.close();
  }
});

// ── Pure ────────────────────────────────────────────────────────────────────

let seq = 0;
function ev(kind: string, payload: unknown): BoardEvent {
  seq += 1;
  return { eventId: `evt_${String(seq).padStart(4, "0")}`, boardId: "brd", cardId: "crd", kind, name: null, payload, needsHuman: false, reason: null, at: seq, actor: null, actorReason: null };
}

function entered(over: Record<string, unknown>): BoardEvent {
  return ev(STAGE_ENTRY_EVENT, {
    stage: "Work",
    track: "Work",
    visit: 1,
    workspace: "/w/c",
    kind: "git-clone",
    commit: "a".repeat(40),
    dirty: 0,
    dirtyPaths: [],
    untrusted: null,
    ...over,
  });
}

test("stageEntryOf: the earliest event of the stage, visit and workspace, across tracks; malformed payloads skipped", () => {
  const events = [
    entered({ commit: "bad", visit: "1" }),
    entered({ dirty: -1 }),
    ev(STAGE_ENTRY_EVENT, null),
    entered({ stage: "Design", commit: "d".repeat(40) }),
    entered({ visit: 2, commit: "2".repeat(40) }),
    entered({ workspace: "/w/other", commit: "o".repeat(40) }),
    entered({ track: "Work.b", commit: "b".repeat(40), dirty: null, untrusted: "refused" }),
    entered({ track: "Work.a", commit: "c".repeat(40) }),
  ];
  const first = stageEntryOf(events, { stage: "Work", visit: 1, workspace: "/w/c" });
  assert.ok(first !== null);
  assert.equal(first.track, "Work.b");
  assert.equal(first.commit, "b".repeat(40));
  assert.equal(first.dirty, null);
  assert.equal(first.untrusted, "refused");
  assert.equal(first.eventId, events[6].eventId);
  assert.equal(stageEntryOf(events, { stage: "Work", visit: 2, workspace: "/w/c" })?.commit, "2".repeat(40));
  assert.equal(stageEntryOf(events, { stage: "Work", visit: 3, workspace: "/w/c" }), null);
  assert.equal(stageEntryOf(events, { stage: "Review", visit: 1, workspace: "/w/c" }), null);
});

// 14398e39: `rerun --from-main` re-records the visit's entry at the new base; a later rerun of the visit resets there.
test("stageEntryOf returns the later of two matching entries when rerun --from-main wrote it; else the earliest", () => {
  const engine = entered({ commit: "e".repeat(40), dirty: 1, dirtyPaths: ["x"] });
  const track = entered({ track: "Work.b", commit: "b".repeat(40) });
  const other = entered({ stage: "Review", commit: "r".repeat(40) });
  const rerun = entered({ commit: "f".repeat(40), source: "rerun-from-main", snapshot: null, snapshotRef: null, snapshotError: null });
  const again = entered({ commit: "9".repeat(40), source: "rerun-from-main", snapshot: null, snapshotRef: null, snapshotError: null });
  const q = { stage: "Work", visit: 1, workspace: "/w/c" };
  const later = stageEntryOf([engine, other, rerun], q);
  assert.equal(later?.eventId, rerun.eventId);
  assert.equal(later?.commit, "f".repeat(40));
  assert.equal(later?.dirty, 0);
  assert.equal(stageEntryOf([engine, rerun, track, again], q)?.eventId, again.eventId);
  assert.equal(stageEntryOf([engine, rerun, track], q)?.eventId, rerun.eventId);
  assert.equal(stageEntryOf([engine, track, other], q)?.eventId, engine.eventId);
  assert.equal(stageEntryOf([rerun], { ...q, visit: 2 }), null);
});

// ff37ed6b: a `fetch: every_run` provider makes a new clone for every run, and the engine records each one.
test("stageEntryOf returns the latest every-run entry over an earlier plain one", () => {
  const plain = entered({ commit: "e".repeat(40) });
  const first = entered({ commit: "1".repeat(40), source: "every-run", startPoint: "main", replaced: null });
  const second = entered({ commit: "2".repeat(40), source: "every-run", startPoint: "main", replaced: "1".repeat(40) });
  const q = { stage: "Work", visit: 1, workspace: "/w/c" };
  assert.equal(stageEntryOf([plain, first, second], q)?.eventId, second.eventId);
  assert.equal(stageEntryOf([plain, first, second], q)?.commit, "2".repeat(40));
  assert.equal(stageEntryOf([plain, first], q)?.eventId, first.eventId);
  assert.equal(stageEntryOf([plain, entered({ commit: "3".repeat(40) })], q)?.eventId, plain.eventId, "plain entries keep the earliest");
});

test("stageEntryOf reads the snapshot keys; entryRestore: clean, restorable, unrestorable", () => {
  const id = "e".repeat(40);
  const ref = `refs/worktree/transit/entry/crd/1/Work/${id}`;
  const read = (over: Record<string, unknown>) => stageEntryOf([entered(over)], { stage: "Work", visit: 1, workspace: "/w/c" })!;
  const saved = read({ dirty: 2, dirtyPaths: ["a", "b"], snapshot: id, snapshotRef: ref, snapshotError: null });
  assert.deepEqual([saved.snapshot, saved.snapshotRef, saved.snapshotError], [id, ref, null]);
  assert.equal(entryRestore(saved), "restorable");
  const old = read({ dirty: 2, dirtyPaths: ["a", "b"] });
  assert.deepEqual([old.snapshot, old.snapshotRef, old.snapshotError], [null, null, null]);
  assert.equal(entryRestore(old), "unrestorable");
  const failed = read({ dirty: 2, snapshot: null, snapshotRef: null, snapshotError: "boom" });
  assert.equal(failed.snapshotError, "boom");
  assert.equal(entryRestore(failed), "unrestorable");
  assert.equal(entryRestore(read({ dirty: 2, snapshot: id, snapshotRef: null })), "unrestorable");
  assert.equal(entryRestore(read({ dirty: 0, snapshot: null, snapshotRef: null, snapshotError: null })), "clean");
  assert.equal(entryRestore(read({ dirty: null, untrusted: "no" })), "unrestorable");
});

test("dispatchedInVisit: a card-claimed of the stage or one of its tracks, in that visit", () => {
  const events = [
    ev("card-claimed", { track: "Work.a", visit: 1 }),
    ev("card-claimed", { track: "Workshop", visit: 2 }),
    ev("card-claimed", { track: "Review", visit: 3 }),
    ev("card-stalled", { track: "Work", visit: 3 }),
  ];
  assert.equal(dispatchedInVisit(events, { stage: "Work", visit: 1 }), true);
  assert.equal(dispatchedInVisit(events, { stage: "Work", visit: 2 }), false, "Workshop is not a track of Work");
  assert.equal(dispatchedInVisit(events, { stage: "Work", visit: 3 }), false);
  assert.equal(dispatchedInVisit([], { stage: "Work", visit: 1 }), false);
});

// ── Backward moves and reruns ───────────────────────────────────────────────

const ORDER = ["Design", "Work", "Review", "Publish", "Done"];

let tseq = 0;
function tr(fromStage: string | null, toStage: string, outcome: Transition["outcome"] = "advanced", fromTrack: string | null = null): Transition {
  tseq += 1;
  return {
    transitionId: `trn_${tseq}`,
    cardId: "crd",
    fromStage,
    fromTrack,
    toStage,
    toTrack: null,
    outcome,
    exit: outcome === "routed" ? "return_to" : null,
    reportId: null,
    sessionId: null,
    formationId: null,
    scriptId: null,
    actor: "test",
    at: 1,
  } as Transition;
}

const claimed = (track: string, visit: number) => ev("card-claimed", { track, visit });
const sha = (c: string) => c.repeat(40);

test("entryAfterCrossing: the first entry since the card's latest crossing beyond the target, by visit numbers", () => {
  // S1: Design → Work → Review → Publish → Done; back to Work resets to Review's entry.
  const straight = [tr("Design", "Work"), tr("Work", "Review"), tr("Review", "Publish"), tr("Publish", "Done")];
  const s1 = [
    entered({ stage: "Work", track: "Work", visit: 1, commit: sha("d") }),
    claimed("Work", 1),
    entered({ stage: "Review", track: "Review", visit: 1, commit: sha("w") }),
    claimed("Review", 1),
    entered({ stage: "Publish", track: "Publish", visit: 1, commit: sha("r") }),
    claimed("Publish", 1),
  ];
  const card = { stage: "Done" };
  const toWork = entryAfterCrossing(card, straight, s1, { stages: ORDER, target: "Work", workspace: "/w/c" });
  assert.equal(toWork.entry?.commit, sha("w"));
  assert.equal(toWork.entry?.stage, "Review");
  assert.equal(toWork.dispatched, true);
  assert.equal(toWork.claimedStage, "Review");
  assert.equal(entryAfterCrossing(card, straight, s1, { stages: ORDER, target: "Design", workspace: "/w/c" }).entry?.commit, sha("d"));
  assert.equal(entryAfterCrossing(card, straight, s1, { stages: ORDER, target: "Work", workspace: "/w/other" }).entry, null);

  // S3: a skipped stage. Review's old entry is before the crossing (Work → Publish).
  const skipped = [tr("Design", "Work"), tr("Work", "Review"), tr("Review", "Work", "reversed"), tr("Work", "Publish", "manual")];
  const s3 = [
    entered({ stage: "Work", visit: 1, commit: sha("d") }),
    claimed("Work", 1),
    entered({ stage: "Review", track: "Review", visit: 1, commit: sha("1") }),
    claimed("Review", 1),
    entered({ stage: "Work", visit: 2, commit: sha("1") }),
    claimed("Work", 2),
    entered({ stage: "Publish", track: "Publish", visit: 1, commit: sha("2") }),
    claimed("Publish", 1),
  ];
  const s3Work = entryAfterCrossing({ stage: "Publish" }, skipped, s3, { stages: ORDER, target: "Work", workspace: "/w/c" });
  assert.equal(s3Work.entry?.stage, "Publish");
  assert.equal(s3Work.entry?.commit, sha("2"));

  // A return loop: Work 1 → Review 1 → routed to Work 2 → Review 2. Back to Work: Review visit 2's entry.
  const loop = [tr("Design", "Work"), tr("Work", "Review"), tr("Review", "Work", "routed"), tr("Work", "Review")];
  const loopEvents = [
    entered({ stage: "Review", track: "Review", visit: 1, commit: sha("1") }),
    claimed("Review", 1),
    entered({ stage: "Review", track: "Review", visit: 2, commit: sha("2") }),
    claimed("Review", 2),
  ];
  assert.equal(entryAfterCrossing({ stage: "Review" }, loop, loopEvents, { stages: ORDER, target: "Work", workspace: "/w/c" }).entry?.commit, sha("2"));

  // Origin beyond the target: a card made in Review counts from visit 1.
  const made = [entered({ stage: "Review", track: "Review", visit: 1, commit: sha("o") })];
  assert.equal(entryAfterCrossing({ stage: "Review" }, [], made, { stages: ORDER, target: "Work", workspace: "/w/c" }).entry?.commit, sha("o"));
  assert.equal(
    entryAfterCrossing({ stage: "Publish" }, [tr("Review", "Publish")], made, { stages: ORDER, target: "Work", workspace: "/w/c" }).entry?.commit,
    sha("o"),
  );

  // A malformed payload is skipped.
  const malformed = [entered({ stage: "Review", track: "Review", commit: "" }), entered({ stage: "Review", track: "Review", commit: sha("m") })];
  assert.equal(entryAfterCrossing({ stage: "Review" }, [tr("Work", "Review")], malformed, { stages: ORDER, target: "Work", workspace: "/w/c" }).entry?.commit, sha("m"));

  // A card not beyond the target: nothing.
  assert.deepEqual(entryAfterCrossing({ stage: "Work" }, [tr("Design", "Work")], s1, { stages: ORDER, target: "Review", workspace: "/w/c" }), {
    entry: null,
    dispatched: false,
    claimedStage: null,
  });

  // Dispatched with no entry.
  const legacy = entryAfterCrossing({ stage: "Review" }, [tr("Work", "Review")], [claimed("Review.x", 1)], { stages: ORDER, target: "Work", workspace: "/w/c" });
  assert.deepEqual(legacy, { entry: null, dispatched: true, claimedStage: "Review" });

  // A claim since the crossing ahead of the first entry: that run's commits sit below the entry, so the entry is not used.
  const early = [claimed("Review", 1), entered({ stage: "Publish", track: "Publish", visit: 1, commit: sha("p") }), claimed("Publish", 1)];
  const ts = [tr("Work", "Review"), tr("Review", "Publish")];
  assert.deepEqual(entryAfterCrossing({ stage: "Publish" }, ts, early, { stages: ORDER, target: "Work", workspace: "/w/c" }), {
    entry: null,
    dispatched: true,
    claimedStage: "Review",
  });
  // ... unless that run worked in another workspace.
  const elsewhere = entryAfterCrossing({ stage: "Publish" }, ts, early, { stages: ORDER, target: "Work", workspace: "/w/c", runsIn: (a) => a !== "Review" });
  assert.equal(elsewhere.entry?.commit, sha("p"));
  assert.equal(elsewhere.claimedStage, "Publish");
});

test("visitEntryTransition: the transition that began a visit; null for the origin visit and for a visit that never was", () => {
  const ts = [tr("Design", "Work"), tr("Work", "Review"), tr("Review", "Work", "routed", null), tr("Work", "Work", "routed")];
  assert.equal(visitEntryTransition({ stage: "Work" }, ts, "Work", 1), ts[0]);
  assert.equal(visitEntryTransition({ stage: "Work" }, ts, "Work", 2), ts[2]);
  assert.equal(visitEntryTransition({ stage: "Work" }, ts, "Work", 3), ts[3]);
  assert.equal(visitEntryTransition({ stage: "Work" }, ts, "Work", 4), null);
  assert.equal(visitEntryTransition({ stage: "Work" }, ts, "Design", 1), null, "the origin");
  assert.equal(visitEntryTransition({ stage: "Work" }, [], "Work", 1), null, "made in Work");
  assert.equal(visitEntryTransition({ stage: "Work" }, ts, "Publish", 1), null);
});

test("rerunVisit: the current visit when it dispatched, else the visit a backward move came back from, else none", () => {
  const stages = ORDER;
  // Rule 1: the current visit dispatched (a claim, or an entry the claim never followed).
  const one = [tr("Design", "Work")];
  assert.equal(rerunVisit({ stage: "Work" }, one, [claimed("Work", 1)], { stages, stage: "Work" }), 1);
  assert.equal(rerunVisit({ stage: "Work" }, one, [entered({ visit: 1 })], { stages, stage: "Work" }), 1);
  assert.equal(rerunVisit({ stage: "Work" }, one, [], { stages, stage: "Work" }), null);

  // Rule 2 (S2): back by mv from Done; visit 2 has not dispatched, visit 1 did.
  const back = [tr("Design", "Work"), tr("Work", "Review"), tr("Review", "Publish"), tr("Publish", "Done"), tr("Done", "Work", "reversed")];
  assert.equal(rerunVisit({ stage: "Work" }, back, [claimed("Work", 1), claimed("Review", 1)], { stages, stage: "Work" }), 1);
  // S8 (d): rule 2 holds on a claim alone; the entry check then refuses.
  assert.equal(rerunVisit({ stage: "Work" }, back, [claimed("Work", 1)], { stages, stage: "Work" }), 1);
  // Visit 1 never dispatched either.
  assert.equal(rerunVisit({ stage: "Work" }, back, [claimed("Review", 1)], { stages, stage: "Work" }), null);

  // S8 (a): the current visit after the move dispatched.
  const backThenRan = [claimed("Work", 1), claimed("Work", 2)];
  assert.equal(rerunVisit({ stage: "Work" }, back, backThenRan, { stages, stage: "Work" }), 2);

  // S8 (b): a routed return has not dispatched; Review's work sits above visit 1.
  const routed = [tr("Design", "Work"), tr("Work", "Review"), tr("Review", "Work", "routed")];
  assert.equal(rerunVisit({ stage: "Work" }, routed, [claimed("Work", 1)], { stages, stage: "Work" }), null);

  // S8 (c): an earlier move back past Work already undid visit 1.
  const undone = [tr("Design", "Work"), tr("Work", "Design", "reversed"), tr("Design", "Review", "manual"), tr("Review", "Work", "reversed")];
  assert.equal(rerunVisit({ stage: "Work" }, undone, [claimed("Work", 1)], { stages, stage: "Work" }), null);

  // Fan-out tracks count for their stage.
  assert.equal(rerunVisit({ stage: "Work" }, back, [claimed("Work.a", 1)], { stages, stage: "Work" }), 1);
});
