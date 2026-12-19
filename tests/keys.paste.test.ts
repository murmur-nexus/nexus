// Decoding for multi-line editing: bracketed paste as one event (also across
// reads), Shift/Alt+Enter in the forms terminals send them, and Alt+arrows.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { KeyDecoder, PASTE_END, PASTE_START, parseKey } from "../src/tui/keys.js";

describe("KeyDecoder (S8)", () => {
  test("a paste between keys is one event with the text exactly as received", () => {
    const events = new KeyDecoder().feed("x\x1b[200~one\rtwo\r\nthree\x1b[201~\r");
    assert.deepEqual(events, [
      { raw: "x", key: "x", ctrl: false, shift: false, alt: false },
      { raw: "one\rtwo\r\nthree", key: "paste", ctrl: false, shift: false, alt: false },
      { raw: "\r", key: "enter", ctrl: false, shift: false, alt: false },
    ]);
  });

  test("a paste stays open across reads, even with its end marker split", () => {
    const decoder = new KeyDecoder();
    assert.deepEqual(decoder.feed("\x1b[200~abc"), []);
    assert.deepEqual(decoder.feed("def\x1b[20"), []);
    assert.deepEqual(decoder.feed("1~y"), [
      { raw: "abcdef", key: "paste", ctrl: false, shift: false, alt: false },
      { raw: "y", key: "y", ctrl: false, shift: false, alt: false },
    ]);
  });

  test("an end marker split one byte in is found", () => {
    const decoder = new KeyDecoder();
    assert.deepEqual(decoder.feed("\x1b[200~ab\x1b"), []);
    assert.deepEqual(decoder.feed("[201~").map((e) => [e.key, e.raw]), [["paste", "ab"]]);
  });

  test("an empty paste produces no event", () => {
    assert.deepEqual(new KeyDecoder().feed("\x1b[200~\x1b[201~"), []);
  });

  test("keys without a paste decode as before", () => {
    assert.deepEqual(new KeyDecoder().feed("\x1b[A\x1b[B").map((e) => e.key), ["up", "down"]);
  });

  test("two pastes in one read are two events", () => {
    const events = new KeyDecoder().feed(`${PASTE_START}a${PASTE_END}b${PASTE_START}c${PASTE_END}`);
    assert.deepEqual(events.map((e) => [e.key, e.raw]), [["paste", "a"], ["b", "b"], ["paste", "c"]]);
  });

  test("reset drops a half-received paste", () => {
    const decoder = new KeyDecoder();
    decoder.feed("\x1b[200~abc");
    decoder.reset();
    assert.deepEqual(decoder.feed("q").map((e) => e.key), ["q"]);
  });
});

describe("parseKey: keys that start a line (S7)", () => {
  for (const raw of ["\x1b\r", "\x1b[13;3u", "\x1b[27;3;13~"]) {
    test(`${JSON.stringify(raw)} is Alt+Enter`, () => {
      assert.deepEqual(parseKey(raw), { raw, key: "enter", ctrl: false, shift: false, alt: true });
    });
  }
  for (const raw of ["\x1b[13;2u", "\x1b[27;2;13~"]) {
    test(`${JSON.stringify(raw)} is Shift+Enter`, () => {
      assert.deepEqual(parseKey(raw), { raw, key: "enter", ctrl: false, shift: true, alt: false });
    });
  }
  test("a bare CR is still a plain Enter and LF still Ctrl+J", () => {
    assert.deepEqual(parseKey("\r"), { raw: "\r", key: "enter", ctrl: false, shift: false, alt: false });
    assert.deepEqual(parseKey("\n"), { raw: "\n", key: "j", ctrl: true, shift: false, alt: false });
  });
});

describe("parseKey: Alt+arrows (S9)", () => {
  for (const [final, key] of [["A", "up"], ["B", "down"], ["C", "right"], ["D", "left"]] as const) {
    test(`\\x1b[1;3${final} is Alt+${key}`, () => {
      const raw = `\x1b[1;3${final}`;
      assert.deepEqual(parseKey(raw), { raw, key, ctrl: false, shift: false, alt: true });
    });
  }
  test("Alt+b and Alt+f stay Alt+letters", () => {
    assert.deepEqual(parseKey("\x1bb"), { raw: "\x1bb", key: "b", ctrl: false, shift: false, alt: true });
    assert.deepEqual(parseKey("\x1bf"), { raw: "\x1bf", key: "f", ctrl: false, shift: false, alt: true });
  });
});

describe("parseKey: Home/End in every form", () => {
  for (const [raw, key] of [
    ["\x1b[H", "home"], ["\x1bOH", "home"], ["\x1b[1~", "home"], ["\x1b[7~", "home"],
    ["\x1b[F", "end"], ["\x1bOF", "end"], ["\x1b[4~", "end"], ["\x1b[8~", "end"],
  ] as const) {
    test(`${JSON.stringify(raw)} is ${key}`, () => {
      assert.deepEqual(parseKey(raw), { raw, key, ctrl: false, shift: false, alt: false });
    });
  }
});
