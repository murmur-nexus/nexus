// `retry` at a roster stage (b0563b32): `mur run --roster --context` continues the lead's
// conversation, so a team's run is continued as a single capsule's is, through its lead's
// session; a stateless `source:` lead, and a team launched before nexus named its lead's
// conversation, rerun the stage instead.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { SessionNotFoundError } from "../src/client.js";
import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { createTickEngine, transitContextId } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { cli, produce } from "./support/intervene.js";
import { installMurStub } from "./support/murStub.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { plantLease } from "./support/transitBoard.js";
import { AGENT_MANIFEST, dmn, loadTestPreset, makeRunProject, seedCards, THREADED_AGENT_MANIFEST } from "./support/transitRun.js";

const stub = installMurStub();
after(() => stub.restore());

const SOURCE_LEAD = "roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsule\n    entry: true\n";
const INSTALLED_LEAD = 'roster_version: 1\nmembers:\n  - name: lead\n    capsule: local/demo-lead\n    version: "0.1.0"\n    entry: true\n';

/** A Team stage bound to `rosters/team` (written from `roster`), then Done; the project's manifest is `manifest`. */
function teamProject(roster: string, manifest: string) {
  const p = makeRunProject({ stages: [{ name: "Team", roster: { path: "../../rosters/team" } }, { name: "Done", roster: null }], manifest });
  const dir = path.join(p.dir, "rosters", "team");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "roster.yaml"), roster);
  return p;
}

async function stall(board: BoardService, cardId: string): Promise<void> {
  await board.write((tx) => {
    tx.setCardStatus(cardId, "stalled");
    tx.appendEvent({ cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed" });
  });
}

/**
 * A stalled card at Team whose last run was team `frm_old`, its lead `ses_lead`, with one
 * deliverable of its visit; its claim carries `contextId` when it is given.
 */
async function stoppedTeam(roster: string, manifest: string, contextId: "own" | null) {
  const p = teamProject(roster, manifest);
  const board = await openBoard({ projectDir: p.dir });
  const [card] = await seedCards(board, [{ title: "Team stopped", stage: "Team" }]);
  const own = transitContextId((await board.info()).boardId, card.cardId, "Team");
  await produce(board, card.cardId, "Team", [{ name: "out-1" }]);
  plantLease(board.paths.leaseFile, { cardId: card.cardId, track: "Team", fence: 1, acquiredAt: 1, formationId: "frm_old" });
  await board.write((tx) => {
    const sessions = [{ member: "lead", entry: true, sessionId: "ses_lead", recordsDir: null, workdirRoot: null, capsule: null, version: null }];
    tx.appendEvent({ cardId: card.cardId, kind: "formation-start", payload: { track: "Team", fence: 1, formationId: "frm_old", roster: path.join(p.dir, "rosters", "team"), members: 1, sessions } });
    tx.appendEvent({
      cardId: card.cardId,
      kind: "card-claimed",
      payload: { track: "Team", fence: 1, formationId: "frm_old", workspace: null, ...(contextId === null ? {} : { contextId: own }) },
    });
  });
  await stall(board, card.cardId);
  return { p, board, card, contextId: own };
}

test("S5: retry continues a team's lead under the card's conversation, and the next tick relaunches the roster with it", async () => {
  const p = teamProject(SOURCE_LEAD, THREADED_AGENT_MANIFEST);
  const board = await openBoard({ projectDir: p.dir });
  try {
    const preset = await loadTestPreset(p.presetFile);
    const [card] = await seedCards(board, [{ title: "Continue the team", stage: "Team" }]);
    const launcher = fakeLauncher({ members: ["reviewer"] });
    const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: p.dir, launcher, daemonId: dmn(1) });
    await engine.tick();
    launcher.end(0, { exitCode: 1, firstError: "error[E-RUN-040]: the task failed" });
    await engine.tick();
    assert.equal((await board.getCard(card.cardId)).status, "stalled");
    const first = launcher.launches[0];
    assert.equal(first.kind, "formation");
    const lead = first.reportSessionId;
    const contextId = transitContextId((await board.info()).boardId, card.cardId, "Team");
    assert.equal(first.kind === "formation" && first.request.contextId, contextId);

    const asked: string[] = [];
    const getConversation = async (ctx: string) => (asked.push(ctx), { messages: [] });
    const dry = await cli(p.dir, ["retry", "1", "--dry-run"], { interventions: { getConversation } });
    assert.equal(dry.code, 0, dry.err);
    assert.ok(dry.out.includes(`conversation: kept; the next run continues session ${lead} under conversation ${contextId}\n`), dry.out);
    const run = await cli(p.dir, ["retry", "1"], { interventions: { getConversation } });
    assert.equal(run.code, 0, run.err);
    assert.equal(run.out, `card 1 is idle in Team; the next tick continues session ${lead} under conversation ${contextId}\ndropped: nothing\n`);
    assert.deepEqual(asked, [contextId, contextId]);
    const retried = (await board.listEvents({ cardId: card.cardId })).find((e) => e.kind === "card-retried")!;
    assert.deepEqual((retried.payload as { continues: unknown }).continues, { sessionId: lead, contextId });

    const tick = await engine.tick();
    assert.ok(tick.entries.some((e) => e.kind === "dispatched" && e.number === 1));
    const relaunch = launcher.launches[1];
    assert.equal(relaunch.kind, "formation");
    assert.equal(relaunch.kind === "formation" && relaunch.request.contextId, contextId);
    launcher.endAll();
    await engine.drain();
  } finally {
    await board.close();
  }
});

/** `retry --yes` reruns the stage, giving `why` in the warning and on the `card-rerun` event. */
async function assertReruns(s: Awaited<ReturnType<typeof stoppedTeam>>, why: string, getConversation: (ctx: string) => Promise<{ messages: [] }>) {
  const done = await cli(s.p.dir, ["retry", "1", "--yes"], { interventions: { getConversation } });
  assert.equal(done.code, 0, done.err);
  assert.equal(done.err, `warning: retry cannot continue card 1: ${why}. It reruns "Team" from the start instead.\n`);
  assert.ok(done.out.endsWith(`dropped: 1 deliverable\nconversation: not continued: ${why}\n`), done.out);
  const rerun = (await s.board.listEvents({ cardId: s.card.cardId })).find((e) => e.kind === "card-rerun")!;
  assert.equal((rerun.payload as { reason: string }).reason, why);
}

test("S5: a source: lead whose murmur.yaml keeps no conversation reruns the stage, naming that file, and mur is not asked", async () => {
  const s = await stoppedTeam(SOURCE_LEAD, AGENT_MANIFEST, "own");
  try {
    const asked: string[] = [];
    await assertReruns(
      s,
      `its capsule keeps no conversation (${s.p.manifest} does not set lifecycle.conversation: threaded), so session ses_lead cannot be continued`,
      async (ctx) => (asked.push(ctx), { messages: [] }),
    );
    assert.deepEqual(asked, []);
  } finally {
    await s.board.close();
  }
});

test("S5: an installed lead is asked of mur, as an installed single capsule is", async () => {
  const s = await stoppedTeam(INSTALLED_LEAD, AGENT_MANIFEST, "own");
  try {
    const asked: string[] = [];
    const run = await cli(s.p.dir, ["retry", "1"], { interventions: { getConversation: async (ctx) => (asked.push(ctx), { messages: [] }) } });
    assert.equal(run.code, 0, run.err);
    assert.equal(run.out, `card 1 is idle in Team; the next tick continues session ses_lead under conversation ${s.contextId}\ndropped: nothing\n`);
    assert.deepEqual(asked, [s.contextId]);
  } finally {
    await s.board.close();
  }

  const gone = await stoppedTeam(INSTALLED_LEAD, AGENT_MANIFEST, "own");
  try {
    await assertReruns(
      gone,
      `mur has no conversation ${gone.contextId}, which session ses_lead ran under: the run was killed or failed before mur saved one, ` +
        "its capsule did not set lifecycle.conversation: threaded when it ran, or the conversation was removed since",
      async (ctx) => Promise.reject(new SessionNotFoundError(ctx)),
    );
  } finally {
    await gone.board.close();
  }
});

test("S5: a team launched before nexus named its lead's conversation reruns the stage, saying so", async () => {
  const s = await stoppedTeam(SOURCE_LEAD, THREADED_AGENT_MANIFEST, null);
  try {
    const asked: string[] = [];
    await assertReruns(s, "its last run at Team was a team launched before nexus named its conversation", async (ctx) => (asked.push(ctx), { messages: [] }));
    assert.deepEqual(asked, []);
  } finally {
    await s.board.close();
  }
});
