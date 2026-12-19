import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { formatFindings, scanForClockSql, scanForSql } from "./support/sqlScan.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BOARD_DIR = "src/transit/board";

function tree(files: Record<string, string>): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-nosql-test-")));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  return root;
}

test("no SQL and no SQLite binding in src/ outside src/transit/board/", () => {
  const findings = scanForSql(repoRoot, { allowDir: BOARD_DIR });
  assert.equal(findings.length, 0, `SQL or a SQLite binding outside ${BOARD_DIR}/:\n${formatFindings(findings)}`);
});

test("control: a SQL literal and a binding import outside the board module are found", () => {
  const root = tree({
    "src/x.ts": 'export const q = "SELECT card_id FROM cards";\n',
    "src/y.ts": 'import Database from "better-sqlite3";\nexport default Database;\n',
    "src/z.ts": 'export const load = () => import("node:sqlite");\nexport const t = (s: string) => `DELETE FROM ${s} WHERE 1`;\n',
  });
  const findings = scanForSql(root, { allowDir: BOARD_DIR });
  assert.deepEqual(
    findings.filter((f) => f.file !== path.join("src", "z.ts")),
    [
      { file: path.join("src", "x.ts"), line: 1, text: "SELECT card_id FROM cards", rule: "sql-literal" },
      { file: path.join("src", "y.ts"), line: 1, text: "better-sqlite3", rule: "binding-import" },
    ],
  );
  assert.deepEqual(
    findings.filter((f) => f.file === path.join("src", "z.ts")).map((f) => [f.line, f.rule]),
    [[1, "binding-import"], [2, "sql-literal"]],
  );
});

test("control: the same code inside the board module, and SQL in comments, are not findings", () => {
  const root = tree({
    "src/transit/board/x.ts": 'export const q = "SELECT card_id FROM cards";\n',
    "src/transit/board/y.ts": 'import Database from "better-sqlite3";\nexport default Database;\n',
    "src/c.ts": "// SELECT * FROM cards\n/* INSERT INTO cards VALUES (1) */\nexport const n = 1;\n",
    "src/prose.ts": 'export const m = "select a card from the list, then update the board";\n',
  });
  assert.deepEqual(scanForSql(root, { allowDir: BOARD_DIR }), []);
});

test("control: a doltlite import, or a resolve of it, outside the board module is a binding-import; inside it is allowed", () => {
  const files = {
    "src/y.ts": 'import { DatabaseSync } from "@dolthub/doltlite";\nexport default DatabaseSync;\n',
    "src/w.ts": 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nexport const p = require.resolve("@dolthub/doltlite/package.json");\n',
  };
  assert.deepEqual(scanForSql(tree(files), { allowDir: BOARD_DIR }), [
    { file: path.join("src", "w.ts"), line: 3, text: "@dolthub/doltlite/package.json", rule: "binding-import" },
    { file: path.join("src", "y.ts"), line: 1, text: "@dolthub/doltlite", rule: "binding-import" },
  ]);
  const inside = Object.fromEntries(Object.entries(files).map(([rel, body]) => [rel.replace("src/", `${BOARD_DIR}/`), body]));
  assert.deepEqual(scanForSql(tree(inside), { allowDir: BOARD_DIR }), []);
});

test("nothing under src/transit/board/ ATTACHes one board file to the other (D-4)", () => {
  // SQL keywords are written upper-case here; a method named attach is not SQL.
  const dir = path.join(repoRoot, BOARD_DIR);
  const hits = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".ts"))
    .flatMap((name) =>
      fs
        .readFileSync(path.join(dir, name), "utf8")
        .split("\n")
        .map((text, i) => ({ name, line: i + 1, text }))
        .filter(({ text }) => /\bATTACH\b/.test(text)),
    );
  assert.deepEqual(hits, []);
});

test("no SQL in the board module reads the database clock (D6)", () => {
  const findings = scanForClockSql(path.join(repoRoot, BOARD_DIR));
  assert.equal(findings.length, 0, `database clock in board SQL:\n${formatFindings(findings)}`);
});

test("control: a literal that reads the database clock is found", () => {
  const root = tree({ "board/q.ts": "export const q = \"SELECT datetime('now')\";\n" });
  const findings = scanForClockSql(path.join(root, "board"));
  assert.equal(findings.length, 1);
  assert.equal(findings[0].line, 1);
});
