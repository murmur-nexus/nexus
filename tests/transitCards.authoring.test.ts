// The card layer's authoring API (b0e44943): addCard, editCard and
// changeDependency build the document a card file would hold and apply it
// through the importer's own checks and write step, so their refusals read
// exactly as a file's do, a refusal or a no-op writes nothing, and a change is
// one commit.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import {
  addCard,
  cardsDir,
  changeDependency,
  checkCardFields,
  collectCardFiles,
  editCard,
  importCardFiles,
  parseCardFile,
  readCardModel,
  type AuthoringResult,
  type DeclaredCardField,
  type NewCardInput,
} from "../src/transit/cards/index.js";
import { cid, lid, writeCardFile } from "./support/cardFiles.js";
import { doltLog, makeProject, plantLease } from "./support/transitBoard.js";

const ACTOR = "tester via nexus transit";

const DECLARED: DeclaredCardField[] = [
  { name: "doc", type: "file", options: null },
  { name: "due", type: "date", options: null },
  { name: "kind", type: "select", options: ["feat", "fix"] },
  { name: "link", type: "url", options: null },
  { name: "notes", type: "text", options: null },
  { name: "size", type: "number", options: null },
];

async function setup() {
  const project = makeProject("cards-authoring");
  const board = await openBoard({ projectDir: project });
  return { project, board };
}

function commits(board: BoardService): number {
  return doltLog(board.paths.contentFile).length;
}

type Ok = Exclude<AuthoringResult, { kind: "refused" }>;

function ok(result: AuthoringResult): Ok {
  assert.notEqual(result.kind, "refused", JSON.stringify(result));
  return result as Ok;
}

function refusal(result: AuthoringResult) {
  assert.equal(result.kind, "refused", JSON.stringify(result));
  return (result as Extract<AuthoringResult, { kind: "refused" }>).refusal;
}

async function add(board: BoardService, title: string, extra: Partial<NewCardInput> = {}) {
  return ok(await addCard(board, { title, ...extra }, { actor: ACTOR }));
}

/** Runs `fn` and asserts the board did not change: no commit, the same card model, the same events. */
async function assertWritesNothing(board: BoardService, cardIds: string[], fn: () => Promise<void>): Promise<void> {
  const before = commits(board);
  const models = await Promise.all(cardIds.map((id) => readCardModel(board, id)));
  const events = await board.listEvents();
  await fn();
  assert.equal(commits(board), before, "no commit");
  assert.deepEqual(await Promise.all(cardIds.map((id) => readCardModel(board, id))), models);
  assert.deepEqual(await board.listEvents(), events);
}

/** The problem a card file with `fieldsToml` under [fields] gets from the parser, then from the field check. */
function fileProblem(fieldsToml: string, declared = DECLARED) {
  const id = cid(900);
  const parsed = parseCardFile(`${id}.toml`, `id = "${id}"\ntitle = "t"\n[fields]\n${fieldsToml}\n`);
  if (!parsed.ok) return parsed.problem;
  const problem = checkCardFields(parsed.doc, declared);
  assert.ok(problem !== null, "the equivalent file is refused too");
  return problem;
}

const fieldsOf = (fields: { name: string; type: string; value: string | null }[]) => fields.map(({ name, type, value }) => ({ name, type, value }));

test("add round-trips each field type, epic, stage and dependencies by number, crd_ id and legacy id", async () => {
  const { project, board } = await setup();
  try {
    const one = await add(board, "One");
    writeCardFile(cardsDir(project), lid(1), `id = "${lid(1)}"\ntitle = "Legacy"\n`);
    const { inputs } = await collectCardFiles([cardsDir(project)]);
    await importCardFiles(board, inputs);
    const legacy = (await board.findCard({ legacyId: lid(1) }))!;
    const three = await add(board, "Three");

    const before = commits(board);
    const made = await addCard(
      board,
      {
        title: "Everything",
        epic: "Epic A",
        stage: "Design",
        fields: [
          { name: "notes", value: "hello" },
          { name: "link", value: "https://example.com/a" },
          { name: "doc", value: "docs/a.md" },
          { name: "size", value: "3" },
          { name: "due", value: "2026-11-01" },
          { name: "kind", value: "feat" },
        ],
        dependsOn: [{ number: one.card.number }, { legacyId: lid(1) }, { cardId: three.card.cardId }],
      },
      { actor: ACTOR, cardFields: DECLARED },
    );
    assert.equal(made.kind, "created");
    assert.equal(commits(board), before + 1, "one commit");
    const card = (made as Extract<AuthoringResult, { kind: "created" }>).card;
    assert.match(card.cardId, /^crd_/);
    const model = await readCardModel(board, card.cardId);
    assert.equal(model.authored.title, "Everything");
    assert.equal(model.authored.epic, "Epic A");
    assert.equal(model.placement.stage, "Design");
    assert.deepEqual(model.authored.dependsOn, [one.card.cardId, legacy.cardId, three.card.cardId].sort());
    const expected = [
      { name: "doc", type: "file", value: "docs/a.md" },
      { name: "due", type: "date", value: "2026-11-01" },
      { name: "kind", type: "select", value: "feat" },
      { name: "link", type: "url", value: "https://example.com/a" },
      { name: "notes", type: "text", value: "hello" },
      { name: "size", type: "number", value: "3" },
    ];
    assert.deepEqual(fieldsOf(model.authored.fields), expected);
    assert.deepEqual(fieldsOf((made as Extract<AuthoringResult, { kind: "created" }>).fields), expected);

    const float = ok(await addCard(board, { title: "Float", fields: [{ name: "size", value: "3.5" }] }, { actor: ACTOR, cardFields: DECLARED }));
    assert.deepEqual(fieldsOf((await readCardModel(board, float.card.cardId)).authored.fields), [{ name: "size", type: "number", value: "3.5" }]);
    const plain = ok(await addCard(board, { title: "Plain", fields: [{ name: "free", value: "x" }] }, { actor: ACTOR }));
    assert.deepEqual(fieldsOf((await readCardModel(board, plain.card.cardId)).authored.fields), [{ name: "free", type: "text", value: "x" }]);
    assert.equal(plain.card.stage, "Backlog");

    const created = (await board.listEvents({ cardId: card.cardId })).filter((e) => e.kind === "card-created");
    assert.deepEqual(created.map((e) => e.payload), [{ source: "command", command: "add", actor: ACTOR }]);
  } finally {
    await board.close();
  }
});

test("add with an unknown dependency is refused and creates no card", async () => {
  const { board } = await setup();
  try {
    const before = commits(board);
    const byNumber = refusal(await addCard(board, { title: "X", dependsOn: [{ number: 7 }] }, { actor: ACTOR }));
    assert.deepEqual(byNumber, { reason: "unresolved-dependency", message: "depends on card 7, which is not on the board" });
    const byLegacy = refusal(await addCard(board, { title: "X", dependsOn: [{ legacyId: lid(5) }] }, { actor: ACTOR }));
    assert.equal(byLegacy.message, `depends on ${lid(5)}, which is not on the board`);
    const byId = refusal(await addCard(board, { title: "X", dependsOn: [{ cardId: cid(5) }] }, { actor: ACTOR }));
    assert.equal(byId.reason, "unresolved-dependency");
    assert.equal(byId.message, `depends on ${cid(5)}, which is neither in this batch nor on the board`);
    const blank = refusal(await addCard(board, { title: "  " }, { actor: ACTOR }));
    assert.deepEqual(blank, { reason: "missing-title", key: "title", message: `"title" is blank; every card file needs a title` });
    assert.deepEqual(await board.listCards({ includeArchived: true }), []);
    assert.equal(commits(board), before);
  } finally {
    await board.close();
  }
});

test("edit: title, epic, set and unset, each one commit; unset of a missing field is unchanged with a note", async () => {
  const { board } = await setup();
  try {
    const card = (await add(board, "Old", { fields: [{ name: "notes", value: "a" }, { name: "size", value: "1" }] })).card;
    const opts = { actor: ACTOR, cardFields: DECLARED };
    let before = commits(board);
    const edited = ok(
      await editCard(board, { number: card.number }, { title: "New", epic: "E", set: [{ name: "size", value: "2" }, { name: "kind", value: "fix" }], unset: ["notes"] }, opts),
    );
    assert.equal(edited.kind, "updated");
    assert.deepEqual((edited as Extract<AuthoringResult, { kind: "updated" }>).changed, ["epic", "fields.kind", "fields.notes", "fields.size", "title"]);
    assert.deepEqual(edited.notes, []);
    assert.equal(commits(board), before + 1);
    const model = await readCardModel(board, card.cardId);
    assert.equal(model.authored.title, "New");
    assert.equal(model.authored.epic, "E");
    assert.deepEqual(fieldsOf(model.authored.fields), [
      { name: "kind", type: "select", value: "fix" },
      { name: "size", type: "number", value: "2" },
    ]);
    const updated = (await board.listEvents({ cardId: card.cardId })).filter((e) => e.kind === "card-updated");
    assert.deepEqual(updated.map((e) => e.payload), [
      { source: "command", command: "edit", actor: ACTOR, changed: ["epic", "fields.kind", "fields.notes", "fields.size", "title"] },
    ]);

    await assertWritesNothing(board, [card.cardId], async () => {
      const missing = ok(await editCard(board, { cardId: card.cardId }, { unset: ["notes"] }, opts));
      assert.equal(missing.kind, "unchanged");
      assert.deepEqual(missing.notes, [`card ${card.number} has no field "notes"`]);
      const same = ok(await editCard(board, { cardId: card.cardId }, { title: "New" }, opts));
      assert.equal(same.kind, "unchanged");
    });
    before = commits(board);
    // A stored field's own type types a value the preset does not declare.
    const stored = (await add(board, "Stored", { fields: [{ name: "count", value: "1" }] })).card;
    await board.write((tx) => tx.setField(stored.cardId, { name: "count", type: "number", value: "1" }));
    ok(await editCard(board, { cardId: stored.cardId }, { set: [{ name: "count", value: "5" }] }, { actor: ACTOR }));
    assert.deepEqual(fieldsOf(await board.getFields(stored.cardId)), [{ name: "count", type: "number", value: "5" }]);
  } finally {
    await board.close();
  }
});

test("edit refusals carry the parser's and the field check's own messages, and write nothing", async () => {
  const { board } = await setup();
  try {
    const card = (await add(board, "Card")).card;
    const opts = { actor: ACTOR, cardFields: DECLARED };
    const cases: [name: string, value: string, fileFields: string, reason: string][] = [
      ["extra", "x", `extra = "x"`, "undeclared-field"],
      ["link", "not a url", `link = { type = "url", value = "not a url" }`, "bad-value"],
      ["kind", "wip", `kind = { type = "select", value = "wip" }`, "field-not-an-option"],
      ["stage", "Done", `stage = "Done"`, "reserved-field"],
      ["size", "three", `size = { type = "number", value = "three" }`, "bad-value"],
      ["due", "2026-13-01", `due = { type = "date", value = "2026-13-01" }`, "bad-value"],
      ["Bad", "x", `Bad = "x"`, "bad-value"],
    ];
    for (const [name, value, fileFields, reason] of cases) {
      await assertWritesNothing(board, [card.cardId], async () => {
        const got = refusal(await editCard(board, { number: card.number }, { set: [{ name, value }] }, opts));
        const want = fileProblem(fileFields);
        assert.equal(got.reason, reason, name);
        assert.equal(got.message, want.message, name);
        assert.equal(got.key, want.key, name);
      });
    }
    const blank = refusal(await editCard(board, { number: card.number }, { epic: " " }, opts));
    assert.equal(blank.message, `"epic" is the string " "; it must be a non-blank string (leave it out for none)`);
  } finally {
    await board.close();
  }
});

test("a stored field the preset no longer declares does not block a title edit", async () => {
  const { board } = await setup();
  try {
    const card = (await add(board, "Card", { fields: [{ name: "dropped", value: "x" }] })).card;
    const result = ok(await editCard(board, { number: card.number }, { title: "Renamed" }, { actor: ACTOR, cardFields: DECLARED }));
    assert.equal(result.kind, "updated");
    assert.deepEqual(fieldsOf(await board.getFields(card.cardId)), [{ name: "dropped", type: "text", value: "x" }]);
  } finally {
    await board.close();
  }
});

test("no-card, the deleted-card wording, has-card-file, and the archived note", async () => {
  const { project, board } = await setup();
  try {
    assert.deepEqual(refusal(await editCard(board, { number: 9 }, { title: "x" }, { actor: ACTOR })), {
      reason: "no-card",
      message: "no card 9 on the board",
    });
    assert.equal(refusal(await editCard(board, { cardId: cid(9) }, { title: "x" }, { actor: ACTOR })).message, `no card ${cid(9)} on the board`);
    const gone = (await add(board, "Gone")).card;
    await board.write((tx) => tx.deleteCard(gone.cardId, { actor: "test" }));
    for (const ref of [{ number: gone.number }, { cardId: gone.cardId }]) {
      assert.deepEqual(refusal(await editCard(board, ref, { title: "x" }, { actor: ACTOR })), {
        reason: "no-card",
        message: `card ${gone.number} was deleted from this board`,
      });
    }

    const filed = (await add(board, "Filed")).card;
    const other = (await add(board, "Other")).card;
    const dir = cardsDir(project);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${filed.cardId}.toml`), `id = "${filed.cardId}"\ntitle = "Filed"\n`);
    await assertWritesNothing(board, [filed.cardId, other.cardId], async () => {
      assert.deepEqual(refusal(await editCard(board, { number: filed.number }, { title: "x" }, { actor: ACTOR, cardsDir: dir })), {
        reason: "has-card-file",
        message: `card ${filed.number} has a card file, .nexus/transit/cards/${filed.cardId}.toml, and its next import would undo this change; change the file instead`,
      });
      assert.equal(
        refusal(await changeDependency(board, { number: filed.number }, { op: "add", on: { cardId: other.cardId } }, { actor: ACTOR, cardsDir: dir })).reason,
        "has-card-file",
      );
    });
    // Without cardsDir the guard is off.
    assert.equal(ok(await editCard(board, { number: filed.number }, { title: "x" }, { actor: ACTOR })).kind, "updated");

    const archived = (await add(board, "Archived")).card;
    await board.write((tx) => tx.archiveCard(archived.cardId));
    const result = ok(await editCard(board, { number: archived.number }, { title: "Still archived" }, { actor: ACTOR }));
    assert.equal(result.kind, "updated");
    assert.deepEqual(result.notes, [`card ${archived.number} is archived; this change does not restore it`]);
    assert.notEqual(result.card.archivedAt, null);
  } finally {
    await board.close();
  }
});

test("changeDependency: add, rm, idempotent unchanged with no commit, self edge, cycle, missing target", async () => {
  const { board } = await setup();
  try {
    const [a, b, c] = [(await add(board, "A")).card, (await add(board, "B")).card, (await add(board, "C")).card];
    const opts = { actor: ACTOR };
    let before = commits(board);
    const added = ok(await changeDependency(board, { number: a.number }, { op: "add", on: { number: b.number } }, opts));
    assert.equal(added.kind, "updated");
    assert.deepEqual((added as Extract<AuthoringResult, { kind: "updated" }>).changed, ["depends_on"]);
    assert.deepEqual(added.card.dependsOn, [b.cardId]);
    assert.equal(commits(board), ++before);
    const event = (await board.listEvents({ cardId: a.cardId })).at(-1)!;
    assert.deepEqual(event.payload, { source: "command", command: "dep add", actor: ACTOR, changed: ["depends_on"] });

    await assertWritesNothing(board, [a.cardId, b.cardId], async () => {
      const again = ok(await changeDependency(board, { number: a.number }, { op: "add", on: { cardId: b.cardId } }, opts));
      assert.equal(again.kind, "unchanged");
      assert.deepEqual(again.notes, [`card ${a.number} already depends on card ${b.number}`]);
      const self = refusal(await changeDependency(board, { number: a.number }, { op: "add", on: { number: a.number } }, opts));
      assert.deepEqual(self, { reason: "bad-value", key: "depends_on", message: `"depends_on" names the card's own id ${a.cardId}` });
      const back = refusal(await changeDependency(board, { number: b.number }, { op: "add", on: { number: a.number } }, opts));
      assert.deepEqual(back, {
        reason: "dependency-cycle",
        key: "depends_on",
        message: `"depends_on" would close a cycle: card ${b.number} → card ${a.number} → card ${b.number}; a card cannot wait on itself`,
      });
      const missing = refusal(await changeDependency(board, { number: a.number }, { op: "add", on: { number: 42 } }, opts));
      assert.deepEqual(missing, { reason: "no-card", message: "no card 42 on the board" });
      const missingSource = refusal(await changeDependency(board, { number: 42 }, { op: "add", on: { number: a.number } }, opts));
      assert.equal(missingSource.reason, "no-card");
    });

    // A longer cycle: A → B → C, then C → A.
    ok(await changeDependency(board, { number: b.number }, { op: "add", on: { number: c.number } }, opts));
    const long = refusal(await changeDependency(board, { number: c.number }, { op: "add", on: { number: a.number } }, opts));
    assert.equal(
      long.message,
      `"depends_on" would close a cycle: card ${c.number} → card ${a.number} → card ${b.number} → card ${c.number}; a card cannot wait on itself`,
    );

    before = commits(board);
    const removed = ok(await changeDependency(board, { number: a.number }, { op: "rm", on: { number: b.number } }, opts));
    assert.equal(removed.kind, "updated");
    assert.deepEqual(removed.card.dependsOn, []);
    assert.equal(commits(board), ++before);
    assert.deepEqual((await board.listEvents({ cardId: a.cardId })).at(-1)!.payload, {
      source: "command",
      command: "dep rm",
      actor: ACTOR,
      changed: ["depends_on"],
    });
    await assertWritesNothing(board, [a.cardId], async () => {
      const gone = ok(await changeDependency(board, { number: a.number }, { op: "rm", on: { number: b.number } }, opts));
      assert.equal(gone.kind, "unchanged");
      assert.deepEqual(gone.notes, [`card ${a.number} does not depend on card ${b.number}`]);
    });
  } finally {
    await board.close();
  }
});

test("an update of a running card is written at once, with the in-flight note", async () => {
  const { board } = await setup();
  try {
    const card = (await add(board, "Running")).card;
    plantLease(board.paths.leaseFile, {
      cardId: card.cardId,
      track: "Backlog",
      daemonId: "dmn_test",
      fence: 1,
      acquiredAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
      sessionId: "ses_1",
    });
    const result = ok(await editCard(board, { number: card.number }, { title: "Changed mid-run" }, { actor: ACTOR }));
    assert.equal(result.kind, "updated");
    assert.equal(result.card.running, true);
    assert.equal(result.card.title, "Changed mid-run");
    assert.deepEqual(result.notes, [
      `card ${card.number} is running; the run in flight keeps what it was briefed with, and the card's next stage reads the new values`,
    ]);
  } finally {
    await board.close();
  }
});
