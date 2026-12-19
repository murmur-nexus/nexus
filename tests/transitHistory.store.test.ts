// The history reads of ContentReader (6a288b85): commit refs, the card tables,
// a snapshot that agrees with the live reads, and the root and unknown commits.
import { test } from "node:test";
import assert from "node:assert/strict";

import { BoardNotFoundError, CARD_TABLES, matchCommitPrefix, openBoard } from "../src/transit/board/index.js";
import { doltLog } from "./support/transitBoard.js";
import { dmn, makeRunProject, seedCards } from "./support/transitRun.js";

const A = "abcd1234".padEnd(40, "0");
const B = "abcd5678".padEnd(40, "1");
const C = "0123ffff".padEnd(40, "2");

test("matchCommitPrefix: a unique prefix in either case and the full hash are found; a shared one is ambiguous; others unknown", () => {
  const hashes = [A, B, C];
  assert.deepEqual(matchCommitPrefix(hashes, "abcd1"), { kind: "found", hash: A });
  assert.deepEqual(matchCommitPrefix(hashes, "ABCD12"), { kind: "found", hash: A });
  assert.deepEqual(matchCommitPrefix(hashes, C), { kind: "found", hash: C });
  assert.deepEqual(matchCommitPrefix(hashes, C.toUpperCase()), { kind: "found", hash: C });
  assert.deepEqual(matchCommitPrefix(hashes, "abcd"), { kind: "ambiguous", hashes: [A, B] });
  assert.deepEqual(matchCommitPrefix(hashes, "ffff"), { kind: "unknown" });
  assert.deepEqual(matchCommitPrefix(hashes, "abc"), { kind: "unknown" }, "under 4 digits");
  assert.deepEqual(matchCommitPrefix(hashes, "abcz"), { kind: "unknown" }, "not hex");
  assert.deepEqual(matchCommitPrefix(hashes, `${C}0`), { kind: "unknown" }, "over 40 digits");
});

test("resolveCommit finds a real commit by 4, 8 and 40 digits; an absent prefix is unknown", async () => {
  const p = makeRunProject({ stages: [{ name: "Inbox", roster: null }] });
  const board = await openBoard({ projectDir: p.dir });
  try {
    await seedCards(board, [{ title: "One", stage: "Inbox" }]);
    const log = doltLog(board.paths.contentFile);
    const head = log[0];
    for (const ref of [head.hash, head.hash.slice(0, 8), head.hash.slice(0, 8).toUpperCase()]) {
      const found = await board.resolveCommit(ref);
      assert.equal(found.kind, "found", ref);
      assert.equal(found.kind === "found" && found.entry.hash, head.hash);
      assert.equal(found.kind === "found" && found.entry.message, head.message);
      assert.equal(found.kind === "found" && found.entry.author, head.committer);
    }
    const four = head.hash.slice(0, 4);
    const sharing = log.filter((c) => c.hash.startsWith(four)).length;
    assert.equal((await board.resolveCommit(four)).kind, sharing === 1 ? "found" : "ambiguous");
    let absent = "ffff";
    for (let i = 0; log.some((c) => c.hash.startsWith(absent)); i++) absent = i.toString(16).padStart(4, "e");
    assert.deepEqual(await board.resolveCommit(absent), { kind: "unknown" });
  } finally {
    await board.close();
  }
});

test("CARD_TABLES are the content tables but board and run_profiles, each with a card_id column", async () => {
  const p = makeRunProject({ stages: [{ name: "Inbox", roster: null }] });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [content] = await board.describeSchema();
    // run_profiles names a card but is the board's workload record, not a change to the card (ADR 0018).
    const tables = content.tables.filter((t) => t.name !== "board" && t.name !== "run_profiles");
    assert.deepEqual(tables.map((t) => t.name).sort(), [...CARD_TABLES].sort());
    for (const table of tables) assert.ok(table.columns.some((c) => c.name === "card_id"), table.name);
  } finally {
    await board.close();
  }
});

test("a snapshot at HEAD, with nothing uncommitted, equals the live snapshot and every live read", async () => {
  const p = makeRunProject({ stages: [{ name: "Design" }, { name: "Work" }, { name: "Review" }] });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [dep, c] = await seedCards(board, [
      { title: "Shared", stage: "Design" },
      { title: "Rate limits", stage: "Work", epic: "api", dependsOn: [0] },
    ]);
    await board.write((tx) => {
      tx.setField(c.cardId, { name: "owner", type: "text", value: "ana" });
      tx.setField(c.cardId, { name: "empty", type: "text", value: null });
      const r1 = tx.recordReport({ cardId: c.cardId, stage: "Work", sessionId: "ses_1", outcome: "success", visit: 1, extra: { a: 1 } });
      tx.addDeliverable({ cardId: c.cardId, name: "plan", kind: "plan", uri: "plan.md", producedBy: "Work", reportId: r1.reportId });
      tx.putStageNote({ cardId: c.cardId, stage: "Work", originStage: "Review", body: "Add a test." });
      tx.putStageNote({ cardId: c.cardId, stage: "Design", originStage: "Work", body: "Name it." });
      for (let i = 0; i < 12; i++) tx.appendEvent({ cardId: c.cardId, kind: "card-updated", payload: { i } });
    });
    await board.write((tx) => {
      const t = tx.recordTransition({ cardId: c.cardId, fromStage: "Review", toStage: "Work", outcome: "routed", exit: "return_to", actor: dmn(1) });
      tx.supersedeDeliverables(c.cardId, ["Work"], t.transitionId);
      const r2 = tx.recordReport({ cardId: c.cardId, stage: "Work", sessionId: "ses_2", outcome: "success", visit: 2 });
      tx.addDeliverable({ cardId: c.cardId, name: "plan-2", kind: "plan", uri: "plan2.md", producedBy: "Work", reportId: r2.reportId });
      tx.setCardStatus(c.cardId, "stalled");
      tx.appendEvent({ cardId: c.cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed" });
    });

    // A write that changes nothing commits nothing; ContentTx inherits the reads.
    const got = await board.write((tx) => {
      const head = tx.listCommits({ limit: 1 })[0].hash;
      const root = tx.listCommits().at(-1)!.hash;
      return {
        uncommitted: tx.hasUncommitted(),
        uncommittedCard: tx.hasUncommitted({ cardId: c.cardId }),
        atHead: tx.cardSnapshot(c.cardId, head),
        live: tx.cardSnapshot(c.cardId, null),
        atRoot: tx.cardSnapshot(c.cardId, root),
        rootParent: tx.parentCommit(root),
        headParent: tx.parentCommit(head),
        secondHash: tx.listCommits()[1].hash,
        reads: {
          card: tx.getCard(c.cardId),
          dep: tx.getCard(dep.cardId),
          fields: tx.getFields(c.cardId),
          deliverables: tx.listDeliverables(c.cardId, { includeSuperseded: true }),
          notes: tx.listStageNotes(c.cardId),
          transitions: tx.listTransitions(c.cardId),
          open: tx.listNeedsHuman({ cardId: c.cardId }),
          lastReport: tx.listReports(c.cardId).at(-1),
          events: tx.listEvents({ cardId: c.cardId }).slice(-10),
        },
      };
    });
    assert.equal(got.uncommitted, false);
    assert.equal(got.uncommittedCard, false);
    assert.ok(got.atHead !== null && got.live !== null);
    assert.deepEqual(got.atHead, got.live);
    const s = got.atHead!;
    assert.deepEqual(s.card, got.reads.card);
    assert.equal(s.deletedAt, null);
    assert.deepEqual(s.dependencies, [got.reads.dep]);
    assert.deepEqual(s.fields, got.reads.fields);
    assert.deepEqual(s.deliverables, got.reads.deliverables);
    assert.equal(s.deliverables.length, 2);
    assert.deepEqual(s.notes, got.reads.notes);
    assert.deepEqual(s.transitions, got.reads.transitions);
    assert.deepEqual(s.open, got.reads.open[0]);
    assert.deepEqual(s.lastReport, got.reads.lastReport);
    assert.deepEqual(s.recentEvents, got.reads.events);
    assert.equal(s.recentEvents.length, 10);

    assert.equal(got.atRoot, null, "the root commit has no tables");
    assert.equal(got.rootParent, null);
    assert.equal(got.headParent, got.secondHash);
    await assert.rejects(
      board.write((tx) => tx.parentCommit("f".repeat(40))),
      (err: unknown) => err instanceof BoardNotFoundError && err.entity === "commit" && err.id === "f".repeat(40),
    );
  } finally {
    await board.close();
  }
});

test("history reads commit nothing: dolt_log is the same before and after every service read", async () => {
  const p = makeRunProject({ stages: [{ name: "Inbox", roster: null }, { name: "Next", roster: null }] });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [c] = await seedCards(board, [{ title: "One", stage: "Inbox" }]);
    await board.write((tx) => tx.moveCard(c.cardId, { stage: "Next" }));
    const before = doltLog(board.paths.contentFile);
    const head = before[0].hash;
    await board.history();
    await board.history({ cardId: c.cardId, limit: 1 });
    await board.resolveCommit(head.slice(0, 8));
    await board.cardAt(c.cardId, head);
    await board.findDeletedCardByNumber(1);
    assert.deepEqual(doltLog(board.paths.contentFile), before);
  } finally {
    await board.close();
  }
});
