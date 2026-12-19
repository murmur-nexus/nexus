// The prompt and the answer box with several lines: keys that start a line,
// Enter sending the whole text, the row limit, and every answer row shown.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { InputArea, INPUT_MAX_ROWS, inputMaxRows } from "../src/components/InputArea.js";
import { InputRequiredOverlay } from "../src/components/InputRequiredOverlay.js";
import { KeyDecoder, parseKey } from "../src/tui/keys.js";
import { stripAnsi } from "../src/tui/index.js";

function setup() {
  const area = new InputArea();
  area.focused = true;
  area.setMode("active");
  const submitted: string[] = [];
  area.onSubmit = (v) => submitted.push(v);
  return { area, submitted };
}

function type(target: { handleInput: InputArea["handleInput"] }, text: string): void {
  for (const ch of text) target.handleInput(parseKey(ch));
}

describe("InputArea with several lines (S7)", () => {
  test("Ctrl+J, Alt+Enter and Shift+Enter start lines; Enter sends them all", () => {
    const { area, submitted } = setup();
    type(area, "ab");
    area.handleInput(parseKey("\n"));
    type(area, "cd");
    area.handleInput(parseKey("\x1b\r"));
    type(area, "ef");
    area.handleInput(parseKey("\x1b[13;2u"));
    area.handleInput(parseKey("\x1b[27;2;13~"));
    area.handleInput(parseKey("\x7f"));
    area.handleInput(parseKey("\x7f"));
    assert.equal(area.value, "ab\ncd\nef");
    assert.deepEqual(area.render(80), ["  › ab", "    cd", "    ef█"]);
    area.handleInput(parseKey("\r"));
    assert.deepEqual(submitted, ["ab\ncd\nef"]);
    assert.equal(area.value, "");
  });

  test("a paste stays in the prompt", () => {
    const { area, submitted } = setup();
    for (const event of new KeyDecoder().feed("\x1b[200~one\rtwo\rthree\x1b[201~")) area.handleInput(event);
    assert.deepEqual(submitted, []);
    assert.deepEqual(area.render(80), ["  › one", "    two", "    three█"]);
  });

  test("render takes the row limit and keeps the cursor inside it", () => {
    const { area } = setup();
    area.handleInput({ raw: "1\n2\n3\n4\n5", key: "paste", ctrl: false, shift: false, alt: false });
    assert.deepEqual(area.render(80, 2).map(stripAnsi), ["  ↑ 4", "    5█"]);
    assert.equal(area.render(80).length, 5);
  });
});

describe("inputMaxRows (S11)", () => {
  test("a third of the terminal, 1 to INPUT_MAX_ROWS", () => {
    assert.equal(INPUT_MAX_ROWS, 10);
    assert.deepEqual([30, 24, 6, 2, NaN].map(inputMaxRows), [10, 8, 2, 1, 10]);
  });
});

describe("InputRequiredOverlay (S11)", () => {
  test("shows every row of the answer, not just the first", () => {
    const overlay = new InputRequiredOverlay("What next?");
    overlay.handleInput({ raw: "one\ntwo\nthree", key: "paste", ctrl: false, shift: false, alt: false });
    const rows = overlay.render(80);
    assert.deepEqual(rows.slice(-3), [" › one", "   two", "   three█"]);
  });

  test("scrolls within its row limit", () => {
    const overlay = new InputRequiredOverlay("What next?");
    overlay.handleInput({ raw: "one\ntwo\nthree", key: "paste", ctrl: false, shift: false, alt: false });
    const rows = overlay.render(80, 2).map(stripAnsi);
    assert.deepEqual(rows.slice(-2), [" ↑ two", "   three█"]);
  });
});
