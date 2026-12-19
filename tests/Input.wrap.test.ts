// The input lays out its rows with the transcript's wrapper: between words,
// the space a row broke at ending the upper row. The cursor, Up/Down and a
// click follow a word that moved down. Keys go through parseKey. No terminal.
import { test } from "node:test";
import assert from "node:assert/strict";

import { Input, layoutRows } from "../src/tui/components/Input.js";
import { parseKey } from "../src/tui/keys.js";
import { visibleWidth } from "../src/tui/index.js";

const UP = "\x1b[A";
const LEFT = "\x1b[D";
const END = "\x1b[F";

function focused(value?: string): Input {
  const input = new Input();
  input.focused = true;
  if (value !== undefined) input.setValue(value);
  return input;
}

function press(input: Input, raw: string, times = 1): void {
  for (let i = 0; i < times; i++) input.handleInput(parseKey(raw));
}

function type(input: Input, text: string): void {
  for (const ch of text) input.handleInput(parseKey(ch));
}

test("layoutRows breaks between words, the break space ending the upper row", () => {
  assert.deepEqual(layoutRows("hello world", 9), [{ start: 0, end: 6 }, { start: 6, end: 11 }]);
});

test("a word that does not fit moves down whole", () => {
  const input = focused("hello world");
  assert.deepEqual(input.render(14), ["  › hello ", "    world█"]);
});

test("Left walks back through the moved word, then onto the break space", () => {
  const input = focused("hello world");
  press(input, LEFT, 5);
  assert.deepEqual(input.render(14), ["  › hello ", "    █world"]);
  press(input, LEFT);
  assert.deepEqual(input.render(14), ["  › hello█ ", "    world"]);
});

test("Up from the end lands after the upper row's last letter", () => {
  const input = focused("hello world");
  input.render(14);
  press(input, END);
  press(input, UP);
  assert.deepEqual(input.render(14), ["  › hello█ ", "    world"]);
});

test("typing the letter that pushes a word down leaves the cursor after it", () => {
  const input = focused();
  type(input, "hello wor");
  assert.deepEqual(input.render(14), ["  › hello wor", "    █"]);
  type(input, "l");
  assert.deepEqual(input.render(14), ["  › hello ", "    worl█"]);
});

test("a click lands on the letter drawn there, and past a wrapping row after its last letter", () => {
  const input = focused("hello world");
  input.render(14);
  assert.equal(input.clickAt(1, 6), true);
  assert.deepEqual(input.render(14), ["  › hello ", "    wo█rld"]);
  assert.equal(input.clickAt(0, 13), true);
  assert.deepEqual(input.render(14), ["  › hello█ ", "    world"]);
});

test("break spaces running past the row are left out of the drawing, never the cursor", () => {
  const input = focused("hello" + " ".repeat(10) + "world");
  const rows = input.render(14);
  for (const row of rows) assert.ok(visibleWidth(row) <= 14, JSON.stringify(row));
  // The cursor on the last break space shows in the row's last column.
  press(input, LEFT, 6);
  const drawn = input.render(14);
  assert.ok(drawn[0].includes("█"), JSON.stringify(drawn));
  assert.ok(visibleWidth(drawn[0]) <= 14, JSON.stringify(drawn[0]));
});

test("a tab is one cell and not a break", () => {
  assert.deepEqual(layoutRows("ab\tcdefghij", 5), [
    { start: 0, end: 5 },
    { start: 5, end: 10 },
    { start: 10, end: 11 },
  ]);
});
