import { test } from "node:test";
import assert from "node:assert/strict";

import { visibleWidth, wrapStyled, wrapTextWithAnsi } from "../src/tui/utils.js";

test("wrapTextWithAnsi hard-breaks a single word longer than maxWidth", () => {
  const word = "a".repeat(50);
  const lines = wrapTextWithAnsi(word, 20);

  assert.ok(lines.length > 1, "an over-wide word must be split across multiple lines");
  for (const line of lines) {
    assert.ok(visibleWidth(line) <= 20, `line "${line}" exceeds maxWidth`);
  }
  assert.equal(lines.join(""), word, "hard-broken chunks must concatenate back to the original text");
});

test("wrapTextWithAnsi leaves short words alone and still wraps normally around them", () => {
  const text = "a".repeat(50) + " short words after";
  const lines = wrapTextWithAnsi(text, 20);

  for (const line of lines) {
    assert.ok(visibleWidth(line) <= 20, `line "${line}" exceeds maxWidth`);
  }
  assert.ok(lines.some((l) => l.includes("short")));
});

test("wrapTextWithAnsi still splits on raw newlines before wrapping", () => {
  const lines = wrapTextWithAnsi("first\nsecond", 20);
  assert.deepStrictEqual(lines, ["first", "second"]);
});

test("wrapStyled wraps plain text and gives every row the style, the indent and a reset", () => {
  assert.deepStrictEqual(wrapStyled("aaa bbb ccc", 7, "\x1b[2m", "  "), ["\x1b[2m  aaa\x1b[0m", "\x1b[2m  bbb\x1b[0m", "\x1b[2m  ccc\x1b[0m"]);
});

test("wrapStyled with no style adds no escapes", () => {
  assert.deepStrictEqual(wrapStyled("aaa bbb", 3), ["aaa", "bbb"]);
});

test("wrapStyled leaves a text that fits on one row", () => {
  assert.deepStrictEqual(wrapStyled("fits here", 20, "\x1b[1m"), ["\x1b[1mfits here\x1b[0m"]);
});

test("wrapStyled narrower than its indent wraps at one column and does not throw", () => {
  const rows = wrapStyled("abc", 2, "", "  ");
  assert.ok(rows.length > 0);
  assert.deepStrictEqual(rows, ["  a", "  b", "  c"]);
});
