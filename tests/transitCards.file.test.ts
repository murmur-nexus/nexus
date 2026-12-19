import { test } from "node:test";
import assert from "node:assert/strict";

import { parse, TomlDate } from "smol-toml";

import {
  CARD_ID_PATTERN,
  LEGACY_ID_PATTERN,
  REFUSED_CARD_FILE_KEYS,
  RESERVED_FIELD_NAMES,
  canonicalUnknownKeys,
  formatCardFileProblem,
  parseCardFile,
  type CardFileDocument,
  type CardFileProblem,
} from "../src/transit/cards/index.js";
import { cid, lid } from "./support/cardFiles.js";

const DIR = "/p/.nexus/transit/cards";
const A = cid(1);
const B = cid(2);

function at(id: string): string {
  return `${DIR}/${id}.toml`;
}

function ok(text: string, id = A): CardFileDocument {
  const result = parseCardFile(at(id), text);
  if (!result.ok) assert.fail(`expected a document, got ${formatCardFileProblem(result.problem)}`);
  return result.doc;
}

function problem(text: string, file = at(A)): CardFileProblem {
  const result = parseCardFile(file, text);
  if (result.ok) assert.fail(`expected a problem for:\n${text}`);
  assert.equal(result.problem.path, file);
  assert.ok(!result.problem.message.includes("\n"), "a problem message is one line");
  return result.problem;
}

const head = (id = A) => `id = "${id}"\ntitle = "A card"\n`;

test("a minimal file parses to its authored document", () => {
  const doc = ok(head());
  assert.deepEqual({ ...doc, sha256: "" }, {
    path: at(A),
    sha256: "",
    declaredId: A,
    idKind: "card",
    title: "A card",
    epic: null,
    dependsOn: [],
    fields: [],
    stage: null,
    position: null,
    unknownKeysToml: null,
  });
  assert.match(doc.sha256, /^[0-9a-f]{64}$/);
  const given = parseCardFile(at(A), head(), { sha256: "abc" });
  assert.ok(given.ok && given.doc.sha256 === "abc");
});

test("a full file: epic, depends_on in file order, stage, position, fields sorted by name", () => {
  const doc = ok(
    `${head()}epic = "transit-4a"\ndepends_on = ["${lid(9)}", "${B}"]\nstage = "Design"\nposition = 2048\n` +
      `[fields]\nzeta = "z"\nalpha = 2\n`,
  );
  assert.equal(doc.epic, "transit-4a");
  assert.deepEqual(doc.dependsOn, [lid(9), B]);
  assert.equal(doc.stage, "Design");
  assert.equal(doc.position, 2048);
  assert.deepEqual(doc.fields.map((f) => f.name), ["alpha", "zeta"]);
});

test("toml-syntax names the line and column", () => {
  const p = problem(`id = "${A}"\ntitle = "unfinished`);
  assert.equal(p.reason, "toml-syntax");
  assert.equal(p.line, 2);
  assert.equal(typeof p.column, "number");
  assert.match(p.message, /^not valid TOML at line 2, column \d+: unfinished string$/);
  assert.equal(formatCardFileProblem(p), `${at(A)}: ${p.message}`);

  const dup = problem(`${head()}title = "again"\n`);
  assert.equal(dup.reason, "toml-syntax");
  assert.equal(dup.line, 3);
});

test("every refused key, and phase, refuses the whole file and names the key", () => {
  assert.ok(REFUSED_CARD_FILE_KEYS.size >= 23);
  for (const [key, reason] of REFUSED_CARD_FILE_KEYS) {
    const p = problem(`${head()}epic = "e"\n${key} = "x"\n`);
    assert.equal(p.reason, "produced-field", key);
    assert.equal(p.key, key);
    assert.ok(p.message.startsWith(`"${key}" is ${reason}; `), p.message);
  }
  const legacy = problem(`${head()}phase = "Work"\n`);
  assert.equal(legacy.reason, "legacy-key");
  assert.equal(legacy.key, "phase");
  assert.equal(legacy.message, `"phase" is the old Transit app's key; a Transit card file names its stage with "stage"`);
  // As a table, and ahead of every later check (here: a bad id and no title).
  const table = problem(`id = "nope"\n[[deliverables]]\nname = "x"\n`);
  assert.equal(table.reason, "produced-field");
  assert.equal(table.key, "deliverables");
});

test("the id: crd_ v7 and lowercase v4 UUIDs pass; uppercase UUIDs, non-v7 crd_ ids and anything else are bad-id", () => {
  assert.equal(ok(head(A)).idKind, "card");
  const legacy = ok(head(lid(1)), lid(1));
  assert.equal(legacy.idKind, "legacy");
  assert.equal(legacy.declaredId, lid(1));
  assert.match(lid(1), LEGACY_ID_PATTERN);
  assert.match(A, CARD_ID_PATTERN);

  const upper = lid(1).toUpperCase();
  const p1 = problem(head(upper), at(upper));
  assert.equal(p1.reason, "bad-id");
  assert.match(p1.message, /lowercase/);
  const v4crd = "crd_0192a4b8c9d04abc8000000000000001";
  assert.equal(problem(head(v4crd), at(v4crd)).reason, "bad-id");
  assert.equal(problem(`id = 7\ntitle = "x"\n`).reason, "bad-id");
  assert.equal(problem(`title = "x"\n`).reason, "missing-id");
});

test("id-mismatch names the file the id needs", () => {
  const p = problem(head(A), `${DIR}/not-its-id.toml`);
  assert.equal(p.reason, "id-mismatch");
  assert.match(p.message, new RegExp(`"${A}\\.toml"`));
  assert.equal(problem(head(A), at(B)).reason, "id-mismatch");
});

test("missing-title: absent or blank; a non-string title is bad-value", () => {
  assert.equal(problem(`id = "${A}"\n`).reason, "missing-title");
  assert.equal(problem(`id = "${A}"\ntitle = "   "\n`).reason, "missing-title");
  assert.equal(problem(`id = "${A}"\ntitle = 3\n`).reason, "bad-value");
});

test("checks run in order: syntax, refused keys, id, file name, title, values", () => {
  assert.equal(problem(`status = "x"\nid = "bad"\n`).reason, "produced-field");
  assert.equal(problem(`id = "bad"\n`, `${DIR}/x.toml`).reason, "bad-id");
  assert.equal(problem(`id = "${A}"\n`, `${DIR}/x.toml`).reason, "id-mismatch");
  assert.equal(problem(`id = "${A}"\nepic = 3\n`).reason, "missing-title");
});

test("[fields] plain forms infer text, number and date", () => {
  const doc = ok(`${head()}[fields]\nnote = "hi"\ncount = 3\nratio = 1.0\nhalf = 0.5\ndue = 2026-11-01\n`);
  assert.deepEqual(doc.fields, [
    { name: "count", type: "number", value: "3" },
    { name: "due", type: "date", value: "2026-11-01" },
    { name: "half", type: "number", value: "0.5" },
    { name: "note", type: "text", value: "hi" },
    { name: "ratio", type: "number", value: "1.0" },
  ]);
});

test("[fields] typed forms, including one with no value", () => {
  const doc = ok(
    `${head()}[fields]\n` +
      `spec = { type = "url", value = "https://example.com/spec" }\n` +
      `doc = { type = "file", value = "docs/a.md" }\n` +
      `size = { type = "select", value = "L" }\n` +
      `when = { type = "date", value = "2024-02-29" }\n` +
      `then = { type = "date", value = 2026-01-31 }\n` +
      `n = { type = "number", value = 7 }\n` +
      `blank = { type = "text" }\n` +
      `[fields.sub]\ntype = "text"\nvalue = "as a sub-table"\n`,
  );
  assert.deepEqual(doc.fields, [
    { name: "blank", type: "text", value: null },
    { name: "doc", type: "file", value: "docs/a.md" },
    { name: "n", type: "number", value: "7" },
    { name: "size", type: "select", value: "L" },
    { name: "spec", type: "url", value: "https://example.com/spec" },
    { name: "sub", type: "text", value: "as a sub-table" },
    { name: "then", type: "date", value: "2026-01-31" },
    { name: "when", type: "date", value: "2024-02-29" },
  ]);
});

test("[fields] reserved names are refused", () => {
  for (const name of RESERVED_FIELD_NAMES) {
    const p = problem(`${head()}[fields]\n${name} = "x"\n`);
    assert.equal(p.reason, "reserved-field", name);
    assert.equal(p.key, `fields.${name}`);
  }
});

test("[fields] bad values", () => {
  const cases: [string, string][] = [
    ["boolean", `flag = true`],
    ["datetime", `at = 2026-11-01T10:00:00`],
    ["time", `at = 10:00:00`],
    ["inf", `n = inf`],
    ["nan", `n = nan`],
    ["array", `xs = [1, 2]`],
    ["bad URL", `u = { type = "url", value = "not a url" }`],
    ["relative URL", `u = { type = "url", value = "/spec" }`],
    ["impossible date", `d = { type = "date", value = "2026-02-30" }`],
    ["date-time as date", `d = { type = "date", value = 2026-11-01T00:00:00Z }`],
    ["extra key", `t = { type = "text", value = "x", note = "y" }`],
    ["no type", `t = { value = "x" }`],
    ["unknown type", `t = { type = "colour", value = "red" }`],
    ["blank file", `f = { type = "file", value = " " }`],
    ["number as string", `n = { type = "number", value = "3" }`],
    ["text as number", `t = { type = "text", value = 3 }`],
    ["bad name", `Bad = "x"`],
  ];
  for (const [what, line] of cases) {
    const p = problem(`${head()}[fields]\n${line}\n`);
    assert.equal(p.reason, "bad-value", what);
    assert.ok(p.key?.startsWith("fields."), what);
  }
  assert.equal(problem(`${head()}fields = "x"\n`).reason, "bad-value");
});

test("other values: epic, stage, position", () => {
  assert.equal(problem(`${head()}epic = ""\n`).reason, "bad-value");
  assert.equal(problem(`${head()}stage = 3\n`).reason, "bad-value");
  assert.equal(problem(`${head()}position = 1.5\n`).reason, "bad-value");
  assert.equal(problem(`${head()}position = 9007199254740992\n`).reason, "bad-value");
  assert.equal(ok(`${head()}position = -9007199254740991\n`).position, -9007199254740991);
});

test("depends_on: duplicates, the card's own id and malformed ids are bad-value", () => {
  assert.equal(problem(`${head()}depends_on = ["${B}", "${B}"]\n`).reason, "bad-value");
  assert.equal(problem(`${head()}depends_on = ["${A}"]\n`).reason, "bad-value");
  assert.equal(problem(`${head()}depends_on = ["nope"]\n`).reason, "bad-value");
  assert.equal(problem(`${head()}depends_on = "${B}"\n`).reason, "bad-value");
});

test("unknown keys: kept as canonical text, sorted, with every TOML type surviving parse → text → parse", () => {
  const doc = ok(
    `${head()}zz = 1\nratio = 1.0\nreview_by = 2026-11-01\nlabels = ["a", 2, 3.5]\n` +
      `[future_tool]\nmode = "fast"\nb = 2\na = 1\n[future_tool.nested]\nx = 2026-01-01\n`,
  );
  const text = doc.unknownKeysToml!;
  assert.ok(text.indexOf("labels") < text.indexOf("ratio") && text.indexOf("ratio") < text.indexOf("review_by"));
  assert.ok(text.indexOf("review_by") < text.indexOf("zz"));
  const back = parse(text, { integersAsBigInt: true }) as Record<string, any>;
  assert.equal(back.zz, 1n);
  assert.equal(back.ratio, 1);
  assert.ok(back.review_by instanceof TomlDate && back.review_by.isDate());
  assert.equal(back.review_by.toISOString(), "2026-11-01");
  assert.deepEqual(back.labels, ["a", 2n, 3.5]);
  assert.equal(back.future_tool.mode, "fast");
  assert.deepEqual(Object.keys(back.future_tool), ["a", "b", "mode", "nested"]);
  assert.equal(back.future_tool.nested.x.toISOString(), "2026-01-01");
  assert.match(text, /^ratio = 1\.0$/m);
  // Canonical: the same keys in another order, or re-canonicalised, give the same text.
  assert.equal(canonicalUnknownKeys(back), text);
  const reordered = ok(
    `${head()}labels = ["a", 2, 3.5]\nreview_by = 2026-11-01\nratio = 1.0\nzz = 1\n` +
      `[future_tool]\na = 1\nmode = "fast"\nb = 2\n[future_tool.nested]\nx = 2026-01-01\n`,
  );
  assert.equal(reordered.unknownKeysToml, text);
  assert.equal(ok(`${head()}`).unknownKeysToml, null);
});
