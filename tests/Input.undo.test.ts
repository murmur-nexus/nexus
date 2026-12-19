// Undo and redo in the prompt input, driven by parsed key events: what one
// step is, which keys reach it, and that a restore brings back the cursor too.
import { test } from "node:test";
import assert from "node:assert/strict";

import { Input, UNDO_LIMIT } from "../src/tui/components/Input.js";
import { parseKey } from "../src/tui/keys.js";
import { stripAnsi } from "../src/tui/index.js";

const CTRL_Z = "\x1a";
const CTRL_Y = "\x19";
const CTRL_U = "\x15";
const CTRL_UNDERSCORE = "\x1f";
const BACKSPACE = "\x7f";
const LEFT = "\x1b[D";

function make(): Input {
  const input = new Input();
  input.focused = true;
  return input;
}

function press(input: Input, ...keys: string[]): void {
  for (const k of keys) input.handleInput(parseKey(k));
}

function type(input: Input, text: string): void {
  for (const ch of text) input.handleInput(parseKey(ch));
}

function row(input: Input): string {
  return stripAnsi(input.render(80)[0]);
}

test("Ctrl+_ undoes Ctrl+U and puts the cursor back where it was", () => {
  const input = make();
  type(input, "hello world");
  press(input, LEFT, LEFT, LEFT, LEFT, LEFT, CTRL_U);
  assert.equal(input.getValue(), "world");
  press(input, CTRL_UNDERSCORE);
  assert.equal(input.getValue(), "hello world");
  assert.equal(row(input), "  › hello █world");
});

test("the Ctrl+_ byte parses as Ctrl+_", () => {
  assert.deepEqual(parseKey("\x1f"), { raw: "\x1f", key: "_", ctrl: true, shift: false, alt: false });
});

test("control bytes are never typed into the input", () => {
  const input = make();
  press(input, "\x1f", "\x00", "\x1c", "\x1d", "\x1e");
  assert.equal(input.getValue(), "");
});

test("a typed word undoes as one step", () => {
  const input = make();
  type(input, "hello");
  press(input, CTRL_Z);
  assert.equal(input.getValue(), "");
});

test("typing undoes one word at a time, the space staying with the word before it", () => {
  const input = make();
  type(input, "hello world");
  press(input, CTRL_Z);
  assert.equal(input.getValue(), "hello ");
  press(input, CTRL_Z);
  assert.equal(input.getValue(), "");
});

test("a paste undoes as its own step", () => {
  const input = make();
  type(input, "ab");
  press(input, "pasted");
  assert.equal(input.getValue(), "abpasted");
  press(input, CTRL_Z);
  assert.equal(input.getValue(), "ab");
});

test("a run of Backspaces undoes as one step", () => {
  const input = make();
  type(input, "hello");
  press(input, BACKSPACE, BACKSPACE, BACKSPACE);
  assert.equal(input.getValue(), "he");
  press(input, CTRL_Z);
  assert.equal(input.getValue(), "hello");
});

test("typing after a cursor move starts a new step", () => {
  const input = make();
  type(input, "ac");
  press(input, LEFT);
  type(input, "b");
  assert.equal(input.getValue(), "abc");
  press(input, CTRL_Z);
  assert.equal(input.getValue(), "ac");
  assert.equal(row(input), "  › a█c");
});

test("Ctrl+Y redoes what Ctrl+Z undid", () => {
  const input = make();
  type(input, "hello");
  press(input, CTRL_Z);
  assert.equal(input.getValue(), "");
  press(input, CTRL_Y);
  assert.equal(input.getValue(), "hello");
  assert.equal(row(input), "  › hello█");
});

test("kitty Ctrl+Shift+Z redoes", () => {
  const input = make();
  type(input, "hello");
  press(input, CTRL_Z);
  press(input, "\x1b[122;6u");
  assert.equal(input.getValue(), "hello");
});

test("kitty Super+Z undoes and Super+Shift+Z redoes", () => {
  const input = make();
  type(input, "hello");
  press(input, "\x1b[122;9u");
  assert.equal(input.getValue(), "");
  press(input, "\x1b[122;10u");
  assert.equal(input.getValue(), "hello");
});

test("kitty Ctrl+_ (Ctrl+Shift+-) undoes", () => {
  const input = make();
  type(input, "hello");
  press(input, "\x1b[45;6u");
  assert.equal(input.getValue(), "");
});

test("typing after an undo drops what could have been redone", () => {
  const input = make();
  type(input, "ab");
  press(input, CTRL_Z);
  type(input, "c");
  press(input, CTRL_Y);
  assert.equal(input.getValue(), "c");
});

test("undo and redo with nothing to take back consume the key and report nothing", () => {
  const input = make();
  let changes = 0;
  input.onChange = () => { changes++; };
  assert.deepEqual(input.handleInput(parseKey(CTRL_Z)), { consume: true });
  assert.deepEqual(input.handleInput(parseKey(CTRL_Y)), { consume: true });
  assert.equal(input.getValue(), "");
  assert.equal(changes, 0);
  assert.equal(input.undo(), false);
  assert.equal(input.redo(), false);
});

test("a key that changes nothing records nothing", () => {
  const input = make();
  type(input, "ab");
  press(input, "\x1b[3~", "\x0b"); // Delete and Ctrl+K at the end
  press(input, "\x1b[H", BACKSPACE, CTRL_U); // Backspace and Ctrl+U at the start
  input.setValue("ab");
  press(input, CTRL_Z);
  assert.equal(input.getValue(), "");
});

test("undo and redo fire onChange, clear the ghost and never submit", () => {
  const input = make();
  const seen: string[] = [];
  let submits = 0;
  input.onChange = (v) => seen.push(v);
  input.onSubmit = () => { submits++; };
  input.setValue("/review ");
  input.setGhost("[file]");
  assert.match(input.render(80)[0], /\[file\]/);
  press(input, CTRL_Z);
  assert.equal(input.getValue(), "");
  press(input, CTRL_Y);
  assert.equal(input.getValue(), "/review ");
  assert.doesNotMatch(input.render(80)[0], /\[file\]/);
  assert.deepEqual(seen, ["/review ", "", "/review "]);
  assert.equal(submits, 0);
});

test("setValue is one undo step", () => {
  const input = make();
  type(input, "/rev");
  input.setValue("/review ");
  press(input, CTRL_Z);
  assert.equal(input.getValue(), "/rev");
});

test("clear() after a send leaves nothing to undo or redo", () => {
  const input = make();
  type(input, "ab");
  press(input, CTRL_Z);
  type(input, "hi");
  input.clear();
  press(input, CTRL_Z);
  assert.equal(input.getValue(), "");
  press(input, CTRL_Y);
  assert.equal(input.getValue(), "");
});

test("the undo stack keeps the newest UNDO_LIMIT steps", () => {
  const input = make();
  for (let i = 0; i < UNDO_LIMIT + 5; i++) press(input, `p${i}`);
  let undone = 0;
  while (input.undo()) undone++;
  assert.equal(undone, UNDO_LIMIT);
  assert.equal(input.getValue(), Array.from({ length: 5 }, (_, i) => `p${i}`).join(""));
});

test("a bracketed paste undoes as its own step, even a one-character one", () => {
  const input = make();
  type(input, "ab");
  input.handleInput({ raw: "c", key: "paste", ctrl: false, shift: false, alt: false });
  input.handleInput({ raw: "line one\nline two", key: "paste", ctrl: false, shift: false, alt: false });
  assert.equal(input.getValue(), "abcline one\nline two");
  press(input, "\x1a");
  assert.equal(input.getValue(), "abc");
  press(input, "\x1a");
  assert.equal(input.getValue(), "ab");
});

test("a new line typed with Ctrl+J undoes back to before it, with the text", () => {
  const input = make();
  type(input, "one");
  press(input, "\n");
  type(input, "two");
  assert.equal(input.getValue(), "one\ntwo");
  press(input, "\x1a");
  assert.equal(input.getValue(), "one\n");
  press(input, "\x1a");
  assert.equal(input.getValue(), "");
});

test("a cursor move ends a run of Backspaces", () => {
  const input = make();
  type(input, "abcd");
  press(input, "\x7f");
  press(input, "\x1b[D");
  press(input, "\x7f");
  assert.equal(input.getValue(), "ac");
  press(input, "\x1a");
  assert.equal(input.getValue(), "abc");
  press(input, "\x1a");
  assert.equal(input.getValue(), "abcd");
});
