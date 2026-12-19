import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { renderMarkdown } from "../src/renderMarkdown.js";
import { stripAnsi, visibleWidth } from "../src/tui/index.js";

describe("renderMarkdown", () => {
  test("heading", () => {
    assert.deepStrictEqual(renderMarkdown("# Title", 40), ["\x1b[1m\x1b[4mTitle\x1b[0m"]);
  });

  test("a deeper heading is styled, not left showing its hashes", () => {
    assert.deepStrictEqual(renderMarkdown("### Summary\n\nBody", 40), ["\x1b[1mSummary\x1b[0m", "", "Body"]);
  });

  test("bold and italic text", () => {
    assert.deepStrictEqual(renderMarkdown("This is **bold** and *italic* text.", 40), [
      "This is \x1b[1mbold\x1b[22m and \x1b[3mitalic\x1b[23m text.",
    ]);
  });

  test("fenced code block", () => {
    assert.deepStrictEqual(renderMarkdown("```js\nconst x = 1;\n```", 40), [
      "\x1b[2m╭ js\x1b[0m",
      "\x1b[2m│\x1b[0m const x = 1;",
    ]);
  });

  test("unordered list", () => {
    assert.deepStrictEqual(renderMarkdown("- one\n- two", 40), ["  • one", "  • two"]);
  });

  test("ordered list", () => {
    assert.deepStrictEqual(renderMarkdown("1. first\n2. second", 40), [
      "  1. first",
      "  2. second",
    ]);
  });

  test("table", () => {
    assert.deepStrictEqual(renderMarkdown("| A | B |\n| --- | --- |\n| 1 | 2 |", 40), [
      "\x1b[1mA\x1b[22m \x1b[2m│\x1b[0m \x1b[1mB\x1b[22m",
      "\x1b[2m──┼──\x1b[0m",
      "1 \x1b[2m│\x1b[0m 2",
    ]);
  });

  test("HTML entities are decoded", () => {
    assert.deepStrictEqual(renderMarkdown("Fish & chips, it's great: &lt;tag&gt;", 40), [
      "Fish & chips, it's great: <tag>",
    ]);
  });
});

/** The display columns at which `glyph` sits in a plain line. */
function columnsOf(line: string, glyph: string): number[] {
  const cols: number[] = [];
  let col = 0;
  for (const ch of line) {
    if (ch === glyph) cols.push(col);
    col += visibleWidth(ch);
  }
  return cols;
}

describe("renderMarkdown tables", () => {
  test("every cell is padded to its column, so the separators line up from header to last row", () => {
    const lines = renderMarkdown("| Name | Size |\n| --- | --- |\n| a.txt | 12 |\n| instructions.md | 3400 |", 60);
    assert.deepStrictEqual(lines.map(stripAnsi), [
      "Name            │ Size",
      "────────────────┼─────",
      "a.txt           │ 12",
      "instructions.md │ 3400",
    ]);
    assert.ok(lines[0]!.includes("\x1b[1mName\x1b[22m") && lines[0]!.includes("\x1b[1mSize\x1b[22m"), "header cells are bold");
    assert.ok(lines[1]!.startsWith("\x1b[2m") && lines[1]!.endsWith("\x1b[0m"), "the rule is dim");
    for (const l of [lines[0]!, lines[2]!, lines[3]!]) assert.ok(l.includes("\x1b[2m│\x1b[0m"), "separators are dim");
    assert.equal(columnsOf(stripAnsi(lines[1]!), "┼")[0], 16);
    for (const l of [lines[0]!, lines[2]!, lines[3]!]) assert.deepStrictEqual(columnsOf(stripAnsi(l), "│"), [16]);
  });

  test("a right-aligned column pads on the left, a centred one splits the padding, and no line ends in a space", () => {
    const lines = renderMarkdown("| Item | Count |\n| :--- | ---: |\n| apples | 7 |\n| pears | 1200 |", 60).map(stripAnsi);
    assert.deepStrictEqual(lines, [
      "Item   │ Count",
      "───────┼──────",
      "apples │     7",
      "pears  │  1200",
    ]);
    for (const l of lines) assert.ok(!l.endsWith(" "), `no trailing space: ${JSON.stringify(l)}`);

    const centred = renderMarkdown("| Mid | Last |\n| :---: | --- |\n| a | x |\n| abcd | y |", 60).map(stripAnsi);
    assert.deepStrictEqual(centred, [
      "Mid  │ Last",
      "─────┼─────",
      " a   │ x",
      "abcd │ y",
    ]);
  });

  test("a table too wide for the terminal wraps its cells inside their columns", () => {
    const sentence =
      "This description is long enough that it can never fit beside the other two columns on a narrow screen at all ok.";
    assert.equal(sentence.length >= 110, true);
    const md = `| Name | Size | Description |\n| --- | --- | --- |\n| a.txt | 12 | ${sentence} |`;
    const lines = renderMarkdown(md, 50);
    for (const l of lines) assert.ok(visibleWidth(l) <= 50, `fits 50: ${JSON.stringify(stripAnsi(l))}`);
    const plain = lines.map(stripAnsi);
    const headerCols = columnsOf(plain[0]!, "│");
    assert.equal(headerCols.length, 2);
    // The header's last cell is not right-padded, so the table's width is its widest line.
    assert.equal(visibleWidth(plain[1]!), Math.max(...lines.map((l) => visibleWidth(l))), "the rule is as wide as the table");
    assert.deepStrictEqual(columnsOf(plain[1]!, "┼"), headerCols);
    const body = plain.slice(2);
    assert.ok(body.length > 1, "the row grew taller");
    for (const l of body) assert.deepStrictEqual(columnsOf(l, "│"), headerCols);
    // The short columns keep their natural widths: "Name"/"a.txt" is 5, "Size" is 4.
    assert.deepStrictEqual(headerCols, [6, 13]);
    const last = body.map((l) => l.slice(headerCols[1]! + 2).trim()).filter((s) => s !== "");
    assert.equal(last.join(" "), sentence);
  });

  test("a word longer than its column is cut into pieces no wider than the column", () => {
    const word = "x".repeat(80);
    const lines = renderMarkdown(`| Name | Blob |\n| --- | --- |\n| a | ${word} |`, 40).map(stripAnsi);
    const sep = columnsOf(lines[0]!, "│")[0]!;
    const colWidth = 40 - sep - 2;
    const pieces = lines.slice(2).map((l) => {
      assert.equal(columnsOf(l, "│")[0], sep);
      return l.slice(sep + 2);
    });
    for (const p of pieces) assert.ok(p.length <= colWidth, `piece ${p.length} ≤ ${colWidth}`);
    assert.equal(pieces.join(""), word);
  });

  test("a terminal too narrow for the columns prints each row as Header: value lines", () => {
    const md =
      "| One | Two | Three | Four | Five |\n| --- | --- | --- | --- | --- |\n" +
      "| a | b | c | d | e |\n| f | g | h | i | j |";
    const lines = renderMarkdown(md, 20);
    for (const l of lines) {
      assert.ok(!l.includes("│") && !l.includes("┼"), "no grid glyphs");
      assert.ok(visibleWidth(l) <= 20);
    }
    assert.ok(lines[0]!.startsWith("\x1b[1mOne\x1b[22m: "), "the header is bold");
    assert.deepStrictEqual(lines.map(stripAnsi), [
      "One: a", "Two: b", "Three: c", "Four: d", "Five: e",
      "",
      "One: f", "Two: g", "Three: h", "Four: i", "Five: j",
    ]);
  });

  test("a row with fewer cells than the header gets empty cells", () => {
    const lines = renderMarkdown("| A | B | C |\n| --- | --- | --- |\n| 1 |", 40).map(stripAnsi);
    assert.equal(lines[2], "1 │   │");
  });
});
