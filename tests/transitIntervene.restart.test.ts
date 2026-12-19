// `restart <card> <stage>`: one intervention sends the card back to an earlier
// stage, runs the reverse of each stage it passes, resets the target stage's
// git workspace to the current tip of its start point (which becomes the base),
// records every commit it dropped in `card-restarted`, and leaves the card idle
// at the target with a `manual` transition, so the next tick enters the target
// at the new base and no plain rerun can go back to the old one. Refuses, with
// nothing changed, whatever would drop earlier stages' work. Real git.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardEvent, type BoardService, type StoredCard } from "../src/transit/board/index.js";
import { defaultRunScript } from "../src/transit/intervene/context.js";
import type { InterventionPlan } from "../src/transit/intervene/plan.js";
import { RESTART_COMMITS_RECORDED, restartTx } from "../src/transit/intervene/writes.js";
import { createTickEngine, keptBranchOf, resumesFromRemote, type TickEngine } from "../src/transit/run/index.js";
import {
  createWorkspaceProvider,
  type WorkspaceContext,
  type WorkspaceHandle,
  type WorkspaceProvider,
  type WorkspaceProviderSpec,
} from "../src/transit/workspace/index.js";
import { deleteRecord } from "../src/transit/workspace/records.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { cli, patchPreset, plantEntry, produce, setStageKeys, snapshot } from "./support/intervene.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { plantLease } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProject, type StageSpec } from "./support/transitRun.js";

// The engine's provider and its scripts run git with this process's environment: keep the user's config out.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-restart-git-")));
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

const PR_PLAN_LINE = "Nexus does not close or change the card's pull request; a reverse script of the preset or a person does that.";
const PR_DONE = "Nexus did not close the card's pull request; a reverse script of the preset or a person does that.";

interface World {
  repo: TestRepo;
  p: RunProject;
  board: BoardService;
  card: StoredCard;
  spec: WorkspaceProviderSpec;
  provider: WorkspaceProvider;
  handle: WorkspaceHandle;
  /** The clone's base: the checkout's HEAD when it was made. */
  base: string;
  /** The clone's records directory. */
  root: string;
  workspace: (s: WorkspaceProviderSpec, ctx: WorkspaceContext) => ReturnType<typeof createWorkspaceProvider>;
  /** Commits `file` on the card's branch in the clone. */
  commit: (file: string, subject: string) => string;
  /** Commits `file` on the source checkout's HEAD branch. */
  main: (file: string, subject: string) => string;
  engine: () => Promise<TickEngine>;
}

const DEFAULT_STAGES: StageSpec[] = [
  { name: "Plan" },
  { name: "Build", script: true, reverseUnattended: true },
  { name: "Ship", script: true, reverseUnattended: true },
  { name: "Done", roster: null, advanceOn: "manual" },
];

/** Plan → Build → Ship → Done (default), a git-clone of a real repository without `fetch`, and the card made in `madeIn` with its clone. */
async function world(name: string, opts: { stages?: StageSpec[]; madeIn?: string } = {}): Promise<World> {
  const repo = makeRepo(name);
  made.push(repo.parent);
  const clones = path.join(repo.parent, "clones");
  const p = makeRunProject({ stages: opts.stages ?? DEFAULT_STAGES, gitClone: { repo: repo.dir, base: clones } });
  made.push(p.dir, p.workspaceRoot);
  const spec: WorkspaceProviderSpec = { type: "git-clone", config: { repo: repo.dir, base: clones } };
  const workspace = (s: WorkspaceProviderSpec, ctx: WorkspaceContext) => createWorkspaceProvider(s, { ...ctx, env: repo.env });
  const board = await openBoard({ projectDir: p.dir });
  const madeIn = opts.madeIn ?? (opts.stages ?? DEFAULT_STAGES)[0].name;
  const [card] = await seedCards(board, [{ title: "Rate limits", stage: madeIn }]);
  const provider = (await workspace(spec, { projectDir: p.dir }))!;
  const { handle } = await provider.provision({ cardId: card.cardId, stage: madeIn });
  const base = repo.git(["rev-parse", "HEAD"], handle.path);
  const commitIn = (cwd: string) => (file: string, subject: string) => {
    fs.writeFileSync(path.join(cwd, file), `${file}\n`);
    repo.git(["add", file], cwd);
    repo.git(["commit", "-qm", subject], cwd);
    return repo.git(["rev-parse", "HEAD"], cwd);
  };
  const engine = async () =>
    createTickEngine({
      board,
      preset: await loadTestPreset(p.presetFile),
      projectDir: p.dir,
      launcher: fakeLauncher(),
      reports: NO_REPORT_STORE,
      daemonId: dmn(1),
      preflight: PASSING_PREFLIGHT,
      workspace,
    });
  return {
    repo,
    p,
    board,
    card,
    spec,
    provider,
    handle,
    base,
    root: path.dirname(handle.path),
    workspace,
    commit: commitIn(handle.path),
    main: commitIn(repo.dir),
    engine,
  };
}

async function advance(board: BoardService, cardId: string, from: string, to: string): Promise<void> {
  await board.write((tx) => {
    tx.moveCard(cardId, { stage: to });
    tx.recordTransition({ cardId, fromStage: from, toStage: to, outcome: "advanced", actor: "test" });
  });
}

async function stall(board: BoardService, cardId: string): Promise<void> {
  await board.write((tx) => {
    tx.setCardStatus(cardId, "stalled");
    tx.appendEvent({ cardId, kind: "card-stalled", needsHuman: true, reason: "pull request conflicts with main" });
  });
}

function head(w: World): string {
  return w.repo.git(["rev-parse", "HEAD"], w.handle.path);
}

function branchOf(w: World): string {
  return w.repo.git(["symbolic-ref", "HEAD"], w.handle.path);
}

async function baseCommit(w: World): Promise<string | undefined> {
  return (await w.provider.describe(w.handle)).detail.baseCommit;
}

async function events(w: World, kind?: string): Promise<BoardEvent[]> {
  const all = await w.board.listEvents({ cardId: w.card.cardId });
  return kind === undefined ? all : all.filter((e) => e.kind === kind);
}

function payloadOf(e: BoardEvent | undefined): Record<string, unknown> {
  assert.ok(e !== undefined, "no such event");
  return e.payload as Record<string, unknown>;
}

/**
 * The card's history up to a stall at Ship: Plan entered at the base and
 * committed P; Build entered at P, committed W and produced a deliverable;
 * Ship entered at W, produced a deliverable and stalled (or stays idle).
 */
async function shipped(w: World, opts: { stalled?: boolean } = {}): Promise<{ plan: string; build: string }> {
  const id = w.card.cardId;
  await plantEntry(w.board, id, { stage: "Plan", visit: 1, workspace: w.handle.path, commit: w.base });
  const plan = w.commit("plan.md", "Plan: the plan");
  await w.board.write((tx) => {
    tx.putStageNote({ cardId: id, stage: "Plan", originStage: "Ship", body: "keep the plan short" });
  });
  await advance(w.board, id, "Plan", "Build");
  await plantEntry(w.board, id, { stage: "Build", visit: 1, workspace: w.handle.path, commit: plan });
  const build = w.commit("build.md", "Build: the work");
  await produce(w.board, id, "Build", [{ name: "build-record" }]);
  await advance(w.board, id, "Build", "Ship");
  await plantEntry(w.board, id, { stage: "Ship", visit: 1, workspace: w.handle.path, commit: build });
  await produce(w.board, id, "Ship", [{ name: "ship-record" }]);
  if (opts.stalled !== false) await stall(w.board, id);
  return { plan, build };
}

function resetLine(w: World, to: string, previousBase: string, k: number, n: number): string {
  return (
    `  reset workspace ${w.handle.path} to ${to} — the tip of HEAD now, read in ${w.repo.dir} — ` +
    `and make it the workspace's base in place of ${previousBase.slice(0, 12)}: discard ${k} changed path(s) and ${n} commit(s) HEAD does not contain:`
  );
}

async function refuses(w: World, argv: string[], line: string): Promise<void> {
  const before = await snapshot(w.board, w.card.cardId);
  const present = fs.existsSync(w.handle.path);
  const headBefore = present ? head(w) : null;
  const branchBefore = present ? branchOf(w) : null;
  const baseBefore = present ? await baseCommit(w) : null;
  const run = await cli(w.p.dir, argv, { interventions: { workspace: w.workspace, runScript: defaultRunScript } });
  assert.equal(run.code, 1, run.out + run.err);
  assert.equal(run.err, `nexus transit restart: ${line}\n`);
  assert.deepEqual(await snapshot(w.board, w.card.cardId), before);
  if (present) {
    assert.equal(head(w), headBefore);
    assert.equal(branchOf(w), branchBefore);
    assert.equal(await baseCommit(w), baseBefore);
  }
}

test("the happy path: restart sends the card back to Plan, resets the clone to main, records the drop, and Plan's next run enters at main", async () => {
  const w = await world("restart-happy");
  try {
    const { plan, build } = await shipped(w);
    const m = w.main("main.txt", "main moved on");
    const done = await cli(w.p.dir, ["restart", "1", "Plan", "--yes"], { interventions: { workspace: w.workspace, runScript: defaultRunScript } });
    assert.equal(done.code, 0, done.err);
    assert.equal(done.err, "");

    const out = done.out.split("\n");
    assert.equal(out[0], `card 1 "Rate limits" — nexus transit restart will:`);
    assert.match(out[1], new RegExp(`^  run the reverse script of "Ship" in ${w.handle.path}; its output goes to \\S+\\.log$`));
    assert.match(out[2], new RegExp(`^  run the reverse script of "Build" in ${w.handle.path}; its output goes to \\S+\\.log$`));
    assert.deepEqual(out.slice(3), [
      `  remove deliverable "build-record" (doc, from Build): https://example.test/build-record`,
      `  remove deliverable "ship-record" (doc, from Ship): https://example.test/ship-record`,
      resetLine(w, m, w.base, 0, 2),
      `      commit ${build.slice(0, 12)} Build: the work`,
      `      commit ${plan.slice(0, 12)} Plan: the plan`,
      "  move the card from Ship to Plan, idle",
      `It keeps: the title, the epic, 0 field(s), 0 dependencies, the notes for "Plan", and the card's history.`,
      PR_PLAN_LINE,
      `card 1 moved back from Ship to Plan and starts over from ${m}, the tip of HEAD; 2 commit(s) and 0 changed path(s) were discarded; the next tick runs Plan. ${PR_DONE}`,
      "",
    ]);

    assert.equal(head(w), m);
    assert.equal(branchOf(w), `refs/heads/transit/${w.card.cardId}`);
    assert.equal(await baseCommit(w), m);
    assert.ok(!fs.existsSync(path.join(w.handle.path, "plan.md")));

    const card = await w.board.getCard(w.card.cardId);
    assert.equal(card.stage, "Plan");
    assert.equal(card.status, "idle");
    const transitions = await w.board.listTransitions(w.card.cardId);
    assert.deepEqual(
      [transitions.at(-1)!.fromStage, transitions.at(-1)!.toStage, transitions.at(-1)!.outcome],
      ["Ship", "Plan", "manual"],
    );
    assert.deepEqual(await w.board.listDeliverables(w.card.cardId), []);
    assert.equal((await w.board.listStageNotes(w.card.cardId, { stage: "Plan" })).length, 1);
    assert.equal((await w.board.needsHuman({ cardId: w.card.cardId })).length, 0);

    const all = await events(w);
    const stalled = all.find((e) => e.kind === "card-stalled")!;
    const restarted = all.find((e) => e.kind === "card-restarted")!;
    assert.equal(restarted.needsHuman, false);
    const p = payloadOf(restarted);
    const outputs = p.outputs as { stage: string; address: string; output: string }[];
    assert.deepEqual(outputs.map((o) => [o.stage, o.address]), [["Ship", "Ship"], ["Build", "Build"]]);
    assert.deepEqual(p, {
      from: "Ship",
      to: "Plan",
      track: null,
      actor: p.actor,
      resolves: stalled.eventId,
      stopped: [],
      reversed: ["Ship", "Build"],
      addresses: ["Ship", "Build"],
      outputs,
      removed: {
        deliverables: 2,
        workspaces: [{ path: w.handle.path, discarded: [], droppedCommits: 2, resetTo: m, restored: null }],
      },
      startPoint: "HEAD",
      workspace: { path: w.handle.path, kind: "git-clone", state: "present" },
      base: { commit: m, startPoint: "HEAD", source: "checkout", from: w.repo.dir, previousBase: w.base },
      discarded: {
        commits: [
          { commit: build, subject: "Build: the work" },
          { commit: plan, subject: "Plan: the plan" },
        ],
        count: 2,
      },
    });
    assert.match(String(p.actor), /restart/);
    // The move closed the open item the restart read; the payload names it.
    assert.ok(all.indexOf(restarted) > all.indexOf(stalled));

    const logs = await cli(w.p.dir, ["logs", "1"]);
    assert.ok(
      logs.out.includes(
        `card-restarted  Ship → Plan · from main HEAD ${m.slice(0, 12)} (was ${w.base.slice(0, 12)}) · discarded 2 commit(s): ` +
          `${build.slice(0, 12)} Build: the work; ${plan.slice(0, 12)} Plan: the plan · removed 2 deliverable(s), 0 path(s) · reversed Ship, Build  by `,
      ),
      logs.out,
    );

    const history = await cli(w.p.dir, ["history", "1"]);
    assert.equal(history.code, 0, history.err);
    assert.match(history.out, /restarted/);

    const engine = await w.engine();
    await engine.tick();
    const entries = (await events(w, "workspace-entered")).map(payloadOf).filter((e) => e.stage === "Plan");
    assert.deepEqual(
      entries.map((e) => [e.visit, e.commit]),
      [
        [1, w.base],
        [2, m],
      ],
    );
  } finally {
    await w.board.close();
  }
});

test("the deterministic race: a tick between the reset and the board write dispatches nothing, and the next tick enters Plan at main", async () => {
  const w = await world("restart-race");
  try {
    await shipped(w, { stalled: false });
    assert.equal((await w.board.getCard(w.card.cardId)).status, "idle");
    const m = w.main("main.txt", "main moved on");
    const engine = await w.engine();
    const during: string[] = [];
    let ticks = 0;
    // A provider whose reset ticks the daemon's engine right after the real reset.
    const racing = async (s: WorkspaceProviderSpec, ctx: WorkspaceContext) => {
      const real = (await w.workspace(s, ctx))!;
      return new Proxy(real, {
        get(target, prop, receiver) {
          if (prop !== "reset") {
            const v = Reflect.get(target, prop, receiver);
            return typeof v === "function" ? v.bind(target) : v;
          }
          return async (...args: Parameters<WorkspaceProvider["reset"]>) => {
            const done = await target.reset(...args);
            const tick = await engine.tick();
            ticks += 1;
            for (const e of tick.entries) if (e.kind === "dispatched") during.push(e.kind);
            return done;
          };
        },
      });
    };
    const run = await cli(w.p.dir, ["restart", "1", "Plan", "--yes"], { interventions: { workspace: racing, runScript: defaultRunScript } });
    assert.equal(run.code, 0, run.err);
    assert.equal(ticks, 1);
    assert.deepEqual(during, []);
    const before = await events(w);
    const at = before.findIndex((e) => e.kind === "card-restarted");
    assert.ok(at >= 0);
    for (const kind of ["card-claimed", "script-started"]) assert.ok(!before.some((e) => e.kind === kind), `no ${kind} during the restart`);
    assert.equal(before.filter((e) => e.kind === "workspace-entered").length, 3);

    await engine.tick();
    const after = await events(w);
    const entry = after.slice(at + 1).find((e) => e.kind === "workspace-entered");
    assert.deepEqual([payloadOf(entry).stage, payloadOf(entry).visit, payloadOf(entry).commit], ["Plan", 2, m]);
  } finally {
    await w.board.close();
  }
});

test("a plain rerun right after a restart, before Plan runs, leaves the clone at main", async () => {
  const w = await world("restart-then-rerun");
  try {
    await shipped(w);
    const m = w.main("main.txt", "main moved on");
    const interventions = { workspace: w.workspace, runScript: defaultRunScript };
    const done = await cli(w.p.dir, ["restart", "1", "Plan", "--yes"], { interventions });
    assert.equal(done.code, 0, done.err);
    const rerun = await cli(w.p.dir, ["rerun", "1", "--yes"], { interventions });
    assert.equal(rerun.code, 0, rerun.err);
    assert.equal(head(w), m);
    assert.equal(await baseCommit(w), m);
  } finally {
    await w.board.close();
  }
});

test("refusals 1–4: a later stage, the card's own stage, a run in the card; nothing changes", async () => {
  const w = await world("restart-direction");
  try {
    await shipped(w);
    await refuses(
      w,
      ["restart", "1", "Done", "--yes"],
      "card 1 is in Ship, and Done comes after it; restart sends a card back to an earlier stage. nexus transit mv 1 Done moves it forward",
    );
    await refuses(
      w,
      ["restart", "1", "Ship", "--yes"],
      "card 1 is already in Ship; restart sends a card back to an earlier stage. nexus transit rerun 1 --from-main starts Ship over from the current main",
    );
    plantLease(w.board.paths.leaseFile, {
      cardId: w.card.cardId,
      track: "Ship",
      fence: 1,
      acquiredAt: 1,
      daemonId: dmn(9),
      expiresAt: Date.now() + 3_600_000,
      sessionId: "ses_live",
    });
    await refuses(
      w,
      ["restart", "1", "Plan", "--yes"],
      "card 1 is running at Ship; restart reads and resets the workspace only once nothing runs in it. nexus transit stop 1 ends the run; then nexus transit restart 1 Plan",
    );
  } finally {
    await w.board.close();
  }
});

test("refusal 3: another track of the card's own stage points at mv", async () => {
  const p = makeRunProject({ stages: [{ name: "Plan" }, { name: "Pick", tracks: true }, { name: "Done", roster: null, advanceOn: "manual" }] });
  made.push(p.dir, p.workspaceRoot);
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [card] = await seedCards(board, [{ title: "Rate limits", stage: "Pick" }]);
    const before = await snapshot(board, card.cardId);
    const run = await cli(p.dir, ["restart", "1", "Pick.b", "--yes"]);
    assert.equal(run.code, 1, run.out + run.err);
    assert.equal(
      run.err,
      "nexus transit restart: card 1 is in Pick; Pick.b is another track of the same stage, and restart only sends a card back to an earlier stage. nexus transit mv 1 Pick.b changes its track\n",
    );
    const same = await cli(p.dir, ["restart", "1", "Pick.a", "--yes"]);
    assert.equal(same.code, 1);
    assert.equal(
      same.err,
      "nexus transit restart: card 1 is already in Pick; restart sends a card back to an earlier stage. nexus transit rerun 1 --from-main starts Pick over from the current main\n",
    );
    assert.deepEqual(await snapshot(board, card.cardId), before);
  } finally {
    await board.close();
  }
});

test("refusals 5 and 6: a target with no workspace, or a tmpdir, points at mv", async () => {
  for (const type of ["none", "tmpdir"] as const) {
    const p = makeRunProject({ stages: [{ name: "Plan" }, { name: "Build" }, { name: "Done", roster: null, advanceOn: "manual" }], workspace: type });
    made.push(p.dir, p.workspaceRoot);
    const board = await openBoard({ projectDir: p.dir });
    try {
      const [card] = await seedCards(board, [{ title: "Rate limits", stage: "Build" }]);
      const before = await snapshot(board, card.cardId);
      const run = await cli(p.dir, ["restart", "1", "Plan", "--yes"]);
      assert.equal(run.code, 1, run.out + run.err);
      const line =
        type === "none"
          ? `stage "Plan" works in no workspace, so there is no main to start it from; nexus transit mv 1 Plan moves the card back without it`
          : `card 1's workspace ${path.join(p.workspaceRoot, card.cardId)} is a tmpdir, which keeps no commits, so there is no main to start Plan from; nexus transit mv 1 Plan moves the card back without it`;
      assert.equal(run.err, `nexus transit restart: ${line}\n`);
      assert.deepEqual(await snapshot(board, card.cardId), before);
    } finally {
      await board.close();
    }
  }
});

test("refusal 7: a workspace its provider did not make is not touched", async () => {
  const w = await world("restart-foreign");
  try {
    await shipped(w);
    deleteRecord(w.root, w.card.cardId);
    await refuses(
      w,
      ["restart", "1", "Plan", "--yes"],
      `card 1's workspace ${w.handle.path} holds something its provider did not make; nexus transit restart will not touch it`,
    );
  } finally {
    await w.board.close();
  }
});

const THREE: StageSpec[] = [
  { name: "Design" },
  { name: "Plan" },
  { name: "Ship", script: true, reverseUnattended: true },
  { name: "Done", roster: null, advanceOn: "manual" },
];

/** Design entered at the base and committed D (`design`), Plan entered at D (with `dirtyPaths`) and committed P, Ship entered at P and stalled. */
async function designed(w: World, opts: { dirtyPaths?: string[] | null; planEntry?: boolean } = {}): Promise<{ design: string; plan: string }> {
  const id = w.card.cardId;
  await plantEntry(w.board, id, { stage: "Design", visit: 1, workspace: w.handle.path, commit: w.base });
  const design = w.commit("spec.md", "Design: spec");
  await advance(w.board, id, "Design", "Plan");
  if (opts.planEntry !== false) {
    await plantEntry(w.board, id, {
      stage: "Plan",
      visit: 1,
      workspace: w.handle.path,
      commit: design,
      ...(opts.dirtyPaths === undefined ? {} : { dirtyPaths: opts.dirtyPaths }),
    });
  }
  const plan = w.commit("plan.md", "Plan: the plan");
  await advance(w.board, id, "Plan", "Ship");
  await plantEntry(w.board, id, { stage: "Ship", visit: 1, workspace: w.handle.path, commit: plan });
  await stall(w.board, id);
  return { design, plan };
}

test("refusal 8: commits and uncommitted paths from before the card last entered the target refuse, naming the first stage that worked there", async () => {
  const hint = "nexus transit restart 1 Design starts the card over at Design, the first stage that worked in this workspace";
  {
    const w = await world("restart-earlier", { stages: THREE });
    try {
      const { design } = await designed(w);
      const m = w.main("main.txt", "main moved on");
      await refuses(
        w,
        ["restart", "1", "Plan", "--yes"],
        `card 1's workspace ${w.handle.path} holds work from before it last entered Plan that HEAD at ${m.slice(0, 12)} does not contain: ` +
          `1 commit(s) (${design.slice(0, 12)} Design: spec); restarting at Plan would start Plan without them. ${hint}`,
      );
      // Restarting at Design drops it on purpose.
      const done = await cli(w.p.dir, ["restart", "1", "Design", "--yes"], { interventions: { workspace: w.workspace, runScript: defaultRunScript } });
      assert.equal(done.code, 0, done.err);
      assert.equal(head(w), m);
    } finally {
      await w.board.close();
    }
  }
  {
    const w = await world("restart-earlier-dirty", { stages: THREE });
    try {
      const { design } = await designed(w, { dirtyPaths: ["a.md", "b.md"] });
      const m = w.main("main.txt", "main moved on");
      await refuses(
        w,
        ["restart", "1", "Plan", "--yes"],
        `card 1's workspace ${w.handle.path} holds work from before it last entered Plan that HEAD at ${m.slice(0, 12)} does not contain: ` +
          `1 commit(s) (${design.slice(0, 12)} Design: spec), and 2 uncommitted path(s) it entered Plan with; restarting at Plan would start Plan without them. ${hint}`,
      );
      // Once main holds Design's commit, only the uncommitted paths refuse.
      w.repo.git(["fetch", "-q", w.handle.path, `refs/heads/transit/${w.card.cardId}`]);
      w.repo.git(["merge", "-q", "--no-edit", design]);
      const merged = w.repo.git(["rev-parse", "HEAD"]);
      await refuses(
        w,
        ["restart", "1", "Plan", "--yes"],
        `card 1's workspace ${w.handle.path} holds work from before it last entered Plan that HEAD at ${merged.slice(0, 12)} does not contain: ` +
          `2 uncommitted path(s) it entered Plan with; restarting at Plan would start Plan without them. ${hint}`,
      );
    } finally {
      await w.board.close();
    }
  }
  {
    const w = await world("restart-earlier-unread", { stages: THREE });
    try {
      const { design } = await designed(w, { dirtyPaths: null });
      w.repo.git(["fetch", "-q", w.handle.path, `refs/heads/transit/${w.card.cardId}`]);
      w.repo.git(["merge", "-q", "--no-edit", design]);
      const merged = w.repo.git(["rev-parse", "HEAD"]);
      await refuses(
        w,
        ["restart", "1", "Plan", "--yes"],
        `card 1's workspace ${w.handle.path} holds work from before it last entered Plan that HEAD at ${merged.slice(0, 12)} does not contain: ` +
          `uncommitted paths it entered Plan with that nexus could not read; restarting at Plan would start Plan without them. ${hint}`,
      );
    } finally {
      await w.board.close();
    }
  }
  {
    // The card never entered Plan in this workspace: every commit main lacks counts, as an earlier stage worked there.
    const w = await world("restart-earlier-no-entry", { stages: THREE });
    try {
      const { design, plan } = await designed(w, { planEntry: false });
      const m = w.main("main.txt", "main moved on");
      await refuses(
        w,
        ["restart", "1", "Plan", "--yes"],
        `card 1's workspace ${w.handle.path} holds work from before it last entered Plan that HEAD at ${m.slice(0, 12)} does not contain: ` +
          `2 commit(s) (${plan.slice(0, 12)} Plan: the plan; ${design.slice(0, 12)} Design: spec); restarting at Plan would start Plan without them. ${hint}`,
      );
    } finally {
      await w.board.close();
    }
  }
});

test("refusal 9: an absent or missing workspace that an earlier stage worked in refuses", async () => {
  for (const state of ["missing", "absent"] as const) {
    const w = await world(`restart-gone-${state}`, { stages: THREE });
    try {
      await designed(w);
      fs.rmSync(w.handle.path, { recursive: true, force: true });
      if (state === "absent") deleteRecord(w.root, w.card.cardId);
      assert.equal((await w.provider.describe(w.handle)).state, state);
      await refuses(
        w,
        ["restart", "1", "Plan", "--yes"],
        `card 1's workspace ${w.handle.path} is ${state} on this host, so restart cannot tell whether HEAD holds the work stages before Plan did there. ` +
          "nexus transit restart 1 Design starts the card over at Design, the first stage that worked in this workspace",
      );
    } finally {
      await w.board.close();
    }
  }
});

test("refusal 10: the start point cannot be read; the provider's words, said of the card", async () => {
  const w = await world("restart-untrusted");
  try {
    await shipped(w);
    w.main("main.txt", "main moved on");
    // A key outside the git-clone allowlist: startPointTip will not run git in the clone.
    w.repo.git(["config", "--file", path.join(w.handle.path, ".git", "config"), "nexus.planted", "yes"]);
    const config = path.join(w.handle.path, ".git", "config");
    await refuses(
      w,
      ["restart", "1", "Plan", "--yes"],
      `card 1's workspace ${w.handle.path} has git config nexus will not run git under: nexus.planted; ` +
        `${config} can be written from inside the capsule, and keys outside the git-clone allowlist can make git run commands on this machine; remove them, then try again`,
    );
  } finally {
    await w.board.close();
  }
});

test("usage: --from-main is unknown, restart takes a card and a stage, the reverse gate names restart, and no --yes without a terminal refuses", async () => {
  const w = await world("restart-usage");
  try {
    await shipped(w);
    w.main("main.txt", "main moved on");
    const before = await snapshot(w.board, w.card.cardId);
    const flag = await cli(w.p.dir, ["restart", "1", "Plan", "--from-main", "--yes"]);
    assert.equal(flag.code, 2, flag.err);
    assert.match(flag.err, /--from-main/);
    for (const argv of [["restart", "1"], ["restart", "1", "Plan", "Build"]]) {
      const usage = await cli(w.p.dir, argv);
      assert.equal(usage.code, 2, usage.err);
      assert.ok(usage.err.includes("nexus transit restart: takes a card and a stage (restart <card> <stage>[.<track>])"), usage.err);
    }

    const interventions = { workspace: w.workspace, runScript: defaultRunScript };
    const noYes = await cli(w.p.dir, ["restart", "1", "Plan"], { interventions });
    assert.equal(noYes.code, 1);
    assert.ok(
      noYes.err.includes("nexus transit restart: card 1: this removes what is listed above; pass --yes to do it without a terminal. Nothing was changed."),
      noYes.err,
    );

    setStageKeys(w.p.presetFile, { Ship: { reverse_unattended: false } });
    const gated = await cli(w.p.dir, ["restart", "1", "Plan", "--yes"], { interventions });
    assert.equal(gated.code, 1);
    assert.ok(
      gated.err.startsWith(
        `nexus transit restart: card 1: this runs the reverse script of "Ship", and stage "Ship" sets reverse_unattended: false, so it runs only with a person at a terminal; nothing was changed.`,
      ),
      gated.err,
    );
    assert.ok(gated.err.includes("nexus transit restart 1 Plan"), gated.err);
    assert.deepEqual(await snapshot(w.board, w.card.cardId), before);

    const help = await cli(w.p.dir, ["--help"]);
    assert.ok(
      help.out.includes(
        "    $ nexus transit restart      <card> <stage>[.<track>] [--yes] [--project <dir>] [--preset <file>] [--reason <text>]\n",
      ),
    );
    assert.ok(help.out.includes("    restart  Send the card back to an earlier <stage>[.<track>] and start it over there from the current tip of\n"));
  } finally {
    await w.board.close();
  }
});

test("an absent or missing clone: the plan says so, base is null, a kept branch and origin's copy are ended, and the next tick clones the checkout's HEAD", async () => {
  for (const state of ["absent", "missing"] as const) {
    const w = await world(`restart-${state}`);
    try {
      const { plan } = await shipped(w);
      const id = w.card.cardId;
      await w.board.write((tx) => {
        tx.appendEvent({
          cardId: id,
          kind: "workspace-released",
          payload: {
            stage: "Ship",
            path: w.handle.path,
            kind: "git-clone",
            provisionedBy: dmn(1),
            provisionedAt: 1,
            detail: {},
            kept: [],
            actor: dmn(1),
            keptBranch: { ref: `refs/heads/transit/kept/${id}`, commit: plan, repo: w.repo.dir },
          },
          needsHuman: false,
        });
        tx.appendEvent({
          cardId: id,
          kind: "workspace-pushed",
          payload: { stage: "Ship", branch: `transit/${id}`, url: "file:///origin.git", commit: plan, forced: false, unchanged: false, actor: dmn(1) },
          needsHuman: false,
        });
      });
      fs.rmSync(w.handle.path, { recursive: true, force: true });
      if (state === "absent") deleteRecord(w.root, id);
      const m = w.main("main.txt", "main moved on");

      const done = await cli(w.p.dir, ["restart", "1", "Plan", "--yes"], { interventions: { workspace: w.workspace, runScript: defaultRunScript } });
      assert.equal(done.code, 0, done.err);
      const out = done.out.split("\n");
      const absentLine = `  workspace ${w.handle.path} is not on this host; Plan's next run makes it from the tip of HEAD then, not from the card's old branch`;
      const forgetLine = `  forget workspace ${w.handle.path} (git-clone): its directory is already gone`;
      if (state === "absent") {
        assert.ok(out.includes(absentLine), done.out);
        assert.ok(!out.includes(forgetLine), done.out);
      } else {
        assert.ok(out.includes(forgetLine), done.out);
        assert.ok(!out.includes(absentLine), done.out);
        assert.ok(!out.some((l) => l.startsWith("  remove workspace")), done.out);
      }
      assert.ok(out.includes(PR_PLAN_LINE), done.out);
      assert.ok(
        out.includes(
          `card 1 moved back from Ship to Plan; its workspace is not on this host, so Plan's next run makes it from the tip of HEAD then, not from the card's old branch; the next tick runs Plan. ${PR_DONE}`,
        ),
        done.out,
      );
      assert.equal((await w.provider.describe(w.handle)).state, "absent");

      const all = await events(w);
      const p = payloadOf(all.find((e) => e.kind === "card-restarted"));
      assert.equal(p.base, null);
      assert.deepEqual(p.workspace, { path: w.handle.path, kind: "git-clone", state });
      assert.deepEqual(p.discarded, { commits: [], count: 0 });
      assert.equal(resumesFromRemote(all), false);
      assert.equal(keptBranchOf(all), null);

      const engine = await w.engine();
      await engine.tick();
      assert.equal(head(w), m);
      const entry = (await events(w, "workspace-entered")).map(payloadOf).filter((e) => e.stage === "Plan").at(-1)!;
      assert.deepEqual([entry.visit, entry.commit], [2, m]);
    } finally {
      await w.board.close();
    }
  }
});

test("RESTART_COMMITS_RECORDED caps the commits recorded, newest first, and count says how many went", async () => {
  const p = makeRunProject({ stages: DEFAULT_STAGES });
  made.push(p.dir, p.workspaceRoot);
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [card] = await seedCards(board, [{ title: "Rate limits", stage: "Ship" }]);
    const preset = await loadTestPreset(p.presetFile);
    const commits = Array.from({ length: RESTART_COMMITS_RECORDED + 5 }, (_, i) => ({ commit: i.toString(16).padStart(40, "0"), subject: `c${i}` }));
    const plan = {
      card,
      seen: { stage: "Ship", status: card.status, visit: 1, eventId: null },
      reverses: [],
      deliverables: [],
      move: { from: "Ship", fromTrack: null, to: "Plan", toTrack: null, outcome: "manual" },
      restart: { to: { stage: "Plan", track: null }, from: { stage: "Ship", track: null }, workspace: "/ws", kind: "git-clone", state: "present", startPoint: "main", base: { commit: "c".repeat(40), startPoint: "main", source: "origin", from: "/o.git", previousBase: "b".repeat(40) } },
    } as unknown as InterventionPlan;
    await board.write((tx) =>
      restartTx(tx, preset, plan, { actor: "t", stopped: [], workspaces: [], released: [], kept: [], dropped: [{ path: "/ws", commits }] }),
    );
    const [event] = (await board.listEvents({ cardId: card.cardId })).filter((e) => e.kind === "card-restarted");
    const discarded = (event.payload as { discarded: { commits: unknown[]; count: number } }).discarded;
    assert.equal(RESTART_COMMITS_RECORDED, 200);
    assert.equal(discarded.count, 205);
    assert.deepEqual(discarded.commits, commits.slice(0, 200));
    assert.equal((await board.getCard(card.cardId)).stage, "Plan");
    assert.equal((await board.listTransitions(card.cardId)).at(-1)!.outcome, "manual");
  } finally {
    await board.close();
  }
});

test("refusals 13: an archived card, a stage not in the preset, and a malformed target use mv's lines", async () => {
  const p = makeRunProject({
    stages: [{ name: "Plan" }, { name: "Pick", tracks: true }, { name: "Build" }, { name: "Done", roster: null, advanceOn: "manual" }],
  });
  made.push(p.dir, p.workspaceRoot);
  patchPreset(p.presetFile, (stages) => {
    const pick = stages.find((s) => s.name === "Pick")!;
    delete pick.default_track;
    pick.mode = "fan_out";
    stages.splice(stages.indexOf(pick) + 1, 0, { name: "Gather", join: "all", executor: null, advance_on: "manual" });
  });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [card, gone, archived] = await seedCards(board, [
      { title: "Rate limits", stage: "Build" },
      { title: "Lost", stage: "Gone" },
      { title: "Old", stage: "Build" },
    ]);
    await board.write((tx) => tx.archiveCard(archived.cardId));
    const before = await snapshot(board, card.cardId);
    for (const [target, words] of [
      ["Nowhere", "Nowhere"],
      ["Pick.a", `stage "Pick" runs every track at once; move the card to "Pick"`],
    ]) {
      const mv = await cli(p.dir, ["mv", "1", target, "--yes"]);
      assert.ok(mv.err.startsWith("nexus transit mv: ") && mv.err.includes(words), mv.err);
      const restart = await cli(p.dir, ["restart", "1", target, "--yes"]);
      assert.equal(restart.code, 1, restart.err);
      assert.equal(mv.code, 1, mv.err);
      assert.equal(restart.err, mv.err.replace("nexus transit mv:", "nexus transit restart:"));
    }
    const lost = await cli(p.dir, ["restart", String(gone.number), "Plan", "--yes"]);
    assert.equal(lost.code, 1);
    assert.equal(lost.err, `nexus transit restart: stage "Gone" is not in the preset ${p.presetFile}\n`);
    const old = await cli(p.dir, ["restart", String(archived.number), "Plan", "--yes"]);
    assert.equal(old.code, 1);
    assert.equal(old.err, `nexus transit restart: card ${archived.number} is archived; nexus transit restart does not act on an archived card\n`);
    assert.deepEqual(await snapshot(board, card.cardId), before);
  } finally {
    await board.close();
  }
});

// ── A stage skipped by its skip_if ─────────────────────────────────────────

const SKIP_STAGES: StageSpec[] = [
  { name: "Plan", script: true },
  { name: "Build", script: true, reverseUnattended: true },
  { name: "Ship", script: { apply: "exit 1" }, reverseUnattended: true },
  { name: "Done", roster: null, advanceOn: "manual" },
];

/** SKIP_STAGES with Build's `skip_if: { fields: { change: proofs } }`, the card's change set to proofs, and the card driven by real ticks to its stall at Ship. */
async function skippedWorld(name: string): Promise<{ w: World; engine: TickEngine; ticks: () => Promise<string[]> }> {
  const w = await world(name, { stages: SKIP_STAGES });
  patchPreset(w.p.presetFile, (stages, preset) => {
    preset.card_fields = [{ name: "change", type: "text" }];
    stages[1]!.skip_if = { fields: { change: "proofs" } };
  });
  await w.board.write((tx) => tx.setField(w.card.cardId, { name: "change", type: "text", value: "proofs" }));
  const engine = await w.engine();
  /** Ticks until the card stalls; the kind and stage of every entry. */
  const ticks = async (): Promise<string[]> => {
    const seen: string[] = [];
    for (let i = 0; i < 12; i++) {
      const entries = [...(await engine.tick()).entries, ...(await engine.drain()).entries];
      seen.push(...entries.map((e) => `${e.kind} ${"stage" in e ? e.stage : ""}`));
      const card = await w.board.findCard({ cardId: w.card.cardId });
      if (card?.status === "stalled") return seen;
    }
    assert.fail(`the card did not stall:\n${seen.join("\n")}`);
  };
  return { w, engine, ticks };
}

test("skip_if: restart at Plan reverses nothing at the skipped Build, and the next ticks run Plan and skip Build again", async () => {
  const { w, ticks } = await skippedWorld("restart-skip-plan");
  try {
    const first = await ticks();
    assert.ok(first.includes("bypassed Build"), first.join("\n"));
    assert.equal((await w.board.findCard({ cardId: w.card.cardId }))?.stage, "Ship");
    assert.deepEqual(
      (await events(w, "workspace-entered")).map((e) => payloadOf(e).stage),
      ["Plan", "Ship"],
      "Build never entered the workspace",
    );

    const done = await cli(w.p.dir, ["restart", "1", "Plan", "--yes"], { interventions: { workspace: w.workspace, runScript: defaultRunScript } });
    assert.equal(done.code, 0, done.err + done.out);
    const reverses = done.out.split("\n").filter((l) => l.startsWith("  run the reverse script of "));
    assert.equal(reverses.length, 1, done.out);
    assert.ok(reverses[0]!.startsWith('  run the reverse script of "Ship"'), done.out);
    assert.ok(!done.out.includes('reverse script of "Build"'), done.out);

    const second = await ticks();
    assert.ok(second.includes("dispatched Plan"), second.join("\n"));
    assert.ok(second.includes("bypassed Build"), second.join("\n"));
    assert.ok(!second.includes("dispatched Build"), second.join("\n"));
    const skips = (await w.board.listTransitions(w.card.cardId)).filter((t) => t.fromStage === "Build" && t.toStage === "Ship");
    assert.deepEqual(
      skips.map((t) => [t.outcome, t.resultSummary]),
      [
        ["advanced", 'skipped by skip_if: change is "proofs"'],
        ["advanced", 'skipped by skip_if: change is "proofs"'],
      ],
    );
  } finally {
    await w.board.close();
  }
});

test("skip_if: restart at the skipped Build goes as for a stage that never ran in the workspace, and the next tick skips it", async () => {
  const { w, engine, ticks } = await skippedWorld("restart-skip-build");
  try {
    await ticks();
    // Plan committed nothing, so the clone holds no work main lacks: restart at Build succeeds.
    const done = await cli(w.p.dir, ["restart", "1", "Build", "--yes"], { interventions: { workspace: w.workspace, runScript: defaultRunScript } });
    assert.equal(done.code, 0, done.err + done.out);
    assert.ok(!done.out.includes('reverse script of "Build"'), done.out);
    const card = await w.board.findCard({ cardId: w.card.cardId });
    assert.deepEqual([card?.stage, card?.status], ["Build", "idle"]);

    const entries = [...(await engine.tick()).entries, ...(await engine.drain()).entries];
    const kinds = entries.map((e) => `${e.kind} ${"stage" in e ? e.stage : ""}`);
    assert.ok(kinds.includes("bypassed Build"), kinds.join("\n"));
    assert.ok(!kinds.includes("dispatched Build"), kinds.join("\n"));
    assert.ok(!(await events(w, "workspace-entered")).some((e) => payloadOf(e).stage === "Build"));
  } finally {
    await w.board.close();
  }
});
