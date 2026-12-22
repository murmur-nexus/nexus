// `retry` (S6, S7): continue a stopped session when its capsule keeps a
// conversation and mur has it; otherwise say why and rerun the stage instead.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { MurBinaryNotFoundError } from "murmur-sdk-ts";
import { SessionNotFoundError } from "../src/client.js";
import { openBoard, type BoardService } from "../src/transit/board/index.js";
import type { InterventionDeps } from "../src/transit/intervene/context.js";
import { createTickEngine, transitContextId } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { reconciledNotReleased } from "./support/deadDaemon.js";
import { assertAgrees, cli, produce, snapshot } from "./support/intervene.js";
import { installMurStub } from "./support/murStub.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { plantLease } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, makeTracksProject, rosterExec, seedCards, THREADED_AGENT_MANIFEST } from "./support/transitRun.js";
import { READY } from "./fixtures/murDoctorJson.js";

test("S6: retry continues a session mur still has, without a plan or a prompt, and the next tick relaunches under its conversation", async () => {
  const p = makeRunProject({ stages: [{ name: "Work" }, { name: "Done", roster: null }], manifest: THREADED_AGENT_MANIFEST });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const preset = await loadTestPreset(p.presetFile);
    const [card] = await seedCards(board, [{ title: "Continue me", stage: "Work" }]);
    const launcher = fakeLauncher();
    const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: p.dir, launcher, daemonId: dmn(1) });
    await engine.tick();
    launcher.end(0, { exitCode: 1, firstError: "error[E-RUN-040]: the task failed" });
    await engine.tick();
    assert.equal((await board.getCard(card.cardId)).status, "stalled");
    // The team's lead (its entry member) holds the conversation retry continues.
    const sessionId = launcher.launches[0].reportSessionId;
    assert.equal((await board.getLease(card.cardId, "Work"))!.formationId, launcher.launches[0].runId.formationId);
    const { boardId } = await board.info();
    const contextId = transitContextId(boardId, card.cardId, "Work");

    const asked: string[] = [];
    const run = await cli(p.dir, ["retry", "1"], { interventions: { getConversation: async (ctx) => (asked.push(ctx), { messages: [] }) } });
    assert.equal(run.code, 0, run.err);
    assert.equal(run.out, `card 1 is idle in Work; the next tick continues session ${sessionId} under conversation ${contextId}\ndropped: nothing\n`);
    assert.equal(run.err, "");
    assert.deepEqual(asked, [contextId]);
    assert.equal((await board.getCard(card.cardId)).status, "idle");
    const retried = (await board.listEvents({ cardId: card.cardId })).find((e) => e.kind === "card-retried")!;
    assert.deepEqual((retried.payload as { continues: unknown }).continues, { sessionId, contextId });
    assert.deepEqual(await cli(p.dir, ["status"]), { code: 0, out: "nothing needs you\n", err: "" });
    await assertAgrees(board, { cleared: [card.cardId] });

    const tick = await engine.tick();
    assert.ok(tick.entries.some((e) => e.kind === "dispatched" && e.number === 1));
    const relaunch = launcher.launches[1];
    assert.equal(relaunch.kind, "formation");
    assert.equal(relaunch.request.contextId, contextId);
    launcher.endAll();
    await engine.drain();
  } finally {
    await board.close();
  }
});

test("S6: retry continues the card's own session after another card has run the stage since", async () => {
  const p = makeRunProject({ stages: [{ name: "Work" }, { name: "Done", roster: null }], manifest: THREADED_AGENT_MANIFEST });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const preset = await loadTestPreset(p.presetFile);
    const launcher = fakeLauncher();
    const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: p.dir, launcher, daemonId: dmn(1) });
    const { boardId } = await board.info();
    const ctx = (c: { cardId: string }) => transitContextId(boardId, c.cardId, "Work");

    // Card 1 runs at Work and stalls; then card 2 runs there and stalls.
    const [c1] = await seedCards(board, [{ title: "First", stage: "Work" }]);
    await engine.tick();
    launcher.end(0, { exitCode: 1, firstError: "error[E-RUN-040]: the task failed" });
    await engine.tick();
    const [c2] = await seedCards(board, [{ title: "Second", stage: "Work" }]);
    await engine.tick();
    assert.equal(launcher.launches.length, 2);
    launcher.end(1, { exitCode: 1, firstError: "error[E-RUN-040]: the task failed" });
    await engine.tick();
    assert.equal((await board.getCard(c1.cardId)).status, "stalled");
    assert.equal((await board.getCard(c2.cardId)).status, "stalled");
    const [first, second] = launcher.launches;
    assert.ok(first.kind === "formation" && second.kind === "formation");
    assert.equal(first.request.contextId, ctx(c1));
    assert.equal(second.request.contextId, ctx(c2));
    assert.notEqual(ctx(c1), ctx(c2));
    const sessionId = first.reportSessionId;

    const asked: string[] = [];
    const run = await cli(p.dir, ["retry", "1"], { interventions: { getConversation: async (c) => (asked.push(c), { messages: [] }) } });
    assert.equal(run.code, 0, run.err);
    assert.deepEqual(asked, [ctx(c1)]);
    assert.equal(run.out, `card 1 is idle in Work; the next tick continues session ${sessionId} under conversation ${ctx(c1)}\ndropped: nothing\n`);
    const retried = (await board.listEvents({ cardId: c1.cardId })).find((e) => e.kind === "card-retried")!;
    assert.deepEqual((retried.payload as { continues: unknown }).continues, { sessionId, contextId: ctx(c1) });

    const tick = await engine.tick();
    assert.ok(tick.entries.some((e) => e.kind === "dispatched" && e.number === 1));
    const relaunch = launcher.launches[2];
    assert.equal(relaunch.kind === "formation" && relaunch.request.contextId, ctx(c1));
    launcher.endAll();
    await engine.drain();
  } finally {
    await board.close();
  }
});

const stub = installMurStub();
after(() => stub.restore());

async function stall(board: BoardService, cardId: string): Promise<void> {
  await board.write((tx) => {
    tx.setCardStatus(cardId, "stalled");
    tx.appendEvent({ cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed" });
  });
}

/** Why a retry cannot continue `sessionId`, when mur answers that it has no conversation `contextId`. */
function noConversation(contextId: string, sessionId: string): string {
  return (
    `mur has no conversation ${contextId}, which session ${sessionId} ran under: the run was killed or failed before mur saved one, ` +
    "its capsule did not set lifecycle.conversation: threaded when it ran, or the conversation was removed since"
  );
}

/** One stalled card at Work, stopped under session ses_stopped with one deliverable of its visit, its capsule written from `manifest` (default: none set, so stateless). */
async function stoppedAtWork(manifest?: string) {
  const p = makeRunProject({ stages: [{ name: "Work" }, { name: "Done", roster: null }], ...(manifest === undefined ? {} : { manifest }) });
  const board = await openBoard({ projectDir: p.dir });
  const [card] = await seedCards(board, [{ title: "Stopped", stage: "Work" }]);
  await produce(board, card.cardId, "Work", [{ name: "out-1" }]);
  await stall(board, card.cardId);
  plantLease(board.paths.leaseFile, { cardId: card.cardId, track: "Work", fence: 1, acquiredAt: 1, sessionId: "ses_stopped" });
  const contextId = transitContextId((await board.info()).boardId, card.cardId, "Work");
  return { p, board, card, contextId };
}

/** `retry --dry-run`, then `retry --yes`, rerun the stage and give `why` in the warning, the `conversation:` line and the event. */
async function assertRerunsFor(s: Awaited<ReturnType<typeof stoppedAtWork>>, why: string, getConversation: InterventionDeps["getConversation"]): Promise<void> {
  const warning = `warning: retry cannot continue card 1: ${why}. It reruns "Work" from the start instead.\n`;
  const conversation = `conversation: not continued: ${why}\n`;
  const before = await snapshot(s.board, s.card.cardId);
  const dry = await cli(s.p.dir, ["retry", "1", "--dry-run"], { interventions: { getConversation } });
  assert.equal(dry.code, 0, dry.err);
  assert.equal(dry.err, warning);
  assert.ok(dry.out.endsWith(`drops: 1 deliverable\n${conversation}dry run: nothing was changed\n`), dry.out);
  assert.deepEqual(await snapshot(s.board, s.card.cardId), before);

  const done = await cli(s.p.dir, ["retry", "1", "--yes"], { interventions: { getConversation } });
  assert.equal(done.code, 0, done.err);
  assert.equal(done.err, warning);
  assert.ok(done.out.endsWith(`the next tick runs it from the start\ndropped: 1 deliverable\n${conversation}`), done.out);
  const events = await s.board.listEvents({ cardId: s.card.cardId });
  const { degradedFrom, reason } = events.find((e) => e.kind === "card-rerun")!.payload as { degradedFrom: string; reason: string };
  assert.deepEqual({ degradedFrom, reason }, { degradedFrom: "retry", reason: why });
  assert.ok(!events.some((e) => e.kind === "card-retried"));
  assert.equal((await s.board.getCard(s.card.cardId)).status, "idle");
}

for (const [answer, reply] of [
  ["has no conversation", async (ctx: string) => Promise.reject(new SessionNotFoundError(ctx))],
  ["has a record of it", async () => ({ messages: [] })],
] as const) {
  test(`a capsule that does not set lifecycle.conversation: threaded: retry reruns the stage, names the manifest and never asks mur, which ${answer}`, async () => {
    const s = await stoppedAtWork();
    try {
      const asked: string[] = [];
      const why = `its capsule keeps no conversation (${s.p.manifest} does not set lifecycle.conversation: threaded), so session ses_stopped cannot be continued`;
      await assertRerunsFor(s, why, async (ctx) => {
        asked.push(ctx);
        return reply(ctx);
      });
      assert.deepEqual(asked, []);
    } finally {
      await s.board.close();
    }
  });
}

test("a threaded capsule whose conversation mur does not have: retry reruns the stage and gives the possible reasons", async () => {
  const s = await stoppedAtWork(THREADED_AGENT_MANIFEST);
  try {
    await assertRerunsFor(s, noConversation(s.contextId, "ses_stopped"), async (ctx) => {
      throw new SessionNotFoundError(ctx);
    });
  } finally {
    await s.board.close();
  }
});

test("a manifest nexus cannot read the setting from: mur is asked, and its answer decides", async () => {
  for (const found of [true, false]) {
    const s = await stoppedAtWork();
    try {
      fs.writeFileSync(s.p.manifest, "name: [unclosed\n");
      const asked: string[] = [];
      const getConversation = async (ctx: string) => {
        asked.push(ctx);
        if (!found) throw new SessionNotFoundError(ctx);
        return { messages: [] };
      };
      if (!found) {
        await assertRerunsFor(s, noConversation(s.contextId, "ses_stopped"), getConversation);
        continue;
      }
      const run = await cli(s.p.dir, ["retry", "1"], { interventions: { getConversation } });
      assert.equal(run.code, 0, run.err);
      assert.equal(run.out, `card 1 is idle in Work; the next tick continues session ses_stopped under conversation ${s.contextId}\ndropped: nothing\n`);
      assert.deepEqual(asked, [s.contextId]);
    } finally {
      await s.board.close();
    }
  }
});

test("a fan-out stage: the first track that cannot continue decides, each by its own manifest", async () => {
  const p = makeTracksProject({
    manifests: ["a", "b"],
    manifestText: { a: THREADED_AGENT_MANIFEST },
    stages: [
      { name: "Work", mode: "fan_out", tracks: ["a", "b"].map((name) => ({ name, executor: rosterExec(name) })), advance_on: "executor_success" },
      { name: "Gather", join: "all", executor: null, advance_on: "manual" },
    ],
  });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [card] = await seedCards(board, [{ title: "Two tracks", stage: "Work" }]);
    await stall(board, card.cardId);
    for (const track of ["a", "b"]) {
      plantLease(board.paths.leaseFile, { cardId: card.cardId, track: `Work.${track}`, fence: 1, acquiredAt: 1, sessionId: `ses_${track}` });
    }
    const ctxA = transitContextId((await board.info()).boardId, card.cardId, "Work.a");
    const asked: string[] = [];
    const retry = async (found: boolean) =>
      cli(p.dir, ["retry", "1", "--dry-run"], {
        interventions: {
          getConversation: async (ctx) => {
            asked.push(ctx);
            if (!found) throw new SessionNotFoundError(ctx);
            return { messages: [] };
          },
        },
      });

    const second = await retry(true);
    assert.equal(second.code, 0, second.err);
    assert.ok(
      second.out.includes(`conversation: not continued: its capsule keeps no conversation (${p.manifests.b} does not set lifecycle.conversation: threaded), so session ses_b cannot be continued\n`),
      second.out,
    );
    const first = await retry(false);
    assert.equal(first.code, 0, first.err);
    assert.ok(first.out.includes(`conversation: not continued: ${noConversation(ctxA, "ses_a")}\n`), first.out);
    assert.deepEqual(asked, [ctxA, ctxA]);
  } finally {
    await board.close();
  }
});

test("S7: retry degrades to a rerun, with the warning, in each gone case, and refuses when it cannot tell", async () => {
  const p = makeRunProject({ stages: [{ name: "Team", roster: { path: "../../rosters/panel" }, workspace: "none" }, { name: "Work" }], manifest: THREADED_AGENT_MANIFEST });
  stub.setDoctor(path.join(p.dir, "rosters", "panel"), { exit: 0, stdout: READY });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const { boardId } = await board.info();
    const cards = await seedCards(board, [
      { title: "A team ran it", stage: "Team" },
      { title: "No session", stage: "Work" },
      { title: "Conversation gone", stage: "Work" },
      { title: "Cannot tell", stage: "Work" },
    ]);
    const contextId = transitContextId(boardId, cards[2].cardId, "Work");
    for (const [i, card] of cards.entries()) {
      await produce(board, card.cardId, card.stage, [{ name: `out-${i + 1}` }]);
      await stall(board, card.cardId);
    }
    plantLease(board.paths.leaseFile, { cardId: cards[2].cardId, track: "Work", fence: 1, acquiredAt: 1, sessionId: "ses_gone" });
    plantLease(board.paths.leaseFile, { cardId: cards[3].cardId, track: "Work", fence: 1, acquiredAt: 1, sessionId: "ses_unknown" });

    const gone = async () => {
      throw new SessionNotFoundError(contextId);
    };
    const reasons = [
      "none of its runs at Team started a session",
      "none of its runs at Work started a session",
      noConversation(contextId, "ses_gone"),
    ];
    for (const [i, why] of reasons.entries()) {
      const n = i + 1;
      const card = cards[i];
      const before = await snapshot(board, card.cardId);
      const refused = await cli(p.dir, ["retry", String(n)], { interventions: { getConversation: gone } });
      assert.equal(refused.code, 1);
      assert.ok(
        refused.err.includes(`warning: retry cannot continue card ${n}: ${why}. It reruns "${card.stage}" from the start instead.`),
        refused.err,
      );
      assert.match(refused.out, new RegExp(`remove deliverable "out-${n}"`));
      assert.ok(refused.err.includes(`nexus transit retry: card ${n}: this removes what is listed above; pass --yes to do it without a terminal. Nothing was changed.`));
      assert.deepEqual(await snapshot(board, card.cardId), before);

      const done = await cli(p.dir, ["retry", String(n), "--yes"], { interventions: { getConversation: gone } });
      assert.equal(done.code, 0, done.err);
      assert.match(done.out, new RegExp(`card ${n} is idle in ${card.stage} with this stage's work removed; the next tick runs it from the start`));
      assert.ok(done.out.endsWith(`the next tick runs it from the start\ndropped: 1 deliverable\nconversation: not continued: ${why}\n`), done.out);
      assert.deepEqual(await board.listDeliverables(card.cardId), []);
      const after = await board.getCard(card.cardId);
      assert.equal(after.status, "idle");
      const rerun = (await board.listEvents({ cardId: card.cardId })).find((e) => e.kind === "card-rerun")!;
      assert.equal((rerun.payload as { degradedFrom: string }).degradedFrom, "retry");
      assert.equal((rerun.payload as { reason: string }).reason, why);
    }

    const before = await snapshot(board, cards[3].cardId);
    const unknown = await cli(p.dir, ["retry", "4"], {
      interventions: {
        getConversation: async () => {
          throw new MurBinaryNotFoundError();
        },
      },
    });
    assert.equal(unknown.code, 1);
    assert.match(unknown.err, /^nexus transit retry cannot tell whether card 4's session can be continued:\nThere is no mur on \$PATH\./);
    assert.deepEqual(await snapshot(board, cards[3].cardId), before);
    await assertAgrees(board, { cleared: cards.slice(0, 3).map((c) => c.cardId) });
  } finally {
    await board.close();
  }
});

test("S7: a session that ran under the conversation every card at its stage shared degrades to a rerun, and mur is not asked", async () => {
  const p = makeRunProject({ stages: [{ name: "Work" }, { name: "Done", roster: null }] });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const { boardId } = await board.info();
    const [card] = await seedCards(board, [{ title: "Ran under the old id", stage: "Work" }]);
    // The id every card at Work shared before card 39107e5a; src/ no longer computes it.
    const shared = "ctx_" + createHash("sha256").update(`nexus-transit-context/1\n${boardId}\nWork`).digest("hex").slice(0, 32);
    const own = transitContextId(boardId, card.cardId, "Work");
    await produce(board, card.cardId, "Work", [{ name: "out-1" }]);
    await stall(board, card.cardId);
    plantLease(board.paths.leaseFile, { cardId: card.cardId, track: "Work", fence: 1, acquiredAt: 1, sessionId: "ses_old" });
    await board.write((tx) =>
      tx.appendEvent({ cardId: card.cardId, kind: "card-claimed", payload: { track: "Work", fence: 1, sessionId: "ses_old", contextId: shared } }),
    );
    const never = async (): Promise<never> => assert.fail("getConversation was called");
    const why = `session ses_old ran under conversation ${shared}, which every card at Work shared, not under card 1's own conversation ${own}`;

    const before = await snapshot(board, card.cardId);
    const refused = await cli(p.dir, ["retry", "1"], { interventions: { getConversation: never } });
    assert.equal(refused.code, 1);
    assert.ok(refused.err.includes(`warning: retry cannot continue card 1: ${why}. It reruns "Work" from the start instead.`), refused.err);
    assert.deepEqual(await snapshot(board, card.cardId), before);

    const done = await cli(p.dir, ["retry", "1", "--yes"], { interventions: { getConversation: never } });
    assert.equal(done.code, 0, done.err);
    assert.ok(done.out.endsWith(`\ndropped: 1 deliverable\nconversation: not continued: ${why}\n`), done.out);
    assert.deepEqual(await board.listDeliverables(card.cardId), []);
    assert.equal((await board.getCard(card.cardId)).status, "idle");
    const rerun = (await board.listEvents({ cardId: card.cardId })).find((e) => e.kind === "card-rerun")!;
    assert.equal((rerun.payload as { degradedFrom: string }).degradedFrom, "retry");
    assert.equal((rerun.payload as { reason: string }).reason, why);
  } finally {
    await board.close();
  }
});

test("S4: retry takes over the lease a dead daemon left on the card it stalled: the run is stopped, the key seized and released, and the next tick runs the card", async () => {
  const s = await reconciledNotReleased();
  try {
    const [item] = await s.board.needsHuman({ cardId: s.cardId });
    const run = await cli(s.project.dir, ["retry", String(s.number)], {
      interventions: { stopFormation: async () => ({ stopped: false, notRunning: true, lines: ["error[E-RUN-022]: no member of the team is running"] }), getConversation: async () => ({ messages: [] }) },
    });
    assert.equal(run.code, 0, run.err + run.out);
    const lines = run.out.trimEnd().split("\n");
    assert.equal(lines[0], `team ${s.runId} had already ended: mur stop found none of its members running`);
    assert.match(lines.at(-2)!, new RegExp(`^card ${s.number} is idle in Build; `));
    assert.equal(lines.at(-1), "dropped: nothing");
    const lease = (await s.board.getLease(s.cardId, "Build"))!;
    assert.deepEqual([lease.daemonId, lease.fence, lease.seized], [null, 2, true]);
    assert.equal((await s.board.getCard(s.cardId)).status, "idle");
    assert.deepEqual(await s.board.needsHuman({ cardId: s.cardId }), []);
    assert.ok((await s.board.listEvents({ cardId: s.cardId })).some((e) => e.kind === "card-retried" && (e.payload as { resolves: string }).resolves === item.eventId));

    const launcher = fakeLauncher();
    const engine = await createTickEngine({ reports: NO_REPORT_STORE, board: s.board, preset: s.preset, projectDir: s.project.dir, launcher, daemonId: dmn(8) });
    const tick = await engine.tick();
    const dispatched = tick.entries.find((e) => e.kind === "dispatched");
    assert.ok(dispatched && dispatched.kind === "dispatched" && dispatched.fence === 3, JSON.stringify(tick.entries));
    assert.equal(launcher.launches.length, 1);
    launcher.endAll();
    await engine.drain();
  } finally {
    await s.board.close();
  }
});

test("S5: control: retry on a card a live engine is running refuses and leaves the lease as it was", async () => {
  const p = makeRunProject({ stages: [{ name: "Build" }, { name: "Check" }] });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const preset = await loadTestPreset(p.presetFile);
    const [card] = await seedCards(board, [{ title: "Running", stage: "Build" }]);
    const launcher = fakeLauncher();
    const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: p.dir, launcher, daemonId: dmn(1) });
    await engine.tick();
    const before = await board.getLease(card.cardId, "Build");
    assert.equal((await board.getCard(card.cardId)).running, true);
    const run = await cli(p.dir, ["retry", "1"]);
    assert.equal(run.code, 1);
    assert.equal(run.err, "nexus transit retry: card 1 is running at Build; there is nothing to retry. nexus transit stop 1 ends it\n");
    assert.deepEqual(await board.getLease(card.cardId, "Build"), before);
    launcher.endAll();
    await engine.drain();
  } finally {
    await board.close();
  }
});
