// 6be20f2b: `retry --dry-run` plans the retry exactly as `retry` does, prints
// the same plan block, what it would drop and whether it continues the
// conversation, and changes nothing; `retry` itself says what it dropped; the
// needs list, `status` and `show` give each way one line saying what it keeps
// and drops. Real git (a git-clone), mur faked through getConversation.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { SessionNotFoundError } from "../src/client.js";
import { openBoard, type BoardService, type StoredCard } from "../src/transit/board/index.js";
import { transitContextId } from "../src/transit/run/contextId.js";
import { createWorkspaceProvider, type WorkspaceContext, type WorkspaceHandle } from "../src/transit/workspace/index.js";
import { cli, patchPreset, plantClaim, plantEntry, produce, snapshot } from "./support/intervene.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { plantLease } from "./support/transitBoard.js";
import { dmn, makeRunProject, seedCards, THREADED_AGENT_MANIFEST, type RunProject } from "./support/transitRun.js";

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
  workspace: (s: Parameters<typeof createWorkspaceProvider>[0], ctx: WorkspaceContext) => ReturnType<typeof createWorkspaceProvider>;
  commit: (name: string, subject: string, body?: string) => string;
  contextId: string;
}

/** A card made in Design with its git-clone provisioned there; Work and Review after it (all capsules). */
async function world(name: string): Promise<World> {
  const repo = makeRepo(name);
  made.push(repo.parent);
  const p = makeRunProject({ stages: [{ name: "Design" }, { name: "Work" }, { name: "Review" }], deliverableKinds: ["specification"], manifest: THREADED_AGENT_MANIFEST });
  made.push(p.dir, p.workspaceRoot);
  const spec = { type: "git-clone", config: { repo: repo.dir } };
  patchPreset(p.presetFile, (_stages, preset) => {
    preset.workspace_provider = spec;
  });
  const workspace = (s: Parameters<typeof createWorkspaceProvider>[0], ctx: WorkspaceContext) => createWorkspaceProvider(s, { ...ctx, env: repo.env });
  const board = await openBoard({ projectDir: p.dir });
  const [card] = await seedCards(board, [{ title: "Rate limits", stage: "Design" }]);
  const provider = (await workspace(spec, { projectDir: p.dir }))!;
  const { handle } = await provider.provision({ cardId: card.cardId, stage: "Design" });
  const commit = (file: string, subject: string, body = `${file}\n`) => {
    fs.writeFileSync(path.join(handle.path, file), body);
    repo.git(["add", file], handle.path);
    repo.git(["commit", "-qm", subject], handle.path);
    return repo.git(["rev-parse", "HEAD"], handle.path);
  };
  const { boardId } = await board.info();
  return { repo, p, board, card, handle, workspace, commit, contextId: transitContextId(boardId, card.cardId, "Work") };
}

async function move(board: BoardService, cardId: string, from: string, to: string) {
  await board.write((tx) => {
    tx.moveCard(cardId, { stage: to });
    tx.recordTransition({ cardId, fromStage: from, toStage: to, outcome: "advanced", actor: "test" });
  });
}

async function stall(board: BoardService, cardId: string): Promise<void> {
  await board.write((tx) => {
    tx.setCardStatus(cardId, "stalled");
    tx.appendEvent({ cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed" });
  });
}

/**
 * Design committed `spec.md` and attached it; the card moved to Work, entered at
 * Design's commit, and ran under session ses_gone. With `work`, Work committed
 * `work.txt`, left `half.txt` and attached `notes.md`. Then it stalled.
 */
async function designThenWork(w: World, work: boolean): Promise<{ design: string }> {
  const design = w.commit("spec.md", "Design: card 1", "# Spec\n\n## Scope\n");
  await produce(w.board, w.card.cardId, "Design", [{ name: "spec.md", kind: "specification", uri: "spec.md" }]);
  await move(w.board, w.card.cardId, "Design", "Work");
  await plantEntry(w.board, w.card.cardId, { stage: "Work", visit: 1, workspace: w.handle.path, commit: design });
  await plantClaim(w.board, w.card.cardId, { track: "Work", visit: 1, sessionId: "ses_gone" });
  if (work) {
    w.commit("work.txt", "Work: half done");
    fs.writeFileSync(path.join(w.handle.path, "half.txt"), "half\n");
    await produce(w.board, w.card.cardId, "Work", [{ name: "notes.md", kind: "specification", uri: "notes.md" }], { sessionId: "ses_gone" });
  }
  await stall(w.board, w.card.cardId);
  plantLease(w.board.paths.leaseFile, { cardId: w.card.cardId, track: "Work", fence: 1, acquiredAt: 1, sessionId: "ses_gone" });
  return { design };
}

function head(w: World): string {
  return w.repo.git(["rev-parse", "HEAD"], w.handle.path);
}

function porcelain(w: World): string {
  return w.repo.git(["status", "--porcelain"], w.handle.path);
}

/** Everything a dry run must leave as it was: the board's view of the card, its lease, and the clone. */
async function state(w: World): Promise<unknown> {
  return {
    card: await snapshot(w.board, w.card.cardId),
    lease: await w.board.getLease(w.card.cardId, "Work"),
    live: await w.board.liveLeases(),
    events: (await w.board.listEvents({ cardId: w.card.cardId })).length,
    head: head(w),
    status: porcelain(w),
  };
}

/** Why a retry cannot continue ses_gone when mur answers that it has no conversation. */
function noConversation(w: World): string {
  return `mur has no conversation ${w.contextId}, which session ses_gone ran under: the run was killed or failed before mur saved one, its capsule did not set lifecycle.conversation: threaded when it ran, or the conversation was removed since`;
}

function goneDeps(w: World) {
  const getConversation = async () => {
    throw new SessionNotFoundError(w.contextId);
  };
  return { workspace: w.workspace, getConversation };
}

/** A confirm fake that records each call and answers no. */
function recordingConfirm(): { calls: string[]; confirm: (q: string) => Promise<boolean> } {
  const calls: string[] = [];
  return { calls, confirm: async (q) => (calls.push(q), false) };
}

const WAYS = [
  "    $ nexus transit retry 1",
  "      keeps everything if the session of Work's team lead can be continued; else drops this visit's commits and deliverables at Work and starts a new conversation. Preview: nexus transit retry 1 --dry-run",
  "    $ nexus transit mv 1 Review",
  "      drops nothing: keeps every commit, deliverable and Work's conversation; Review runs next",
  "    $ nexus transit park 1",
  "      drops nothing: keeps every commit, deliverable and conversation; nothing runs the card until nexus transit retry 1",
].join("\n");

const COMMANDS = ["nexus transit retry 1", "nexus transit mv 1 Review", "nexus transit park 1"];
const EFFECTS = WAYS.split("\n")
  .filter((l) => l.startsWith("      "))
  .map((l) => l.slice(6));

test("S1, S2: retry --dry-run prints retry's plan block, what it drops and why the conversation is not continued, and changes nothing; retry --yes says what it dropped", async () => {
  const w = await world("retry-preview-drops");
  try {
    const { design } = await designThenWork(w, true);
    const interventions = goneDeps(w);
    const warning = `warning: retry cannot continue card 1: ${noConversation(w)}. It reruns "Work" from the start instead.\n`;
    const conversation = `conversation: not continued: ${noConversation(w)}`;

    const asked = await cli(w.p.dir, ["retry", "1"], { interventions });
    assert.equal(asked.code, 1);

    const before = await state(w);
    const confirm = recordingConfirm();
    const dry = await cli(w.p.dir, ["retry", "1", "--dry-run"], { interventions, interactive: true, confirm: confirm.confirm });
    assert.equal(dry.code, 0, dry.err);
    assert.equal(dry.err, warning);
    assert.ok(asked.out.startsWith('card 1 "Rate limits" — nexus transit retry will:\n'), asked.out);
    assert.ok(asked.out.includes("  remove deliverable"), asked.out);
    assert.equal(
      dry.out,
      asked.out + "drops: 1 commit in the clone, 1 changed path, 1 deliverable\n" + `${conversation}\n` + "dry run: nothing was changed\n",
      "the plan block is the one retry prints before it asks",
    );
    assert.deepEqual(confirm.calls, []);
    assert.deepEqual(await state(w), before);

    // --yes and --reason change nothing about a dry run.
    const flagged = await cli(w.p.dir, ["retry", "1", "--dry-run", "--yes", "--reason", "looking first"], { interventions });
    assert.equal(flagged.code, 0, flagged.err);
    assert.equal(flagged.out, dry.out);
    assert.deepEqual(await state(w), before);

    const done = await cli(w.p.dir, ["retry", "1", "--yes"], { interventions });
    assert.equal(done.code, 0, done.err);
    assert.equal(done.err, warning);
    assert.ok(
      done.out.endsWith(
        "card 1 is idle in Work with this stage's work removed; the next tick runs it from the start\n" +
          "dropped: 1 commit in the clone, 1 changed path, 1 deliverable\n" +
          `${conversation}\n`,
      ),
      done.out,
    );
    assert.ok(done.out.startsWith(asked.out), "the real run prints the same plan block first");
    assert.equal(head(w), design);
    assert.ok(fs.existsSync(path.join(w.handle.path, "spec.md")));
    assert.equal(fs.existsSync(path.join(w.handle.path, "half.txt")), false);
    assert.deepEqual((await w.board.listDeliverables(w.card.cardId)).map((d) => d.name), ["spec.md"]);
  } finally {
    await w.board.close();
  }
});

test("S3, S6: needs, needs --json, status and show give the stalled card's four ways, each with what it keeps and drops; an idle card has no ways", async () => {
  const w = await world("retry-preview-needs");
  try {
    await designThenWork(w, true);

    const needs = await cli(w.p.dir, ["needs"]);
    assert.equal(needs.code, 0, needs.err);
    assert.ok(needs.out.includes(`    the run failed\n${WAYS}\n`), needs.out);

    const json = await cli(w.p.dir, ["needs", "--json"]);
    assert.equal(json.code, 0, json.err);
    const doc = JSON.parse(json.out) as { needs: { commands: string[]; effects: (string | null)[] }[] };
    assert.equal(doc.needs.length, 1);
    assert.deepEqual(doc.needs[0].commands, COMMANDS);
    assert.deepEqual(doc.needs[0].effects, EFFECTS);

    const status = await cli(w.p.dir, ["status"]);
    assert.equal(status.code, 0, status.err);
    assert.ok(status.out.includes(`    the run failed\n${WAYS}\n`), status.out);
    const statusJson = await cli(w.p.dir, ["status", "--json"]);
    const sdoc = JSON.parse(statusJson.out) as { needsYou: { needs: { effects: (string | null)[] }[] } };
    assert.deepEqual(sdoc.needsYou.needs[0].effects, EFFECTS);

    const interventions = { workspace: w.workspace };
    const show = await cli(w.p.dir, ["show", "1"], { interventions });
    assert.equal(show.code, 0, show.err);
    assert.ok(show.out.includes(`needs a person since `), show.out);
    assert.ok(show.out.includes(`    the run failed\n${WAYS}\n`), show.out);
    const showJson = await cli(w.p.dir, ["show", "1", "--json"], { interventions });
    assert.equal(showJson.code, 0, showJson.err);
    const ways = (JSON.parse(showJson.out) as { ways: { command: string; effect: string }[] | null }).ways;
    assert.deepEqual(ways, COMMANDS.map((command, i) => ({ command, effect: EFFECTS[i] })));

    await w.board.write((tx) => tx.setCardStatus(w.card.cardId, "idle"));
    const idle = await cli(w.p.dir, ["show", "1"], { interventions });
    assert.equal(idle.code, 0, idle.err);
    assert.ok(!idle.out.includes("    $ "), idle.out);
    const idleJson = await cli(w.p.dir, ["show", "1", "--json"], { interventions });
    assert.equal((JSON.parse(idleJson.out) as { ways: unknown }).ways, null);
  } finally {
    await w.board.close();
  }
});

test("S4: a card whose clone holds no commit since it entered Work drops nothing, and says so", async () => {
  const w = await world("retry-preview-nothing");
  try {
    const { design } = await designThenWork(w, false);
    const interventions = goneDeps(w);
    const conversation = `conversation: not continued: ${noConversation(w)}`;

    const before = await state(w);
    const dry = await cli(w.p.dir, ["retry", "1", "--dry-run"], { interventions });
    assert.equal(dry.code, 0, dry.err);
    const lines = dry.out.trimEnd().split("\n");
    assert.equal(lines[0], 'card 1 "Rate limits" — nexus transit retry will:');
    assert.ok(!dry.out.includes("reset workspace"), dry.out);
    assert.deepEqual(lines.slice(-3), ["drops: nothing; the clone holds no commit since card 1 entered Work", conversation, "dry run: nothing was changed"]);
    assert.deepEqual(await state(w), before);

    const done = await cli(w.p.dir, ["retry", "1"], { interventions });
    assert.equal(done.code, 0, done.err);
    assert.equal(
      done.out,
      "card 1 is idle in Work with this stage's work removed; the next tick runs it from the start\n" +
        "dropped: nothing; the clone holds no commit since card 1 entered Work\n" +
        `${conversation}\n`,
    );
    assert.equal(head(w), design);
  } finally {
    await w.board.close();
  }
});

test("S5: when mur still has the conversation, the dry run says it is kept and the card stays stalled; retry continues and drops nothing", async () => {
  const w = await world("retry-preview-continue");
  try {
    await designThenWork(w, true);
    const asked: string[] = [];
    const interventions = { workspace: w.workspace, getConversation: async (ctx: string) => (asked.push(ctx), { messages: [] }) };

    const before = await state(w);
    const dry = await cli(w.p.dir, ["retry", "1", "--dry-run"], { interventions });
    assert.equal(dry.code, 0, dry.err);
    assert.equal(dry.err, "");
    const lines = dry.out.trimEnd().split("\n");
    assert.equal(lines[0], 'card 1 "Rate limits" — nexus transit retry will:');
    assert.deepEqual(lines.slice(-3), [
      "drops: nothing",
      `conversation: kept; the next run continues session ses_gone under conversation ${w.contextId}`,
      "dry run: nothing was changed",
    ]);
    assert.deepEqual(asked, [w.contextId]);
    assert.deepEqual(await state(w), before);
    assert.equal((await w.board.getCard(w.card.cardId)).status, "stalled");
    assert.ok(!(await w.board.listEvents({ cardId: w.card.cardId })).some((e) => e.kind === "card-retried"));

    const done = await cli(w.p.dir, ["retry", "1"], { interventions });
    assert.equal(done.code, 0, done.err);
    assert.equal(
      done.out,
      `card 1 is idle in Work; the next tick continues session ses_gone under conversation ${w.contextId}\n` + "dropped: nothing\n",
    );
    assert.ok((await w.board.listEvents({ cardId: w.card.cardId })).some((e) => e.kind === "card-retried"));
  } finally {
    await w.board.close();
  }
});

test("S7: --dry-run with --from-main and on rerun are usage errors, and a running card refuses; nothing changes", async () => {
  const w = await world("retry-preview-refusals");
  try {
    await designThenWork(w, true);
    const interventions = goneDeps(w);
    const before = await state(w);

    const fromMain = await cli(w.p.dir, ["retry", "1", "--dry-run", "--from-main"], { interventions });
    assert.equal(fromMain.code, 2);
    assert.equal(fromMain.out, "");
    assert.ok(
      fromMain.err.startsWith(
        "nexus transit retry: --dry-run cannot preview --from-main, which fetches into the workspace to plan; " +
          "nexus transit retry <card> --from-main prints its plan and asks before it acts\n",
      ),
      fromMain.err,
    );
    assert.deepEqual(await state(w), before);

    const rerun = await cli(w.p.dir, ["rerun", "1", "--dry-run"], { interventions });
    assert.equal(rerun.code, 2);
    assert.match(rerun.err, /--dry-run/);
    assert.deepEqual(await state(w), before);

    // A card is running when it is idle and holds a live lease.
    plantLease(w.board.paths.leaseFile, { cardId: w.card.cardId, track: "Work", fence: 1, acquiredAt: 1, daemonId: dmn(9), expiresAt: Date.now() + 3_600_000, sessionId: "ses_live" });
    await w.board.write((tx) => tx.setCardStatus(w.card.cardId, "idle"));
    assert.equal((await w.board.getCard(w.card.cardId)).running, true);
    const running = await state(w);
    const refused = await cli(w.p.dir, ["retry", "1", "--dry-run"], { interventions });
    assert.equal(refused.code, 1);
    assert.equal(refused.err, "nexus transit retry: card 1 is running at Work; there is nothing to retry. nexus transit stop 1 ends it\n");
    assert.equal(refused.out, "");
    assert.deepEqual(await state(w), running);
  } finally {
    await w.board.close();
  }
});
