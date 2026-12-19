// `rerun` (S8): removes exactly what it lists — this stage's deliverables, the
// notes addressed to it, and its git worktree's changes — and only after a yes.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { createWorkspaceProvider, type WorkspaceContext, type WorkspaceProviderSpec } from "../src/transit/workspace/index.js";
import { assertAgrees, cli, patchPreset, plantEntry, produce, snapshot } from "./support/intervene.js";
import { makeRepo } from "./support/gitRepo.js";
import { markerDir, plantFsmonitor, plantHooks, treeState } from "./support/plantedGit.js";
import { makeRunProject, seedCards } from "./support/transitRun.js";

test("S8: rerun lists and removes this stage's work only, and resets the worktree to its base", async () => {
  const repo = makeRepo("intervene-rerun");
  const p = makeRunProject({ stages: [{ name: "Design" }, { name: "Work" }, { name: "Review" }] });
  patchPreset(p.presetFile, (_stages, preset) => {
    preset.workspace_provider = { type: "git-worktree", config: { repo: repo.dir } };
  });
  const workspace = (spec: WorkspaceProviderSpec, ctx: WorkspaceContext) => createWorkspaceProvider(spec, { ...ctx, env: repo.env });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [card] = await seedCards(board, [{ title: "Rate limits", stage: "Work" }]);
    const provider = (await workspace({ type: "git-worktree", config: { repo: repo.dir } }, { projectDir: p.dir }))!;
    const { handle } = await provider.provision({ cardId: card.cardId, stage: "Work" });
    const base = (await provider.describe(handle)).detail.baseCommit;
    await plantEntry(board, card.cardId, { stage: "Work", workspace: handle.path, kind: "git-worktree", commit: base });
    fs.writeFileSync(path.join(handle.path, "c.txt"), "c\n");
    repo.git(["add", "c.txt"], handle.path);
    repo.git(["commit", "-q", "-m", "c"], handle.path);
    const c = repo.git(["rev-parse", "HEAD"], handle.path);
    fs.writeFileSync(path.join(handle.path, "a.txt"), "changed\n");
    fs.writeFileSync(path.join(handle.path, "d.txt"), "new\n");
    await produce(board, card.cardId, "Design", [{ name: "spec" }]);
    await produce(board, card.cardId, "Work", [{ name: "patch" }]);
    await board.write((tx) => {
      tx.putStageNote({ cardId: card.cardId, stage: "Work", originStage: "Review", body: "fix the limits" });
      tx.putStageNote({ cardId: card.cardId, stage: "Review", originStage: "Work", body: "check the window" });
      tx.setCardStatus(card.cardId, "stalled");
      tx.appendEvent({ cardId: card.cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed" });
    });
    const preview = await provider.previewReset(handle);
    assert.deepEqual(preview.discarded, ["a.txt", "d.txt"]);

    const expectPlan = (out: string) => {
      assert.match(out, /remove deliverable "patch" \(doc, from Work\)/);
      assert.doesNotMatch(out, /remove deliverable "spec"/);
      assert.match(out, /remove the note for "Work" from "Review"/);
      assert.doesNotMatch(out, /remove the note for "Review"/);
      assert.ok(
        out.includes(
          `reset workspace ${handle.path} to ${base} — where the card entered Work: discard 2 changed path(s) and 1 commit(s) made since:\n` +
            `      commit ${c.slice(0, 12)} c\n      a.txt\n      d.txt\n`,
        ),
        out,
      );
    };

    const no = await cli(p.dir, ["rerun", "1"], { interactive: true, confirm: async () => false, interventions: { workspace } });
    assert.equal(no.code, 1);
    expectPlan(no.out);
    assert.match(no.out, /nothing was changed\n$/);
    assert.ok(fs.existsSync(path.join(handle.path, "d.txt")));
    assert.equal((await board.listDeliverables(card.cardId)).length, 2);

    const yes = await cli(p.dir, ["rerun", "1"], { interactive: true, confirm: async () => true, interventions: { workspace } });
    assert.equal(yes.code, 0, yes.err);
    expectPlan(yes.out);
    assert.match(yes.out, /card 1 is idle in Work with this stage's work removed; the next tick runs it from the start\n$/);
    assert.deepEqual((await board.listDeliverables(card.cardId)).map((d) => d.name), ["spec"]);
    assert.deepEqual((await board.listStageNotes(card.cardId)).map((n) => n.stage), ["Review"]);
    assert.equal(repo.git(["rev-parse", "HEAD"], handle.path), base);
    assert.equal(repo.git(["status", "--porcelain", "--untracked-files=all"], handle.path), "");
    assert.equal((await board.getCard(card.cardId)).status, "idle");
    const rerun = (await board.listEvents({ cardId: card.cardId })).find((e) => e.kind === "card-rerun")!;
    const removed = (rerun.payload as { removed: { workspace: { discarded: string[]; droppedCommits: number; resetTo: string } } }).removed;
    assert.deepEqual(removed.workspace.discarded, preview.discarded);
    assert.equal(removed.workspace.droppedCommits, 1);
    assert.equal(removed.workspace.resetTo, base);
    assert.deepEqual(await cli(p.dir, ["status"]), { code: 0, out: "nothing needs you\n", err: "" });
    await assertAgrees(board, { cleared: [card.cardId] });
  } finally {
    await board.close();
  }
});

test("S12: rerun lists a git-clone's commits and changed paths, then resets it to its base", async () => {
  const repo = makeRepo("intervene-rerun-clone");
  const p = makeRunProject({ stages: [{ name: "Design" }, { name: "Work" }, { name: "Review" }] });
  const spec = { type: "git-clone", config: { repo: repo.dir } };
  patchPreset(p.presetFile, (_stages, preset) => {
    preset.workspace_provider = spec;
  });
  const workspace = (s: WorkspaceProviderSpec, ctx: WorkspaceContext) => createWorkspaceProvider(s, { ...ctx, env: repo.env });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [card] = await seedCards(board, [{ title: "Rate limits", stage: "Work" }]);
    const provider = (await workspace(spec, { projectDir: p.dir }))!;
    const { handle } = await provider.provision({ cardId: card.cardId, stage: "Work" });
    assert.equal(handle.path, path.join(repo.parent, "proj-clones", card.cardId));
    const base = (await provider.describe(handle)).detail.baseCommit;
    await plantEntry(board, card.cardId, { stage: "Work", workspace: handle.path, commit: base });
    fs.writeFileSync(path.join(handle.path, "c.txt"), "c\n");
    repo.git(["add", "c.txt"], handle.path);
    repo.git(["commit", "-q", "-m", "c"], handle.path);
    const c = repo.git(["rev-parse", "HEAD"], handle.path);
    fs.writeFileSync(path.join(handle.path, "a.txt"), "changed\n");
    fs.writeFileSync(path.join(handle.path, "d.txt"), "new\n");
    await board.write((tx) => {
      tx.setCardStatus(card.cardId, "stalled");
      tx.appendEvent({ cardId: card.cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed" });
    });

    const yes = await cli(p.dir, ["rerun", "1"], { interactive: true, confirm: async () => true, interventions: { workspace } });
    assert.equal(yes.code, 0, yes.err);
    assert.ok(
      yes.out.includes(
        `reset workspace ${handle.path} to ${base} — where the card entered Work: discard 2 changed path(s) and 1 commit(s) made since:\n` +
          `      commit ${c.slice(0, 12)} c\n      a.txt\n      d.txt\n`,
      ),
      yes.out,
    );
    assert.equal(repo.git(["rev-parse", "HEAD"], handle.path), base);
    assert.equal(repo.git(["status", "--porcelain", "--untracked-files=all"], handle.path), "");
    assert.equal(repo.git(["symbolic-ref", "--short", "HEAD"], handle.path), `transit/${card.cardId}`);
    const rerun = (await board.listEvents({ cardId: card.cardId })).find((e) => e.kind === "card-rerun")!;
    const removed = (rerun.payload as { removed: { workspace: { discarded: string[]; droppedCommits: number } } }).removed;
    assert.deepEqual(removed.workspace.discarded, ["a.txt", "d.txt"]);
    assert.equal(removed.workspace.droppedCommits, 1);
  } finally {
    await board.close();
  }
});

/** A stalled card in Work with a deliverable, its git-clone provisioned, and a confirm that records being asked. */
async function plantedRerun(name: string) {
  const repo = makeRepo(name);
  const p = makeRunProject({ stages: [{ name: "Design" }, { name: "Work" }, { name: "Review" }] });
  const spec = { type: "git-clone", config: { repo: repo.dir } };
  patchPreset(p.presetFile, (_stages, preset) => {
    preset.workspace_provider = spec;
  });
  const workspace = (s: WorkspaceProviderSpec, ctx: WorkspaceContext) => createWorkspaceProvider(s, { ...ctx, env: repo.env });
  const board = await openBoard({ projectDir: p.dir });
  const [card] = await seedCards(board, [{ title: "Rate limits", stage: "Work" }]);
  const provider = (await workspace(spec, { projectDir: p.dir }))!;
  const { handle } = await provider.provision({ cardId: card.cardId, stage: "Work" });
  await plantEntry(board, card.cardId, { stage: "Work", workspace: handle.path, commit: repo.git(["rev-parse", "HEAD"], handle.path) });
  await produce(board, card.cardId, "Work", [{ name: "patch" }]);
  await board.write((tx) => {
    tx.setCardStatus(card.cardId, "stalled");
    tx.appendEvent({ cardId: card.cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed" });
  });
  const asked: string[] = [];
  const confirm = async (q: string) => {
    asked.push(q);
    return false;
  };
  return { repo, p, board, card, ws: handle.path, workspace, markers: markerDir(repo.parent), asked, confirm };
}

test("S17: rerun on a clone with planted git config refuses before asking, runs nothing and changes nothing", async () => {
  const { p, board, card, ws, workspace, markers, asked, confirm } = await plantedRerun("intervene-rerun-planted");
  try {
    plantFsmonitor(ws, markers);
    fs.writeFileSync(path.join(ws, "a.txt"), "changed\n");
    const before = { board: await snapshot(board, card.cardId), tree: treeState(ws) };

    const run = await cli(p.dir, ["rerun", "1"], { interactive: true, confirm, interventions: { workspace } });
    assert.equal(run.code, 1, run.out);
    assert.ok(run.err.includes(`nexus transit rerun: card 1's workspace ${ws} has git config nexus will not run git under: core.fsmonitor`), run.err);
    assert.deepEqual(asked, []);
    assert.deepEqual(fs.readdirSync(markers), []);
    assert.deepEqual({ board: await snapshot(board, card.cardId), tree: treeState(ws) }, before);
  } finally {
    await board.close();
  }
});

test("S17: rerun declined on a clone with planted hooks runs none of them and keeps the change", async () => {
  const { p, board, card, ws, workspace, markers, asked, confirm } = await plantedRerun("intervene-rerun-hooks");
  try {
    plantHooks(ws, markers);
    fs.writeFileSync(path.join(ws, "a.txt"), "changed\n");
    const before = await snapshot(board, card.cardId);

    const run = await cli(p.dir, ["rerun", "1"], { interactive: true, confirm, interventions: { workspace } });
    assert.equal(run.code, 1, run.err);
    assert.equal(asked.length, 1);
    assert.ok(run.out.includes(`reset workspace ${ws} to `), run.out);
    assert.ok(run.out.includes(` — where the card entered Work: discard 1 changed path(s) and 0 commit(s) made since:\n      a.txt\n`), run.out);
    assert.match(run.out, /nothing was changed\n$/);
    assert.deepEqual(fs.readdirSync(markers), []);
    assert.equal(fs.readFileSync(path.join(ws, "a.txt"), "utf8"), "changed\n");
    assert.deepEqual(await snapshot(board, card.cardId), before);
  } finally {
    await board.close();
  }
});
