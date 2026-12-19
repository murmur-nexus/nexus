// A backward `mv` resets a git workspace to where the card first entered a
// stage after the target on its latest pass beyond it (`workspace-entered`),
// so the target's own commits stay and every later stage's go, as their
// deliverables do. A rerun undoes one visit: its deliverables and the commits
// made since its entry. History is planted the way the tick engine writes it.
// Real git.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openBoard, type BoardService, type StoredCard } from "../src/transit/board/index.js";
import { defaultRunScript } from "../src/transit/intervene/context.js";
import { createWorkspaceProvider, type WorkspaceContext, type WorkspaceHandle, type WorkspaceProviderSpec } from "../src/transit/workspace/index.js";
import { cli, machineWith, patchPreset, plantClaim, plantEntry, produce, snapshot, stopCapsuleReporting } from "./support/intervene.js";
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
  handle: WorkspaceHandle;
  workspace: (s: WorkspaceProviderSpec, ctx: WorkspaceContext) => ReturnType<typeof createWorkspaceProvider>;
  commit: (name: string, subject: string) => string;
}

/**
 * A card made in Design, its workspace provisioned there. Default stages:
 * Design, Work, Review, Publish (a script, `reverse: "true"`), Done, on
 * git-clone. `fanOut`: Design, Work (fan-out of tracks a and b), Gather,
 * Review. `tmpdir`: the same stages on a tmpdir provider. Every stage reverses
 * unattended, so `--yes` acts without a terminal.
 */
async function world(name: string, opts: { fanOut?: boolean; tmpdir?: boolean } = {}): Promise<World> {
  const repo = makeRepo(name);
  made.push(repo.parent);
  const stages = opts.fanOut
    ? [{ name: "Design" }, { name: "Work" }, { name: "Review" }]
    : [{ name: "Design" }, { name: "Work" }, { name: "Review" }, { name: "Publish", script: true }, { name: "Done", roster: null }];
  const p = makeRunProject({
    stages: stages.map((s) => ({ ...s, reverseUnattended: true })),
    deliverableKinds: ["specification", "implementation-record", "assessment"],
  });
  made.push(p.dir, p.workspaceRoot);
  const spec: WorkspaceProviderSpec = opts.tmpdir ? { type: "tmpdir", config: { root: p.workspaceRoot } } : { type: "git-clone", config: { repo: repo.dir } };
  patchPreset(p.presetFile, (stages, preset) => {
    if (!opts.tmpdir) preset.workspace_provider = spec;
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
  const [card] = await seedCards(board, [{ title: "Rate limits", stage: "Design" }]);
  const provider = (await workspace(spec, { projectDir: p.dir }))!;
  const { handle } = await provider.provision({ cardId: card.cardId, stage: "Design" });
  const commit = (file: string, subject: string) => {
    fs.writeFileSync(path.join(handle.path, file), `${file}\n`);
    if (opts.tmpdir) return subject;
    repo.git(["add", file], handle.path);
    repo.git(["commit", "-qm", subject], handle.path);
    return repo.git(["rev-parse", "HEAD"], handle.path);
  };
  return { repo, p, board, card, handle, workspace, commit };
}

type Outcome = "advanced" | "routed" | "manual" | "reversed";

async function move(board: BoardService, cardId: string, from: string, to: string, outcome: Outcome = "advanced") {
  await board.write((tx) => {
    tx.moveCard(cardId, { stage: to });
    tx.recordTransition({ cardId, fromStage: from, toStage: to, outcome, actor: "test", ...(outcome === "routed" ? { exit: "return_to" as const } : {}) });
  });
}

function head(w: World): string {
  return w.repo.git(["rev-parse", "HEAD"], w.handle.path);
}

function log(w: World): string[] {
  return w.repo.git(["log", "--format=%s"], w.handle.path).split("\n");
}

function exists(w: World, file: string): boolean {
  return fs.existsSync(path.join(w.handle.path, file));
}

async function deliverableNames(w: World): Promise<string[]> {
  return (await w.board.listDeliverables(w.card.cardId, { includeSuperseded: true })).map((d) => d.name);
}

async function lastEvent(w: World, kind: string): Promise<Record<string, unknown>> {
  const found = (await w.board.listEvents({ cardId: w.card.cardId })).filter((e) => e.kind === kind).at(-1);
  assert.ok(found, `no ${kind} event`);
  return found.payload as Record<string, unknown>;
}

/** The plan block from the line starting `first` through its indented lines. */
function block(out: string, first: string): string[] {
  const lines = out.split("\n");
  const at = lines.findIndex((l) => l.startsWith(first));
  assert.ok(at >= 0, `no line starting ${JSON.stringify(first)} in:\n${out}`);
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((l) => !l.startsWith("      "));
  return [lines[at], ...rest.slice(0, end === -1 ? rest.length : end)];
}

interface Shas {
  design: string;
  work: string;
  review: string;
}

/**
 * S1's history: Design commits and attaches the specification; Work enters at
 * Design's commit, commits and attaches the implementation record; Review
 * enters at Work's commit, commits and attaches the assessment; Publish enters
 * at Review's commit and reports; the card is in Done. `review` varies
 * Review's entry for the refusals.
 */
async function toDone(
  w: World,
  review: { entry?: "none" | { dirtyPaths?: string[] | null; untrusted?: string; commit?: string }; workEntry?: boolean } = {},
): Promise<Shas> {
  const id = w.card.cardId;
  const ws = w.handle.path;
  const design = w.commit("spec.md", "Design: card 1");
  await produce(w.board, id, "Design", [{ name: "spec.md", kind: "specification", uri: "spec.md" }]);
  await move(w.board, id, "Design", "Work");
  if (review.workEntry !== false) await plantEntry(w.board, id, { stage: "Work", workspace: ws, commit: design });
  await plantClaim(w.board, id, { track: "Work" });
  const work = w.commit("impl.md", "Work: card 1");
  await produce(w.board, id, "Work", [{ name: "impl.md", kind: "implementation-record", uri: "impl.md" }]);
  await move(w.board, id, "Work", "Review");
  const entry = review.entry ?? {};
  if (entry !== "none") {
    await plantEntry(w.board, id, {
      stage: "Review",
      workspace: ws,
      commit: entry.commit ?? work,
      ...(entry.dirtyPaths === undefined ? {} : { dirtyPaths: entry.dirtyPaths }),
      ...(entry.untrusted === undefined ? {} : { untrusted: entry.untrusted }),
    });
  }
  await plantClaim(w.board, id, { track: "Review" });
  const reviewSha = w.commit("Review-assessment.md", "Review: card 1");
  await produce(w.board, id, "Review", [{ name: "Review-assessment.md", kind: "assessment", uri: "Review-assessment.md" }]);
  await move(w.board, id, "Review", "Publish");
  await plantEntry(w.board, id, { stage: "Publish", workspace: ws, commit: reviewSha });
  await plantClaim(w.board, id, { track: "Publish" });
  await produce(w.board, id, "Publish", []);
  await move(w.board, id, "Publish", "Done");
  return { design, work, review: reviewSha };
}

const reverses = { runScript: defaultRunScript };

test("S1 acceptance: mv from Done to Work resets the clone to Work's commit, dropping only Review's", async () => {
  const w = await world("reverse-entry-s1");
  try {
    const shas = await toDone(w);
    const interventions = { workspace: w.workspace, ...reverses };
    const before = { board: await snapshot(w.board, w.card.cardId), head: head(w) };
    const resetLine = `  reset workspace ${w.handle.path} to ${shas.work} — where the card entered Review from Work: discard 0 changed path(s) and 1 commit(s) made since:`;

    const asked = await cli(w.p.dir, ["mv", "1", "Work"], { interventions });
    assert.equal(asked.code, 1);
    assert.deepEqual({ board: await snapshot(w.board, w.card.cardId), head: head(w) }, before);
    assert.deepEqual(block(asked.out, "  reset workspace"), [resetLine, `      commit ${shas.review.slice(0, 12)} Review: card 1`]);
    assert.ok(!asked.out.includes("Work: card 1") && !asked.out.includes("Design: card 1"), asked.out);

    const done = await cli(w.p.dir, ["mv", "1", "Work", "--yes"], { interventions });
    assert.equal(done.code, 0, done.err);
    assert.ok(done.out.includes(resetLine), done.out);
    assert.equal(head(w), shas.work);
    assert.equal(w.repo.git(["rev-parse", `transit/${w.card.cardId}`], w.handle.path), shas.work);
    assert.equal(exists(w, "Review-assessment.md"), false);
    assert.ok(exists(w, "spec.md") && exists(w, "impl.md"));
    assert.deepEqual(log(w).slice(0, 2), ["Work: card 1", "Design: card 1"]);
    const card = await w.board.getCard(w.card.cardId);
    assert.equal(card.stage, "Work");
    assert.equal(card.status, "idle");
    assert.deepEqual(await deliverableNames(w), ["spec.md", "impl.md"]);
    const removed = (await lastEvent(w, "card-reversed")).removed as { workspaces: unknown };
    assert.deepEqual(removed.workspaces, [{ path: w.handle.path, discarded: [], droppedCommits: 1, resetTo: shas.work, restored: null }]);
  } finally {
    await w.board.close();
  }
});

test("S2 acceptance: rerun after the move undoes Work's visit: its commit and file go, Design's stay", async () => {
  const w = await world("reverse-entry-s2");
  try {
    const shas = await toDone(w);
    const interventions = { workspace: w.workspace, ...reverses };
    assert.equal((await cli(w.p.dir, ["mv", "1", "Work", "--yes"], { interventions })).code, 0);

    const before = { board: await snapshot(w.board, w.card.cardId), head: head(w) };
    const asked = await cli(w.p.dir, ["rerun", "1"], { interventions });
    assert.equal(asked.code, 1);
    assert.deepEqual({ board: await snapshot(w.board, w.card.cardId), head: head(w) }, before);
    const removals = asked.out.split("\n").filter((l) => l.startsWith("  remove deliverable"));
    assert.deepEqual(removals, [`  remove deliverable "impl.md" (implementation-record, from Work): impl.md`]);
    assert.deepEqual(block(asked.out, "  reset workspace"), [
      `  reset workspace ${w.handle.path} to ${shas.design} — where the card entered Work from Design: discard 0 changed path(s) and 1 commit(s) made since:`,
      `      commit ${shas.work.slice(0, 12)} Work: card 1`,
    ]);

    const done = await cli(w.p.dir, ["rerun", "1", "--yes"], { interventions });
    assert.equal(done.code, 0, done.err);
    assert.equal(head(w), shas.design);
    assert.ok(exists(w, "spec.md"));
    assert.equal(exists(w, "impl.md"), false);
    assert.deepEqual(await deliverableNames(w), ["spec.md"]);
    const removed = (await lastEvent(w, "card-rerun")).removed as { deliverables: number; workspace: { resetTo: string } };
    assert.equal(removed.deliverables, 1);
    assert.equal(removed.workspace.resetTo, shas.design);
  } finally {
    await w.board.close();
  }
});

test("S3: a stage the card skipped past: mv resets to the entry after the latest crossing, not Review's old one", async () => {
  const w = await world("reverse-entry-s3");
  try {
    const id = w.card.cardId;
    const ws = w.handle.path;
    const interventions = { workspace: w.workspace, ...reverses };
    const design = w.commit("spec.md", "Design: card 1");
    await move(w.board, id, "Design", "Work");
    await plantEntry(w.board, id, { stage: "Work", workspace: ws, commit: design });
    await plantClaim(w.board, id, { track: "Work" });
    const work1 = w.commit("one.md", "Work: v1");
    await move(w.board, id, "Work", "Review");
    await plantEntry(w.board, id, { stage: "Review", workspace: ws, commit: work1 });
    await plantClaim(w.board, id, { track: "Review" });
    w.commit("review.md", "Review: v1");
    const back = await cli(w.p.dir, ["mv", "1", "Work", "--yes"], { interventions });
    assert.equal(back.code, 0, back.err);
    assert.equal(head(w), work1);
    await plantEntry(w.board, id, { stage: "Work", visit: 2, workspace: ws, commit: work1 });
    await plantClaim(w.board, id, { track: "Work", visit: 2 });
    const work2 = w.commit("two.md", "Work: v2");
    await move(w.board, id, "Work", "Publish", "manual");
    await plantEntry(w.board, id, { stage: "Publish", workspace: ws, commit: work2 });
    await plantClaim(w.board, id, { track: "Publish" });
    const publish = w.commit("pub.md", "Publish: v1");

    const run = await cli(w.p.dir, ["mv", "1", "Work", "--yes"], { interventions });
    assert.equal(run.code, 0, run.err);
    assert.deepEqual(block(run.out, "  reset workspace"), [
      `  reset workspace ${ws} to ${work2} — where the card entered Publish from Work: discard 0 changed path(s) and 1 commit(s) made since:`,
      `      commit ${publish.slice(0, 12)} Publish: v1`,
    ]);
    assert.equal(head(w), work2);
    assert.deepEqual(log(w).slice(0, 3), ["Work: v2", "Work: v1", "Design: card 1"]);
  } finally {
    await w.board.close();
  }
});

test("S4: fan-out: the earliest track entry wins, and the move drops every track's commits and Review's", async () => {
  const w = await world("reverse-entry-s4", { fanOut: true });
  try {
    const id = w.card.cardId;
    const ws = w.handle.path;
    const design = w.commit("spec.md", "Design: card 1");
    await move(w.board, id, "Design", "Work");
    await plantEntry(w.board, id, { stage: "Work", track: "Work.b", workspace: ws, commit: design });
    const b = w.commit("b.md", "Work.b: done");
    await plantEntry(w.board, id, { stage: "Work", track: "Work.a", workspace: ws, commit: b });
    const a = w.commit("a.md", "Work.a: done");
    await move(w.board, id, "Work", "Gather");
    await move(w.board, id, "Gather", "Review");
    await plantEntry(w.board, id, { stage: "Review", workspace: ws, commit: a });
    const r = w.commit("r.md", "Review: done");

    const run = await cli(w.p.dir, ["mv", "1", "Design", "--yes"], { interventions: { workspace: w.workspace } });
    assert.equal(run.code, 0, run.err);
    assert.deepEqual(block(run.out, "  reset workspace"), [
      `  reset workspace ${ws} to ${design} — where the card entered Work.b from Design: discard 0 changed path(s) and 3 commit(s) made since:`,
      `      commit ${r.slice(0, 12)} Review: done`,
      `      commit ${a.slice(0, 12)} Work.a: done`,
      `      commit ${b.slice(0, 12)} Work.b: done`,
    ]);
    assert.equal(head(w), design);
  } finally {
    await w.board.close();
  }
});

test("S5: an entry a move cannot trust refuses, and nothing is stopped, reversed, reset or written", async () => {
  const hint = "nexus transit restart 1 Design starts the card over from Design";
  const missing = "0123456789abcdef0123456789abcdef01234567";
  const cases: { name: string; entry: NonNullable<Parameters<typeof toDone>[1]>["entry"]; why: (clone: string) => string }[] = [
    {
      name: "claim-no-entry",
      entry: "none",
      why: (clone) =>
        `card 1's visit to Review started before nexus recorded where a card enters a stage, so a move back to Work cannot tell the commits in ${clone} ` +
        `that came after Work from Work's own; it will not move the card. ${hint}`,
    },
    {
      name: "unread",
      entry: { dirtyPaths: null, untrusted: "a populated submodule" },
      why: (clone) =>
        `card 1 entered Review when nexus would not run git status in ${clone} (a populated submodule), so whether earlier stages left uncommitted work ` +
        `there is not known; a move back to Work will not reset the workspace, so it will not move the card. ${hint}`,
    },
    {
      name: "dirty",
      entry: { dirtyPaths: ["impl.md", "notes.md"] },
      why: (clone) =>
        `card 1 entered Review with 2 uncommitted path(s) in ${clone}: impl.md, notes.md; a move back to Work cannot put them back after resetting, ` +
        `so it will not move the card. ${hint}`,
    },
    {
      name: "gone",
      entry: { commit: missing },
      why: (clone) => `card 1's workspace ${clone} cannot be reset to ${missing}: it no longer names a commit there`,
    },
  ];
  for (const c of cases) {
    const w = await world(`reverse-entry-s5-${c.name}`);
    try {
      await toDone(w, { entry: c.entry });
      const files = fs.readdirSync(w.handle.path).sort();
      const before = { board: await snapshot(w.board, w.card.cardId), head: head(w), files };
      // runScript is left forbidden: a reverse script that ran fails the test.
      const run = await cli(w.p.dir, ["mv", "1", "Work", "--yes"], { interventions: { workspace: w.workspace } });
      assert.equal(run.code, 1, c.name);
      assert.equal(run.err, `nexus transit mv: ${c.why(w.handle.path)}\n`, c.name);
      assert.deepEqual({ board: await snapshot(w.board, w.card.cardId), head: head(w), files: fs.readdirSync(w.handle.path).sort() }, before, c.name);
      assert.equal(fs.existsSync(path.join(w.p.dir, ".nexus", "transit", "scripts", w.card.cardId)), false, `${c.name}: no reverse output`);
    } finally {
      await w.board.close();
    }
  }
});

test("S6 (a): nothing ran beyond the target since the crossing: the move resets nothing", async () => {
  const w = await world("reverse-entry-s6a");
  try {
    const id = w.card.cardId;
    const design = w.commit("spec.md", "Design: card 1");
    await move(w.board, id, "Design", "Work");
    await plantEntry(w.board, id, { stage: "Work", workspace: w.handle.path, commit: design });
    await plantClaim(w.board, id, { track: "Work" });
    const work = w.commit("impl.md", "Work: card 1");
    await move(w.board, id, "Work", "Review");

    const run = await cli(w.p.dir, ["mv", "1", "Work", "--yes"], { interventions: { workspace: w.workspace } });
    assert.equal(run.code, 0, run.err);
    assert.ok(!run.out.includes("reset workspace"), run.out);
    assert.equal(head(w), work);
    assert.equal((await w.board.getCard(id)).stage, "Work");
    assert.deepEqual(((await lastEvent(w, "card-reversed")).removed as { workspaces: unknown }).workspaces, []);
  } finally {
    await w.board.close();
  }
});

test("S6 (b): a forward mv never resets", async () => {
  const w = await world("reverse-entry-s6b");
  try {
    const id = w.card.cardId;
    const design = w.commit("spec.md", "Design: card 1");
    await move(w.board, id, "Design", "Work");
    await plantEntry(w.board, id, { stage: "Work", workspace: w.handle.path, commit: design });
    await plantClaim(w.board, id, { track: "Work" });
    const work = w.commit("impl.md", "Work: card 1");
    fs.writeFileSync(path.join(w.handle.path, "stray.txt"), "stray\n");

    const forward = await cli(w.p.dir, ["mv", "1", "Review", "--yes"], { interventions: { workspace: w.workspace } });
    assert.equal(forward.code, 0, forward.err);
    assert.equal((await w.board.getCard(id)).stage, "Review");
    assert.ok(!forward.out.includes("reset workspace"), forward.out);
    assert.equal(head(w), work);
    assert.ok(exists(w, "stray.txt") && exists(w, "impl.md"));
  } finally {
    await w.board.close();
  }
});

test("S6 (c): a tmpdir workspace is left as it was by a backward move", async () => {
  const w = await world("reverse-entry-s6c", { tmpdir: true });
  try {
    await toDone(w);
    const files = fs.readdirSync(w.handle.path).sort();
    assert.deepEqual(files, ["Review-assessment.md", "impl.md", "spec.md"]);
    const run = await cli(w.p.dir, ["mv", "1", "Work", "--yes"], { interventions: { workspace: w.workspace, ...reverses } });
    assert.equal(run.code, 0, run.err);
    assert.ok(!run.out.includes("reset workspace"), run.out);
    assert.deepEqual(fs.readdirSync(w.handle.path).sort(), files);
    assert.deepEqual(((await lastEvent(w, "card-reversed")).removed as { workspaces: unknown }).workspaces, []);
  } finally {
    await w.board.close();
  }
});

test("S7: a live run: the move plans the reset for after the stop, then resets to the entry", async () => {
  const w = await world("reverse-entry-s7");
  try {
    const id = w.card.cardId;
    const ws = w.handle.path;
    const design = w.commit("spec.md", "Design: card 1");
    await move(w.board, id, "Design", "Work");
    await plantEntry(w.board, id, { stage: "Work", workspace: ws, commit: design });
    await plantClaim(w.board, id, { track: "Work" });
    const work = w.commit("impl.md", "Work: card 1");
    await move(w.board, id, "Work", "Review");
    await plantEntry(w.board, id, { stage: "Review", workspace: ws, commit: work });
    await plantClaim(w.board, id, { track: "Review", sessionId: "ses_live" });
    w.commit("live.md", "Review: live");
    plantLease(w.board.paths.leaseFile, {
      cardId: id,
      track: "Review",
      daemonId: dmn(1),
      fence: 1,
      acquiredAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
      sessionId: "ses_live",
    });
    assert.equal((await w.board.getCard(id)).running, true);

    const run = await cli(w.p.dir, ["mv", "1", "Work", "--yes"], {
      interventions: { workspace: w.workspace, readMachine: async () => machineWith("ses_live"), stopCapsule: stopCapsuleReporting("ended") },
    });
    assert.equal(run.code, 0, run.err);
    assert.match(run.out, /  stop run ses_live at Review/);
    assert.ok(
      run.out.includes(
        `  reset workspace ${ws} to ${work} — where the card entered Review from Work: discard every changed path and commit made since, read once the run has stopped\n`,
      ),
      run.out,
    );
    assert.equal(head(w), work);
    assert.equal(exists(w, "live.md"), false);
  } finally {
    await w.board.close();
  }
});

test("S8 (a): rerun of a dispatched return visit removes only that visit's deliverable and commits", async () => {
  const w = await world("reverse-entry-s8a");
  try {
    const id = w.card.cardId;
    const ws = w.handle.path;
    const design = w.commit("spec.md", "Design: card 1");
    await move(w.board, id, "Design", "Work");
    await plantEntry(w.board, id, { stage: "Work", workspace: ws, commit: design });
    await plantClaim(w.board, id, { track: "Work" });
    const work1 = w.commit("impl.md", "Work: v1");
    await produce(w.board, id, "Work", [{ name: "impl.md", kind: "implementation-record", uri: "impl.md" }]);
    await move(w.board, id, "Work", "Review");
    await move(w.board, id, "Review", "Work", "reversed");
    await plantEntry(w.board, id, { stage: "Work", visit: 2, workspace: ws, commit: work1 });
    await plantClaim(w.board, id, { track: "Work", visit: 2 });
    const work2 = w.commit("impl2.md", "Work: v2");
    await produce(w.board, id, "Work", [{ name: "impl2.md", kind: "implementation-record", uri: "impl2.md" }], { visit: 2 });

    const run = await cli(w.p.dir, ["rerun", "1", "--yes"], { interventions: { workspace: w.workspace } });
    assert.equal(run.code, 0, run.err);
    assert.deepEqual(
      run.out.split("\n").filter((l) => l.startsWith("  remove deliverable")),
      [`  remove deliverable "impl2.md" (implementation-record, from Work): impl2.md`],
    );
    assert.deepEqual(block(run.out, "  reset workspace"), [
      `  reset workspace ${ws} to ${work1} — where the card entered Work from Review: discard 0 changed path(s) and 1 commit(s) made since:`,
      `      commit ${work2.slice(0, 12)} Work: v2`,
    ]);
    assert.equal(head(w), work1);
    assert.ok(exists(w, "impl.md"));
    assert.deepEqual(await deliverableNames(w), ["impl.md"]);
  } finally {
    await w.board.close();
  }
});

test("S8 (b): after a routed return that has not dispatched, rerun removes nothing and resets nothing", async () => {
  const w = await world("reverse-entry-s8b");
  try {
    const id = w.card.cardId;
    const ws = w.handle.path;
    const design = w.commit("spec.md", "Design: card 1");
    await move(w.board, id, "Design", "Work");
    await plantEntry(w.board, id, { stage: "Work", workspace: ws, commit: design });
    await plantClaim(w.board, id, { track: "Work" });
    const work1 = w.commit("impl.md", "Work: v1");
    await produce(w.board, id, "Work", [{ name: "impl.md", kind: "implementation-record", uri: "impl.md" }]);
    await move(w.board, id, "Work", "Review");
    await plantEntry(w.board, id, { stage: "Review", workspace: ws, commit: work1 });
    await plantClaim(w.board, id, { track: "Review" });
    const review = w.commit("notes.md", "Review: notes");
    await move(w.board, id, "Review", "Work", "routed");

    const run = await cli(w.p.dir, ["rerun", "1"], { interventions: { workspace: w.workspace } });
    assert.equal(run.code, 0, run.err);
    assert.ok(!run.out.includes("remove deliverable") && !run.out.includes("reset workspace"), run.out);
    assert.equal(head(w), review);
    assert.deepEqual(await deliverableNames(w), ["impl.md"]);
  } finally {
    await w.board.close();
  }
});

test("S8 (c): a visit an earlier move back past the stage undid is not rerun again", async () => {
  const w = await world("reverse-entry-s8c");
  try {
    const id = w.card.cardId;
    const design = w.commit("spec.md", "Design: card 1");
    await move(w.board, id, "Design", "Work");
    await plantEntry(w.board, id, { stage: "Work", workspace: w.handle.path, commit: design });
    await plantClaim(w.board, id, { track: "Work" });
    const work = w.commit("impl.md", "Work: v1");
    await produce(w.board, id, "Work", [{ name: "impl.md", kind: "implementation-record", uri: "impl.md" }]);
    await move(w.board, id, "Work", "Design", "reversed");
    await move(w.board, id, "Design", "Review", "manual");
    await move(w.board, id, "Review", "Work", "reversed");

    const run = await cli(w.p.dir, ["rerun", "1"], { interventions: { workspace: w.workspace } });
    assert.equal(run.code, 0, run.err);
    assert.ok(!run.out.includes("remove deliverable") && !run.out.includes("reset workspace"), run.out);
    assert.equal(head(w), work);
    assert.deepEqual(await deliverableNames(w), ["impl.md"]);
  } finally {
    await w.board.close();
  }
});

test("S8 (d): rerun of the visit a move came back from, dispatched before entries were recorded, refuses", async () => {
  const w = await world("reverse-entry-s8d");
  try {
    await toDone(w, { workEntry: false });
    assert.equal((await cli(w.p.dir, ["mv", "1", "Work", "--yes"], { interventions: { workspace: w.workspace, ...reverses } })).code, 0);
    const before = { board: await snapshot(w.board, w.card.cardId), head: head(w) };
    const run = await cli(w.p.dir, ["rerun", "1", "--yes"], { interventions: { workspace: w.workspace } });
    assert.equal(run.code, 1);
    assert.equal(
      run.err,
      `nexus transit rerun: card 1's visit to Work started before nexus recorded where a card enters a stage, so a rerun cannot tell this stage's commits in ${w.handle.path} ` +
        `from earlier stages'; it will not reset the workspace to its base. nexus transit restart 1 Design starts the card over from Design\n`,
    );
    assert.deepEqual({ board: await snapshot(w.board, w.card.cardId), head: head(w) }, before);
  } finally {
    await w.board.close();
  }
});

test("S8 (e): on tmpdir a rerun removes every visit's deliverables, as before", async () => {
  const w = await world("reverse-entry-s8e", { tmpdir: true });
  try {
    const id = w.card.cardId;
    await move(w.board, id, "Design", "Work");
    await plantClaim(w.board, id, { track: "Work" });
    await produce(w.board, id, "Work", [{ name: "one.md", kind: "implementation-record", uri: "one.md" }]);
    await move(w.board, id, "Work", "Review");
    await move(w.board, id, "Review", "Work", "reversed");
    await plantClaim(w.board, id, { track: "Work", visit: 2 });
    await produce(w.board, id, "Work", [{ name: "two.md", kind: "implementation-record", uri: "two.md" }], { visit: 2 });

    const run = await cli(w.p.dir, ["rerun", "1", "--yes"], { interventions: { workspace: w.workspace } });
    assert.equal(run.code, 0, run.err);
    assert.deepEqual(await deliverableNames(w), []);
  } finally {
    await w.board.close();
  }
});
