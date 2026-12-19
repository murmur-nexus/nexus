// A click in the input puts the cursor on the character drawn under it. The
// rows are counted in cells, and render and clickAt read the same layout and
// the same row pieces, cursor block included, so a click lands on what is drawn.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { Input, layoutRows } from "../src/tui/components/Input.js";
import { parseKey } from "../src/tui/keys.js";
import { visibleWidth, cellWidth } from "../src/tui/utils.js";

function focused(value: string) {
  const input = new Input();
  input.focused = true;
  input.setValue(value);
  let changes = 0;
  input.onChange = () => { changes++; };
  return { input, changes: () => changes };
}

const ALPHA = "abcdefghijklmnopqrstu"; // 21 characters

describe("cellWidth", () => {
  test("measures one code point the way visibleWidth does", () => {
    assert.equal(cellWidth("a"), 1);
    assert.equal(cellWidth("中"), 2);
    assert.equal(cellWidth("😀"), 2);
    assert.equal(cellWidth("́"), 0);
    assert.equal(cellWidth("​"), 0);
    assert.equal(cellWidth("\x07"), 0);
    assert.equal(visibleWidth("a中😀́b"), 6);
  });
});

describe("layoutRows", () => {
  test("cuts rows at cols cells, with an empty row after a full one", () => {
    assert.deepEqual(layoutRows(ALPHA, 9), [{ start: 0, end: 9 }, { start: 9, end: 18 }, { start: 18, end: 21 }]);
    assert.deepEqual(layoutRows("abcdefghi", 9), [{ start: 0, end: 9 }, { start: 9, end: 9 }]);
    assert.deepEqual(layoutRows("", 9), [{ start: 0, end: 0 }]);
    assert.deepEqual(layoutRows("ab\n\ncd", Infinity), [{ start: 0, end: 2 }, { start: 3, end: 3 }, { start: 4, end: 6 }]);
  });

  test("a wide character that does not fit starts the next row", () => {
    assert.deepEqual(layoutRows("abcdefgh中文", 9), [{ start: 0, end: 8 }, { start: 8, end: 10 }]);
  });

  test("a zero-width code point stays with the character before it, and a row takes at least one code point", () => {
    assert.deepEqual(layoutRows("abćd", 3), [{ start: 0, end: 4 }, { start: 4, end: 5 }]);
    assert.deepEqual(layoutRows("中a", 1), [{ start: 0, end: 1 }, { start: 1, end: 2 }, { start: 2, end: 2 }]);
  });

  test("a surrogate pair is never split", () => {
    assert.deepEqual(layoutRows("ab😀", 3), [{ start: 0, end: 2 }, { start: 2, end: 4 }]);
  });
});

describe("S2: a click on a one-row message", () => {
  test("sets the cursor on the clicked character and leaves the value alone", () => {
    const { input } = focused("hello world");
    assert.deepEqual(input.render(80), ["  › hello world█"]);
    assert.equal(input.clickAt(0, 10), true);
    assert.deepEqual(input.render(80), ["  › hello █world"]);
    assert.equal(input.getValue(), "hello world");
  });
});

describe("S3: a click on the second row of a wrapped message", () => {
  test("lands at the offset drawn under it", () => {
    const { input } = focused(ALPHA);
    assert.deepEqual(input.render(14), ["  › abcdefghi", "    jklmnopqr", "    stu█"]);
    assert.equal(input.clickAt(1, 7), true);
    assert.deepEqual(input.render(14), ["  › abcdefghi", "    jkl█mnopqr", "    stu"]);
  });
});

describe("S4: wide characters", () => {
  test("(a) either half of 中 lands before it; the next cell lands after it", () => {
    for (const [x, want] of [[5, "  › a█中b"], [6, "  › a█中b"], [7, "  › a中█b"]] as const) {
      const { input } = focused("a中b");
      input.render(80);
      assert.equal(input.clickAt(0, x), true);
      assert.deepEqual(input.render(80), [want], `x = ${x}`);
    }
  });

  test("(b) the right half of an emoji lands before it, never between its surrogates", () => {
    for (const [x, want] of [[6, "  › x█😀y"], [7, "  › x😀█y"]] as const) {
      const { input } = focused("x😀y");
      input.render(80);
      input.clickAt(0, x);
      assert.deepEqual(input.render(80), [want], `x = ${x}`);
    }
  });

  test("(c) a click on the right half of 文 on a wrapped row lands before it", () => {
    const { input } = focused("abcdefgh中文");
    assert.deepEqual(input.render(14), ["  › abcdefgh", "    中文█"]);
    input.clickAt(1, 7);
    assert.deepEqual(input.render(14), ["  › abcdefgh", "    中█文"]);
  });

  test("(d) no row is wider than the width at any cursor position, and each render has one █", () => {
    const value = "日本語のテキストを入力";
    const { input } = focused(value);
    for (let i = 0; i <= [...value].length; i++) {
      const lines = input.render(14);
      for (const line of lines) assert.ok(visibleWidth(line) <= 14, JSON.stringify(line));
      assert.equal(lines.join("").split("█").length - 1, 1, JSON.stringify(lines));
      input.handleInput(parseKey("\x1b[D"));
    }
  });

  test("(e) consecutive clicks map against the frame as drawn, █ included", () => {
    const { input } = focused("a中b");
    input.render(80);
    input.clickAt(0, 6);
    assert.deepEqual(input.render(80), ["  › a█中b"]);
    input.clickAt(0, 5); // the █ cell
    assert.deepEqual(input.render(80), ["  › a█中b"]);
    input.clickAt(0, 8); // b, moved one cell right by █
    assert.deepEqual(input.render(80), ["  › a中█b"]);
  });
});

describe("S5: past a row's end, and on the prefix or indent", () => {
  test("(a) past the end of the only row goes to the end", () => {
    const { input } = focused("hello");
    for (let i = 0; i < 3; i++) input.handleInput(parseKey("\x1b[D"));
    input.render(80);
    input.clickAt(0, 40);
    assert.deepEqual(input.render(80), ["  › hello█"]);
  });

  test("(b) last row's end, a wrapping row's end, the prompt and the indent", () => {
    const { input } = focused(ALPHA);
    input.render(14);
    input.clickAt(2, 13);
    assert.equal(input.render(14)[2], "    stu█");
    input.clickAt(0, 13);
    assert.deepEqual(input.render(14), ["  › abcdefgh█i", "    jklmnopqr", "    stu"]);
    input.clickAt(0, 2);
    assert.equal(input.render(14)[0], "  › █abcdefghi");
    input.clickAt(1, 1);
    assert.deepEqual(input.render(14), ["  › abcdefghi", "    █jklmnopqr", "    stu"]);
  });

  test("(c) past a row that wraps before a wide character goes before its last character", () => {
    const { input } = focused("abcdefgh中文");
    input.render(14);
    input.clickAt(0, 13);
    assert.deepEqual(input.render(14), ["  › abcdefg█h", "    中文"]);
  });

  test("(d) the empty value", () => {
    const { input } = focused("");
    input.render(80);
    assert.equal(input.clickAt(0, 20), true);
    assert.deepEqual(input.render(80), ["  › █"]);
  });
});

describe("S6: control", () => {
  test("(a) a row that was not drawn changes nothing", () => {
    const { input, changes } = focused(ALPHA);
    const before = input.render(14);
    assert.equal(input.clickAt(-1, 5), false);
    assert.equal(input.clickAt(3, 5), false);
    assert.equal(input.clickAt(1.5, 5), false);
    assert.deepEqual(input.render(14), before);
    assert.equal(changes(), 0);
  });

  test("(b) an input never rendered refuses a click", () => {
    assert.equal(new Input().clickAt(0, 5), false);
  });

  test("(c) typing after a click inserts at the click, and the click itself calls no onChange", () => {
    const { input, changes } = focused("hello world");
    input.render(80);
    input.clickAt(0, 10);
    assert.equal(changes(), 0);
    for (const ch of "big ") input.handleInput(parseKey(ch));
    assert.equal(input.getValue(), "hello big world");
    assert.deepEqual(input.render(80), ["  › hello big █world"]);
  });

  test("a click keeps the ghost text, which shows again once the cursor is back at the end", () => {
    const { input } = focused("/review ");
    input.setGhost("<file>");
    const atEnd = input.render(80);
    assert.match(atEnd[0], /<file>/);
    input.clickAt(0, 5);
    assert.doesNotMatch(input.render(80)[0], /<file>/);
    input.clickAt(0, 60);
    assert.deepEqual(input.render(80), atEnd);
  });

  test("unfocused, the click maps without a █ piece", () => {
    const input = new Input();
    input.setValue("a中b");
    assert.deepEqual(input.render(80), ["  › a中b"]);
    input.clickAt(0, 7);
    input.focused = true;
    assert.deepEqual(input.render(80), ["  › a中█b"]);
  });
});

describe("joined with the row window and Up/Down", () => {
  const up = parseKey("\x1b[A");
  const down = parseKey("\x1b[B");

  test("a windowed render maps a rendered row to the layout row it shows, and its marker is prefix", () => {
    const { input } = focused(ALPHA); // rows abcdefghi / jklmnopqr / stu
    const lines = input.render(14, "  › ", 2);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /↑/);
    assert.equal(lines[1], "    stu█");
    input.clickAt(0, 2); // the ↑ marker: start of jklmnopqr
    assert.equal(input.render(14, "  › ", 2)[0].endsWith(" █jklmnopqr"), true);
    input.clickAt(1, 5); // t
    assert.equal(input.render(14, "  › ", 2)[1], "    s█tu");
    assert.equal(input.clickAt(2, 5), false);
  });

  test("a click forgets the Up/Down goal column", () => {
    const { input } = focused(ALPHA);
    input.render(14);
    input.handleInput(up); // row 2 column 3 → offset 12
    input.render(14);
    input.clickAt(0, 10); // g, offset 6
    input.render(14);
    input.handleInput(down); // from column 6, not 3
    assert.deepEqual(input.render(14), ["  › abcdefghi", "    jklmno█pqr", "    stu"]);
  });

  test("a tab is drawn and clicked as one cell", () => {
    const { input } = focused("a\tb");
    assert.deepEqual(input.render(80), ["  › a b█"]);
    input.clickAt(0, 6);
    assert.deepEqual(input.render(80), ["  › a █b"]);
    input.clickAt(0, 5);
    assert.deepEqual(input.render(80), ["  › a█ b"]);
  });
});
