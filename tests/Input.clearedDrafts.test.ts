// Thrown-away drafts: discard() keeps them, and Up on the empty prompt walks
// back through them, newest first.
import { test } from "node:test";
import assert from "node:assert/strict";

import { Input, CLEARED_DRAFTS_LIMIT } from "../src/tui/components/Input.js";
import { parseKey } from "../src/tui/keys.js";
import { stripAnsi } from "../src/tui/index.js";

const UP = "\x1b[A";
const DOWN = "\x1b[B";

function make(): Input {
  const input = new Input();
  input.focused = true;
  return input;
}

function type(input: Input, text: string): void {
  for (const ch of text) input.handleInput(parseKey(ch));
}

function press(input: Input, key: string) {
  return input.handleInput(parseKey(key));
}

test("Up with no cleared drafts is left to the screen", () => {
  const input = make();
  assert.equal(press(input, UP), undefined);
  assert.equal(input.getValue(), "");
});

test("Up walks back through cleared drafts and Down returns to the empty prompt", () => {
  const input = make();
  type(input, "one");
  input.discard();
  type(input, "two");
  input.discard();
  const values: string[] = [];
  for (const key of [UP, UP, UP, DOWN, DOWN]) {
    assert.deepEqual(press(input, key), { consume: true });
    values.push(input.getValue());
  }
  assert.deepEqual(values, ["two", "one", "one", "two", ""]);
  assert.equal(press(input, DOWN), undefined, "Down after the recall ended is not the input's");
});

test("a recalled draft shows with the cursor at its end", () => {
  const input = make();
  type(input, "draft");
  input.discard();
  press(input, UP);
  assert.equal(stripAnsi(input.render(80)[0]), "  › draft█");
});

test(`the newest ${CLEARED_DRAFTS_LIMIT} cleared drafts are kept`, () => {
  const input = make();
  for (let i = 0; i <= CLEARED_DRAFTS_LIMIT; i++) {
    type(input, `d${i}`);
    input.discard();
  }
  const drafts = input.clearedDrafts();
  assert.equal(drafts.length, CLEARED_DRAFTS_LIMIT);
  assert.equal(drafts[0], `d${CLEARED_DRAFTS_LIMIT}`);
  assert.equal(drafts[drafts.length - 1], "d1");
});

test("discarding the same text again moves it to the front", () => {
  const input = make();
  for (const t of ["a", "b", "a"]) {
    type(input, t);
    input.discard();
  }
  assert.deepEqual(input.clearedDrafts(), ["a", "b"]);
});

test("Ctrl+Z after a recall puts back the empty prompt", () => {
  const input = make();
  type(input, "x");
  input.discard();
  press(input, UP);
  assert.equal(input.getValue(), "x");
  press(input, "\x1a");
  assert.equal(input.getValue(), "");
});

test("Ctrl+Z after a discard brings the text back", () => {
  const input = make();
  type(input, "x");
  input.discard();
  press(input, "\x1a");
  assert.equal(input.getValue(), "x");
});

test("a whitespace-only discard keeps no draft", () => {
  const input = make();
  type(input, "   ");
  input.discard();
  assert.deepEqual(input.clearedDrafts(), []);
});

test("Up on a non-empty value is left to the screen", () => {
  const input = make();
  type(input, "y");
  input.discard();
  type(input, "z");
  assert.equal(press(input, UP), undefined);
  assert.equal(input.getValue(), "z");
});

test("an edit ends the recall, so Up no longer steps through drafts", () => {
  const input = make();
  for (const t of ["one", "two"]) {
    type(input, t);
    input.discard();
  }
  press(input, UP);
  press(input, "\x1b[D"); // a cursor move keeps the recall
  assert.deepEqual(press(input, UP), { consume: true });
  assert.equal(input.getValue(), "one");
  type(input, "!");
  assert.equal(press(input, UP), undefined);
  assert.equal(input.getValue(), "one!");
});

test("clear() after a send keeps the drafts and offers nothing new", () => {
  const input = make();
  type(input, "kept");
  input.discard();
  type(input, "sent");
  input.clear();
  assert.deepEqual(input.clearedDrafts(), ["kept"]);
});

test("in a recalled draft of several lines Up moves up its rows before stepping to an older draft", () => {
  const input = make();
  type(input, "old");
  input.discard();
  type(input, "one");
  press(input, "\n");
  type(input, "two");
  input.discard();
  input.render(80);
  assert.deepEqual(press(input, UP), { consume: true });
  assert.equal(input.getValue(), "one\ntwo");
  assert.deepEqual(press(input, UP), { consume: true }, "moves to the first row");
  assert.equal(input.getValue(), "one\ntwo");
  assert.deepEqual(press(input, UP), { consume: true }, "from the first row, steps to the older draft");
  assert.equal(input.getValue(), "old");
  press(input, DOWN);
  assert.equal(input.getValue(), "one\ntwo");
  assert.deepEqual(press(input, DOWN), { consume: true }, "the cursor is on the last row, so Down steps on");
  assert.equal(input.getValue(), "");
});

test("on the empty prompt Up offers the cleared drafts first, then the sent prompts", () => {
  const input = make();
  input.setHistorySource(() => ["sent two", "sent one"]);
  type(input, "draft");
  input.discard();
  const seen: string[] = [];
  for (let i = 0; i < 4; i++) {
    press(input, UP);
    seen.push(input.getValue());
  }
  assert.deepEqual(seen, ["draft", "sent two", "sent one", "sent one"]);
  for (let i = 0; i < 3; i++) press(input, DOWN);
  assert.equal(input.getValue(), "");
  assert.equal(input.recalling, false);
});

test("Up on a typed prompt walks the sent prompts only", () => {
  const input = make();
  input.setHistorySource(() => ["sent"]);
  type(input, "gone");
  input.discard();
  type(input, "typed");
  press(input, UP);
  assert.equal(input.getValue(), "sent");
  assert.deepEqual(press(input, UP), { consume: true });
  assert.equal(input.getValue(), "sent", "the cleared draft is not offered");
});

test("Ctrl+Z after a recall from a typed prompt puts the typed text back; Down leaves nothing to undo", () => {
  const input = make();
  input.setHistorySource(() => ["sent"]);
  type(input, "typed");
  press(input, UP);
  assert.equal(input.getValue(), "sent");
  press(input, "\x1a");
  assert.equal(input.getValue(), "typed");
  assert.equal(stripAnsi(input.render(80)[0]), "  › typed█");

  const back = make();
  back.setHistorySource(() => ["sent"]);
  back.setValue("typed");
  press(back, UP);
  press(back, DOWN);
  assert.equal(back.getValue(), "typed");
  press(back, "\x1a");
  assert.equal(back.getValue(), "", "the one step left is the setValue");
});
