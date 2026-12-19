// One wrapper decides every row break in nexus: between words, styles carried
// onto each row, an over-wide word cut after `/ - _ .` where it can. Pinned
// here on wrapRanges, wrapTextWithAnsi and wrapStyled directly, and on the
// markdown renderer that draws a reply's text through them.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { cellWidth, stripAnsi, visibleWidth, wrapCodeLine, wrapRanges, wrapStyled, wrapTextWithAnsi } from "../src/tui/utils.js";
import type { WrapRange } from "../src/tui/utils.js";
import { renderMarkdown } from "../src/renderMarkdown.js";

/** Asserts the ranges cover `line` contiguously, start to end, on code-point boundaries. */
function assertCovers(line: string, ranges: WrapRange[]): void {
  assert.ok(ranges.length >= 1);
  assert.equal(ranges[0].start, 0);
  for (let k = 0; k + 1 < ranges.length; k++) assert.equal(ranges[k].end, ranges[k + 1].start);
  assert.equal(ranges[ranges.length - 1].end, line.length);
  for (const { start, end } of ranges) {
    assert.ok(start <= end);
    const lo = line.charCodeAt(start);
    assert.ok(!(lo >= 0xdc00 && lo <= 0xdfff), `range starts inside a surrogate pair at ${start}`);
  }
}

function cells(s: string): number {
  let n = 0;
  for (const ch of s) n += cellWidth(ch);
  return n;
}

describe("wrapTextWithAnsi breaks between words", () => {
  test("a sentence wraps at spaces and loses no word", () => {
    const text = "the quick brown fox jumps over the lazy dog";
    const rows = wrapTextWithAnsi(text, 12);
    assert.deepEqual(rows, ["the quick", "brown fox", "jumps over", "the lazy dog"]);
    assert.deepEqual(rows.join(" ").split(" "), text.split(" "));
  });

  test("bold stays on every row of a wrapped line", () => {
    assert.deepEqual(wrapTextWithAnsi("\x1b[1mbold words across rows\x1b[0m", 10), [
      "\x1b[1mbold words\x1b[0m",
      "\x1b[1macross\x1b[0m",
      "\x1b[1mrows\x1b[0m",
    ]);
  });

  test("every open style is replayed, in order, not only the last one", () => {
    assert.equal(wrapTextWithAnsi("\x1b[1m\x1b[4mHeading that wraps\x1b[0m", 10)[1], "\x1b[1m\x1b[4mthat wraps\x1b[0m");
  });

  test("a full reset ends the replay", () => {
    const rows = wrapTextWithAnsi("\x1b[31mred\x1b[0m then plain words go on", 10);
    assert.equal(rows[0], "\x1b[31mred\x1b[0m then");
    for (const row of rows.slice(1)) assert.ok(!row.includes("\x1b[31m"), JSON.stringify(row));
  });

  test("style does not carry from one hard line to the next", () => {
    const rows = wrapTextWithAnsi("\x1b[1mbold a b c d e f\nplain line here", 8);
    const plainStart = rows.findIndex((r) => stripAnsi(r).startsWith("plain"));
    assert.ok(plainStart > 0);
    assert.ok(!rows[plainStart].startsWith("\x1b[1m"), JSON.stringify(rows[plainStart]));
  });

  test("a path wider than the row breaks after a slash", () => {
    const path = "/abcd".repeat(20);
    const rows = wrapTextWithAnsi(path, 40);
    assert.deepEqual(rows, [
      "/abcd/abcd/abcd/abcd/abcd/abcd/abcd/",
      "abcd/abcd/abcd/abcd/abcd/abcd/abcd/abcd/",
      "abcd/abcd/abcd/abcd/abcd",
    ]);
    assert.equal(rows.join(""), path);
  });

  test("a word with nowhere to break is cut at the edge, and later words join its last piece", () => {
    assert.deepEqual(wrapTextWithAnsi("a".repeat(50), 20), ["a".repeat(20), "a".repeat(20), "a".repeat(10)]);
    assert.deepEqual(wrapTextWithAnsi("x".repeat(30) + " tail", 20), ["x".repeat(20), "x".repeat(10) + " tail"]);
  });

  test("a word exactly the row's width fits on it", () => {
    assert.deepEqual(wrapTextWithAnsi("abcde fghij", 5), ["abcde", "fghij"]);
  });

  test("width 1 still covers every character", () => {
    const rows = wrapTextWithAnsi("ab c", 1);
    assert.deepEqual(rows, ["a", "b", "c"]);
  });

  test("a wide character that does not fit moves to the next row", () => {
    const rows = wrapTextWithAnsi("ab 中文字", 5);
    assert.deepEqual(rows, ["ab", "中文", "字"]);
    for (const row of rows) assert.ok(visibleWidth(row) <= 5);
  });

  test("a combining mark stays with its base", () => {
    const rows = wrapTextWithAnsi("ééé", 2);
    assert.deepEqual(rows, ["éé", "é"]);
  });

  test("an OSC sequence stays in place", () => {
    const link = "\x1b]8;;http://x\x07link\x1b]8;;\x07";
    const rows = wrapTextWithAnsi(`ab ${link} more words`, 8);
    assert.equal(rows[0], `ab ${link}`);
    assert.deepEqual(rows.slice(1), ["more", "words"]);
  });

  test("trailing spaces past the width are dropped from the last row", () => {
    const rows = wrapTextWithAnsi("one two" + " ".repeat(10), 5);
    assert.deepEqual(rows, ["one", "two  "]);
  });

  test("text that fits is returned unchanged (control)", () => {
    assert.deepEqual(wrapTextWithAnsi("\x1b[1mshort\x1b[0m  line", 40), ["\x1b[1mshort\x1b[0m  line"]);
    assert.deepEqual(wrapTextWithAnsi("  indented", 40), ["  indented"]);
    assert.deepEqual(wrapTextWithAnsi("first\nsecond", 20), ["first", "second"]);
  });

  test("no row is wider than the width", () => {
    const text = "\x1b[2mA fairly long dim sentence with /some/path/in-it_and.more and words\x1b[0m";
    for (const width of [1, 3, 7, 12, 20]) {
      for (const row of wrapTextWithAnsi(text, width)) assert.ok(visibleWidth(row) <= width, `${width}: ${JSON.stringify(row)}`);
    }
  });
});

describe("wrapRanges", () => {
  test("ranges are contiguous and cover the line", () => {
    for (const line of ["  leading spaces then words", "runs   of    spaces here", "     ", "", "plain", "tab\tis\tnot a break"]) {
      for (const width of [1, 4, 9, 40]) assertCovers(line, wrapRanges(line, width));
    }
  });

  test("the empty line is one empty range", () => {
    assert.deepEqual(wrapRanges("", 10), [{ start: 0, end: 0 }]);
  });

  test("a line of only spaces is one range", () => {
    assert.deepEqual(wrapRanges("      ", 2), [{ start: 0, end: 6 }]);
  });

  test("leading spaces stick to the first word, and break spaces end the upper row", () => {
    const line = "  lead   runs  of spaces   ";
    const ranges = wrapRanges(line, 6);
    assert.deepEqual(ranges.map((r) => line.slice(r.start, r.end)), ["  lead   ", "runs  ", "of ", "spaces   "]);
    for (const { start, end } of ranges) {
      assert.ok(cells(line.slice(start, end).replace(/ +$/, "")) <= 6);
      assert.ok(start === 0 || line[start] !== " ", "no row starts with a break space");
    }
  });

  test("width below 1 counts as 1", () => {
    assert.deepEqual(wrapRanges("ab", 0), [{ start: 0, end: 1 }, { start: 1, end: 2 }]);
  });

  test("an emoji (surrogate pair) is never split", () => {
    const line = "😀😀😀";
    assertCovers(line, wrapRanges(line, 2));
    assert.equal(wrapRanges(line, 2).length, 3);
  });
});

test("wrapStyled styles every row and splits no word", () => {
  const text = "Enter for the member list · Esc to go back";
  const rows = wrapStyled(text, 20, "\x1b[2m");
  assert.ok(rows.length > 1);
  for (const row of rows) {
    assert.ok(row.startsWith("\x1b[2m"), JSON.stringify(row));
    assert.ok(row.endsWith("\x1b[0m"), JSON.stringify(row));
    assert.ok(visibleWidth(row) <= 20, JSON.stringify(row));
  }
  assert.deepEqual(rows.map((r) => stripAnsi(r)).join(" ").split(" "), text.split(" "));
});

describe("markdown wraps through the same wrapper", () => {
  test("bold paragraph text keeps its bold on every row", () => {
    const rows = renderMarkdown("**bold text that is long enough to wrap**", 12);
    assert.ok(rows.length > 1);
    for (const row of rows) {
      assert.ok(row.startsWith("\x1b[1m"), JSON.stringify(row));
      assert.ok(visibleWidth(row) <= 12, JSON.stringify(row));
    }
  });

  test("a long code line wraps inside the gutter", () => {
    const rows = renderMarkdown("```\n" + "x ".repeat(30) + "\n```", 20);
    assert.ok(rows.length > 1);
    // The first row opens the line behind the bar; the rows it wrapped onto
    // are marked as continuing it, so a copy can join them back.
    rows.forEach((row, i) => {
      assert.ok(row.startsWith(i === 0 ? "\x1b[2m│\x1b[0m " : "\x1b[2m┆\x1b[0m "), JSON.stringify(row));
      assert.ok(visibleWidth(row) <= 20, JSON.stringify(row));
    });
  });

  test("a code block's language label wraps too", () => {
    const rows = renderMarkdown("```" + "averyveryverylonglanguagename\nx\n```", 12);
    for (const row of rows) assert.ok(visibleWidth(row) <= 12, JSON.stringify(row));
  });

  test("a wide table row wraps to the width", () => {
    const md = [
      "| name | description |",
      "| --- | --- |",
      "| alpha | a description far wider than thirty columns of terminal |",
    ].join("\n");
    const rows = renderMarkdown(md, 30);
    assert.ok(rows.length > 3);
    for (const row of rows) assert.ok(visibleWidth(row) <= 30, JSON.stringify(row));
  });

  test("a short line is unchanged (control)", () => {
    assert.deepEqual(renderMarkdown("short line", 40), ["short line"]);
  });

  test("the memo gives the same rows for the same content and width", () => {
    const md = "some *emphasised* words that wrap across several rows of text";
    const first = [...renderMarkdown(md, 15)];
    renderMarkdown(md, 30);
    assert.deepEqual(renderMarkdown(md, 15), first);
  });
});

describe("wrapCodeLine", () => {
  const SAMPLES = [
    `printf '%s\\n' 'exec "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" "$@"' > /opt/homebrew/bin/chrome-headless`,
    "    indented   with  runs    of spaces that   fall where a row  breaks",
    "averyveryverylongidentifierwithnowheretobreakatall",
    "a/very/long/path/that/only/breaks/after/slashes",
    "日本語のコードのコメントも折り返される日本語の行",
    "",
  ];

  test("rows join back into exactly the line and none is wider than the width", () => {
    for (const line of SAMPLES) {
      for (const width of [1, 5, 12, 20, 36]) {
        const rows = wrapCodeLine(line, width);
        assert.equal(rows.join(""), line, `width ${width}: ${JSON.stringify(rows)}`);
        for (const row of rows) {
          assert.ok(visibleWidth(row) <= Math.max(width, 2), `width ${width}: ${JSON.stringify(row)}`);
        }
      }
    }
  });

  test("it breaks between words where it can, keeping the space on the upper row", () => {
    assert.deepEqual(wrapCodeLine("chmod +x /opt/bin/x", 10), ["chmod +x ", "/opt/bin/x"]);
  });

  test("a line that fits is one row", () => {
    assert.deepEqual(wrapCodeLine("ls -la", 10), ["ls -la"]);
  });
});
