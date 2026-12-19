// Up/Down recall in the bare input: what starts a recall, the walk older and newer,
// the draft put back, the hand-off with row moves in a prompt of several lines, and
// edits ending it. The source is a plain function; no store, no disk.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { Input } from "../src/tui/components/Input.js";
import { parseKey } from "../src/tui/keys.js";
import { stripAnsi } from "../src/tui/index.js";

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const LEFT = "\x1b[D";
const CTRL_J = "\n";
const CTRL_UP = "\x1b[1;5A";
const ALT_UP = "\x1b[1;3A";

function focused(source?: readonly string[]): { input: Input; changes: string[]; asked: () => number } {
  const input = new Input();
  input.focused = true;
  const changes: string[] = [];
  input.onChange = (v) => changes.push(v);
  let asked = 0;
  if (source) input.setHistorySource(() => { asked++; return source; });
  return { input, changes, asked: () => asked };
}

function press(input: Input, raw: string): { consume: boolean } | void {
  return input.handleInput(parseKey(raw));
}

function type(input: Input, text: string): void {
  for (const ch of text) input.handleInput(parseKey(ch));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const cursorOf = (input: Input): number => (input as any).cursor;

describe("nothing to recall", () => {
  test("a bare Input with no source: Up is not consumed, the value unchanged, no onChange", () => {
    const { input, changes } = focused();
    type(input, "abc");
    changes.length = 0;
    assert.equal(press(input, UP), undefined);
    assert.equal(input.getValue(), "abc");
    assert.deepEqual(changes, []);
    assert.equal(input.recalling, false);
  });

  test("an empty source: Up is not consumed on an empty prompt, and nothing changes", () => {
    const { input, changes } = focused([]);
    assert.equal(press(input, UP), undefined);
    assert.equal(input.getValue(), "");
    assert.deepEqual(changes, []);
  });

  test("Down outside a recall is not consumed", () => {
    const { input, changes } = focused(["one"]);
    assert.equal(press(input, DOWN), undefined);
    type(input, "x");
    changes.length = 0;
    assert.equal(press(input, DOWN), undefined);
    assert.equal(input.getValue(), "x");
    assert.deepEqual(changes, []);
  });

  test("Ctrl+Up and Alt+Up are not a recall", () => {
    const { input, asked } = focused(["one"]);
    press(input, CTRL_UP);
    press(input, ALT_UP);
    assert.equal(input.getValue(), "");
    assert.equal(input.recalling, false);
    assert.equal(asked(), 0);
  });
});

describe("the walk", () => {
  test("Up shows newest to oldest, consumed at the oldest with no change; the source is asked once", () => {
    const { input, changes, asked } = focused(["three", "two", "one"]);
    assert.deepEqual(press(input, UP), { consume: true });
    assert.equal(input.getValue(), "three");
    assert.equal(input.recalling, true);
    press(input, UP);
    assert.equal(input.getValue(), "two");
    press(input, UP);
    assert.equal(input.getValue(), "one");
    assert.deepEqual(press(input, UP), { consume: true });
    assert.equal(input.getValue(), "one");
    assert.deepEqual(changes, ["three", "two", "one"]);
    assert.equal(asked(), 1);
    assert.equal(cursorOf(input), 3);
  });

  test("Down walks back, and past the newest restores the draft, value and cursor, and ends the recall", () => {
    const { input, changes } = focused(["three", "two"]);
    type(input, "draft");
    press(input, LEFT);
    press(input, LEFT);
    changes.length = 0;
    press(input, UP);
    press(input, UP);
    assert.deepEqual(press(input, DOWN), { consume: true });
    assert.equal(input.getValue(), "three");
    assert.deepEqual(press(input, DOWN), { consume: true });
    assert.equal(input.getValue(), "draft");
    assert.equal(cursorOf(input), 3);
    assert.equal(input.recalling, false);
    assert.deepEqual(changes, ["three", "two", "three", "draft"]);
    assert.equal(press(input, DOWN), undefined);
  });

  test("showing an entry removes the ghost text", () => {
    const { input } = focused(["one"]);
    input.setGhost("[hint]");
    press(input, UP);
    assert.equal(stripAnsi(input.render(80)[0]), "  › one█");
  });

  test("cursor moves keep the recall going", () => {
    const { input } = focused(["two", "one"]);
    press(input, UP);
    press(input, LEFT);
    press(input, "\x1b[H");
    assert.equal(input.recalling, true);
    press(input, UP);
    assert.equal(input.getValue(), "one");
  });
});

describe("prompts of several lines", () => {
  test("a multi-line entry is walked row by row before Up goes older", () => {
    const { input } = focused(["line one\nline two", "older"]);
    input.render(80);
    press(input, UP);
    assert.equal(input.getValue(), "line one\nline two");
    assert.equal(cursorOf(input), "line one\nline two".length);
    assert.deepEqual(press(input, UP), { consume: true });
    assert.equal(input.getValue(), "line one\nline two");
    assert.ok(cursorOf(input) <= "line one".length, "the cursor moved to row 0");
    assert.equal(input.recalling, true);
    press(input, UP);
    assert.equal(input.getValue(), "older");
  });

  test("on a multi-line draft Up first moves rows, recall starts on row 0, and Down hands back to rows", () => {
    const { input } = focused(["recalled"]);
    type(input, "abc");
    press(input, CTRL_J);
    type(input, "def");
    input.render(80);
    assert.deepEqual(press(input, UP), { consume: true });
    assert.equal(input.getValue(), "abc\ndef");
    assert.equal(cursorOf(input), 3);
    assert.equal(input.recalling, false);
    press(input, UP);
    assert.equal(input.getValue(), "recalled");
    press(input, DOWN);
    assert.equal(input.getValue(), "abc\ndef");
    assert.equal(cursorOf(input), 3);
    assert.equal(input.recalling, false);
    assert.deepEqual(press(input, DOWN), { consume: true });
    assert.equal(cursorOf(input), 7);
    assert.equal(input.recalling, false);
  });
});

describe("an edit ends the recall", () => {
  test("typing into a recalled entry keeps the text, ends the recall, and the next Up uses it as the draft", () => {
    const { input, asked } = focused(["two", "one"]);
    press(input, UP);
    type(input, "!");
    assert.equal(input.getValue(), "two!");
    assert.equal(input.recalling, false);
    press(input, UP);
    assert.equal(input.getValue(), "two");
    assert.equal(asked(), 2);
    press(input, DOWN);
    assert.equal(input.getValue(), "two!");
    assert.equal(input.recalling, false);
  });

  test("Backspace, Ctrl+U, setValue and clear each end it", () => {
    for (const edit of [
      (i: Input) => press(i, "\x7f"),
      (i: Input) => press(i, "\x15"),
      (i: Input) => i.setValue("set"),
      (i: Input) => i.clear(),
    ]) {
      const { input } = focused(["one"]);
      press(input, UP);
      edit(input);
      assert.equal(input.recalling, false);
    }
  });

  test("a key that changes nothing keeps it: Ctrl+K at the end", () => {
    const { input } = focused(["one"]);
    press(input, UP);
    press(input, "\x0b");
    assert.equal(input.recalling, true);
  });
});
