// needs_human is raised and cleared only through the board service (spec §8.2,
// §9): every raise carries a reason, a person resolves an item, and the
// service clears one itself when its card leaves the state that raised it.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BoardConstraintError,
  BoardNotFoundError,
  openBoard,
  type BoardEvent,
  type BoardService,
  type StoredCard,
} from "../src/transit/board/index.js";
import { createTickEngine } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { fakeClock, makeProject, type FakeClock } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProjectSpec } from "./support/transitRun.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";

const T0 = 1_790_000_000_000;

async function withBoard(fn: (board: BoardService, clock: FakeClock, card: StoredCard) => Promise<void>): Promise<void> {
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: makeProject("events-human"), clock });
  try {
    const card = await board.write((tx) => tx.createCard({ title: "c", stage: "Build" }));
    await fn(board, clock, card);
  } finally {
    await board.close();
  }
}

/** Stalls `cardId` with `reason` in one write; returns the raise. */
function stall(board: BoardService, cardId: string, reason: string): Promise<BoardEvent> {
  return board.write((tx) => {
    tx.setCardStatus(cardId, "stalled");
    return tx.appendEvent({ cardId, kind: "card-stalled", payload: { reason }, needsHuman: true, reason });
  });
}

async function lastEvent(board: BoardService, cardId: string): Promise<BoardEvent> {
  return (await board.listEvents({ cardId })).at(-1)!;
}

test("a new status clears the item, citing the raise", async () => {
  await withBoard(async (board, _clock, card) => {
    const raise = await stall(board, card.cardId, "the run failed");
    const [item] = await board.needsHuman();
    assert.deepEqual(
      [item.cardId, item.eventId, item.sinceEventId, item.kind, item.name, item.reason, item.card.status, item.card.running],
      [card.cardId, raise.eventId, raise.eventId, "card-stalled", null, "the run failed", "stalled", false],
    );
    await board.write((tx) => tx.setCardStatus(card.cardId, "idle"));
    const cleared = await lastEvent(board, card.cardId);
    assert.equal(cleared.kind, "needs-human-cleared");
    assert.equal(cleared.needsHuman, false);
    assert.deepEqual(cleared.payload, { cause: "status", from: "stalled", to: "idle", raisedEventId: raise.eventId });
    assert.deepEqual(await board.needsHuman(), []);
  });
});

test("a new stage clears the item; a reposition in the same stage does not", async () => {
  await withBoard(async (board, _clock, card) => {
    const raise = await board.write((tx) => {
      tx.setCardStatus(card.cardId, "complete");
      return tx.appendEvent({ cardId: card.cardId, kind: "card-held", needsHuman: true, reason: "a person decides" });
    });
    const before = (await board.listEvents()).length;
    await board.write((tx) => tx.moveCard(card.cardId, { stage: "Build", position: 1 }));
    assert.equal((await board.listEvents()).length, before, "a reposition appends nothing");
    assert.equal((await board.needsHuman()).length, 1);

    await board.write((tx) => tx.moveCard(card.cardId, { stage: "Check" }));
    const cleared = await lastEvent(board, card.cardId);
    assert.equal(cleared.kind, "needs-human-cleared");
    assert.deepEqual(cleared.payload, { cause: "stage", from: "Build", to: "Check", raisedEventId: raise.eventId });
    assert.deepEqual(await board.needsHuman(), []);
  });
});

test("archiving clears the item; archiving again appends nothing", async () => {
  await withBoard(async (board, _clock, card) => {
    const raise = await stall(board, card.cardId, "stuck");
    await board.write((tx) => {
      tx.archiveCard(card.cardId);
      tx.appendEvent({ cardId: card.cardId, kind: "card-archived" });
    });
    const events = await board.listEvents({ cardId: card.cardId });
    assert.deepEqual(events.slice(-2).map((e) => e.kind), ["needs-human-cleared", "card-archived"]);
    assert.deepEqual(events.at(-2)!.payload, { cause: "archived", from: null, to: null, raisedEventId: raise.eventId });
    assert.deepEqual(await board.needsHuman(), []);
    const count = events.length;
    await board.write((tx) => tx.archiveCard(card.cardId));
    assert.equal((await board.listEvents({ cardId: card.cardId })).length, count);
  });
});

test("nothing is cleared by a change in the write that raised, by a same-status write, or on a card with no item", async () => {
  await withBoard(async (board, _clock, card) => {
    // Raise first, then change: the raise is about the state this write leaves.
    await board.write((tx) => {
      tx.appendEvent({ cardId: card.cardId, kind: "card-stalled", needsHuman: true, reason: "raised first" });
      tx.setCardStatus(card.cardId, "stalled");
      tx.moveCard(card.cardId, { stage: "Check" });
    });
    assert.deepEqual((await board.needsHuman()).map((i) => i.reason), ["raised first"]);
    assert.ok(!(await board.listEvents()).some((e) => e.kind === "needs-human-cleared"));

    const count = (await board.listEvents()).length;
    await board.write((tx) => tx.setCardStatus(card.cardId, "stalled"));
    assert.equal((await board.listEvents()).length, count, "the same status is no change");
    assert.equal((await board.needsHuman()).length, 1);

    const other = await board.write((tx) => tx.createCard({ title: "o", stage: "Build" }));
    await board.write((tx) => {
      tx.setCardStatus(other.cardId, "complete");
      tx.moveCard(other.cardId, { stage: "Check" });
    });
    assert.deepEqual(await board.listEvents({ cardId: other.cardId }), []);
  });
});

test("a card set stalled without a raise in the same write is refused, and nothing changes", async () => {
  await withBoard(async (board, _clock, card) => {
    await assert.rejects(
      board.write((tx) => tx.setCardStatus(card.cardId, "stalled")),
      (err: unknown) =>
        err instanceof BoardConstraintError &&
        err.constraint === "needs-human" &&
        err.message.includes("card 1 was set stalled with no needs_human reason in the same write"),
    );
    assert.equal((await board.getCard(card.cardId)).status, "idle");
    await assert.rejects(
      board.write((tx) => tx.createCard({ title: "born stalled", stage: "Build", status: "stalled" })),
      (err: unknown) => err instanceof BoardConstraintError && err.constraint === "needs-human",
    );
    assert.equal((await board.listCards()).length, 1);
    // A raise for the card in the same write satisfies it, whichever comes first.
    const born = await board.write((tx) => {
      const c = tx.createCard({ title: "born stalled", stage: "Build", status: "stalled" });
      tx.appendEvent({ cardId: c.cardId, kind: "card-stalled", needsHuman: true, reason: "imported stalled" });
      return c;
    });
    assert.equal((await board.getCard(born.cardId)).status, "stalled");
    assert.deepEqual(await board.listEvents({ cardId: card.cardId }), []);
  });
});

test("a re-raise refreshes the item and keeps when it was first raised", async () => {
  await withBoard(async (board, clock, card) => {
    const first = await stall(board, card.cardId, "first");
    clock.advance(60_000);
    const second = await board.write((tx) =>
      tx.appendEvent({ cardId: card.cardId, kind: "domain", name: "pager", needsHuman: true, reason: "second" }),
    );
    const [item] = await board.needsHuman();
    assert.deepEqual(
      { eventId: item.eventId, sinceEventId: item.sinceEventId, kind: item.kind, name: item.name, reason: item.reason, raisedAt: item.raisedAt, since: item.since },
      { eventId: second.eventId, sinceEventId: first.eventId, kind: "domain", name: "pager", reason: "second", raisedAt: T0 + 60_000, since: T0 },
    );
  });
});

test("resolveNeedsHuman: resolved, not-raised, superseded, unknown card, no actor", async () => {
  await withBoard(async (board, clock, card) => {
    assert.deepEqual(await board.resolveNeedsHuman(card.cardId, { actor: "me" }), { resolved: false, reason: "not-raised" });

    const first = await stall(board, card.cardId, "first");
    clock.advance(1000);
    const second = await board.write((tx) =>
      tx.appendEvent({ cardId: card.cardId, kind: "card-stalled", needsHuman: true, reason: "second" }),
    );
    const superseded = await board.resolveNeedsHuman(card.cardId, { actor: "me", eventId: first.eventId });
    assert.equal(superseded.resolved, false);
    assert.equal(!superseded.resolved && superseded.reason, "superseded");
    assert.equal(!superseded.resolved && superseded.reason === "superseded" && superseded.entry.eventId, second.eventId);
    assert.equal((await board.needsHuman()).length, 1);

    const result = await board.resolveNeedsHuman(card.cardId, { actor: "me", note: "looked at it", eventId: second.eventId });
    assert.equal(result.resolved, true);
    if (!result.resolved) return;
    assert.equal(result.entry.eventId, second.eventId);
    assert.equal(result.event.kind, "needs-human-resolved");
    assert.equal(result.event.needsHuman, false);
    assert.deepEqual(result.event.payload, { resolves: second.eventId, actor: "me", note: "looked at it" });
    assert.deepEqual(await board.needsHuman(), []);
    const after = await board.getCard(card.cardId);
    assert.deepEqual([after.stage, after.status], ["Build", "stalled"], "the card does not move");
    assert.deepEqual(await board.resolveNeedsHuman(card.cardId, { actor: "me" }), { resolved: false, reason: "not-raised" });

    await assert.rejects(board.resolveNeedsHuman("crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b", { actor: "me" }), BoardNotFoundError);
    await assert.rejects(board.resolveNeedsHuman(card.cardId, { actor: "" }), TypeError);
  });
});

test("appendDomainEvent raises only for a listed name on a card, and stores the payload untouched", async () => {
  await withBoard(async (board, _clock, card) => {
    const names = { needsHumanNames: ["security-review"] };
    const payload = { nested: { list: [1, "two", null] }, reason: 3 };
    const listed = await board.appendDomainEvent({ name: "security-review", cardId: card.cardId, payload }, names);
    assert.equal(listed.raised, true);
    assert.deepEqual(listed.event.payload, payload);
    assert.equal(listed.event.reason, 'domain event "security-review" arrived, and the preset lists it under domain_events.needs_human');
    assert.deepEqual((await board.needsHuman()).map((i) => [i.kind, i.name, i.reason]), [["domain", "security-review", listed.event.reason]]);
    assert.deepEqual(listed.card, card, "the card it names, read in the same write");

    const unlisted = await board.appendDomainEvent({ name: "pr-merged", cardId: card.cardId }, names);
    assert.deepEqual([unlisted.raised, unlisted.event.needsHuman, unlisted.event.reason, unlisted.event.name], [false, false, null, "pr-merged"]);
    const cardless = await board.appendDomainEvent({ name: "security-review" }, names);
    assert.deepEqual([cardless.raised, cardless.event.cardId, cardless.event.needsHuman], [false, null, false]);
    assert.equal(cardless.card, null);

    const count = (await board.listEvents()).length;
    await assert.rejects(board.appendDomainEvent({ name: "Security Review", cardId: card.cardId }, names), TypeError);
    assert.equal((await board.listEvents()).length, count);
    assert.equal((await board.needsHuman()).length, 1);

    await assert.rejects(
      board.appendDomainEvent({ name: "security-review", cardId: "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b" }, names),
      BoardNotFoundError,
    );
    assert.equal((await board.listEvents()).length, count, "an unknown card writes nothing");
  });
});

test("appendDomainEvent puts a note on the raise reason's second line; with no note the reason is one line", async () => {
  await withBoard(async (board, _clock, card) => {
    const names = { needsHumanNames: ["security-review"] };
    const payload = { note: "touches the auth middleware" };
    const noted = await board.appendDomainEvent({ name: "security-review", cardId: card.cardId, payload, note: payload.note }, names);
    assert.equal(
      noted.event.reason,
      'domain event "security-review" arrived, and the preset lists it under domain_events.needs_human\nnote: touches the auth middleware',
    );
    assert.deepEqual(noted.event.payload, payload, "the payload is stored untouched");
    for (const note of [undefined, null, ""]) {
      const plain = await board.appendDomainEvent({ name: "security-review", cardId: card.cardId, note }, names);
      assert.equal(plain.event.reason, 'domain event "security-review" arrived, and the preset lists it under domain_events.needs_human');
    }
    const unlisted = await board.appendDomainEvent({ name: "pr-merged", cardId: card.cardId, note: "a note" }, names);
    assert.equal(unlisted.event.reason, null, "a note alone raises no one");
  });
});

// Through the tick engine, with the fake launcher standing in for mur.
async function engineSetup(spec: RunProjectSpec, clock: FakeClock) {
  const project = makeRunProject(spec);
  const board = await openBoard({ projectDir: project.dir, clock });
  const preset = await loadTestPreset(project.presetFile);
  const [card] = await seedCards(board, [{ title: "Card", stage: spec.stages[0].name }]);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1) });
  return { board, launcher, engine, card };
}

test("engine: awaiting raises nothing until its confirmation_timeout, then the timeout raises its reason", async () => {
  const clock = fakeClock(T0);
  const s = await engineSetup(
    {
      stages: [
        { name: "Merge", advanceOn: "external_confirmation", confirmedBy: "pr-merged", confirmationTimeout: "1s" },
        { name: "Done", roster: null },
      ],
    },
    clock,
  );
  await s.engine.tick();
  s.launcher.end(0);
  await s.engine.tick();
  assert.equal((await s.board.getCard(s.card.cardId)).status, "awaiting");
  assert.deepEqual(await s.board.needsHuman(), [], "awaiting is not needs_human");
  clock.advance(1000);
  await s.engine.tick();
  assert.deepEqual(await s.board.needsHuman(), [], "not before the timeout has passed");
  clock.advance(1);
  await s.engine.tick();
  const items = await s.board.needsHuman();
  assert.deepEqual(items.map((i) => [i.kind, i.reason, i.card.status]), [["card-stalled", 'no "pr-merged" event in 1s', "stalled"]]);
  await s.board.close();
});

test("engine: a manual stage's hold raises a reason naming the stage and the card", async () => {
  const clock = fakeClock(T0);
  const s = await engineSetup({ stages: [{ name: "Review", advanceOn: "manual" }, { name: "Done", roster: null }] }, clock);
  await s.engine.tick();
  s.launcher.end(0);
  await s.engine.tick();
  const items = await s.board.needsHuman();
  assert.deepEqual(items.map((i) => [i.kind, i.reason, i.card.status, i.card.stage]), [
    ["card-held", '"Review" finished and its advance_on is manual: a person decides where card 1 goes next', "complete", "Review"],
  ]);
  await s.board.close();
});

test("engine: a complete card waiting to be promoted stays put while it needs a person", async () => {
  const clock = fakeClock(T0);
  const s = await engineSetup({ stages: [{ name: "Build" }, { name: "Check" }] }, clock);
  // Complete at Build, which advances on success, so the next tick would promote it to Check.
  await s.board.write((tx) => {
    tx.setCardStatus(s.card.cardId, "complete");
    tx.appendEvent({ cardId: s.card.cardId, kind: "domain", name: "security-review", needsHuman: true, reason: "review first" });
  });
  s.engine.stopDispatching();
  assert.deepEqual(await s.engine.tick(), { entries: [], idle: true });
  assert.equal((await s.board.getCard(s.card.cardId)).stage, "Build");

  await s.board.resolveNeedsHuman(s.card.cardId, { actor: "me" });
  const t = await s.engine.tick();
  assert.deepEqual(t.entries.map((e) => e.kind), ["advanced"]);
  assert.equal((await s.board.getCard(s.card.cardId)).stage, "Check");
  await s.board.close();
});
