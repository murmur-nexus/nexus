// The `/` list as the input area drives it: opening, filtering, selecting, filling
// and closing, from parsed key events. No terminal, no disk, no capsule.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { InputArea } from "../src/components/InputArea.js";
import { builtinSlashProvider, resolveSlashEntries } from "../src/components/commandRegistry.js";
import type { ResolvedSlashEntry, SlashEntry } from "../src/components/commandRegistry.js";
import { parseKey } from "../src/tui/keys.js";
import { stripAnsi } from "../src/tui/index.js";
import { DEFAULT_CONFIG } from "../src/config.js";

function entry(name: string, source: string, extra: Partial<SlashEntry> = {}): SlashEntry {
  return { name, description: `${name} entry`, kind: "widget", source, scope: "user", rank: 200, run: () => {}, ...extra };
}

const ENTRIES: readonly ResolvedSlashEntry[] = resolveSlashEntries([
  ...builtinSlashProvider.list({ cwd: "/", home: "/", env: {}, config: DEFAULT_CONFIG, warn: () => {} }),
  entry("review", "claude", { argumentHint: "[file]", description: "Review a file" }),
  entry("deco", "claude"),
  entry("plain", "fake"),
]).entries;

function setup() {
  const area = new InputArea();
  area.focused = true;
  area.setMode("active");
  const calls = { source: 0, clear: 0 };
  const submitted: string[] = [];
  area.setSlashSource(() => {
    calls.source++;
    return ENTRIES;
  });
  area.onSubmit = (v) => submitted.push(v);
  area.onClear = () => { calls.clear++; };
  return { area, calls, submitted };
}

function type(area: InputArea, text: string): void {
  for (const ch of text) area.handleInput(parseKey(ch));
}

const key = (raw: string) => parseKey(raw);
const ENTER = "\r";
const ESC = "\x1b";
const TAB = "\t";
const SHIFT_TAB = "\x1b[Z";
const UP = "\x1b[A";
const DOWN = "\x1b[B";

/** The input's own rows: the last row, since every value here fits one line. */
function inputRow(area: InputArea): string {
  return area.render(80).at(-1)!;
}

describe("typing / opens the list above the input", () => {
  test("/ → a row for every entry, above  › /█", () => {
    const { area, calls } = setup();
    type(area, "/");
    const rows = area.render(80);
    assert.equal(rows.length, ENTRIES.length + 1);
    assert.equal(rows.at(-1), "  › /█");
    const plain = rows.slice(0, -1).map(stripAnsi);
    for (const [i, e] of ENTRIES.entries()) assert.ok(plain[i].includes(`/${e.addresses[0]} `), plain[i]);
    assert.ok(plain.some((r) => r.includes("/help")) && plain.some((r) => r.includes("/config")));
    assert.equal(calls.source, 1);
  });

  test("/co → /config is first", () => {
    const { area } = setup();
    type(area, "/co");
    assert.match(stripAnsi(area.render(80)[0]), /^  ❯ \/config /);
    assert.equal(area.selectedAddress(), "config");
  });

  test("/zzzq → only the input's own rows, and Enter submits /zzzq", () => {
    const { area, submitted } = setup();
    type(area, "/zzzq");
    assert.equal(area.slashMenuOpen, true);
    assert.deepEqual(area.render(80), ["  › /zzzq█"]);
    area.handleInput(key(ENTER));
    assert.deepEqual(submitted, ["/zzzq"]);
  });

  test("/rev + Enter fills /review  with the hint dim after the cursor, and sends nothing", () => {
    const { area, submitted } = setup();
    type(area, "/rev");
    area.handleInput(key(ENTER));
    assert.equal(area.value, "/review ");
    assert.equal(area.slashMenuOpen, false);
    assert.deepEqual(submitted, []);
    assert.equal(inputRow(area), "  › /review █\x1b[2m[file]\x1b[0m");
    assert.equal(area.render(80).length, 1, "no list rows once filled");
    area.handleInput(key("\x1b[D"));
    assert.equal(inputRow(area), "  › /review█ ", "the hint hides while the cursor is not at the end");
    area.handleInput(key("\x1b[C"));
    assert.equal(inputRow(area), "  › /review █\x1b[2m[file]\x1b[0m", "and returns, since moving is not an edit");
    type(area, "x");
    assert.equal(inputRow(area), "  › /review x█");
    area.handleInput(key(ENTER));
    assert.deepEqual(submitted, ["/review x"], "a later Enter sends");
  });

  test("Enter on an entry with no argument hint fills with no ghost", () => {
    const { area } = setup();
    type(area, "/pla");
    area.handleInput(key(ENTER));
    assert.equal(inputRow(area), "  › /plain █");
  });

  test("Enter on a qualified address fills /claude:deco ", () => {
    const { area } = setup();
    type(area, "/claude:d");
    assert.equal(area.selectedAddress(), "claude:deco");
    area.handleInput(key(ENTER));
    assert.equal(area.value, "/claude:deco ");
  });

  test("Esc closes the list and keeps the text; a second Esc clears and fires onClear", () => {
    const { area, calls } = setup();
    type(area, "/co");
    area.handleInput(key(ESC));
    assert.equal(area.value, "/co");
    assert.equal(area.slashMenuOpen, false);
    assert.equal(calls.clear, 0);
    assert.deepEqual(area.render(80), ["  › /co█"]);
    area.handleInput(key(ESC));
    assert.equal(area.value, "");
    assert.equal(calls.clear, 1);
  });

  test("Esc then a letter reopens the list", () => {
    const { area, calls } = setup();
    type(area, "/c");
    area.handleInput(key(ESC));
    type(area, "o");
    assert.equal(area.slashMenuOpen, true);
    assert.equal(area.selectedAddress(), "config");
    assert.equal(calls.source, 2, "a reopening asks the source again");
  });

  test("Tab/Shift+Tab/Down/Up move the selection", () => {
    const { area } = setup();
    type(area, "/");
    const order = ENTRIES.map((e) => e.addresses[0]);
    assert.equal(area.selectedAddress(), order[0]);
    area.handleInput(key(TAB));
    assert.equal(area.selectedAddress(), order[1]);
    area.handleInput(key(DOWN));
    assert.equal(area.selectedAddress(), order[2]);
    area.handleInput(key(SHIFT_TAB));
    assert.equal(area.selectedAddress(), order[1]);
    area.handleInput(key(UP));
    assert.equal(area.selectedAddress(), order[0]);
    area.handleInput(key(UP));
    assert.equal(area.selectedAddress(), order.at(-1), "Up from the first wraps to the last");
    assert.equal(area.value, "/", "moving never changes the text");
  });

  test("backspacing /c → / → '' shows everything at /, then closes", () => {
    const { area } = setup();
    type(area, "/c");
    area.handleInput(key("\x7f"));
    assert.equal(area.value, "/");
    assert.equal(area.render(80).length, ENTRIES.length + 1);
    area.handleInput(key("\x7f"));
    assert.equal(area.value, "");
    assert.equal(area.slashMenuOpen, false);
    assert.deepEqual(area.render(80), ["  › █"]);
  });

  test("the source is called once per opening, not per keystroke", () => {
    const { area, calls } = setup();
    type(area, "/conf");
    area.handleInput(key("\x7f"));
    area.handleInput(key(TAB));
    assert.equal(calls.source, 1);
  });
});

describe("control: text that does not start with / opens nothing", () => {
  for (const text of ["hello", "a/co", " /co"]) {
    test(`${JSON.stringify(text)} draws no list rows and never calls the source`, () => {
      const { area, calls } = setup();
      type(area, text);
      assert.equal(area.slashMenuOpen, false);
      assert.deepEqual(area.render(80), [`  › ${text}█`]);
      assert.equal(calls.source, 0);
    });
  }

  test("/review x closes the list at the space", () => {
    const { area } = setup();
    type(area, "/review");
    assert.equal(area.slashMenuOpen, true);
    type(area, " ");
    assert.equal(area.slashMenuOpen, false);
    type(area, "x");
    assert.deepEqual(area.render(80), ["  › /review x█"]);
  });

  test("a paste of /foo bar arrives as one event and leaves the list closed", () => {
    const { area, calls } = setup();
    area.handleInput(key("/foo bar"));
    assert.equal(area.value, "/foo bar");
    assert.equal(area.slashMenuOpen, false);
    assert.equal(calls.source, 0);
  });

  test("no source set: / opens nothing; setting null closes an open list", () => {
    const area = new InputArea();
    area.focused = true;
    area.setMode("active");
    type(area, "/");
    assert.equal(area.slashMenuOpen, false);
    area.setSlashSource(() => ENTRIES);
    type(area, "c");
    assert.equal(area.slashMenuOpen, true);
    area.setSlashSource(null);
    assert.equal(area.slashMenuOpen, false);
  });

  test("leaving the active mode closes the list", () => {
    const { area } = setup();
    type(area, "/");
    area.setMode("working");
    assert.equal(area.slashMenuOpen, false);
    assert.deepEqual(area.render(80), ["  \x1b[2m› _\x1b[0m"]);
  });
});
