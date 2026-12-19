// The input as a small text box: rows, Up/Down by row with a goal column,
// Home/End on the line, word moves, keys that start a line, pastes, and a
// window that keeps the cursor on screen. Keys go through parseKey or
// KeyDecoder, so the decoding is exercised too. No terminal.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { Input, layoutRows } from "../src/tui/components/Input.js";
import { KeyDecoder, parseKey } from "../src/tui/keys.js";
import type { KeyEvent } from "../src/tui/keys.js";
import { stripAnsi } from "../src/tui/index.js";

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";

function focused(value?: string, opts?: { multiline?: boolean }): Input {
  const input = new Input(opts);
  input.focused = true;
  if (value !== undefined) input.setValue(value);
  return input;
}

function press(input: Input, raw: string, times = 1): { consume: boolean } | void {
  let result: { consume: boolean } | void = undefined;
  for (let i = 0; i < times; i++) result = input.handleInput(parseKey(raw));
  return result;
}

function type(input: Input, text: string): void {
  for (const ch of text) input.handleInput(parseKey(ch));
}

function paste(text: string): KeyEvent {
  return { raw: text, key: "paste", ctrl: false, shift: false, alt: false };
}

/** The cursor's offset, read from where `█` is drawn on an unwrapped render. */
function cursorOffset(input: Input): number {
  const rows = input.render(Infinity, "").map(stripAnsi);
  let offset = 0;
  for (const row of rows) {
    const at = row.indexOf("█");
    if (at >= 0) return offset + at;
    offset += row.length + 1;
  }
  throw new Error("no cursor drawn");
}

describe("layoutRows", () => {
  test("one row per line with no wrapping, an empty line an empty row", () => {
    assert.deepEqual(layoutRows("ab\n\ncd", Infinity), [
      { start: 0, end: 2 }, { start: 3, end: 3 }, { start: 4, end: 6 },
    ]);
  });

  test("a line as long as a row ends in an empty row", () => {
    assert.deepEqual(layoutRows("abcdefghi", 9), [{ start: 0, end: 9 }, { start: 9, end: 9 }]);
  });

  test("the empty value is one empty row", () => {
    assert.deepEqual(layoutRows("", 9), [{ start: 0, end: 0 }]);
  });
});

describe("rows and Up/Down", () => {
  test("three lines: Up from the end keeps the column (S2)", () => {
    const input = focused("first line\nsecond line\nthird");
    assert.deepEqual(input.render(80), ["  › first line", "    second line", "    third█"]);
    assert.deepEqual(press(input, UP), { consume: true });
    assert.deepEqual(input.render(80), ["  › first line", "    secon█d line", "    third"]);
  });

  test("Up onto a shorter line lands at its end, and the goal column comes back (S3)", () => {
    const input = focused("0123456789abcdef\nxy\nABCDEFGHIJ");
    input.render(80);
    press(input, UP);
    assert.equal(input.render(80)[1], "    xy█");
    press(input, UP);
    assert.equal(input.render(80)[0], "  › 0123456789█abcdef");
    press(input, DOWN, 2);
    assert.equal(input.render(80)[2], "    ABCDEFGHIJ█");
  });

  test("a wrapped line moves by visual row (S4)", () => {
    const input = focused("abcdefghijklmnopqrstu");
    assert.deepEqual(input.render(14), ["  › abcdefghi", "    jklmnopqr", "    stu█"]);
    press(input, UP);
    assert.deepEqual(input.render(14), ["  › abcdefghi", "    jkl█mnopqr", "    stu"]);
    press(input, UP);
    assert.equal(input.render(14)[0], "  › abc█defghi");
    assert.equal(press(input, UP), undefined);
    assert.deepEqual(input.render(14), ["  › abc█defghi", "    jklmnopqr", "    stu"]);
  });

  test("a line as long as a row draws its end on an empty row (S4)", () => {
    const input = focused("abcdefghi");
    assert.deepEqual(input.render(14), ["  › abcdefghi", "    █"]);
  });

  test("a goal column wider than a wrapping row stops before the row's last offset", () => {
    const input = focused("abcdefghijklmnopqrstuvwxyz\n0123456789ABCDEFGHIJ");
    input.render(80);
    press(input, UP); // goal column 20, from a wide render
    assert.equal(input.render(80)[0], "  › abcdefghijklmnopqrst█uvwxyz");
    // At width 14 (9 text columns) line 1 is "abcdefghi" "jklmnopqr" "stuvwxyz".
    assert.deepEqual(input.render(14).slice(0, 3), ["  › abcdefghi", "    jklmnopqr", "    st█uvwxyz"]);
    press(input, UP);
    // Offset 18 would be the next row's first column; the row's own last is 17.
    assert.equal(input.render(14)[1], "    jklmnopq█r");
  });

  test("a goal column never lands between the halves of a surrogate pair", () => {
    const input = focused("ab😀cd\nxyz");
    input.render(80);
    press(input, UP); // column 3 lands on the low half of 😀 → back to before it
    assert.equal(cursorOffset(input), 2);
  });

  test("a one-row text: Up and Down change nothing (S6)", () => {
    for (const [value, row] of [["hello", "  › he█llo"], ["", "  › █"]] as const) {
      const input = focused(value);
      let changes = 0;
      input.onChange = () => { changes++; };
      press(input, LEFT, 3);
      assert.deepEqual(input.render(80), [row]);
      assert.equal(press(input, UP), undefined);
      assert.deepEqual(input.render(80), [row]);
      assert.equal(press(input, DOWN), undefined);
      assert.deepEqual(input.render(80), [row]);
      assert.equal(input.getValue(), value);
      assert.equal(changes, 0);
    }
  });

  test("Ctrl+Up and Alt+Up are not row moves", () => {
    const input = focused("a\nb");
    input.render(80);
    assert.equal(press(input, "\x1b[1;5A"), undefined);
    assert.equal(press(input, "\x1b[1;3A"), undefined);
    assert.deepEqual(input.render(80), ["  › a", "    b█"]);
  });

  test("an unfocused render has the same rows and no cursor", () => {
    const input = focused("abcdefghijklmnopqrstu");
    input.focused = false;
    assert.deepEqual(input.render(14), ["  › abcdefghi", "    jklmnopqr", "    stu"]);
  });
});

describe("Home/End and Ctrl+A/E act on the current line (S5)", () => {
  test("on a line between two others", () => {
    const input = focused("first line\nsecond line\nthird");
    input.render(80);
    press(input, UP);
    const expected = ["    █second line", "    second line█", "    █second line", "    second line█"];
    for (const [i, key] of ["\x1b[H", "\x1b[F", "\x01", "\x05"].entries()) {
      press(input, key);
      const rows = input.render(80);
      assert.deepEqual(rows, ["  › first line", expected[i], "    third"]);
    }
  });

  test("on a wrapped line they go to its start and end", () => {
    const input = focused("abcdefghijklmnopqrstu");
    input.render(14);
    press(input, UP);
    press(input, "\x1b[H");
    assert.equal(input.render(14)[0], "  › █abcdefghi");
    press(input, "\x1b[F");
    assert.equal(input.render(14)[2], "    stu█");
    assert.equal(cursorOffset(input), 21);
  });

  test("Home at offset 0 of a value starting with a line break stays there", () => {
    const input = focused("\nab");
    press(input, "\x1b[H");
    press(input, UP);
    press(input, "\x1b[H");
    assert.equal(cursorOffset(input), 0);
  });

  test("Ctrl+U and Ctrl+K still take everything before/after the cursor", () => {
    const input = focused("one\ntwo\nthree");
    input.render(80);
    press(input, UP);
    press(input, LEFT);
    press(input, "\x15");
    assert.equal(input.getValue(), "o\nthree");
    press(input, RIGHT);
    press(input, "\x0b");
    assert.equal(input.getValue(), "o");
  });
});

describe("word moves (S9)", () => {
  for (const [name, left, right] of [
    ["Alt+Left/Right", "\x1b[1;3D", "\x1b[1;3C"],
    ["Alt+B/F", "\x1bb", "\x1bf"],
    ["Ctrl+Left/Right", "\x1b[1;5D", "\x1b[1;5C"],
  ] as const) {
    test(name, () => {
      const input = focused("alpha beta\ngamma");
      const offsets: number[] = [];
      for (let i = 0; i < 3; i++) { press(input, left); offsets.push(cursorOffset(input)); }
      for (let i = 0; i < 2; i++) { press(input, right); offsets.push(cursorOffset(input)); }
      assert.deepEqual(offsets, [11, 6, 0, 5, 10]);
    });
  }

  test("Shift+Left still moves one character", () => {
    const input = focused("alpha");
    press(input, "\x1b[1;2D");
    assert.equal(cursorOffset(input), 4);
  });
});

describe("keys that start a line (S7, S12)", () => {
  test("Ctrl+J, Alt+Enter and Shift+Enter insert a line break; Enter sends", () => {
    const input = focused();
    const sent: string[] = [];
    input.onSubmit = (v) => sent.push(v);
    type(input, "ab");
    assert.deepEqual(press(input, "\n"), { consume: true });
    type(input, "cd");
    press(input, "\x1b\r");
    type(input, "ef");
    press(input, "\x1b[13;2u");
    press(input, "\x1b[27;2;13~");
    assert.equal(input.getValue(), "ab\ncd\nef\n\n");
    assert.deepEqual(sent, []);
    press(input, "\r");
    assert.deepEqual(sent, ["ab\ncd\nef\n\n"]);
  });

  test("single-line: Ctrl+J is not consumed, every Enter submits (S12)", () => {
    const input = focused("ab", { multiline: false });
    const sent: string[] = [];
    input.onSubmit = (v) => sent.push(v);
    assert.equal(press(input, "\n"), undefined);
    assert.equal(input.getValue(), "ab");
    assert.deepEqual(press(input, "\x1b[13;2u"), { consume: true });
    assert.deepEqual(press(input, "\x1b\r"), { consume: true });
    assert.deepEqual(sent, ["ab", "ab"]);
    assert.equal(input.getValue().includes("\n"), false);
  });
});

describe("pastes (S8)", () => {
  test("a bracketed paste is one edit at the cursor, line breaks normalised", () => {
    const [, event] = new KeyDecoder().feed("x\x1b[200~one\rtwo\r\nthree\x1b[201~\r");
    const input = focused("ab");
    press(input, LEFT);
    let changes = 0;
    input.onChange = () => { changes++; };
    assert.deepEqual(input.handleInput(event), { consume: true });
    assert.equal(input.getValue(), "aone\ntwo\nthreeb");
    assert.equal(changes, 1);
    assert.equal(cursorOffset(input), "aone\ntwo\nthree".length);
  });

  test("escape sequences and control characters are dropped; a tab is kept and drawn as a space", () => {
    const input = focused();
    input.handleInput(paste("p\x1b[31mq\x07r\ts"));
    assert.equal(input.getValue(), "pqr\ts");
    assert.deepEqual(input.render(80), ["  › pqr s█"]);
  });

  test("a paste empty after cleaning changes nothing but is consumed", () => {
    const input = focused("ab");
    input.setGhost("hint");
    let changes = 0;
    input.onChange = () => { changes++; };
    assert.deepEqual(input.handleInput(paste("\x1b[31m\x07")), { consume: true });
    assert.equal(changes, 0);
    assert.equal(stripAnsi(input.render(80)[0]), "  › ab█hint");
  });

  test("a paste never sends", () => {
    const input = focused();
    let sent = 0;
    input.onSubmit = () => { sent++; };
    input.handleInput(paste("one\rtwo\r"));
    assert.equal(sent, 0);
    assert.equal(input.getValue(), "one\ntwo\n");
  });

  test("single-line: line breaks and tabs become spaces", () => {
    const [, event] = new KeyDecoder().feed("x\x1b[200~one\rtwo\r\nthree\x1b[201~\r");
    const input = focused(undefined, { multiline: false });
    input.handleInput(event);
    assert.equal(input.getValue(), "one two three");
  });
});

describe("a tall prompt scrolls (S11)", () => {
  const fifteen = Array.from({ length: 15 }, (_, i) => `l${String(i + 1).padStart(2, "0")}`).join("\n");

  function check(rows: string[], expected: string[]): void {
    assert.equal(rows.length, 5);
    assert.equal(rows.join("").split("█").length - 1, 1, "exactly one cursor");
    assert.deepEqual(rows.map(stripAnsi), expected);
  }

  test("the window follows the cursor, with markers where rows are hidden", () => {
    const input = focused(fifteen);
    const first = input.render(80, "  › ", 5);
    check(first, ["  ↑ l11", "    l12", "    l13", "    l14", "    l15█"]);
    assert.equal(first[0], "  \x1b[2m↑\x1b[0m l11");
    press(input, UP, 12);
    const up = input.render(80, "  › ", 5);
    check(up, ["  ↑ l03█", "    l04", "    l05", "    l06", "  ↓ l07"]);
    assert.equal(up[4], "  \x1b[2m↓\x1b[0m l07");
    press(input, DOWN, 12);
    check(input.render(80, "  › ", 5), ["  ↑ l11", "    l12", "    l13", "    l14", "    l15█"]);
  });

  test("the window moves only when the cursor would leave it", () => {
    const input = focused(fifteen);
    input.render(80, "  › ", 5);
    press(input, UP, 3);
    check(input.render(80, "  › ", 5), ["  ↑ l11", "    l12█", "    l13", "    l14", "    l15"]);
  });

  test("the cursor stays inside the rows returned for every maxRows", () => {
    for (let maxRows = -1; maxRows <= 16; maxRows++) {
      const input = focused(fifteen);
      for (let step = 0; step < 15; step++) {
        const rows = input.render(80, "  › ", maxRows);
        assert.equal(rows.length, Math.min(15, Math.max(1, maxRows)));
        assert.equal(rows.join("").split("█").length - 1, 1);
        press(input, UP);
      }
    }
  });

  test("one shown row with rows hidden on both sides takes ↕", () => {
    const input = focused("a\nb\nc");
    input.render(80, "  › ", 1);
    press(input, UP);
    assert.equal(input.render(80, "  › ", 1)[0], "  \x1b[2m↕\x1b[0m b█");
  });

  test("a prefix shorter than two columns draws no marker", () => {
    const input = focused("a\nb\nc");
    assert.deepEqual(input.render(80, ">", 1), [" c█"]);
  });

  test("no row is wider than the width", () => {
    const input = focused("x".repeat(40) + "\n" + "y".repeat(9));
    for (const width of [5, 10, 14, 23]) {
      for (const row of input.render(width)) assert.ok(stripAnsi(row).length <= width, `${width}: ${row}`);
    }
  });
});
