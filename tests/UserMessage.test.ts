import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { UserMessage } from "../src/components/UserMessage.js";

const BG = "\x1b[48;2;40;46;62m";
const RESET = "\x1b[0m";
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("UserMessage", () => {
  test("not refused: padding, the text rows, padding, a blank line", () => {
    const rows = new UserMessage("hello there").render(20);
    assert.deepEqual(rows, [
      BG + " ".repeat(20) + RESET,
      BG + "  \x1b[38;5;75m›\x1b[39m hello there     " + RESET,
      BG + " ".repeat(20) + RESET,
      "",
    ]);
    assert.deepEqual(new UserMessage("hello there", {}).render(20), rows);
    assert.deepEqual(new UserMessage("hello there", { refused: false }).render(20), rows);
  });

  test("refused: one red row inside the bar, after the text and before the bottom padding", () => {
    const plainRows = new UserMessage("hello there").render(40);
    const rows = new UserMessage("hello there", { refused: true }).render(40);
    assert.equal(rows.length, plainRows.length + 1);
    assert.deepEqual(rows.slice(0, 2), plainRows.slice(0, 2));
    assert.deepEqual(rows.slice(3), plainRows.slice(2));
    assert.ok(rows[2].startsWith(BG) && rows[2].endsWith(RESET), "inside the bar");
    assert.ok(rows[2].includes("\x1b[31m✗ refused: not delivered\x1b[39m"), JSON.stringify(rows[2]));
    assert.equal(plain(rows[2]), "    ✗ refused: not delivered".padEnd(40));
  });

  test("refused, with wrapped text: the mark follows the last text row", () => {
    const rows = new UserMessage("one two three four five six", { refused: true }).render(14).map(plain);
    const mark = rows.findIndex((r) => r.includes("✗ refused"));
    assert.ok(mark > 2, rows.join("\n"));
    assert.ok(rows[mark - 1].includes("six"), rows.join("\n"));
    assert.equal(rows[mark + 1].trim(), "");
  });
});
