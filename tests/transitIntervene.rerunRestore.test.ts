// A rerun (or a retry that falls back to one) of a stage the card entered with
// uncommitted paths: the tick engine saved them when the card entered, and the
// rerun resets the workspace to the entry commit and puts them back, so the
// earlier stage's uncommitted work survives and only this stage's is
// discarded. Real git, a real tick engine with an in-process launcher.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { SessionNotFoundError } from "../src/client.js";
import { openBoard, type BoardService, type StoredCard } from "../src/transit/board/index.js";
import { transitContextId } from "../src/transit/run/contextId.js";
import { createTickEngine, type TickEngine } from "../src/transit/run/index.js";
import { createWorkspaceProvider, type WorkspaceContext, type WorkspaceHandle, type WorkspaceProviderSpec } from "../src/transit/workspace/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { cli, machineWith, patchPreset, plantEntry, produce, snapshot, stopCapsuleReporting } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, THREADED_AGENT_MANIFEST, type RunProject } from "./support/transitRun.js";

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
}

/** A card made in Design with its git-clone provisioned there, Work and Review after it; `*.log` is ignored. */
async function world(name: string): Promise<World> {
  const repo = makeRepo(name);
  made.push(repo.parent);
  fs.writeFileSync(path.join(repo.dir, ".gitignore"), "*.log\n");
  repo.git(["add", ".gitignore"]);
  repo.git(["commit", "-qm", "ignore logs"]);
  const p = makeRunProject({ stages: [{ name: "Design" }, { name: "Work" }, { name: "Review" }], deliverableKinds: ["specification"], manifest: THREADED_AGENT_MANIFEST });
  made.push(p.dir, p.workspaceRoot);
  const spec = { type: "git-clone", config: { repo: repo.dir } };
  patchPreset(p.presetFile, (_stages, preset) => {
    preset.workspace_provider = spec;
    // The test's own commits stand in for Design's run; commit_identity's after-run rewrite would rename them under the entry point.
    preset.commit_identity = false;
  });
  const workspace = (s: WorkspaceProviderSpec, ctx: WorkspaceContext) => createWorkspaceProvider(s, { ...ctx, env: repo.env });
  const board = await openBoard({ projectDir: p.dir });
  const [card] = await seedCards(board, [{ title: "Rate limits", stage: "Design" }]);
  const provider = (await workspace(spec, { projectDir: p.dir }))!;
  const { handle } = await provider.provision({ cardId: card.cardId, stage: "Design" });
  return { repo, p, board, card, handle, base: repo.git(["rev-parse", "HEAD"], handle.path), workspace };
}

function git(w: World, args: string[]): string {
  return w.repo.git(args, w.handle.path);
}

/** `git status --porcelain=v1 -z --untracked-files=all`, untrimmed. */
function status(w: World): string {
  return execFileSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: w.handle.path, env: w.repo.env, encoding: "utf8" });
}

function file(w: World, rel: string): string {
  return fs.readFileSync(path.join(w.handle.path, rel), "utf8");
}

function exists(w: World, rel: string): boolean {
  return fs.existsSync(path.join(w.handle.path, rel));
}

/** What the restore must give back: HEAD, status (raw `-z`), and the two paths Design left uncommitted. */
function cloneState(w: World) {
  return {
    head: git(w, ["rev-parse", "HEAD"]),
    status: status(w),
    spec: file(w, "spec.md"),
    notes: file(w, "notes/design.txt"),
  };
}

async function move(board: BoardService, cardId: string, from: string, to: string): Promise<void> {
  await board.write((tx) => {
    tx.moveCard(cardId, { stage: to });
    tx.recordTransition({ cardId, fromStage: from, toStage: to, outcome: "advanced", actor: "test" });
  });
}

/** Design commits `spec.md` (its specification), then leaves `## Git` in it and an untracked note, uncommitted. */
async function design(w: World): Promise<string> {
  fs.writeFileSync(path.join(w.handle.path, "spec.md"), "# Spec\n\n## Scope\n");
  git(w, ["add", "spec.md"]);
  git(w, ["commit", "-qm", "Design: card 1"]);
  const sha = git(w, ["rev-parse", "HEAD"]);
  await produce(w.board, w.card.cardId, "Design", [{ name: "spec.md", kind: "specification", uri: "spec.md" }]);
  fs.appendFileSync(path.join(w.handle.path, "spec.md"), `\n## Git\n${sha.slice(0, 7)} Design: card 1\n`);
  fs.mkdirSync(path.join(w.handle.path, "notes"));
  fs.writeFileSync(path.join(w.handle.path, "notes", "design.txt"), "design notes\n");
  return sha;
}

interface Entered {
  design: string;
  work: string;
  entry: ReturnType<typeof cloneState>;
  snapshot: string;
  ref: string;
  engine: TickEngine;
  launcher: FakeLauncher;
  sessionId: string;
}

/**
 * Design, then the card moves to Work and the real engine dispatches it,
 * recording the entry. The run commits `Work: half done` (work.txt, and the
 * spec as it found it), then changes the spec again and leaves an untracked
 * and an ignored file. With `live`, the run is still going; else it ends
 * failed and the card stalls.
 */
async function enterWork(w: World, opts: { live?: boolean } = {}): Promise<Entered> {
  const sha = await design(w);
  await move(w.board, w.card.cardId, "Design", "Work");
  const entry = cloneState(w);
  let work = "";
  const launcher = fakeLauncher({
    onLaunch: () => {
      fs.writeFileSync(path.join(w.handle.path, "work.txt"), "work\n");
      git(w, ["add", "work.txt", "spec.md"]);
      git(w, ["commit", "-qm", "Work: half done"]);
      work = git(w, ["rev-parse", "HEAD"]);
      fs.appendFileSync(path.join(w.handle.path, "spec.md"), "extra\n");
      fs.writeFileSync(path.join(w.handle.path, "scratch.txt"), "scratch\n");
      fs.writeFileSync(path.join(w.handle.path, "run.log"), "log\n");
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
  assert.notEqual(work, "");
  const sessionId = launcher.launches[0].runId.sessionId!;

  const entered = (await w.board.listEvents({ cardId: w.card.cardId })).filter((e) => e.kind === "workspace-entered");
  assert.equal(entered.length, 1);
  const payload = entered[0].payload as Record<string, unknown>;
  assert.equal(payload.stage, "Work");
  assert.equal(payload.visit, 1);
  assert.equal(payload.commit, sha);
  assert.equal(payload.dirty, 2);
  assert.deepEqual(payload.dirtyPaths, ["notes/design.txt", "spec.md"]);
  assert.match(String(payload.snapshot), /^[0-9a-f]{40}([0-9a-f]{24})?$/);
  const snap = payload.snapshot as string;
  const ref = `refs/worktree/transit/entry/${w.card.cardId}/1/Work/${snap}`;
  assert.equal(payload.snapshotRef, ref);
  assert.equal(payload.snapshotError, null);
  assert.equal(git(w, ["show-ref", "--verify", "--hash", ref]), snap);

  if (!opts.live) {
    launcher.end(0, { exitCode: 1 });
    await engine.whenAnyRunEnds();
    await engine.tick();
    if ((await w.board.getCard(w.card.cardId)).status !== "stalled") {
      await w.board.write((tx) => {
        tx.setCardStatus(w.card.cardId, "stalled");
        tx.appendEvent({ cardId: w.card.cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed" });
      });
    }
  }
  return { design: sha, work, entry, snapshot: snap, ref, engine, launcher, sessionId };
}

function resetLine(w: World, e: Entered): string {
  return (
    `  reset workspace ${w.handle.path} to ${e.design} — where the card entered Work from Design, ` +
    `then restore 2 uncommitted path(s) it entered with: notes/design.txt, spec.md; `
  );
}

function previewedPlan(w: World, e: Entered): string {
  return (
    `${resetLine(w, e)}discard 2 changed path(s) and 1 commit(s) made since:\n` +
    `      commit ${e.work.slice(0, 12)} Work: half done\n` +
    `      scratch.txt\n` +
    `      spec.md\n`
  );
}

/** The clone is as Work found it: Design's commit, Design's uncommitted paths byte for byte, nothing of Work's but the ignored log. */
function assertRestored(w: World, e: Entered): void {
  assert.equal(git(w, ["rev-parse", "HEAD"]), e.design);
  assert.equal(git(w, ["rev-parse", `refs/heads/transit/${w.card.cardId}`]), e.design);
  assert.equal(git(w, ["symbolic-ref", "--short", "HEAD"]), `transit/${w.card.cardId}`);
  assert.deepEqual(cloneState(w), e.entry);
  assert.equal(e.entry.status, " M spec.md\0?? notes/design.txt\0");
  assert.ok(file(w, "spec.md").includes("## Git") && !file(w, "spec.md").includes("extra"), file(w, "spec.md"));
  assert.equal(exists(w, "work.txt"), false);
  assert.equal(exists(w, "scratch.txt"), false);
  assert.ok(exists(w, "run.log"), "an ignored file stays");
  assert.ok(!git(w, ["log", "--format=%s"]).includes("Work: half done"));
}

async function retryInterventions(w: World) {
  const { boardId } = await w.board.info();
  const contextId = transitContextId(boardId, w.card.cardId, "Work");
  return {
    contextId,
    interventions: {
      workspace: w.workspace,
      getConversation: async () => {
        throw new SessionNotFoundError(contextId);
      },
    },
  };
}

test("acceptance: rerun resets to Design's commit and puts back the uncommitted paths the card entered Work with", async () => {
  const w = await world("rerun-restore-accept");
  try {
    const e = await enterWork(w);
    const interventions = { workspace: w.workspace };
    const stalled = { board: await snapshot(w.board, w.card.cardId), clone: cloneState(w) };

    const no = await cli(w.p.dir, ["rerun", "1"], { interactive: true, confirm: async () => false, interventions });
    assert.equal(no.code, 1);
    assert.ok(no.out.includes(previewedPlan(w, e)), no.out);
    assert.match(no.out, /nothing was changed\n$/);
    assert.deepEqual({ board: await snapshot(w.board, w.card.cardId), clone: cloneState(w) }, stalled, "no changes nothing");

    const yes = await cli(w.p.dir, ["rerun", "1", "--yes"], { interventions });
    assert.equal(yes.code, 0, yes.err);
    assert.ok(yes.out.includes(previewedPlan(w, e)), yes.out);
    for (const out of [no.out, yes.out]) {
      assert.ok(!out.includes("      notes/design.txt") && !out.includes("      notes\n"), "Design's untouched uncommitted path is not discarded");
      assert.ok(!out.includes("Design: card 1"), out);
    }
    assertRestored(w, e);

    const rerun = (await w.board.listEvents({ cardId: w.card.cardId })).find((ev) => ev.kind === "card-rerun")!;
    const removed = (rerun.payload as { removed: { workspace: Record<string, unknown> } }).removed.workspace;
    assert.deepEqual(removed, { path: w.handle.path, discarded: ["scratch.txt", "spec.md"], droppedCommits: 1, resetTo: e.design, restored: e.snapshot });

    const logs = await cli(w.p.dir, ["logs", "1"], { interventions });
    assert.equal(logs.code, 0, logs.err);
    assert.ok(logs.out.includes(`· 2 uncommitted path(s), saved as ${e.snapshot.slice(0, 12)}`), logs.out);
    assert.ok(logs.out.includes("1 commit dropped, uncommitted paths put back"), logs.out);

    const listed = await cli(w.p.dir, ["deliverables", "1"], { interventions });
    assert.equal(listed.code, 0, listed.err);
    assert.match(listed.out, /spec\.md/);
    assert.ok(!listed.out.includes("(missing)"), listed.out);
    e.launcher.endAll();
    await e.engine.drain();
  } finally {
    await w.board.close();
  }
});

test("retry falling back to a rerun plans and does the same restore", async () => {
  const w = await world("rerun-restore-retry");
  try {
    const e = await enterWork(w);
    const { interventions } = await retryInterventions(w);
    const done = await cli(w.p.dir, ["retry", "1", "--yes"], { interventions });
    assert.equal(done.code, 0, done.err);
    assert.match(done.err, /^warning: retry cannot continue card 1: .+\. It reruns "Work" from the start instead\.\n/m);
    assert.ok(done.out.includes(previewedPlan(w, e)), done.out);
    assertRestored(w, e);
    e.launcher.endAll();
    await e.engine.drain();
  } finally {
    await w.board.close();
  }
});

test("a snapshot the clone no longer holds refuses rerun and retry, naming the ref and restart; nothing changes", async () => {
  const w = await world("rerun-restore-gone");
  try {
    const e = await enterWork(w);
    const refusal = (why: string) =>
      `card 1 entered Work with 2 uncommitted path(s) in ${w.handle.path}: notes/design.txt, spec.md; nexus saved them at ${e.ref}, ` +
      `but the workspace no longer holds them there (${why}), so a rerun cannot put them back after resetting and will not reset the workspace. ` +
      `nexus transit restart 1 Design starts the card over from Design`;

    git(w, ["update-ref", "-d", e.ref]);
    const before = { board: await snapshot(w.board, w.card.cardId), head: git(w, ["rev-parse", "HEAD"]), status: status(w) };
    const gone = await cli(w.p.dir, ["rerun", "1", "--yes"], { interventions: { workspace: w.workspace } });
    assert.equal(gone.code, 1);
    assert.equal(gone.err, `nexus transit rerun: ${refusal("the ref is gone")}\n`);

    const { contextId, interventions } = await retryInterventions(w);
    const retry = await cli(w.p.dir, ["retry", "1"], { interventions });
    assert.equal(retry.code, 1);
    assert.ok(retry.err.includes(`nexus transit retry: card 1 cannot be continued (`), retry.err);
    assert.ok(retry.err.includes(contextId), retry.err);
    assert.ok(retry.err.endsWith(`) and cannot be rerun: ${refusal("the ref is gone")}\n`), retry.err);

    git(w, ["update-ref", e.ref, "HEAD"]);
    const head = git(w, ["rev-parse", "HEAD"]);
    const moved = await cli(w.p.dir, ["rerun", "1", "--yes"], { interventions: { workspace: w.workspace } });
    assert.equal(moved.code, 1);
    assert.equal(moved.err, `nexus transit rerun: ${refusal(`the ref names ${head.slice(0, 12)}, not ${e.snapshot.slice(0, 12)}`)}\n`);

    assert.deepEqual(
      { board: await snapshot(w.board, w.card.cardId), head: git(w, ["rev-parse", "HEAD"]), status: status(w) },
      before,
    );
    e.launcher.endAll();
    await e.engine.drain();
  } finally {
    await w.board.close();
  }
});

test("an entry from before snapshots, or one whose paths could not be saved, keeps the old refusal; nothing changes", async () => {
  for (const extra of [{}, { snapshot: null, snapshotRef: null, snapshotError: "the index has unmerged paths: spec.md" }]) {
    const w = await world("rerun-restore-unsaved");
    try {
      const sha = await design(w);
      await move(w.board, w.card.cardId, "Design", "Work");
      await plantEntry(w.board, w.card.cardId, { stage: "Work", workspace: w.handle.path, commit: sha, dirtyPaths: ["notes/design.txt", "spec.md"], ...extra });
      await w.board.write((tx) => {
        tx.setCardStatus(w.card.cardId, "stalled");
        tx.appendEvent({ cardId: w.card.cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed" });
      });
      const before = { board: await snapshot(w.board, w.card.cardId), clone: cloneState(w) };
      const run = await cli(w.p.dir, ["rerun", "1", "--yes"], { interventions: { workspace: w.workspace } });
      assert.equal(run.code, 1);
      assert.equal(
        run.err,
        `nexus transit rerun: card 1 entered Work with 2 uncommitted path(s) in ${w.handle.path}: notes/design.txt, spec.md; ` +
          `a rerun cannot put them back after resetting, so it will not reset the workspace. nexus transit restart 1 Design starts the card over from Design\n`,
      );
      assert.deepEqual({ board: await snapshot(w.board, w.card.cardId), clone: cloneState(w) }, before);
    } finally {
      await w.board.close();
    }
  }
});

test("a live run: the rerun plans the restore once the run has stopped, and does it", async () => {
  const w = await world("rerun-restore-live");
  try {
    const e = await enterWork(w, { live: true });
    const run = await cli(w.p.dir, ["rerun", "1", "--yes"], {
      interventions: { workspace: w.workspace, readMachine: async () => machineWith(e.sessionId), stopCapsule: stopCapsuleReporting("ended") },
    });
    assert.equal(run.code, 0, run.err);
    assert.ok(run.out.includes(`${resetLine(w, e)}discard every changed path and commit made since, read once the run has stopped\n`), run.out);
    assertRestored(w, e);
    const rerun = (await w.board.listEvents({ cardId: w.card.cardId })).find((ev) => ev.kind === "card-rerun")!;
    assert.equal((rerun.payload as { removed: { workspace: { restored: string } } }).removed.workspace.restored, e.snapshot);
    e.launcher.endAll();
    await e.engine.drain();
  } finally {
    await w.board.close();
  }
});

test("a live run whose snapshot is gone by the reset stalls with the executor's reset message, and the clone is not reset", async () => {
  const w = await world("rerun-restore-live-gone");
  try {
    const e = await enterWork(w, { live: true });
    git(w, ["update-ref", "-d", e.ref]);
    const head = git(w, ["rev-parse", "HEAD"]);
    const run = await cli(w.p.dir, ["rerun", "1", "--yes"], {
      interventions: { workspace: w.workspace, readMachine: async () => machineWith(e.sessionId), stopCapsule: stopCapsuleReporting("ended") },
    });
    assert.notEqual(run.code, 0);
    const why =
      `nexus transit rerun could not reset workspace ${w.handle.path}: workspace ${w.handle.path} no longer holds the uncommitted paths saved at ${e.ref} ` +
      `(the ref is gone); it was not reset; nothing else was changed`;
    assert.ok(run.out.includes(why) || run.err.includes(why), `${run.out}\n${run.err}`);
    assert.equal((await w.board.getCard(w.card.cardId)).status, "stalled");
    assert.equal(git(w, ["rev-parse", "HEAD"]), head);
    assert.ok(exists(w, "scratch.txt") && exists(w, "work.txt"));
    e.launcher.endAll();
    await e.engine.drain();
  } finally {
    await w.board.close();
  }
});
