import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { BoardBusyError, openBoard, type BoardService, type OpenBoardOptions } from "../src/transit/board/index.js";
import {
  cardsDir,
  collectCardFiles,
  DEFAULT_NEW_CARD_STAGE,
  importCardFiles,
  readCardModel,
  type DeclaredCardField,
  type FileOutcome,
  type ImportOptions,
  type ImportReport,
} from "../src/transit/cards/index.js";
import { cid, lid, writeCardFile } from "./support/cardFiles.js";
import { fakeClock, holdWriteLock, makeProject } from "./support/transitBoard.js";

type Changed = Extract<FileOutcome, { changed: string[] }>;

async function setup(opts: Partial<OpenBoardOptions> = {}) {
  const project = makeProject("cards-import");
  const board = await openBoard({ projectDir: project, ...opts });
  return { project, board, dir: cardsDir(project) };
}

async function importPaths(board: BoardService, paths: string[], opts?: ImportOptions): Promise<ImportReport> {
  const { inputs, problems } = await collectCardFiles(paths);
  assert.deepEqual(problems, []);
  return importCardFiles(board, inputs, opts);
}

function kinds(report: ImportReport): string[] {
  return report.outcomes.map((o) => o.kind);
}

function refusedProblem(outcome: FileOutcome) {
  assert.equal(outcome.kind, "refused");
  return (outcome as Extract<FileOutcome, { kind: "refused" }>).problem;
}

const body = (id: string, title: string, extra = "") => `id = "${id}"\ntitle = "${title}"\n${extra}`;

test("create (crd_ and legacy), then a re-import is unchanged: no event, same updatedAt", async () => {
  const clock = fakeClock(1_700_000_000_000);
  const { board, dir } = await setup({ clock });
  try {
    writeCardFile(dir, cid(1), body(cid(1), "One", `epic = "e"\n[fields]\nn = 3\n`));
    writeCardFile(dir, lid(1), body(lid(1), "Legacy"));
    const first = await importPaths(board, [dir]);
    assert.deepEqual(kinds(first), ["created", "created"]);
    const legacyOutcome = first.outcomes[0] as Changed;
    assert.match(legacyOutcome.cardId, /^crd_/);
    assert.deepEqual(legacyOutcome.changed, []);
    const legacy = await board.getCard(legacyOutcome.cardId);
    assert.equal(legacy.legacyId, lid(1));
    assert.equal(legacy.stage, DEFAULT_NEW_CARD_STAGE);
    assert.equal((await board.getCard(cid(1))).epic, "e");

    const events = await board.listEvents();
    assert.deepEqual(events.map((e) => e.kind), ["card-created", "card-created"]);
    const payload = events[1].payload as Record<string, unknown>;
    assert.equal(payload.source, "card-file");
    assert.equal(payload.path, path.join(dir, `${cid(1)}.toml`));
    assert.equal(payload.declaredId, cid(1));
    assert.match(String(payload.sha256), /^[0-9a-f]{64}$/);
    assert.ok(!("changed" in payload));
    assert.equal(events[1].needsHuman, false);

    const before = await board.listCards();
    clock.advance(5000);
    const again = await importPaths(board, [dir]);
    assert.deepEqual(kinds(again), ["unchanged", "unchanged"]);
    assert.deepEqual(await board.listCards(), before);
    assert.equal((await board.listEvents()).length, 2);
  } finally {
    await board.close();
  }
});

test("an update reports what changed, sorted, with one card-updated event carrying sha256 and changed", async () => {
  const { board, dir } = await setup();
  try {
    const file = writeCardFile(dir, cid(1), body(cid(1), "One", `[fields]\na = "x"\n`));
    writeCardFile(dir, cid(2), body(cid(2), "Two"));
    await importPaths(board, [dir]);
    fs.writeFileSync(file, body(cid(1), "One, renamed", `epic = "new"\ndepends_on = ["${cid(2)}"]\nextra = 1\n[fields]\na = "y"\nb = 2\n`));
    const report = await importPaths(board, [file]);
    assert.equal(report.outcomes[0].kind, "updated");
    const changed = (report.outcomes[0] as Changed).changed;
    assert.deepEqual(changed, ["depends_on", "epic", "fields.a", "fields.b", "title", "unknown_keys"]);
    const updates = (await board.listEvents()).filter((e) => e.kind === "card-updated");
    assert.equal(updates.length, 1);
    const payload = updates[0].payload as Record<string, unknown>;
    assert.deepEqual(payload.changed, changed);
    assert.match(String(payload.sha256), /^[0-9a-f]{64}$/);
    assert.equal(updates[0].cardId, cid(1));
  } finally {
    await board.close();
  }
});

test("removing epic, a field, a dependency or every unknown key from the file clears it on the board", async () => {
  const { board, dir } = await setup();
  try {
    writeCardFile(dir, cid(2), body(cid(2), "Two"));
    const file = writeCardFile(
      dir,
      cid(1),
      body(cid(1), "One", `epic = "e"\ndepends_on = ["${cid(2)}"]\nfuture = "x"\n[fields]\na = "x"\nb = 1\n`),
    );
    await importPaths(board, [dir]);
    assert.notEqual(await board.getUnknownKeys(cid(1)), null);

    fs.writeFileSync(file, body(cid(1), "One", `[fields]\nb = 1\n`));
    const report = await importPaths(board, [file]);
    assert.deepEqual((report.outcomes[0] as Changed).changed, [
      "depends_on",
      "epic",
      "fields.a",
      "unknown_keys",
    ]);
    const card = await board.getCard(cid(1));
    assert.equal(card.epic, null);
    assert.deepEqual(card.dependsOn, []);
    assert.deepEqual(await board.getFields(cid(1)), [{ name: "b", type: "number", value: "1" }]);
    assert.equal(await board.getUnknownKeys(cid(1)), null);
  } finally {
    await board.close();
  }
});

test("a forward reference within a batch, and a legacy-id reference, resolve", async () => {
  const { board, dir } = await setup();
  try {
    // cid(1) sorts first and depends on cid(3), later in the batch; cid(2) depends on a UUID file.
    writeCardFile(dir, cid(1), body(cid(1), "First", `depends_on = ["${cid(3)}"]\n`));
    writeCardFile(dir, cid(2), body(cid(2), "Second", `depends_on = ["${lid(5)}"]\n`));
    writeCardFile(dir, cid(3), body(cid(3), "Third"));
    writeCardFile(dir, lid(5), body(lid(5), "Legacy"));
    const report = await importPaths(board, [dir]);
    assert.deepEqual(kinds(report), ["created", "created", "created", "created"]);
    const legacy = await board.findCard({ legacyId: lid(5) });
    assert.deepEqual((await board.getCard(cid(1))).dependsOn, [cid(3)]);
    assert.deepEqual((await board.getCard(cid(2))).dependsOn, [legacy!.cardId]);

    // A later batch may name the legacy card by its UUID: it is on the board.
    writeCardFile(dir, cid(4), body(cid(4), "Fourth", `depends_on = ["${lid(5)}"]\n`));
    const later = await importPaths(board, [path.join(dir, `${cid(4)}.toml`)]);
    assert.deepEqual(kinds(later), ["created"]);
    assert.deepEqual((await board.getCard(cid(4))).dependsOn, [legacy!.cardId]);
  } finally {
    await board.close();
  }
});

test("an unresolved dependency names the missing id, a dependent cascade names the refused id, and the rest commits", async () => {
  const { board, dir } = await setup();
  try {
    writeCardFile(dir, cid(1), body(cid(1), "Needs missing", `depends_on = ["${cid(9)}"]\n`));
    writeCardFile(dir, cid(2), body(cid(2), "Needs one", `depends_on = ["${cid(1)}"]\n`));
    writeCardFile(dir, cid(3), body(cid(3), "Needs two", `depends_on = ["${cid(2)}"]\n`));
    writeCardFile(dir, cid(4), body(cid(4), "Fine"));
    writeCardFile(dir, cid(5), body(cid(5), "Needs a malformed file", `depends_on = ["${cid(6)}"]\n`));
    writeCardFile(dir, cid(6), `id = "${cid(6)}"\ntitle = "broken`);
    const report = await importPaths(board, [dir]);
    assert.deepEqual(kinds(report), ["refused", "refused", "refused", "created", "refused", "refused"]);
    const missing = refusedProblem(report.outcomes[0]);
    assert.equal(missing.reason, "unresolved-dependency");
    assert.equal(missing.missingId, cid(9));
    assert.equal(missing.message, `depends on ${cid(9)}, which is neither in this batch nor on the board`);
    const cascade = refusedProblem(report.outcomes[1]);
    assert.equal(cascade.missingId, cid(1));
    assert.equal(cascade.message, `depends on ${cid(1)}, whose file was refused`);
    assert.equal(refusedProblem(report.outcomes[2]).missingId, cid(2));
    assert.equal(refusedProblem(report.outcomes[4]).message, `depends on ${cid(6)}, whose file was refused`);
    assert.equal(refusedProblem(report.outcomes[5]).reason, "toml-syntax");
    assert.deepEqual((await board.listCards()).map((c) => c.cardId), [cid(4)]);
  } finally {
    await board.close();
  }
});

test("duplicate-id refuses every file declaring the id, naming the others", async () => {
  const { board, dir } = await setup();
  try {
    const a = writeCardFile(dir, cid(1), body(cid(1), "One"));
    const other = path.join(makeProject("cards-import-other"), `${cid(1)}.toml`);
    fs.writeFileSync(other, body(cid(1), "One again"));
    const report = await importPaths(board, [a, other]);
    assert.deepEqual(kinds(report), ["refused", "refused"]);
    const p = refusedProblem(report.outcomes[0]);
    assert.equal(p.reason, "duplicate-id");
    assert.ok(p.message.includes(other));
    assert.ok(refusedProblem(report.outcomes[1]).message.includes(a));
    assert.deepEqual(await board.listCards(), []);
  } finally {
    await board.close();
  }
});

test("a file that sets a refused key leaves the existing card exactly as it was", async () => {
  const { board, dir } = await setup();
  try {
    const file = writeCardFile(dir, cid(1), body(cid(1), "One", `[fields]\na = "x"\nfuture = 1\n`));
    await importPaths(board, [dir]);
    const before = await readCardModel(board, cid(1));
    const events = await board.listEvents();
    fs.writeFileSync(file, body(cid(1), "Renamed", `status = "complete"\nepic = "e"\n[fields]\na = "y"\n`));
    const report = await importPaths(board, [file]);
    const p = refusedProblem(report.outcomes[0]);
    assert.equal(p.reason, "produced-field");
    assert.equal(p.key, "status");
    assert.deepEqual(await readCardModel(board, cid(1)), before);
    assert.deepEqual(await board.listEvents(), events);
  } finally {
    await board.close();
  }
});

test("a file never overwrites produced state", async () => {
  const { board, dir } = await setup();
  try {
    const file = writeCardFile(dir, cid(1), body(cid(1), "One", `stage = "Design"\nposition = 10\n[fields]\nsize = "S"\nkeep = 1\n`));
    await importPaths(board, [dir]);
    await board.write((tx) => {
      tx.setCardStatus(cid(1), "stalled");
      tx.appendEvent({ cardId: cid(1), kind: "card-stalled", needsHuman: true, reason: "a person looks at it" });
      const report = tx.recordReport({ cardId: cid(1), stage: "Work", sessionId: "ses_1", outcome: "success", summary: "did it" });
      tx.addDeliverable({ cardId: cid(1), name: "pr", kind: "pull-request", uri: "https://example.com/pr/1", producedBy: "Work", reportId: report.reportId });
      tx.putStageNote({ cardId: cid(1), stage: "Review", originStage: "Work", body: "look at x" });
      tx.moveCard(cid(1), { stage: "Work" });
    });
    const before = await readCardModel(board, cid(1));

    fs.writeFileSync(file, body(cid(1), "One, renamed", `stage = "Backlog"\nposition = 99\n[fields]\nsize = "L"\nkeep = 1\n`));
    const report = await importPaths(board, [file]);
    const outcome = report.outcomes[0] as Changed;
    assert.equal(outcome.kind, "updated");
    assert.deepEqual(outcome.changed, ["fields.size", "title"]);
    assert.equal(outcome.notes.length, 2);
    assert.ok(outcome.notes[0].startsWith(`stage not applied: card 1 is in "Work"`));
    assert.ok(outcome.notes[1].startsWith(`position not applied: card 1 is at position ${before.placement.position}`));

    const after = await readCardModel(board, cid(1));
    assert.equal(after.authored.title, "One, renamed");
    assert.deepEqual(after.authored.fields, [
      { name: "keep", type: "number", value: "1" },
      { name: "size", type: "text", value: "L" },
    ]);
    assert.deepEqual(after.placement, before.placement);
    assert.equal(after.placement.stage, "Work");
    const { updatedAt: _a, ...producedAfter } = after.produced;
    const { updatedAt: _b, ...producedBefore } = before.produced;
    assert.deepEqual(producedAfter, producedBefore);
    assert.equal(after.produced.status, "stalled");
    // An update changes no stage or status, so the card still needs a person.
    assert.deepEqual((await board.needsHuman()).map((i) => [i.cardId, i.reason]), [[cid(1), "a person looks at it"]]);
    assert.equal(after.produced.reports.length, 1);
    assert.equal(after.produced.deliverables[0].producedBy, "Work");
    assert.equal(after.produced.stageNotes.length, 1);
  } finally {
    await board.close();
  }
});

test("placement applies only on create", async () => {
  const { board, dir } = await setup();
  try {
    writeCardFile(dir, cid(1), body(cid(1), "Placed", `stage = "Design"\nposition = 4096\n`));
    writeCardFile(dir, cid(2), body(cid(2), "Default"));
    await importPaths(board, [dir]);
    const placed = await board.getCard(cid(1));
    assert.equal(placed.stage, "Design");
    assert.equal(placed.position, 4096);
    assert.equal((await board.getCard(cid(2))).stage, DEFAULT_NEW_CARD_STAGE);

    await board.write((tx) => tx.moveCard(cid(1), { stage: "Review", position: 7 }));
    const report = await importPaths(board, [path.join(dir, `${cid(1)}.toml`)]);
    const outcome = report.outcomes[0] as Extract<FileOutcome, { kind: "unchanged" }>;
    assert.equal(outcome.kind, "unchanged");
    assert.deepEqual(outcome.notes, [
      `stage not applied: card 1 is in "Review"; a file places only a new card`,
      `position not applied: card 1 is at position 7; a file places only a new card`,
    ]);
    const kept = await board.getCard(cid(1));
    assert.equal(kept.stage, "Review");
    assert.equal(kept.position, 7);
  } finally {
    await board.close();
  }
});

test("an archived card's file updates authored fields, with a note, and the card stays archived", async () => {
  const { board, dir } = await setup();
  try {
    const file = writeCardFile(dir, cid(1), body(cid(1), "One"));
    await importPaths(board, [dir]);
    await board.write((tx) => tx.archiveCard(cid(1)));
    fs.writeFileSync(file, body(cid(1), "One, edited"));
    const report = await importPaths(board, [file]);
    const outcome = report.outcomes[0] as Changed;
    assert.equal(outcome.kind, "updated");
    assert.deepEqual(outcome.notes, ["card 1 is archived; its file does not restore it"]);
    const card = await board.getCard(cid(1));
    assert.equal(card.title, "One, edited");
    assert.notEqual(card.archivedAt, null);
  } finally {
    await board.close();
  }
});

test("a failed write keeps nothing", async () => {
  const { board, dir } = await setup({ busy: { busyTimeoutMs: 0, maxAttempts: 1 } });
  try {
    writeCardFile(dir, cid(1), body(cid(1), "One"));
    writeCardFile(dir, cid(2), body(cid(2), "Two", `depends_on = ["${cid(1)}"]\n`));
    const { inputs } = await collectCardFiles([dir]);
    const lock = holdWriteLock(board.paths.contentFile);
    try {
      await assert.rejects(importCardFiles(board, inputs), (err: unknown) => err instanceof BoardBusyError && err.applied === false);
    } finally {
      lock.release();
    }
    assert.deepEqual(await board.listCards({ includeArchived: true }), []);
    assert.deepEqual(await board.listEvents(), []);
    const report = await importCardFiles(board, inputs);
    assert.deepEqual(kinds(report), ["created", "created"]);
  } finally {
    await board.close();
  }
});

test("imports share the single writer", async () => {
  const { project, board, dir } = await setup();
  const second = await openBoard({ projectDir: project });
  try {
    for (let i = 1; i <= 20; i++) writeCardFile(dir, cid(i), body(cid(i), `File ${i}`));
    const { inputs } = await collectCardFiles([dir]);
    const writes = Array.from({ length: 50 }, (_, i) => second.write((tx) => tx.createCard({ title: `Direct ${i}`, stage: "Backlog" })));
    const [report] = await Promise.all([importCardFiles(board, inputs), ...writes]);
    assert.equal(report.outcomes.filter((o) => o.kind === "created").length, 20);
    const numbers = (await board.listCards()).map((c) => c.number).sort((a, b) => a - b);
    assert.deepEqual(numbers, Array.from({ length: 70 }, (_, i) => i + 1));
  } finally {
    await second.close();
    await board.close();
  }
});

test("collectCardFiles: a directory gives its *.toml files by name; named files are checked for name, size and existence", async () => {
  const { project, board, dir } = await setup();
  try {
    writeCardFile(dir, cid(2), body(cid(2), "Two"));
    writeCardFile(dir, cid(1), body(cid(1), "One"));
    fs.writeFileSync(path.join(dir, `.${cid(3)}.toml`), "hidden");
    fs.writeFileSync(path.join(dir, "notes.txt"), "not a card");
    fs.writeFileSync(path.join(dir, `${cid(4)}.toml.part`), "partial");
    fs.mkdirSync(path.join(dir, "sub.toml"));
    const big = path.join(project, "big.toml");
    fs.writeFileSync(big, Buffer.alloc(1024 * 1024 + 1, 0x20));
    const txt = path.join(project, "card.txt");
    fs.writeFileSync(txt, "x");

    const { inputs, problems } = await collectCardFiles([dir, big, txt, path.join(project, "absent.toml")]);
    assert.deepEqual(inputs.map((i) => path.basename(i.path)), [`${cid(1)}.toml`, `${cid(2)}.toml`]);
    assert.deepEqual(problems.map((p) => [path.basename(p.path), p.reason]), [
      ["big.toml", "too-large"],
      ["card.txt", "not-toml-file"],
      ["absent.toml", "unreadable"],
    ]);

    const notUtf8 = path.join(dir, `${cid(5)}.toml`);
    fs.writeFileSync(notUtf8, Buffer.from([0x69, 0x64, 0x20, 0x3d, 0x20, 0xff, 0xfe]));
    const report = await importCardFiles(board, (await collectCardFiles([notUtf8])).inputs);
    const p = refusedProblem(report.outcomes[0]);
    assert.equal(p.reason, "toml-syntax");
    assert.equal(p.message, "not UTF-8 text");
  } finally {
    await board.close();
  }
});

const CARD_FIELDS: DeclaredCardField[] = [
  { name: "commit_type", type: "select", options: ["feat", "fix", "chore", "docs", "refactor", "test", "perf"] },
  { name: "estimate", type: "number", options: null },
];

/** Undeclared, wrong type, bad option, matching, and a file depending on the bad-option file. */
function writeFieldBatch(dir: string): void {
  writeCardFile(dir, cid(1), body(cid(1), "Undeclared", `[fields]\nowner = "ann"\n`));
  writeCardFile(dir, cid(2), body(cid(2), "Wrong type", `[fields]\nestimate = "3"\n`));
  writeCardFile(dir, cid(3), body(cid(3), "Bad option", `[fields]\ncommit_type = { type = "select", value = "feature" }\n`));
  writeCardFile(dir, cid(4), body(cid(4), "Matching", `[fields]\ncommit_type = { type = "select", value = "feat" }\nestimate = 3\n`));
  writeCardFile(dir, cid(5), body(cid(5), "Needs the bad option", `depends_on = ["${cid(3)}"]\n`));
}

test("with cardFields, a file whose fields the preset does not accept is refused, and so is its dependent", async () => {
  const { board, dir } = await setup();
  try {
    writeFieldBatch(dir);
    const report = await importPaths(board, [dir], { cardFields: CARD_FIELDS });
    assert.deepEqual(kinds(report), ["refused", "refused", "refused", "created", "refused"]);
    assert.deepEqual(
      report.outcomes.slice(0, 3).map((o) => [refusedProblem(o).reason, refusedProblem(o).key]),
      [
        ["undeclared-field", "fields.owner"],
        ["field-type-mismatch", "fields.estimate"],
        ["field-not-an-option", "fields.commit_type"],
      ],
    );
    const dependent = refusedProblem(report.outcomes[4]);
    assert.equal(dependent.reason, "unresolved-dependency");
    assert.equal(dependent.message, `depends on ${cid(3)}, whose file was refused`);
    assert.deepEqual((await board.listCards()).map((c) => c.cardId), [cid(4)]);
  } finally {
    await board.close();
  }
});

test("without cardFields, the same batch is created whole", async () => {
  const { board, dir } = await setup();
  try {
    writeFieldBatch(dir);
    const report = await importPaths(board, [dir]);
    assert.deepEqual(kinds(report), ["created", "created", "created", "created", "created"]);
  } finally {
    await board.close();
  }
});

test("an existing card whose file changes to a value the preset refuses keeps its title and fields, with no event", async () => {
  const { board, dir } = await setup();
  try {
    const file = writeCardFile(dir, cid(1), body(cid(1), "One", `[fields]\ncommit_type = { type = "select", value = "fix" }\n`));
    assert.deepEqual(kinds(await importPaths(board, [dir], { cardFields: CARD_FIELDS })), ["created"]);
    const before = await readCardModel(board, cid(1));
    const events = await board.listEvents();
    fs.writeFileSync(file, body(cid(1), "Renamed", `[fields]\ncommit_type = { type = "select", value = "bugfix" }\n`));
    const report = await importPaths(board, [file], { cardFields: CARD_FIELDS });
    assert.equal(refusedProblem(report.outcomes[0]).reason, "field-not-an-option");
    assert.deepEqual(await readCardModel(board, cid(1)), before);
    assert.deepEqual(await board.listEvents(), events);
  } finally {
    await board.close();
  }
});

test("a file refused for its fields still counts for duplicate ids", async () => {
  const { board, dir } = await setup();
  try {
    const a = writeCardFile(dir, cid(1), body(cid(1), "One", `[fields]\nowner = "ann"\n`));
    const other = path.join(makeProject("cards-import-other"), `${cid(1)}.toml`);
    fs.writeFileSync(other, body(cid(1), "One again"));
    const report = await importPaths(board, [a, other], { cardFields: CARD_FIELDS });
    assert.deepEqual(
      report.outcomes.map((o) => refusedProblem(o).reason),
      ["duplicate-id", "duplicate-id"],
    );
    assert.deepEqual(await board.listCards(), []);
  } finally {
    await board.close();
  }
});

// S7 (b0e44943): a document may not add a dependency edge that closes a cycle.

test("a file whose depends_on closes a cycle with edges on the board is refused, naming the cycle", async () => {
  const { board, dir } = await setup();
  try {
    writeCardFile(dir, cid(1), body(cid(1), "One"));
    writeCardFile(dir, cid(2), body(cid(2), "Two", `depends_on = ["${cid(1)}"]\n`));
    assert.deepEqual(kinds(await importPaths(board, [dir])), ["created", "created"]);
    const file = writeCardFile(dir, cid(1), body(cid(1), "One", `depends_on = ["${cid(2)}"]\n`));
    const report = await importPaths(board, [file]);
    const problem = refusedProblem(report.outcomes[0]);
    assert.deepEqual(problem, {
      path: file,
      reason: "dependency-cycle",
      key: "depends_on",
      message: `"depends_on" would close a cycle: card 1 → card 2 → card 1; a card cannot wait on itself`,
    });
    assert.deepEqual((await board.getCard(cid(1))).dependsOn, []);
  } finally {
    await board.close();
  }
});

test("a batch X ↔ Y: X is refused for the cycle, Y for depending on X, and nothing is created", async () => {
  const { board, dir } = await setup();
  try {
    writeCardFile(dir, cid(3), body(cid(3), "X", `depends_on = ["${cid(4)}"]\n`));
    writeCardFile(dir, cid(4), body(cid(4), "Y", `depends_on = ["${cid(3)}"]\n`));
    const report = await importPaths(board, [dir]);
    const [x, y] = report.outcomes.map(refusedProblem);
    assert.equal(x.reason, "dependency-cycle");
    assert.equal(x.message, `"depends_on" would close a cycle: ${cid(3)} → ${cid(4)} → ${cid(3)}; a card cannot wait on itself`);
    assert.equal(y.reason, "unresolved-dependency");
    assert.equal(y.message, `depends on ${cid(3)}, whose file was refused`);
    assert.deepEqual(await board.listCards({ includeArchived: true }), []);
  } finally {
    await board.close();
  }
});

test("a cycle already on the board does not block a re-import that adds no edge to it", async () => {
  const { board, dir } = await setup();
  try {
    writeCardFile(dir, cid(1), body(cid(1), "One"));
    writeCardFile(dir, cid(2), body(cid(2), "Two"));
    await importPaths(board, [dir]);
    await board.write((tx) => {
      tx.addDependency(cid(1), cid(2));
      tx.addDependency(cid(2), cid(1));
    });
    const file = writeCardFile(dir, cid(1), body(cid(1), "One, renamed", `depends_on = ["${cid(2)}"]\n`));
    const report = await importPaths(board, [file]);
    assert.deepEqual(kinds(report), ["updated"]);
    assert.deepEqual((report.outcomes[0] as Changed).changed, ["title"]);
  } finally {
    await board.close();
  }
});
