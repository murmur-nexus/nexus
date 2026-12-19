// e2d268f5: a board tool field of type cards, fields or names also takes its
// value as JSON text of that shape, decoded once and checked as the decoded
// value; text that is not JSON, or decodes to the wrong shape, is bad-input and
// writes nothing. Through the real server, as the relay calls it.
import { test, after } from "node:test";
import assert from "node:assert/strict";

import { openBoard } from "../src/transit/board/index.js";
import { boardToolActor } from "../src/transit/boardTool/call.js";
import { JSON_TEXT_FIELD_TYPES, checkInput } from "../src/transit/boardTool/input.js";
import { findVerb } from "../src/transit/boardTool/verbs.js";
import { SES, boardCounts, cardIdOf, contentFileOf, runJson, serve, type Served } from "./support/boardTool.js";
import { doltLog } from "./support/transitBoard.js";
import { makeRunProject, seedCards } from "./support/transitRun.js";

const ACTOR = (command: string) => boardToolActor("ops-1", SES, command);
const FIELDS_TEXT = '{"kind":"child","slice":"S2"}';

const servers: Served[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

async function served(dir: string): Promise<Served> {
  const s = await serve(dir);
  servers.push(s);
  return s;
}

/** Backlog → Build → Done, nothing running; card 1 in Build; text card fields kind, slice and notes. */
async function project(): Promise<string> {
  const p = makeRunProject({
    stages: [
      { name: "Backlog", roster: null },
      { name: "Build", roster: null },
      { name: "Done", roster: null },
    ],
    workspace: "none",
    cardFields: ["kind", "slice", "notes"],
  });
  const board = await openBoard({ projectDir: p.dir });
  try {
    await seedCards(board, [{ title: "one", stage: "Build" }]);
  } finally {
    await board.close();
  }
  return p.dir;
}

interface Shown {
  card: { number: number; dependsOn: string[] };
  fields: { name: string; value: unknown }[];
}

async function shown(dir: string, n: number): Promise<Shown> {
  return (await runJson(dir, ["show", String(n), "--json"])) as Shown;
}

function fieldMap(s: Shown): Record<string, unknown> {
  return Object.fromEntries(s.fields.map((f) => [f.name, f.value]));
}

function assertOneLine(message: string): void {
  assert.ok(!message.includes("\n"), `not one line: ${JSON.stringify(message)}`);
}

/** Each input is refused as bad-input with a one-line message naming `field`, saying JSON, and writing nothing. */
async function assertRefused(s: Served, dir: string, grant: unknown, verb: string, cases: [string, Record<string, unknown>][]): Promise<string[]> {
  const counts = boardCounts(dir);
  const messages: string[] = [];
  for (const [field, input] of cases) {
    const answer = await s.call(grant, { verb, ...input });
    assert.ok(!answer.ok, JSON.stringify({ input, answer }));
    assert.equal(answer.error.code, "bad-input", JSON.stringify({ input, answer }));
    assertOneLine(answer.error.message);
    assert.ok(answer.error.message.startsWith(`nexus transit tool: ${verb}: ${field} `), answer.error.message);
    assert.ok(answer.error.message.includes("JSON"), answer.error.message);
    messages.push(answer.error.message);
  }
  assert.deepEqual(boardCounts(dir), counts);
  return messages;
}

test("S1: add with fields and dependsOn as JSON text makes the same card as an object and a list, one commit each by the capsule", async () => {
  const dir = await project();
  const s = await served(dir);
  const grant = { board: dir, verbs: ["read", "author"] };
  const contentFile = contentFileOf(dir);
  const card1 = await cardIdOf(dir, 1);

  const add = async (input: Record<string, unknown>): Promise<Shown> => {
    const commits = doltLog(contentFile).length;
    const answer = await s.call(grant, { verb: "add", title: "Child A", reason: "split", ...input });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.ok(answer.ok);
    assert.equal(answer.effect, "mutate");
    const log = doltLog(contentFile);
    assert.equal(log.length, commits + 1);
    assert.equal(log[0].committer, ACTOR("add"));
    return shown(dir, (answer.result as { card: { number: number } }).card.number);
  };

  const fromText = await add({ fields: FIELDS_TEXT, dependsOn: "[1]" });
  assert.equal(fieldMap(fromText).kind, "child");
  assert.equal(fieldMap(fromText).slice, "S2");
  assert.deepEqual(fromText.card.dependsOn, [card1]);

  const fromValues = await add({ fields: { kind: "child", slice: "S2" }, dependsOn: [1] });
  assert.deepEqual(fromValues.fields, fromText.fields);
  assert.deepEqual(fromValues.card.dependsOn, fromText.card.dependsOn);
});

test("S2: text that is not JSON is bad-input naming the field, and writes nothing", async () => {
  const dir = await project();
  const s = await served(dir);
  const grant = { board: dir, verbs: ["read", "author"] };
  const messages = await assertRefused(s, dir, grant, "add", [
    ["fields", { title: "t", fields: "{kind:child}", reason: "r" }],
    ["dependsOn", { title: "t", dependsOn: "[1", reason: "r" }],
    ["fields", { title: "t", fields: "", reason: "r" }],
  ]);
  assert.deepEqual(messages, [
    'nexus transit tool: add: fields is text that is not JSON; it must be an object of field name to text or number, or that as JSON text, got "{kind:child}"',
    'nexus transit tool: add: dependsOn is text that is not JSON; it must be a list of cards, or that as JSON text, got "[1"',
    'nexus transit tool: add: fields is text that is not JSON; it must be an object of field name to text or number, or that as JSON text, got ""',
  ]);
});

test("S3: JSON text of the wrong shape is bad-input naming the field, decoded once, and writes nothing", async () => {
  const dir = await project();
  const s = await served(dir);
  const grant = { board: dir, verbs: ["read", "author"] };
  const messages = await assertRefused(s, dir, grant, "add", [
    ["fields", { title: "t", fields: "[1]", reason: "r" }],
    ["fields", { title: "t", fields: JSON.stringify(JSON.stringify({ kind: "child" })), reason: "r" }],
    ["fields", { title: "t", fields: "{}", reason: "r" }],
    ["fields", { title: "t", fields: '{"kind":{"a":1}}', reason: "r" }],
    ["fields", { title: "t", fields: "null", reason: "r" }],
    ["dependsOn", { title: "t", dependsOn: '{"a":1}', reason: "r" }],
    ["dependsOn", { title: "t", dependsOn: "1", reason: "r" }],
    ["dependsOn", { title: "t", dependsOn: "[0]", reason: "r" }],
    ["dependsOn", { title: "t", dependsOn: '["--project=/tmp"]', reason: "r" }],
  ]);
  assert.equal(messages[0], "nexus transit tool: add: fields (given as JSON text) must be an object of field name to text or number, got [1]");
  assert.equal(messages[1], 'nexus transit tool: add: fields (given as JSON text) must be an object of field name to text or number, got "{\\"kind\\":\\"child\\"}"');
  assert.equal(messages[2], "nexus transit tool: add: fields (given as JSON text) names no field");
  assert.equal(messages[6], "nexus transit tool: add: dependsOn (given as JSON text) must be a list of cards, got 1");
  assert.equal(messages[8], 'nexus transit tool: add: dependsOn (given as JSON text) holds a card that is not one: "--project=/tmp" is not a crd_ id, a card number or a legacy id');
});

test("S4: an object and a list pass checkInput as they are; a non-string keeps its message; only cards, fields and names decode", () => {
  const add = findVerb("add")!;
  const checked = checkInput(add, { verb: "add", title: "t", fields: { kind: "child" }, dependsOn: [1, "2"], reason: "r" });
  assert.ok(checked.ok, JSON.stringify(checked));
  assert.deepEqual(checked.input.fields, { kind: "child" });
  assert.deepEqual(checked.input.dependsOn, [1, "2"]);

  const five = checkInput(add, { verb: "add", title: "t", fields: 5, reason: "r" });
  assert.ok(!five.ok);
  assert.equal(five.message, "nexus transit tool: add: fields must be an object of field name to text or number, got 5");

  assert.deepEqual([...JSON_TEXT_FIELD_TYPES].sort(), ["cards", "fields", "names"]);

  // A string field holding JSON text stays that text.
  const titled = checkInput(add, { verb: "add", title: "[1]", reason: "r" });
  assert.ok(titled.ok);
  assert.equal(titled.input.title, "[1]");

  const fromText = checkInput(add, { verb: "add", title: "t", fields: FIELDS_TEXT, dependsOn: '[1,"2"]', reason: "r" });
  assert.ok(fromText.ok, JSON.stringify(fromText));
  assert.deepEqual(fromText.input.fields, { kind: "child", slice: "S2" });
  assert.deepEqual(fromText.input.dependsOn, [1, "2"]);
});

test("S5: edit takes fields and unset as JSON text; dep's single card is never decoded", async () => {
  const dir = await project();
  const s = await served(dir);
  const grant = { board: dir, verbs: ["read", "author"] };

  const edited = await s.call(grant, { verb: "edit", card: 1, fields: '{"notes":"from text"}', reason: "note" });
  assert.equal(edited.ok, true, JSON.stringify(edited));
  assert.equal(fieldMap(await shown(dir, 1)).notes, "from text");

  const unset = await s.call(grant, { verb: "edit", card: 1, unset: '["notes"]', reason: "clear" });
  assert.equal(unset.ok, true, JSON.stringify(unset));
  assert.ok(!("notes" in fieldMap(await shown(dir, 1))));

  await assertRefused(s, dir, grant, "edit", [["fields", { card: 1, fields: "{bad", reason: "r" }]]);

  const added = await s.call(grant, { verb: "add", title: "two", reason: "r" });
  assert.ok(added.ok);
  const made = (added.result as { card: { number: number } }).card.number;
  const counts = boardCounts(dir);
  const dep = await s.call(grant, { verb: "dep", op: "add", card: made, on: "[1]", reason: "r" });
  assert.ok(!dep.ok);
  assert.equal(dep.error.code, "bad-input");
  assert.equal(dep.error.message, 'nexus transit tool: dep: on "[1]" is not a crd_ id, a card number or a legacy id');
  assert.deepEqual(boardCounts(dir), counts);
});
