// `rerun --from-main` and `retry --from-main`: the card's git workspace is
// reset to the current tip of its provider's start point, not to where the card
// entered its stage, and that commit becomes the workspace's base. Never drops
// work silently: earlier stages' commits the start point lacks, uncommitted
// paths the card entered with, a run that holds the card, and a stage with no
// present git workspace all refuse with nothing reset. Real git.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openBoard, type BoardEvent, type BoardService, type StoredCard } from "../src/transit/board/index.js";
import {
  createWorkspaceProvider,
  type WorkspaceContext,
  type WorkspaceHandle,
  type WorkspaceProvider,
  type WorkspaceProviderSpec,
} from "../src/transit/workspace/index.js";
import { readRecord } from "../src/transit/workspace/records.js";
import { cli, patchPreset, plantClaim, plantEntry, snapshot } from "./support/intervene.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { plantLease } from "./support/transitBoard.js";
import { dmn, makeRunProject, seedCards, type RunProject } from "./support/transitRun.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

interface World {
  repo: TestRepo;
  p: RunProject;
  board: BoardService;
  card: StoredCard;
  provider: WorkspaceProvider;
  handle: WorkspaceHandle;
  /** The clone's base: the checkout's HEAD when it was made. */
  base: string;
  /** The clone's records directory, where `readRecord` looks. */
  root: string;
  workspace: (s: WorkspaceProviderSpec, ctx: WorkspaceContext) => ReturnType<typeof createWorkspaceProvider>;
  /** Commits `file` on the card's branch in the clone. */
  commit: (file: string, subject: string) => string;
  /** Commits `file` on the source checkout's HEAD branch. */
  main: (file: string, subject: string) => string;
}

/** Design, Plan and Done, a git-clone of a real repository without `fetch`, and the card made in `madeIn` (default Plan) with its clone. */
async function world(name: string, opts: { madeIn?: string } = {}): Promise<World> {
  const repo = makeRepo(name);
  made.push(repo.parent);
  const p = makeRunProject({ stages: [{ name: "Design" }, { name: "Plan" }, { name: "Done", roster: null, advanceOn: "manual" }] });
  made.push(p.dir, p.workspaceRoot);
  const spec = { type: "git-clone", config: { repo: repo.dir } };
  patchPreset(p.presetFile, (_stages, preset) => {
    preset.workspace_provider = spec;
  });
  const workspace = (s: WorkspaceProviderSpec, ctx: WorkspaceContext) => createWorkspaceProvider(s, { ...ctx, env: repo.env });
  const board = await openBoard({ projectDir: p.dir });
  const madeIn = opts.madeIn ?? "Plan";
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
  return { repo, p, board, card, provider, handle, base, root: path.dirname(handle.path), workspace, commit: commitIn(handle.path), main: commitIn(repo.dir) };
}

async function stall(board: BoardService, cardId: string): Promise<void> {
  await board.write((tx) => {
    tx.setCardStatus(cardId, "stalled");
    tx.appendEvent({ cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed" });
  });
}

async function move(board: BoardService, cardId: string, from: string, to: string): Promise<void> {
  await board.write((tx) => {
    tx.moveCard(cardId, { stage: to });
    tx.recordTransition({ cardId, fromStage: from, toStage: to, outcome: "advanced", actor: "test" });
  });
}

/** The card entered Plan at the clone's HEAD (visit 1), committed there, and stalled. */
async function planned(w: World): Promise<{ entered: string; plan: string }> {
  const entered = head(w);
  await plantEntry(w.board, w.card.cardId, { stage: "Plan", visit: 1, workspace: w.handle.path, commit: entered });
  const plan = w.commit("plan.md", "Plan: half done");
  await stall(w.board, w.card.cardId);
  return { entered, plan };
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

function planLine(w: World, to: string, previousBase: string, k: number, n: number): string {
  return (
    `  reset workspace ${w.handle.path} to ${to} — the tip of HEAD now, read in ${w.repo.dir} — ` +
    `and make it the workspace's base in place of ${previousBase.slice(0, 12)}: discard ${k} changed path(s) and ${n} commit(s) HEAD does not contain:`
  );
}

function doneLine(w: World, to: string): string {
  return `card 1 is idle in Plan with this stage's work removed; its workspace ${w.handle.path} starts from ${to}, the tip of HEAD; the next tick runs it from the start`;
}

test("scenario 1: rerun --from-main resets the clone to the checkout's HEAD now, makes it the base, and re-records the entry there", async () => {
  const w = await world("from-main-happy");
  try {
    const { plan } = await planned(w);
    fs.writeFileSync(path.join(w.handle.path, "stray.txt"), "stray\n");
    const m = w.main("main.txt", "main moved on");
    const interventions = { workspace: w.workspace };

    const done = await cli(w.p.dir, ["rerun", "1", "--from-main", "--yes"], { interventions });
    assert.equal(done.code, 0, done.err);
    assert.ok(
      done.out.includes(`${planLine(w, m, w.base, 1, 1)}\n      commit ${plan.slice(0, 12)} Plan: half done\n      stray.txt\n`),
      done.out,
    );
    assert.ok(done.out.includes(`${doneLine(w, m)}\n`), done.out);
    assert.equal(head(w), m);
    assert.equal(branchOf(w), `refs/heads/transit/${w.card.cardId}`);
    assert.equal(await baseCommit(w), m);
    assert.ok(!fs.existsSync(path.join(w.handle.path, "stray.txt")));

    const rerun = payloadOf((await events(w, "card-rerun"))[0]);
    assert.deepEqual(rerun.fromMain, { commit: m, startPoint: "HEAD", source: "checkout", from: w.repo.dir, previousBase: w.base });
    assert.equal((rerun.removed as { workspace: { resetTo: string } }).workspace.resetTo, m);
    assert.equal(rerun.degradedFrom, undefined);

    const all = await events(w);
    const at = all.findIndex((e) => e.kind === "card-rerun");
    const entry = payloadOf(all[at + 1]);
    assert.equal(all[at + 1].kind, "workspace-entered");
    assert.deepEqual(entry, {
      stage: "Plan",
      track: "Plan",
      visit: 1,
      workspace: w.handle.path,
      kind: "git-clone",
      commit: m,
      dirty: 0,
      dirtyPaths: [],
      untrusted: null,
      snapshot: null,
      snapshotRef: null,
      snapshotError: null,
      source: "rerun-from-main",
    });
    assert.equal(all[at + 1].needsHuman, false);
    assert.equal((await w.board.getCard(w.card.cardId)).status, "idle");
    assert.equal((await w.board.needsHuman({ cardId: w.card.cardId })).length, 0);

    const logs = await cli(w.p.dir, ["logs", "1"]);
    assert.ok(logs.out.includes(`from main HEAD ${m.slice(0, 12)}`), logs.out);
    assert.ok(logs.out.includes("by rerun --from-main"), logs.out);

    // Scenario 4: a later plain rerun of the same visit resets to that commit, not to the old entry or main now.
    const later = w.commit("again.md", "Plan: again");
    const m2 = w.main("main2.txt", "main moved again");
    const plain = await cli(w.p.dir, ["rerun", "1", "--yes"], { interventions });
    assert.equal(plain.code, 0, plain.err);
    assert.ok(
      plain.out.includes(`  reset workspace ${w.handle.path} to ${m} — where the card entered Plan: discard 0 changed path(s) and 1 commit(s) made since:\n      commit ${later.slice(0, 12)} Plan: again\n`),
      plain.out,
    );
    assert.equal(head(w), m);
    assert.notEqual(head(w), m2);
    assert.equal(await baseCommit(w), m);
    assert.equal(payloadOf((await events(w, "card-rerun"))[1]).fromMain, undefined);
    assert.equal((await events(w, "workspace-entered")).length, 2);
  } finally {
    await w.board.close();
  }
});

test("scenario 1, with confirmation: the plan names the commit before anything is reset, and a no changes nothing but the fetch", async () => {
  const w = await world("from-main-confirm");
  try {
    await planned(w);
    const m = w.main("main.txt", "main moved on");
    const interventions = { workspace: w.workspace };
    const before = await snapshot(w.board, w.card.cardId);
    const record = readRecord(w.root, w.card.cardId);
    const was = head(w);
    const asked: string[] = [];
    const no = await cli(w.p.dir, ["rerun", "1", "--from-main"], {
      interventions,
      interactive: true,
      confirm: async (q) => {
        asked.push(q);
        return false;
      },
    });
    assert.equal(no.code, 1);
    assert.equal(asked.length, 1);
    assert.ok(no.out.includes(planLine(w, m, w.base, 0, 1)), no.out);
    assert.deepEqual(await snapshot(w.board, w.card.cardId), before);
    assert.deepEqual(readRecord(w.root, w.card.cardId), record);
    assert.equal(head(w), was);
  } finally {
    await w.board.close();
  }
});

test("scenario 2: retry --from-main reruns from the checkout's HEAD and never asks for the session", async () => {
  const w = await world("from-main-retry");
  try {
    await planned(w);
    await plantClaim(w.board, w.card.cardId, { track: "Plan", visit: 1, sessionId: "ses_alive" });
    const m = w.main("main.txt", "main moved on");
    const asked: string[] = [];
    const getConversation = async (contextId: string) => {
      asked.push(contextId);
      return { contextId, sessionId: "ses_alive" } as never;
    };
    const done = await cli(w.p.dir, ["retry", "1", "--from-main", "--yes"], { interventions: { workspace: w.workspace, getConversation } });
    assert.equal(done.code, 0, done.err);
    assert.deepEqual(asked, []);
    assert.ok(
      done.err.includes(`warning: retry --from-main does not continue card 1's session: it reruns "Plan" from HEAD at ${m.slice(0, 12)} instead.\n`),
      done.err,
    );
    assert.ok(done.out.includes(planLine(w, m, w.base, 0, 1)), done.out);
    assert.ok(done.out.includes(doneLine(w, m)), done.out);
    assert.equal(head(w), m);
    assert.equal(await baseCommit(w), m);
    const rerun = payloadOf((await events(w, "card-rerun"))[0]);
    assert.equal(rerun.degradedFrom, "retry");
    assert.equal(rerun.reason, "--from-main restarts the stage from HEAD");
    assert.equal((rerun.fromMain as { commit: string }).commit, m);
    assert.deepEqual(await events(w, "card-retried"), []);
    assert.equal((await events(w, "workspace-entered")).length, 2);
  } finally {
    await w.board.close();
  }
});

test("scenario 3: without the flag, a rerun after main moved resets to the entry and leaves the base", async () => {
  const w = await world("from-main-plain");
  try {
    const { entered } = await planned(w);
    w.main("main.txt", "main moved on");
    const done = await cli(w.p.dir, ["rerun", "1", "--yes"], { interventions: { workspace: w.workspace } });
    assert.equal(done.code, 0, done.err);
    assert.equal(head(w), entered);
    assert.equal(await baseCommit(w), w.base);
    assert.ok(done.out.includes("card 1 is idle in Plan with this stage's work removed; the next tick runs it from the start\n"), done.out);
    const rerun = payloadOf((await events(w, "card-rerun"))[0]);
    assert.ok(!("fromMain" in rerun));
    assert.equal((await events(w, "workspace-entered")).length, 1);
  } finally {
    await w.board.close();
  }
});

test("a visit nothing ran in resets to the checkout's HEAD and writes no entry", async () => {
  const w = await world("from-main-no-visit");
  try {
    await stall(w.board, w.card.cardId);
    const m = w.main("main.txt", "main moved on");
    const done = await cli(w.p.dir, ["rerun", "1", "--from-main", "--yes"], { interventions: { workspace: w.workspace } });
    assert.equal(done.code, 0, done.err);
    assert.ok(done.out.includes(planLine(w, m, w.base, 0, 0)), done.out);
    assert.equal(head(w), m);
    assert.equal(await baseCommit(w), m);
    assert.deepEqual(await events(w, "workspace-entered"), []);
  } finally {
    await w.board.close();
  }
});

/** Runs `argv` and asserts the refusal: exit 1, `nexus transit <command>: <line>` on stderr, and nothing changed. */
async function refuses(w: World, argv: string[], line: string): Promise<void> {
  const before = await snapshot(w.board, w.card.cardId);
  const record = readRecord(w.root, w.card.cardId);
  const present = fs.existsSync(w.handle.path);
  const was = present ? head(w) : null;
  const branch = present ? branchOf(w) : null;
  const run = await cli(w.p.dir, argv, { interventions: { workspace: w.workspace } });
  assert.equal(run.code, 1, run.out + run.err);
  assert.equal(run.err, `nexus transit ${argv[0]}: ${line}\n`);
  assert.equal(run.out, "");
  assert.deepEqual(await snapshot(w.board, w.card.cardId), before);
  assert.deepEqual(readRecord(w.root, w.card.cardId), record);
  if (present) {
    assert.equal(head(w), was);
    assert.equal(branchOf(w), branch);
  } else {
    assert.ok(!fs.existsSync(w.handle.path));
  }
}

const COMMANDS = ["rerun", "retry"] as const;

test("scenario 5: a commit from an earlier stage that main lacks refuses; once merged into main, the rerun goes ahead", async () => {
  const w = await world("from-main-earlier", { madeIn: "Design" });
  try {
    const design = w.commit("spec.md", "Design: spec");
    await move(w.board, w.card.cardId, "Design", "Plan");
    await plantEntry(w.board, w.card.cardId, { stage: "Plan", visit: 1, workspace: w.handle.path, commit: design });
    const plan = w.commit("plan.md", "Plan: half done");
    await stall(w.board, w.card.cardId);
    const m = w.main("main.txt", "main moved on");
    for (const command of COMMANDS) {
      await refuses(
        w,
        [command, "1", "--from-main", "--yes"],
        `card 1's branch holds 1 commit(s) from before this visit to Plan that HEAD at ${m.slice(0, 12)} does not contain: ` +
          `${design.slice(0, 12)} Design: spec; --from-main would drop them, so it will not reset the workspace. ` +
          `Merge them into HEAD first, or nexus transit ${command} 1 without --from-main resets to where the card entered Plan`,
      );
    }

    w.repo.git(["fetch", "-q", w.handle.path, `refs/heads/transit/${w.card.cardId}`]);
    w.repo.git(["merge", "-q", "--no-edit", design]);
    const merged = w.repo.git(["rev-parse", "HEAD"]);
    const done = await cli(w.p.dir, ["rerun", "1", "--from-main", "--yes"], { interventions: { workspace: w.workspace } });
    assert.equal(done.code, 0, done.err);
    assert.ok(done.out.includes(`${planLine(w, merged, w.base, 0, 1)}\n      commit ${plan.slice(0, 12)} Plan: half done\n`), done.out);
    assert.equal(head(w), merged);
    assert.equal(await baseCommit(w), merged);
    assert.ok(fs.existsSync(path.join(w.handle.path, "spec.md")));
    assert.ok(!fs.existsSync(path.join(w.handle.path, "plan.md")));
  } finally {
    await w.board.close();
  }
});

test("scenario 5: an entry with uncommitted paths, saved or not, refuses", async () => {
  const w = await world("from-main-dirty");
  try {
    const entered = head(w);
    await plantEntry(w.board, w.card.cardId, {
      stage: "Plan",
      visit: 1,
      workspace: w.handle.path,
      commit: entered,
      dirtyPaths: ["a.md", "b.md", "c.md", "d.md", "e.md", "f.md"],
      snapshot: "f".repeat(40),
      snapshotRef: `refs/worktree/transit/entry/${w.card.cardId}/1/Plan/${"f".repeat(40)}`,
    });
    w.commit("plan.md", "Plan: half done");
    await stall(w.board, w.card.cardId);
    w.main("main.txt", "main moved on");
    for (const command of COMMANDS) {
      await refuses(
        w,
        [command, "1", "--from-main", "--yes"],
        `card 1 entered Plan with 6 uncommitted path(s) in ${w.handle.path}: a.md, b.md, c.md, d.md, e.md, …; ` +
          `they were made on ${entered.slice(0, 12)}, and --from-main cannot carry them onto HEAD, so it will not reset the workspace. ` +
          `nexus transit ${command} 1 without --from-main resets to where the card entered Plan and puts them back`,
      );
    }
  } finally {
    await w.board.close();
  }
});

test("scenario 5: a live lease refuses, and the reset is never deferred", async () => {
  const w = await world("from-main-live");
  try {
    await planned(w);
    w.main("main.txt", "main moved on");
    plantLease(w.board.paths.leaseFile, {
      cardId: w.card.cardId,
      track: "Plan",
      fence: 1,
      acquiredAt: 1,
      daemonId: dmn(9),
      expiresAt: Date.now() + 3_600_000,
      sessionId: "ses_live",
    });
    for (const command of COMMANDS) {
      await refuses(
        w,
        [command, "1", "--from-main", "--yes"],
        `card 1 is running at Plan; --from-main reads and resets the workspace only once nothing runs in it. ` +
          `nexus transit stop 1 ends the run; then nexus transit ${command} 1 --from-main`,
      );
    }
  } finally {
    await w.board.close();
  }
});

test("scenario 5: a running card refuses retry --from-main with retry's own line", async () => {
  const w = await world("from-main-running");
  try {
    await planned(w);
    plantLease(w.board.paths.leaseFile, { cardId: w.card.cardId, track: "Plan", fence: 1, acquiredAt: 1, daemonId: dmn(9), expiresAt: Date.now() + 3_600_000, sessionId: "ses_live" });
    // A card is running when it is idle and holds a live lease.
    await w.board.write((tx) => tx.setCardStatus(w.card.cardId, "idle"));
    assert.equal((await w.board.getCard(w.card.cardId)).running, true);
    await refuses(w, ["retry", "1", "--from-main", "--yes"], "card 1 is running at Plan; there is nothing to retry. nexus transit stop 1 ends it");
  } finally {
    await w.board.close();
  }
});

test("scenario 5: a missing clone and a dispatched visit with no entry refuse", async () => {
  const w = await world("from-main-missing");
  try {
    await plantClaim(w.board, w.card.cardId, { track: "Plan", visit: 1, sessionId: "ses_gone" });
    await stall(w.board, w.card.cardId);
    w.main("main.txt", "main moved on");
    for (const command of COMMANDS) {
      await refuses(
        w,
        [command, "1", "--from-main", "--yes"],
        `card 1's visit to Plan started before nexus recorded where a card enters a stage, so a rerun cannot tell this stage's commits in ${w.handle.path} ` +
          `from earlier stages'; it will not reset the workspace to its base. nexus transit restart 1 Design starts the card over from Design`,
      );
    }
    fs.rmSync(w.handle.path, { recursive: true, force: true });
    for (const command of COMMANDS) {
      await refuses(
        w,
        [command, "1", "--from-main", "--yes"],
        `card 1's workspace ${w.handle.path} is missing on this host, so --from-main has nothing to reset; nexus transit ${command} 1 without it`,
      );
    }
  } finally {
    await w.board.close();
  }
});

test("scenario 5: a tmpdir workspace and a stage with no workspace refuse", async () => {
  for (const type of ["tmpdir", "none"] as const) {
    const p = makeRunProject({ stages: [{ name: "Plan" }, { name: "Done", roster: null, advanceOn: "manual" }], workspace: type });
    made.push(p.dir, p.workspaceRoot);
    const board = await openBoard({ projectDir: p.dir });
    try {
      const [card] = await seedCards(board, [{ title: "Rate limits", stage: "Plan" }]);
      await stall(board, card.cardId);
      const before = await snapshot(board, card.cardId);
      for (const command of COMMANDS) {
        const run = await cli(p.dir, [command, "1", "--from-main", "--yes"]);
        assert.equal(run.code, 1, run.out + run.err);
        const line =
          type === "none"
            ? `stage "Plan" provisions no workspace, so --from-main has nothing to reset; nexus transit ${command} 1 without it`
            : `card 1's workspace ${path.join(p.workspaceRoot, card.cardId)} is a tmpdir, which keeps no commits, so --from-main has nothing to reset; nexus transit ${command} 1 without it`;
        assert.equal(run.err, `nexus transit ${command}: ${line}\n`);
        assert.deepEqual(await snapshot(board, card.cardId), before);
      }
    } finally {
      await board.close();
    }
  }
});

test("--from-main is a flag of retry and rerun only", async () => {
  const w = await world("from-main-flag");
  try {
    const before = await snapshot(w.board, w.card.cardId);
    for (const command of ["stop", "park"]) {
      const run = await cli(w.p.dir, [command, "1", "--from-main", "--yes"], { interventions: { workspace: w.workspace } });
      assert.equal(run.code, 2, `${command}: ${run.err}`);
      assert.match(run.err, /--from-main/);
    }
    const help = await cli(w.p.dir, ["--help"]);
    assert.ok(help.out.includes("$ nexus transit retry|rerun <card> --from-main [--yes]"), help.out);
    assert.deepEqual(await snapshot(w.board, w.card.cardId), before);
  } finally {
    await w.board.close();
  }
});
