// `retry` (S6, S7): continue a stopped session when mur still has its
// conversation; otherwise say why and rerun the stage instead.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";

import { MurBinaryNotFoundError } from "murmur-sdk-ts";
import { SessionNotFoundError } from "../src/client.js";
import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { createTickEngine, transitContextId } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { reconciledNotReleased } from "./support/deadDaemon.js";
import { assertAgrees, cli, machineWith, produce, snapshot } from "./support/intervene.js";
import { installMurStub } from "./support/murStub.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { plantLease } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";
import { READY } from "./fixtures/murDoctorJson.js";

test("S6: retry continues a session mur still has, without a plan or a prompt, and the next tick relaunches under its conversation", async () => {
  const p = makeRunProject({ stages: [{ name: "Work" }, { name: "Done", roster: null }] });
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
    const sessionId = launcher.launches[0].runId.sessionId!;
    assert.equal((await board.getLease(card.cardId, "Work"))!.sessionId, sessionId);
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
    assert.equal(relaunch.kind, "single");
    if (relaunch.kind === "single") assert.equal(relaunch.request.contextId, contextId);
    launcher.endAll();
    await engine.drain();
  } finally {
    await board.close();
  }
});

test("S6: retry continues the card's own session after another card has run the stage since", async () => {
  const p = makeRunProject({ stages: [{ name: "Work" }, { name: "Done", roster: null }] });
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
    assert.ok(first.kind === "single" && second.kind === "single");
    assert.equal(first.request.contextId, ctx(c1));
    assert.equal(second.request.contextId, ctx(c2));
    assert.notEqual(ctx(c1), ctx(c2));
    const sessionId = first.runId.sessionId!;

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
    assert.equal(relaunch.kind === "single" && relaunch.request.contextId, ctx(c1));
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

test("S7: retry degrades to a rerun, with the warning, in each gone case, and refuses when it cannot tell", async () => {
  const p = makeRunProject({ stages: [{ name: "Team", roster: { path: "../../rosters/panel" }, workspace: "none" }, { name: "Work" }] });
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
      "its last run at Team was a team, and mur cannot continue a team (mur run --roster takes neither --context nor --resume)",
      "none of its runs at Work started a session",
      `mur no longer has conversation ${contextId}, which session ses_gone ran under`,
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
      interventions: { readMachine: async () => machineWith(), getConversation: async () => ({ messages: [] }) },
    });
    assert.equal(run.code, 0, run.err + run.out);
    const lines = run.out.trimEnd().split("\n");
    assert.equal(lines[0], `run ${s.sessionId} was not listed by mur: it had already ended`);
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
