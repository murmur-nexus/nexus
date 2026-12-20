// A rerun (or a retry that falls back to one) resets a git workspace to where
// the card entered its current stage on this visit (`workspace-entered`), not
// to the commit the workspace was made from: every earlier stage's commits and
// files survive. delete still resets to the base. Real git.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { SessionNotFoundError } from "../src/client.js";
import { openBoard, type BoardService, type StoredCard } from "../src/transit/board/index.js";
import { transitContextId } from "../src/transit/run/contextId.js";
import { createWorkspaceProvider, type WorkspaceContext, type WorkspaceHandle, type WorkspaceProviderSpec } from "../src/transit/workspace/index.js";
import { createTickEngine } from "../src/transit/run/index.js";
import { cli, machineWith, patchPreset, plantClaim, plantEntry, produce, snapshot, stopCapsuleReporting } from "./support/intervene.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset } from "./support/transitRun.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { plantLease } from "./support/transitBoard.js";
import { makeRunProject, seedCards, THREADED_AGENT_MANIFEST, type RunProject } from "./support/transitRun.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

interface World {
  repo: TestRepo;
  p: RunProject;
  board: BoardService;
  card: StoredCard;
  handle: WorkspaceHandle;
  base: string;
  workspace: (s: WorkspaceProviderSpec, ctx: WorkspaceContext) => ReturnType<typeof createWorkspaceProvider>;
  commit: (name: string, subject: string, body?: string) => string;
}

/**
 * A card made in Design with its git-clone provisioned there, Work and Review
 * after it. `fanOut` makes Work a fan-out stage of tracks a and b, joined at
 * Gather.
 */
async function world(name: string, opts: { fanOut?: boolean; madeIn?: string } = {}): Promise<World> {
  const repo = makeRepo(name);
  made.push(repo.parent);
  fs.writeFileSync(path.join(repo.dir, ".gitignore"), "*.log\n");
  repo.git(["add", ".gitignore"]);
  repo.git(["commit", "-qm", "ignore logs"]);
  const p = makeRunProject({ stages: [{ name: "Design" }, { name: "Work" }, { name: "Review" }], deliverableKinds: ["specification"], manifest: THREADED_AGENT_MANIFEST });
  made.push(p.dir, p.workspaceRoot);
  const spec = { type: "git-clone", config: { repo: repo.dir } };
  patchPreset(p.presetFile, (stages, preset) => {
    preset.workspace_provider = spec;
    if (opts.fanOut) {
      const work = stages.find((s) => s.name === "Work")!;
      delete work.executor;
      work.mode = "fan_out";
      work.tracks = ["a", "b"].map((t) => ({ name: t, executor: { type: "script", apply: "true", reverse: "true" } }));
      stages.splice(stages.indexOf(work) + 1, 0, { name: "Gather", join: "all", executor: null, advance_on: "manual" });
    }
  });
  const workspace = (s: WorkspaceProviderSpec, ctx: WorkspaceContext) => createWorkspaceProvider(s, { ...ctx, env: repo.env });
  const board = await openBoard({ projectDir: p.dir });
  const [card] = await seedCards(board, [{ title: "Rate limits", stage: opts.madeIn ?? "Design" }]);
  const provider = (await workspace(spec, { projectDir: p.dir }))!;
  const { handle } = await provider.provision({ cardId: card.cardId, stage: opts.madeIn ?? "Design" });
  const base = repo.git(["rev-parse", "HEAD"], handle.path);
  const commit = (file: string, subject: string, body = `${file}\n`) => {
    fs.writeFileSync(path.join(handle.path, file), body);
    repo.git(["add", file], handle.path);
    repo.git(["commit", "-qm", subject], handle.path);
    return repo.git(["rev-parse", "HEAD"], handle.path);
  };
  return { repo, p, board, card, handle, base, workspace, commit };
}

async function move(board: BoardService, cardId: string, from: string, to: string, outcome: "advanced" | "routed" | "manual" = "advanced") {
  await board.write((tx) => {
    tx.moveCard(cardId, { stage: to });
    tx.recordTransition({ cardId, fromStage: from, toStage: to, outcome, actor: "test" });
  });
}

async function stall(board: BoardService, cardId: string): Promise<void> {
  await board.write((tx) => {
    tx.setCardStatus(cardId, "stalled");
    tx.appendEvent({ cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed" });
  });
}

/** Design committed `spec.md` and attached it; the card moved to Work, entered at Design's commit, and Work committed and left a stray. */
async function designThenWork(w: World): Promise<{ design: string; work: string }> {
  const design = w.commit("spec.md", "Design: card 1", "# Spec\n\n## Scope\n");
  await produce(w.board, w.card.cardId, "Design", [{ name: "spec.md", kind: "specification", uri: "spec.md" }]);
  await move(w.board, w.card.cardId, "Design", "Work");
  await plantEntry(w.board, w.card.cardId, { stage: "Work", visit: 1, workspace: w.handle.path, commit: design });
  await plantClaim(w.board, w.card.cardId, { track: "Work", visit: 1, sessionId: "ses_gone" });
  const work = w.commit("work.txt", "Work: half done");
  fs.writeFileSync(path.join(w.handle.path, "half.txt"), "half\n");
  await stall(w.board, w.card.cardId);
  return { design, work };
}

function head(w: World): string {
  return w.repo.git(["rev-parse", "HEAD"], w.handle.path);
}

function log(w: World): string {
  return w.repo.git(["log", "--format=%s"], w.handle.path);
}

test("acceptance: a retry that falls back to a rerun keeps Design's commit and specification and drops only Work's", async () => {
  const w = await world("rerun-entry-accept");
  try {
    const { design, work } = await designThenWork(w);
    plantLease(w.board.paths.leaseFile, { cardId: w.card.cardId, track: "Work", fence: 1, acquiredAt: 1, sessionId: "ses_gone" });
    const { boardId } = await w.board.info();
    const contextId = transitContextId(boardId, w.card.cardId, "Work");
    const gone = async () => {
      throw new SessionNotFoundError(contextId);
    };
    const interventions = { workspace: w.workspace, getConversation: gone };

    const before = await snapshot(w.board, w.card.cardId);
    const asked = await cli(w.p.dir, ["retry", "1"], { interventions });
    assert.equal(asked.code, 1);
    assert.deepEqual(await snapshot(w.board, w.card.cardId), before);
    const plan =
      `  reset workspace ${w.handle.path} to ${design} — where the card entered Work from Design: discard 1 changed path(s) and 1 commit(s) made since:\n` +
      `      commit ${work.slice(0, 12)} Work: half done\n` +
      `      half.txt\n`;
    assert.ok(asked.out.includes(plan), asked.out);
    assert.ok(!asked.out.includes("Design: card 1"), asked.out);
    assert.ok(!asked.out.includes("spec.md"), asked.out);

    const done = await cli(w.p.dir, ["retry", "1", "--yes"], { interventions });
    assert.equal(done.code, 0, done.err);
    assert.ok(done.out.includes(plan), done.out);
    assert.equal(head(w), design);
    assert.equal(log(w).split("\n")[0], "Design: card 1");
    assert.ok(!log(w).includes("Work: half done"));
    assert.ok(fs.existsSync(path.join(w.handle.path, "spec.md")));
    assert.equal(fs.existsSync(path.join(w.handle.path, "half.txt")), false);
    assert.equal(w.repo.git(["symbolic-ref", "--short", "HEAD"], w.handle.path), `transit/${w.card.cardId}`);

    const listed = await cli(w.p.dir, ["deliverables", "1"], { interventions: { workspace: w.workspace } });
    assert.equal(listed.code, 0, listed.err);
    assert.match(listed.out, /spec\.md/);
    assert.ok(!listed.out.includes("(missing)"), listed.out);

    const rerun = (await w.board.listEvents({ cardId: w.card.cardId })).find((e) => e.kind === "card-rerun")!;
    const payload = rerun.payload as { degradedFrom: string; removed: { workspace: { resetTo: string; droppedCommits: number; discarded: string[] } } };
    assert.equal(payload.degradedFrom, "retry");
    assert.deepEqual(payload.removed.workspace, { path: w.handle.path, discarded: ["half.txt"], droppedCommits: 1, resetTo: design, restored: null });
  } finally {
    await w.board.close();
  }
});

test("rerun: declined changes nothing; confirmed resets to the entry point and keeps ignored files", async () => {
  const w = await world("rerun-entry-plain");
  try {
    const { design, work } = await designThenWork(w);
    fs.writeFileSync(path.join(w.handle.path, "build.log"), "log\n");
    const interventions = { workspace: w.workspace };
    const no = await cli(w.p.dir, ["rerun", "1"], { interactive: true, confirm: async () => false, interventions });
    assert.equal(no.code, 1);
    assert.match(no.out, /nothing was changed\n$/);
    assert.equal(head(w), work);
    assert.ok(fs.existsSync(path.join(w.handle.path, "half.txt")));

    const yes = await cli(w.p.dir, ["rerun", "1"], { interactive: true, confirm: async () => true, interventions });
    assert.equal(yes.code, 0, yes.err);
    assert.ok(yes.out.includes(`reset workspace ${w.handle.path} to ${design} — where the card entered Work from Design: discard 1 changed path(s)`), yes.out);
    assert.ok(!yes.out.includes("build.log"), "an ignored file is not listed: it is kept");
    assert.equal(head(w), design);
    assert.ok(fs.existsSync(path.join(w.handle.path, "build.log")));
    assert.ok(fs.existsSync(path.join(w.handle.path, "spec.md")));
    assert.deepEqual(
      (await w.board.listDeliverables(w.card.cardId)).map((d) => d.name),
      ["spec.md"],
    );
  } finally {
    await w.board.close();
  }
});

test("rerun on a return visit resets to that visit's entry, keeping the first Work visit's commits and Review's", async () => {
  const w = await world("rerun-entry-return");
  try {
    const design = w.commit("spec.md", "Design: card 1");
    await move(w.board, w.card.cardId, "Design", "Work");
    await plantEntry(w.board, w.card.cardId, { stage: "Work", visit: 1, workspace: w.handle.path, commit: design });
    await plantClaim(w.board, w.card.cardId, { track: "Work", visit: 1 });
    const work1 = w.commit("one.txt", "Work: first visit");
    await move(w.board, w.card.cardId, "Work", "Review");
    const review = w.commit("review.txt", "Review: notes");
    await move(w.board, w.card.cardId, "Review", "Work", "routed");
    await plantEntry(w.board, w.card.cardId, { stage: "Work", visit: 2, workspace: w.handle.path, commit: review });
    await plantClaim(w.board, w.card.cardId, { track: "Work", visit: 2 });
    const work2 = w.commit("two.txt", "Work: second visit");
    await stall(w.board, w.card.cardId);

    const run = await cli(w.p.dir, ["rerun", "1", "--yes"], { interventions: { workspace: w.workspace } });
    assert.equal(run.code, 0, run.err);
    assert.ok(
      run.out.includes(
        `reset workspace ${w.handle.path} to ${review} — where the card entered Work from Review: discard 0 changed path(s) and 1 commit(s) made since:\n` +
          `      commit ${work2.slice(0, 12)} Work: second visit\n`,
      ),
      run.out,
    );
    assert.ok(!run.out.includes(work1.slice(0, 12)) && !run.out.includes(design.slice(0, 12)), run.out);
    assert.equal(head(w), review);
    assert.deepEqual(log(w).split("\n").slice(0, 3), ["Review: notes", "Work: first visit", "Design: card 1"]);
  } finally {
    await w.board.close();
  }
});

test("rerun of a fan-out stage resets to the earliest entry among its tracks", async () => {
  const w = await world("rerun-entry-fanout", { fanOut: true });
  try {
    const design = w.commit("spec.md", "Design: card 1");
    await move(w.board, w.card.cardId, "Design", "Work");
    await plantEntry(w.board, w.card.cardId, { stage: "Work", track: "Work.b", visit: 1, workspace: w.handle.path, commit: design });
    const b = w.commit("b.txt", "Work.b: done");
    await plantEntry(w.board, w.card.cardId, { stage: "Work", track: "Work.a", visit: 1, workspace: w.handle.path, commit: b });
    const a = w.commit("a2.txt", "Work.a: done");
    await stall(w.board, w.card.cardId);

    const run = await cli(w.p.dir, ["rerun", "1", "--yes"], { interventions: { workspace: w.workspace } });
    assert.equal(run.code, 0, run.err);
    assert.ok(
      run.out.includes(
        `reset workspace ${w.handle.path} to ${design} — where the card entered Work.b from Design: discard 0 changed path(s) and 2 commit(s) made since:\n` +
          `      commit ${a.slice(0, 12)} Work.a: done\n      commit ${b.slice(0, 12)} Work.b: done\n`,
      ),
      run.out,
    );
    assert.equal(head(w), design);
  } finally {
    await w.board.close();
  }
});

test("a card made in Work names no stage it came from", async () => {
  const w = await world("rerun-entry-made", { madeIn: "Work" });
  try {
    await plantEntry(w.board, w.card.cardId, { stage: "Work", workspace: w.handle.path, commit: w.base });
    w.commit("w.txt", "Work: one");
    await stall(w.board, w.card.cardId);
    const run = await cli(w.p.dir, ["rerun", "1", "--yes"], { interventions: { workspace: w.workspace } });
    assert.equal(run.code, 0, run.err);
    assert.ok(run.out.includes(`reset workspace ${w.handle.path} to ${w.base} — where the card entered Work: discard 0 changed path(s) and 1 commit(s) made since:\n`), run.out);
    assert.equal(head(w), w.base);
  } finally {
    await w.board.close();
  }
});

test("a visit dispatched before entry points were recorded refuses rerun and retry, naming restart", async () => {
  const w = await world("rerun-entry-legacy");
  try {
    w.commit("spec.md", "Design: card 1");
    await move(w.board, w.card.cardId, "Design", "Work");
    await plantClaim(w.board, w.card.cardId, { track: "Work", visit: 1, sessionId: "ses_gone" });
    w.commit("w.txt", "Work: half done");
    await stall(w.board, w.card.cardId);
    const before = { board: await snapshot(w.board, w.card.cardId), head: head(w) };
    const why =
      `card 1's visit to Work started before nexus recorded where a card enters a stage, so a rerun cannot tell this stage's commits in ${w.handle.path} ` +
      `from earlier stages'; it will not reset the workspace to its base. nexus transit restart 1 Design starts the card over from Design`;

    const rerun = await cli(w.p.dir, ["rerun", "1", "--yes"], { interventions: { workspace: w.workspace } });
    assert.equal(rerun.code, 1);
    assert.equal(rerun.err, `nexus transit rerun: ${why}\n`);

    plantLease(w.board.paths.leaseFile, { cardId: w.card.cardId, track: "Work", fence: 1, acquiredAt: 1, sessionId: "ses_gone" });
    const { boardId } = await w.board.info();
    const contextId = transitContextId(boardId, w.card.cardId, "Work");
    const retry = await cli(w.p.dir, ["retry", "1", "--yes"], {
      interventions: {
        workspace: w.workspace,
        getConversation: async () => {
          throw new SessionNotFoundError(contextId);
        },
      },
    });
    assert.equal(retry.code, 1);
    assert.ok(
      retry.err.includes(
        `nexus transit retry: card 1 cannot be continued (mur has no conversation ${contextId}, which session ses_gone ran under: the run was killed or failed before mur saved one, its capsule did not set lifecycle.conversation: threaded when it ran, or the conversation was removed since) and cannot be rerun: ${why}\n`,
      ),
      retry.err,
    );
    assert.deepEqual({ board: await snapshot(w.board, w.card.cardId), head: head(w) }, before);
  } finally {
    await w.board.close();
  }
});

test("no entry and no claim in this visit: the rerun resets nothing", async () => {
  const w = await world("rerun-entry-none");
  try {
    const design = w.commit("spec.md", "Design: card 1");
    await move(w.board, w.card.cardId, "Design", "Work");
    await stall(w.board, w.card.cardId);
    const run = await cli(w.p.dir, ["rerun", "1", "--yes"], { interventions: { workspace: w.workspace } });
    assert.equal(run.code, 0, run.err);
    assert.ok(!run.out.includes("reset workspace"), run.out);
    assert.equal(head(w), design);
  } finally {
    await w.board.close();
  }
});

test("an entry with uncommitted paths, or whose paths were not read, refuses", async () => {
  const w = await world("rerun-entry-dirty");
  try {
    const design = w.commit("spec.md", "Design: card 1");
    await move(w.board, w.card.cardId, "Design", "Work");
    const paths = ["a.md", "b.md", "c.md", "d.md", "e.md", "f.md"];
    await plantEntry(w.board, w.card.cardId, { stage: "Work", workspace: w.handle.path, commit: design, dirtyPaths: paths });
    await stall(w.board, w.card.cardId);
    const before = await snapshot(w.board, w.card.cardId);
    const run = await cli(w.p.dir, ["rerun", "1", "--yes"], { interventions: { workspace: w.workspace } });
    assert.equal(run.code, 1);
    assert.equal(
      run.err,
      `nexus transit rerun: card 1 entered Work with 6 uncommitted path(s) in ${w.handle.path}: a.md, b.md, c.md, d.md, e.md, …; ` +
        `a rerun cannot put them back after resetting, so it will not reset the workspace. nexus transit restart 1 Design starts the card over from Design\n`,
    );
    assert.deepEqual(await snapshot(w.board, w.card.cardId), before);
  } finally {
    await w.board.close();
  }

  const u = await world("rerun-entry-unread");
  try {
    await move(u.board, u.card.cardId, "Design", "Work");
    await plantEntry(u.board, u.card.cardId, { stage: "Work", workspace: u.handle.path, commit: u.base, dirtyPaths: null, untrusted: "a populated submodule" });
    await stall(u.board, u.card.cardId);
    const run = await cli(u.p.dir, ["rerun", "1", "--yes"], { interventions: { workspace: u.workspace } });
    assert.equal(run.code, 1);
    assert.equal(
      run.err,
      `nexus transit rerun: card 1 entered Work when nexus would not run git status in ${u.handle.path} (a populated submodule), ` +
        `so whether earlier stages left uncommitted work there is not known; a rerun will not reset the workspace. nexus transit restart 1 Design starts the card over from Design\n`,
    );
  } finally {
    await u.board.close();
  }
});

test("an entry commit that no longer exists in the clone refuses, and nothing changes", async () => {
  const w = await world("rerun-entry-gone");
  try {
    await move(w.board, w.card.cardId, "Design", "Work");
    const missing = "0123456789abcdef0123456789abcdef01234567";
    await plantEntry(w.board, w.card.cardId, { stage: "Work", workspace: w.handle.path, commit: missing });
    w.commit("w.txt", "Work: one");
    await stall(w.board, w.card.cardId);
    const before = { board: await snapshot(w.board, w.card.cardId), head: head(w) };
    const run = await cli(w.p.dir, ["rerun", "1", "--yes"], { interventions: { workspace: w.workspace } });
    assert.equal(run.code, 1);
    assert.equal(run.err, `nexus transit rerun: card 1's workspace ${w.handle.path} cannot be reset to ${missing}: it no longer names a commit there\n`);
    assert.deepEqual({ board: await snapshot(w.board, w.card.cardId), head: head(w) }, before);
  } finally {
    await w.board.close();
  }
});

test("a live run: the dispatch records the entry, and the rerun resets to it once the run has stopped", async () => {
  const w = await world("rerun-entry-live");
  try {
    const design = w.commit("spec.md", "Design: card 1");
    await move(w.board, w.card.cardId, "Design", "Work");
    let runCommit = "";
    const launcher = fakeLauncher({
      onLaunch: () => {
        runCommit = w.commit("live.txt", "Work: live");
      },
    });
    const engine = await createTickEngine({
      board: w.board,
      preset: await loadTestPreset(w.p.presetFile),
      projectDir: w.p.dir,
      launcher,
      reports: NO_REPORT_STORE,
      daemonId: dmn(1),
      preflight: PASSING_PREFLIGHT,
      workspace: w.workspace,
    });
    await engine.tick();
    assert.equal(launcher.launches.length, 1);
    const sessionId = launcher.launches[0].runId.sessionId!;
    assert.notEqual(head(w), design);

    const run = await cli(w.p.dir, ["rerun", "1", "--yes"], {
      interventions: { workspace: w.workspace, readMachine: async () => machineWith(sessionId), stopCapsule: stopCapsuleReporting("ended") },
    });
    assert.equal(run.code, 0, run.err);
    assert.ok(
      run.out.includes(
        `  reset workspace ${w.handle.path} to ${design} — where the card entered Work from Design: discard every changed path and commit made since, read once the run has stopped\n`,
      ),
      run.out,
    );
    assert.equal(head(w), design);
    assert.ok(!log(w).includes("Work: live") && runCommit !== "");
    const rerun = (await w.board.listEvents({ cardId: w.card.cardId })).find((e) => e.kind === "card-rerun")!;
    assert.equal((rerun.payload as { removed: { workspace: { resetTo: string } } }).removed.workspace.resetTo, design);
    launcher.endAll();
    await engine.drain();
  } finally {
    await w.board.close();
  }
});
