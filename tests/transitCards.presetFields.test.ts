import { test } from "node:test";
import assert from "node:assert/strict";

import { checkCardFields, parseCardFile, type CardFileDocument, type DeclaredCardField } from "../src/transit/cards/index.js";
import { cid } from "./support/cardFiles.js";

const PATH = `/cards/${cid(1)}.toml`;

const DECLARED: DeclaredCardField[] = [
  { name: "source_doc", type: "file", options: null },
  { name: "commit_type", type: "select", options: ["feat", "fix", "chore", "docs", "refactor", "test", "perf"] },
  { name: "estimate", type: "number", options: null },
];

function doc(fields: string | null): CardFileDocument {
  const text = `id = "${cid(1)}"\ntitle = "One"\n${fields === null ? "" : `[fields]\n${fields}\n`}`;
  const parsed = parseCardFile(PATH, text);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.problem.message);
  return parsed.doc;
}

test("an undeclared field names the declared ones, or says the preset declares none", () => {
  assert.deepEqual(checkCardFields(doc(`owner = "ann"`), DECLARED), {
    path: PATH,
    reason: "undeclared-field",
    key: "fields.owner",
    message:
      'field "owner" is not declared in the preset\'s card_fields (declared: source_doc, commit_type, estimate); declare it there, or remove it from the file',
  });
  assert.deepEqual(checkCardFields(doc(`owner = "ann"`), []), {
    path: PATH,
    reason: "undeclared-field",
    key: "fields.owner",
    message: 'field "owner" is not declared in the preset\'s card_fields (the preset declares none); declare it there, or remove it from the file',
  });
});

test("a type other than the declared one says what to write", () => {
  assert.deepEqual(checkCardFields(doc(`commit_type = "feat"`), DECLARED), {
    path: PATH,
    reason: "field-type-mismatch",
    key: "fields.commit_type",
    message:
      'field "commit_type" is declared as type "select" in the preset\'s card_fields, but the file gives it type "text"; write commit_type = { type = "select", value = … }',
  });
  assert.deepEqual(checkCardFields(doc(`source_doc = { type = "url", value = "https://x.test/" }`), DECLARED), {
    path: PATH,
    reason: "field-type-mismatch",
    key: "fields.source_doc",
    message:
      'field "source_doc" is declared as type "file" in the preset\'s card_fields, but the file gives it type "url"; write source_doc = { type = "file", value = … }',
  });
  assert.deepEqual(checkCardFields(doc(`estimate = "3"`), DECLARED), {
    path: PATH,
    reason: "field-type-mismatch",
    key: "fields.estimate",
    message:
      'field "estimate" is declared as type "number" in the preset\'s card_fields, but the file gives it type "text"; write estimate = { type = "number", value = … }',
  });
});

test("a select value outside the declared options lists them in declared order", () => {
  assert.deepEqual(checkCardFields(doc(`commit_type = { type = "select", value = "feature" }`), DECLARED), {
    path: PATH,
    reason: "field-not-an-option",
    key: "fields.commit_type",
    message:
      'field "commit_type" is "feature", which is not one of its options in the preset\'s card_fields: feat, fix, chore, docs, refactor, test, perf',
  });
});

test("matching, absent, empty and partial fields pass", () => {
  const all = [
    `source_doc = { type = "file", value = "docs/a.md" }`,
    `commit_type = { type = "select", value = "feat" }`,
    `estimate = 3`,
  ].join("\n");
  assert.equal(checkCardFields(doc(all), DECLARED), null);
  assert.equal(checkCardFields(doc(null), DECLARED), null);
  assert.equal(checkCardFields(doc(null), []), null);
  assert.equal(checkCardFields(doc(`commit_type = { type = "select" }`), DECLARED), null);
  assert.equal(checkCardFields(doc(`estimate = 2.5`), DECLARED), null);
});

test("with two bad fields, the first by name is reported", () => {
  const problem = checkCardFields(doc(`zeta = "z"\ncommit_type = { type = "select", value = "nope" }\nalpha = "a"`), DECLARED);
  assert.equal(problem?.key, "fields.alpha");
  assert.equal(problem?.reason, "undeclared-field");
});
