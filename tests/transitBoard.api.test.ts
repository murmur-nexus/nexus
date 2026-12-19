import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BoardConstraintError,
  BoardNotFoundError,
  isLeaseLive,
  openBoard,
  type BoardService,
  type FieldType,
} from "../src/transit/board/index.js";
import { newId, nextIdAfter } from "../src/transit/board/ids.js";
import { fakeClock, makeProject, plantLease, type FakeClock } from "./support/transitBoard.js";

const V7 = /^[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/;
const EVT = /^evt_[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/;
const T0 = 1_790_000_000_000;

async function withBoard(fn: (board: BoardService, clock: FakeClock) => Promise<void>): Promise<void> {
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: makeProject("board-api"), clock });
  try {
    await fn(board, clock);
  } finally {
    await board.close();
  }
}

test("every ContentTx write round-trips through the BoardService reads", async () => {
  await withBoard(async (board, clock) => {
    const info = await board.info();
    assert.match(info.boardId, /^brd_/);
    assert.equal(info.createdAt, T0);
    assert.equal(info.paths.contentFile, board.paths.contentFile);

    clock.set(T0 + 10);
    const { a, b } = await board.write((tx) => {
      const a = tx.createCard({ title: "Alpha", stage: "design", epic: "e1", legacyId: "6f1c0b9e-0000-4000-8000-000000000001" });
      const b = tx.createCard({ title: "Beta", stage: "design", dependsOn: [a.cardId] });
      return { a, b };
    });
    assert.match(a.cardId, /^crd_[0-9a-f]{12}7/);
    assert.equal(a.number, 1);
    assert.equal(b.number, 2);
    assert.equal(a.position, 1024);
    assert.equal(b.position, 2048);
    assert.equal(a.status, "idle");
    assert.equal(a.createdAt, T0 + 10);
    assert.deepEqual(b.dependsOn, [a.cardId]);

    const gotA = await board.getCard(a.cardId);
    assert.deepEqual(gotA, { ...a, running: false });
    assert.deepEqual(await board.findCard({ number: 2 }), { ...b, running: false });
    assert.deepEqual(await board.findCard({ legacyId: "6f1c0b9e-0000-4000-8000-000000000001" }), { ...a, running: false });
    assert.deepEqual(await board.findCard({ cardId: a.cardId }), { ...a, running: false });
    assert.equal(await board.findCard({ number: 99 }), null);
    await assert.rejects(board.getCard("crd_missing"), (err: unknown) => err instanceof BoardNotFoundError && err.id === "crd_missing");

    clock.set(T0 + 20);
    const updated = await board.write((tx) => tx.updateCard(a.cardId, { title: "Alpha 2", epic: null }));
    assert.equal(updated.title, "Alpha 2");
    assert.equal(updated.epic, null);
    assert.equal(updated.legacyId, "6f1c0b9e-0000-4000-8000-000000000001");
    assert.equal(updated.updatedAt, T0 + 20);
    assert.equal(updated.createdAt, T0 + 10);

    const moved = await board.write((tx) => tx.moveCard(a.cardId, { stage: "work" }));
    assert.equal(moved.stage, "work");
    assert.equal(moved.position, 1024);
    const placed = await board.write((tx) => tx.moveCard(b.cardId, { stage: "work", position: 512 }));
    assert.equal(placed.position, 512);
    assert.deepEqual((await board.listCards({ stage: "work" })).map((c) => c.cardId), [b.cardId, a.cardId]);

    // A stall raises needs_human in the same write, or the write is refused.
    const { stalled, raise } = await board.write((tx) => ({
      stalled: tx.setCardStatus(a.cardId, "stalled"),
      raise: tx.appendEvent({ kind: "card-stalled", cardId: a.cardId, needsHuman: true, reason: "held for the test" }),
    }));
    assert.equal(stalled.status, "stalled");
    assert.deepEqual((await board.listCards({ status: "stalled" })).map((c) => c.cardId), [a.cardId]);

    // Fields
    await board.write((tx) => {
      tx.setField(a.cardId, { name: "spec", type: "url", value: "https://example.test/spec" });
      tx.setField(a.cardId, { name: "area", type: "select", value: "core" });
    });
    await board.write((tx) => tx.setField(a.cardId, { name: "area", type: "text", value: null }));
    assert.deepEqual(await board.getFields(a.cardId), [
      { name: "area", type: "text", value: null },
      { name: "spec", type: "url", value: "https://example.test/spec" },
    ]);
    assert.equal(await board.write((tx) => tx.deleteField(a.cardId, "area")), true);
    assert.equal(await board.write((tx) => tx.deleteField(a.cardId, "area")), false);
    assert.deepEqual((await board.getFields(a.cardId)).map((f) => f.name), ["spec"]);

    // Dependencies
    const c = await board.write((tx) => tx.createCard({ title: "Gamma", stage: "design" }));
    await board.write((tx) => {
      tx.addDependency(c.cardId, a.cardId);
      tx.addDependency(c.cardId, a.cardId);
      tx.addDependency(c.cardId, b.cardId);
    });
    assert.deepEqual(await board.listDependencies(c.cardId), [a.cardId, b.cardId].sort());
    assert.deepEqual(await board.listDependents(a.cardId), [b.cardId, c.cardId].sort());
    assert.equal(await board.write((tx) => tx.removeDependency(c.cardId, b.cardId)), true);
    assert.equal(await board.write((tx) => tx.removeDependency(c.cardId, b.cardId)), false);
    assert.deepEqual((await board.getCard(c.cardId)).dependsOn, [a.cardId]);
    await assert.rejects(
      board.write((tx) => tx.addDependency(c.cardId, c.cardId)),
      (err: unknown) => err instanceof BoardConstraintError && err.constraint === "check",
    );

    // Reports and deliverables
    clock.set(T0 + 30);
    const report = await board.write((tx) =>
      tx.recordReport({ cardId: a.cardId, stage: "design", sessionId: "ses_1", outcome: "success", summary: "done", extra: { k: [1, 2] } }),
    );
    assert.match(report.reportId, V7);
    assert.deepEqual(report, {
      reportId: report.reportId, cardId: a.cardId, stage: "design", sessionId: "ses_1", formationId: null, scriptId: null,
      outcome: "success", summary: "done", extra: { k: [1, 2] }, track: null, visit: null, at: T0 + 30,
    });
    const report2 = await board.write((tx) =>
      tx.recordReport({ cardId: a.cardId, stage: "review", formationId: "frm_1", outcome: "rejected" }),
    );
    assert.equal(report2.extra, null);
    assert.deepEqual((await board.listReports(a.cardId)).map((r) => r.reportId), [report.reportId, report2.reportId]);
    assert.deepEqual((await board.listReports(a.cardId, { stage: "review" })).map((r) => r.reportId), [report2.reportId]);
    // A run has exactly one id (spec §5.3).
    for (const ids of [{}, { sessionId: "ses_2", formationId: "frm_2" }, { sessionId: "ses_2", scriptId: "scr_2_00000000" }]) {
      await assert.rejects(
        board.write((tx) => tx.recordReport({ cardId: a.cardId, stage: "design", outcome: "failed", ...ids })),
        (err: unknown) => err instanceof BoardConstraintError && err.constraint === "check",
      );
    }

    const spec = await board.write((tx) =>
      tx.addDeliverable({ cardId: a.cardId, name: "spec", kind: "specification", uri: "file:///s.md", producedBy: "design", reportId: report.reportId }),
    );
    assert.match(spec.deliverableId, V7);
    assert.equal(spec.at, T0 + 30);
    assert.deepEqual([spec.supersededAt, spec.supersededBy], [null, null]);
    await board.write((tx) => {
      tx.addDeliverable({ cardId: a.cardId, name: "pr", kind: "pull-request", uri: "https://pr/1", producedBy: "work", reportId: report2.reportId });
      tx.addDeliverable({ cardId: a.cardId, name: "rev", kind: "review", uri: "file:///r.md", producedBy: "review", reportId: report2.reportId });
    });
    assert.equal((await board.listDeliverables(a.cardId)).length, 3);
    assert.deepEqual((await board.listDeliverables(a.cardId, { kind: "specification" })).map((d) => d.name), ["spec"]);
    assert.deepEqual((await board.listDeliverables(a.cardId, { producedBy: "work" })).map((d) => d.name), ["pr"]);
    await assert.rejects(
      board.write((tx) =>
        tx.addDeliverable({ cardId: a.cardId, name: "x", kind: "k", uri: "u", producedBy: "p", reportId: "no-such-report" }),
      ),
      (err: unknown) => err instanceof BoardConstraintError && err.constraint === "foreign-key",
    );

    // Transitions
    clock.set(T0 + 40);
    const t1 = await board.write((tx) =>
      tx.recordTransition({ cardId: a.cardId, fromStage: "design", toStage: "work", outcome: "advanced", sessionId: "ses_1", resultSummary: "ok", actor: "dmn_x" }),
    );
    const t2 = await board.write((tx) =>
      tx.recordTransition({ cardId: a.cardId, fromStage: "work", toStage: null, outcome: "manual", actor: "someone" }),
    );
    assert.match(t1.transitionId, V7);
    assert.deepEqual(await board.listTransitions(a.cardId), [t1, t2]);
    assert.equal(t2.sessionId, null);
    assert.equal(t2.formationId, null);
    await assert.rejects(
      board.write((tx) =>
        tx.recordTransition({ cardId: a.cardId, fromStage: null, toStage: null, outcome: "manual", actor: "x", resultSummary: "y".repeat(2001) }),
      ),
      (err: unknown) => err instanceof BoardConstraintError && err.constraint === "check",
    );

    // Events
    const e1 = await board.write((tx) => tx.appendEvent({ kind: "card-created", cardId: a.cardId, payload: { n: 1 } }));
    const e2 = await board.write((tx) => tx.appendEvent({ kind: "domain", name: "pr-merged" }));
    assert.match(e1.eventId, EVT);
    assert.equal(e1.boardId, info.boardId);
    assert.deepEqual(e1.payload, { n: 1 });
    assert.equal(e2.cardId, null);
    assert.equal(e2.needsHuman, false);
    assert.equal(e2.name, "pr-merged");
    assert.deepEqual(await board.listEvents({ needsHuman: true }), [raise]);
    assert.deepEqual(await board.listEvents({ cardId: a.cardId }), [raise, e1]);
    // A domain event with no name is refused before SQLite sees it.
    await assert.rejects(board.write((tx) => tx.appendEvent({ kind: "domain" })), TypeError);

    // Archive
    clock.set(T0 + 50);
    const archived = await board.write((tx) => tx.archiveCard(c.cardId));
    assert.equal(archived.archivedAt, T0 + 50);
    clock.set(T0 + 60);
    const again = await board.write((tx) => tx.archiveCard(c.cardId));
    assert.equal(again.archivedAt, T0 + 50, "archiving is idempotent");
    assert.ok(!(await board.listCards()).some((card) => card.cardId === c.cardId));
    assert.ok((await board.listCards({ includeArchived: true })).some((card) => card.cardId === c.cardId));

    // Writes that name a missing card
    for (const write of [
      (tx: Parameters<Parameters<BoardService["write"]>[0]>[0]) => tx.setCardStatus("crd_nope", "idle"),
      (tx: Parameters<Parameters<BoardService["write"]>[0]>[0]) => tx.setField("crd_nope", { name: "n", type: "text", value: null }),
      (tx: Parameters<Parameters<BoardService["write"]>[0]>[0]) => tx.appendEvent({ kind: "card-updated", cardId: "crd_nope" }),
      (tx: Parameters<Parameters<BoardService["write"]>[0]>[0]) => tx.supersedeDeliverables("crd_nope", ["work"], "t_x"),
    ]) {
      await assert.rejects(board.write(write), (err: unknown) => err instanceof BoardNotFoundError && err.entity === "card");
    }

    // Every value is plain JSON.
    const cards = await board.listCards({ includeArchived: true });
    assert.deepEqual(JSON.parse(JSON.stringify(cards)), cards);
  });
});

test("stage notes upsert on (card, stage, origin stage) and clear by stage", async () => {
  await withBoard(async (board, clock) => {
    const card = await board.write((tx) => tx.createCard({ title: "n", stage: "work" }));
    await board.write((tx) => {
      tx.putStageNote({ cardId: card.cardId, stage: "design", originStage: "review", body: "first" });
      tx.putStageNote({ cardId: card.cardId, stage: "work", originStage: "review", body: "other" });
    });
    clock.set(T0 + 5);
    const replaced = await board.write((tx) =>
      tx.putStageNote({ cardId: card.cardId, stage: "design", originStage: "review", body: "second" }),
    );
    assert.deepEqual(replaced, { cardId: card.cardId, stage: "design", originStage: "review", body: "second", at: T0 + 5 });
    assert.deepEqual(await board.listStageNotes(card.cardId, { stage: "design" }), [replaced]);
    assert.equal((await board.listStageNotes(card.cardId)).length, 2);
    assert.equal(await board.write((tx) => tx.clearStageNotes(card.cardId, { stage: "design" })), 1);
    assert.deepEqual((await board.listStageNotes(card.cardId)).map((n) => n.stage), ["work"]);
    assert.equal(await board.write((tx) => tx.clearStageNotes(card.cardId)), 1);
    assert.deepEqual(await board.listStageNotes(card.cardId), []);

    // originStage, alone or with stage: every given key must match.
    await board.write((tx) => {
      tx.putStageNote({ cardId: card.cardId, stage: "work", originStage: "review", body: "a" });
      tx.putStageNote({ cardId: card.cardId, stage: "design", originStage: "review", body: "b" });
      tx.putStageNote({ cardId: card.cardId, stage: "work", originStage: "qa", body: "c" });
    });
    assert.equal(await board.write((tx) => tx.clearStageNotes(card.cardId, { stage: "design", originStage: "qa" })), 0);
    assert.equal(await board.write((tx) => tx.clearStageNotes(card.cardId, { stage: "work", originStage: "review" })), 1);
    assert.equal(await board.write((tx) => tx.clearStageNotes(card.cardId, { originStage: "review" })), 1);
    assert.deepEqual((await board.listStageNotes(card.cardId)).map((n) => [n.stage, n.originStage]), [["work", "qa"]]);
  });
});

test("clearDeliverables removes only the named producers", async () => {
  await withBoard(async (board) => {
    const card = await board.write((tx) => tx.createCard({ title: "d", stage: "work" }));
    await board.write((tx) => {
      const r = tx.recordReport({ cardId: card.cardId, stage: "work", sessionId: "ses_1", outcome: "success" });
      for (const producedBy of ["design", "work", "review", "work"]) {
        tx.addDeliverable({ cardId: card.cardId, name: producedBy, kind: "k", uri: "u", producedBy, reportId: r.reportId });
      }
    });
    assert.equal(await board.write((tx) => tx.clearDeliverables(card.cardId, ["work", "review"])), 3);
    assert.deepEqual((await board.listDeliverables(card.cardId)).map((d) => d.producedBy), ["design"]);
    assert.equal(await board.write((tx) => tx.clearDeliverables(card.cardId, [])), 0);
  });
});

test("removeDeliverables removes exactly the named ids of the card, superseded included", async () => {
  await withBoard(async (board) => {
    const [card, other] = await board.write((tx) => [tx.createCard({ title: "d", stage: "work" }), tx.createCard({ title: "o", stage: "work" })]);
    const ids = await board.write((tx) => {
      const made: Record<string, string[]> = { card: [], other: [] };
      for (const [key, c] of [["card", card], ["other", other]] as const) {
        const r = tx.recordReport({ cardId: c.cardId, stage: "work", sessionId: "ses_1", outcome: "success" });
        for (const name of ["a", "b", "c"]) {
          made[key].push(tx.addDeliverable({ cardId: c.cardId, name, kind: "k", uri: name, producedBy: "work", reportId: r.reportId }).deliverableId);
        }
      }
      return made;
    });
    const route = await board.write((tx) => tx.recordTransition({ cardId: card.cardId, fromStage: "work", toStage: "work", outcome: "routed", actor: "t" }));
    await board.write((tx) => tx.supersedeDeliverables(card.cardId, ["work"], route.transitionId));
    const before = { card: await board.listDeliverables(card.cardId, { includeSuperseded: true }), other: await board.listDeliverables(other.cardId) };

    // An empty list, an unknown id and another card's id remove nothing.
    assert.equal(await board.write((tx) => tx.removeDeliverables(card.cardId, [])), 0);
    assert.equal(await board.write((tx) => tx.removeDeliverables(card.cardId, ["dlv_unknown"])), 0);
    assert.equal(await board.write((tx) => tx.removeDeliverables(card.cardId, [ids.other[0]])), 0);
    assert.deepEqual({ card: await board.listDeliverables(card.cardId, { includeSuperseded: true }), other: await board.listDeliverables(other.cardId) }, before);

    // Superseded rows go too; the rest stay.
    assert.equal(await board.write((tx) => tx.removeDeliverables(card.cardId, [ids.card[0], ids.card[2], ids.other[1]])), 2);
    assert.deepEqual((await board.listDeliverables(card.cardId, { includeSuperseded: true })).map((d) => d.name), ["b"]);
    assert.deepEqual(await board.listDeliverables(other.cardId), before.other);
  });
});

test("supersedeDeliverables marks the named producers' current rows once, and only the default reads hide them", async () => {
  await withBoard(async (board, clock) => {
    const [card, other] = await board.write((tx) => [tx.createCard({ title: "d", stage: "review" }), tx.createCard({ title: "o", stage: "work" })]);
    await board.write((tx) => {
      for (const c of [card, other]) {
        const r = tx.recordReport({ cardId: c.cardId, stage: "work", sessionId: "ses_1", outcome: "success" });
        for (const [producedBy, kind] of [["design", "spec"], ["work", "build"], ["review", "assessment"], ["work", "build"]]) {
          tx.addDeliverable({ cardId: c.cardId, name: producedBy, kind, uri: "u", producedBy, reportId: r.reportId });
        }
      }
    });
    const route = (at: number) => {
      clock.set(at);
      return board.write((tx) =>
        tx.recordTransition({ cardId: card.cardId, fromStage: "review", toStage: "work", outcome: "routed", exit: "return_to", actor: "dmn_x" }),
      );
    };

    const first = await route(T0 + 100);
    assert.equal(await board.write((tx) => tx.supersedeDeliverables(card.cardId, ["work", "review"], first.transitionId)), 3);
    assert.deepEqual((await board.listDeliverables(card.cardId)).map((d) => d.producedBy), ["design"]);
    const all = await board.listDeliverables(card.cardId, { includeSuperseded: true });
    assert.deepEqual(
      all.map((d) => [d.producedBy, d.supersededAt, d.supersededBy]),
      [
        ["design", null, null],
        ["work", T0 + 100, first.transitionId],
        ["review", T0 + 100, first.transitionId],
        ["work", T0 + 100, first.transitionId],
      ],
    );

    // A row already superseded keeps its first mark; an empty list writes nothing.
    const second = await route(T0 + 200);
    assert.equal(await board.write((tx) => tx.supersedeDeliverables(card.cardId, ["work", "review"], second.transitionId)), 0);
    assert.equal(await board.write((tx) => tx.supersedeDeliverables(card.cardId, [], second.transitionId)), 0);
    assert.deepEqual(await board.listDeliverables(card.cardId, { includeSuperseded: true }), all);

    // Another card's rows are untouched.
    assert.ok((await board.listDeliverables(other.cardId)).every((d) => d.supersededAt === null && d.supersededBy === null));
    assert.equal((await board.listDeliverables(other.cardId)).length, 4);

    // The filters combine with includeSuperseded.
    assert.deepEqual(await board.listDeliverables(card.cardId, { kind: "build" }), []);
    assert.equal((await board.listDeliverables(card.cardId, { kind: "build", includeSuperseded: true })).length, 2);
    assert.deepEqual(await board.listDeliverables(card.cardId, { producedBy: "review" }), []);
    assert.deepEqual(
      (await board.listDeliverables(card.cardId, { producedBy: "review", includeSuperseded: true })).map((d) => d.kind),
      ["assessment"],
    );
    assert.deepEqual((await board.listDeliverables(card.cardId, { kind: "spec", includeSuperseded: true })).map((d) => d.producedBy), ["design"]);

    // clearDeliverables still deletes superseded rows.
    assert.equal(await board.write((tx) => tx.clearDeliverables(card.cardId, ["work"])), 2);
    assert.deepEqual((await board.listDeliverables(card.cardId, { includeSuperseded: true })).map((d) => d.producedBy), ["design", "review"]);
  });
});

test("card numbers stay monotonic after a card is archived", async () => {
  await withBoard(async (board) => {
    const one = await board.write((tx) => tx.createCard({ title: "1", stage: "s" }));
    const two = await board.write((tx) => tx.createCard({ title: "2", stage: "s" }));
    await board.write((tx) => tx.archiveCard(two.cardId));
    const three = await board.write((tx) => tx.createCard({ title: "3", stage: "s" }));
    assert.deepEqual([one.number, two.number, three.number], [1, 2, 3]);
  });
});

test("a batch with a forward dependency commits whole; one with an unknown dependency commits nothing", async () => {
  await withBoard(async (board) => {
    const laterId = newId("crd", T0);
    const [first, later] = await board.write((tx) => [
      tx.createCard({ title: "first", stage: "s", dependsOn: [laterId] }),
      tx.createCard({ cardId: laterId, title: "later", stage: "s" }),
    ]);
    assert.equal(later.cardId, laterId);
    assert.deepEqual((await board.getCard(first.cardId)).dependsOn, [laterId]);

    const unknown = newId("crd", T0);
    await assert.rejects(
      board.write((tx) => {
        tx.createCard({ title: "x", stage: "s" });
        tx.createCard({ title: "y", stage: "s", dependsOn: [unknown] });
      }),
      (err: unknown) => err instanceof BoardConstraintError && err.constraint === "foreign-key" && err.sqliteCode === "SQLITE_CONSTRAINT_FOREIGNKEY",
    );
    assert.equal((await board.listCards()).length, 2);
    // The failed batch did not consume numbers.
    const next = await board.write((tx) => tx.createCard({ title: "z", stage: "s" }));
    assert.equal(next.number, 3);
  });
});

test("a duplicate cardId, a bad field type, a STRICT type mismatch and a bad cardId format are each refused", async () => {
  await withBoard(async (board) => {
    const id = newId("crd", T0);
    await board.write((tx) => tx.createCard({ cardId: id, title: "a", stage: "s" }));
    await assert.rejects(
      board.write((tx) => tx.createCard({ cardId: id, title: "b", stage: "s" })),
      (err: unknown) => err instanceof BoardConstraintError && err.constraint === "primary-key",
    );
    await assert.rejects(
      board.write((tx) => tx.setField(id, { name: "f", type: "colour" as FieldType, value: "red" })),
      (err: unknown) => err instanceof BoardConstraintError && err.constraint === "check",
    );
    await assert.rejects(
      board.write((tx) => tx.createCard({ title: "c", stage: "s", position: 1.5 })),
      (err: unknown) => err instanceof BoardConstraintError && err.constraint === "datatype",
    );
    await assert.rejects(
      board.write((tx) => tx.createCard({ title: "d", stage: "s", legacyId: "dup" }) && tx.createCard({ title: "e", stage: "s", legacyId: "dup" })),
      (err: unknown) => err instanceof BoardConstraintError && err.constraint === "unique",
    );

    for (const bad of ["crd_xyz", "crd_" + "0".repeat(32), id.replace("crd_", "brd_"), id.toUpperCase()]) {
      await assert.rejects(
        board.write((tx) => {
          tx.createCard({ title: "first in batch", stage: "s" });
          return tx.createCard({ cardId: bad, title: "bad", stage: "s" });
        }),
        TypeError,
        bad,
      );
    }
    assert.equal((await board.listCards()).length, 1, "nothing from the refused batches was written");
  });
});

test("listEvents({ after }) pages strictly, in id order", async () => {
  await withBoard(async (board, clock) => {
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) {
      clock.advance(i % 2);
      ids.push(await board.write((tx) => tx.appendEvent({ kind: "error", payload: i }).eventId));
    }
    assert.deepEqual([...ids].sort(), ids);
    const seen: string[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await board.listEvents({ after, limit: 3 });
      if (page.length === 0) break;
      assert.ok(page.length <= 3);
      seen.push(...page.map((e) => e.eventId));
      after = page[page.length - 1].eventId;
    }
    assert.deepEqual(seen, ids);
    assert.deepEqual((await board.listEvents({ after: ids[5] })).map((e) => e.eventId), [ids[6]]);
    assert.deepEqual(await board.listEvents({ after: ids[6] }), []);
  });
});

test("every row of one transaction carries the one clock value it read", async () => {
  let t = T0;
  const ticking = () => t++;
  const board = await openBoard({ projectDir: makeProject("board-api"), clock: ticking });
  try {
    const out = await board.write((tx) => {
      const card = tx.createCard({ title: "t", stage: "s" });
      tx.setField(card.cardId, { name: "f", type: "text", value: "v" });
      const report = tx.recordReport({ cardId: card.cardId, stage: "s", sessionId: "ses_1", outcome: "success" });
      const del = tx.addDeliverable({ cardId: card.cardId, name: "d", kind: "k", uri: "u", producedBy: "s", reportId: report.reportId });
      const note = tx.putStageNote({ cardId: card.cardId, stage: "s", originStage: "s", body: "b" });
      const tr = tx.recordTransition({ cardId: card.cardId, fromStage: null, toStage: "s", outcome: "manual", actor: "me" });
      const ev = tx.appendEvent({ kind: "card-created", cardId: card.cardId });
      return { now: tx.now(), stamps: [card.createdAt, card.updatedAt, report.at, del.at, note.at, tr.at, ev.at] };
    });
    assert.deepEqual(new Set(out.stamps), new Set([out.now]));
    const card = (await board.listCards())[0];
    assert.equal(card.updatedAt, out.now);
  } finally {
    await board.close();
  }
});

test("a clock that runs backwards still gives strictly increasing valid v7 event ids", async () => {
  await withBoard(async (board, clock) => {
    clock.set(T0 + 10_000);
    const first = await board.write((tx) => [tx.appendEvent({ kind: "error" }), tx.appendEvent({ kind: "error" })]);
    clock.set(T0);
    const second = await board.write((tx) => [tx.appendEvent({ kind: "error" }), tx.appendEvent({ kind: "error" })]);
    const ids = [...first, ...second].map((e) => e.eventId);
    for (const id of ids) assert.match(id, EVT);
    for (let i = 1; i < ids.length; i++) assert.ok(ids[i] > ids[i - 1], `${ids[i]} is not after ${ids[i - 1]}`);
    assert.equal(second[0].at, T0, "the row keeps the clock's time even when its id cannot");
    assert.deepEqual((await board.listEvents()).map((e) => e.eventId), ids);
  });
});

test("nextIdAfter keeps prefix, timestamp, version and variant and adds one", () => {
  const id = newId("evt", T0);
  const next = nextIdAfter(id);
  assert.match(next, EVT);
  assert.ok(next > id);
  assert.equal(next.slice(0, 16), id.slice(0, 16));
  assert.equal(nextIdAfter("0".repeat(12) + "7fff" + "bfffffffffffffff"), "000000000001" + "7000" + "8000000000000000");
  assert.equal(nextIdAfter("evt_01890000000070008000000000000fff"), "evt_01890000000070008000000000001000");
  assert.throws(() => nextIdAfter("evt_nothex"), TypeError);
});

test("a clock that returns a non-integer fails the write with TypeError and writes nothing", async () => {
  await withBoard(async (board, clock) => {
    for (const bad of [1.5, Number.NaN]) {
      clock.set(bad);
      await assert.rejects(board.write((tx) => tx.appendEvent({ kind: "error" })), TypeError);
    }
    clock.set(T0);
    assert.deepEqual(await board.listEvents(), []);
  });
});

test("running is derived from the lease table at read time (D2)", async () => {
  await withBoard(async (board, clock) => {
    const [a, b] = await board.write((tx) => [
      tx.createCard({ title: "a", stage: "work" }),
      tx.createCard({ title: "b", stage: "work" }),
    ]);
    const agrees = async () => {
      const now = clock();
      const live = await board.liveLeases();
      const all = await board.listLeases();
      assert.deepEqual(live, all.filter((l) => isLeaseLive(l, now)));
    };

    assert.equal((await board.getCard(a.cardId)).running, false);
    await agrees();

    plantLease(board.paths.leaseFile, {
      cardId: a.cardId, track: "work", daemonId: "dmn_1", fence: 1, acquiredAt: T0, expiresAt: T0 + 1000, sessionId: "ses_1",
    });
    assert.equal((await board.getCard(a.cardId)).running, true);
    assert.equal(await board.isRunning(a.cardId), true);
    assert.equal(await board.isRunning(b.cardId), false);
    assert.deepEqual((await board.listCards({ running: true })).map((c) => c.cardId), [a.cardId]);
    assert.deepEqual((await board.listCards({ running: false })).map((c) => c.cardId), [b.cardId]);
    assert.deepEqual(await board.getLease(a.cardId, "work"), {
      cardId: a.cardId, track: "work", daemonId: "dmn_1", fence: 1, acquiredAt: T0, expiresAt: T0 + 1000, sessionId: "ses_1", formationId: null, scriptId: null,
      capsules: 0, seized: false,
      memoryExpectedBytes: null, coresExpectedMilli: null, memoryCurrentBytes: null,
    });
    assert.equal(await board.getLease(a.cardId, "design"), null);
    await agrees();

    clock.set(T0 + 1000);
    assert.equal(await board.isRunning(a.cardId), true, "live up to and including expires_at");
    await agrees();
    clock.set(T0 + 1001);
    assert.equal((await board.getCard(a.cardId)).running, false, "expired");
    await agrees();

    clock.set(T0);
    plantLease(board.paths.leaseFile, { cardId: a.cardId, track: "work", daemonId: null, fence: 1, acquiredAt: T0, expiresAt: null });
    assert.equal(await board.isRunning(a.cardId), false, "released: daemon_id NULL");
    await agrees();

    plantLease(board.paths.leaseFile, {
      cardId: a.cardId, track: "work.docs", daemonId: "dmn_2", fence: 3, acquiredAt: T0, expiresAt: T0 + 50, formationId: "frm_1",
    });
    assert.equal(await board.isRunning(a.cardId), true, "a second track on the same card counts");
    assert.deepEqual((await board.listLeases({ cardId: a.cardId })).map((l) => l.track), ["work", "work.docs"]);
    await agrees();

    // Running never reaches content: the stored card is unchanged.
    const stored = await board.getCard(a.cardId);
    assert.equal(stored.status, "idle");
  });
});

test("isLeaseLive needs a holder and an unexpired time", () => {
  const base = { cardId: "c", track: "t", fence: 1, acquiredAt: 0, sessionId: null, formationId: null, scriptId: null, capsules: 1, seized: false, memoryExpectedBytes: null, coresExpectedMilli: null, memoryCurrentBytes: null };
  assert.equal(isLeaseLive({ ...base, daemonId: "d", expiresAt: 10 }, 10), true);
  assert.equal(isLeaseLive({ ...base, daemonId: "d", expiresAt: 10 }, 11), false);
  assert.equal(isLeaseLive({ ...base, daemonId: null, expiresAt: 10 }, 0), false);
  assert.equal(isLeaseLive({ ...base, daemonId: "d", expiresAt: null }, 0), false);
});

test("a closed service rejects further calls with TypeError, and close is idempotent", async () => {
  const board = await openBoard({ projectDir: makeProject("board-api") });
  await board.close();
  await board.close();
  await assert.rejects(board.listCards(), TypeError);
  await assert.rejects(board.write((tx) => tx.now()), TypeError);
});

test("index.ts exports the lease surface and none of its test seams", async () => {
  const board = await import("../src/transit/board/index.js");
  assert.equal(typeof board.MachineCapsuleBudget, "function");
  assert.equal(typeof board.BoardStaleFenceError, "function");
  for (const name of ["openBoardInternal", "CLAIM_GUARD", "CLAIM_SQL", "claimOutcomeForError", "LeaseStore"]) {
    assert.ok(!(name in board), `index.ts exports ${name}`);
  }
});
