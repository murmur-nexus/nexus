// An escape sequence cut across two stdin reads: the decoder holds the cut-off
// end of a read and joins it to the next, and a held lone ESC becomes the Esc
// key once nothing follows it.

import { describe, test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";

import {
  ESCAPE_TIMEOUT_MS,
  KeyDecoder,
  MAX_HELD_ESCAPE,
  incompleteEscapeStart,
} from "../src/tui/keys.js";
import type { KeyEvent } from "../src/tui/keys.js";

// Nothing a cut report decodes to may be typed, nor clear the input.
function assertNoLeak(events: KeyEvent[]): void {
  for (const e of events) {
    assert.notEqual(e.key, "unknown", `leaked unknown ${JSON.stringify(e.raw)}`);
    assert.notEqual(e.key, "escape", "leaked escape");
    assert.ok(!(e.key === e.raw && !e.raw.startsWith("\x1b")), `leaked text ${JSON.stringify(e.raw)}`);
  }
}

describe("incompleteEscapeStart", () => {
  test("finds a cut CSI, SS3 or lone ESC at the very end of a read", () => {
    assert.equal(incompleteEscapeStart("\x1b"), 0);
    assert.equal(incompleteEscapeStart("ab\x1bO"), 2);
    assert.equal(incompleteEscapeStart("\x1b[<64;1;1M\x1b[<64;1"), 10);
    assert.equal(incompleteEscapeStart("x\x1b["), 1);
  });

  test("leaves terminated sequences, Alt+char and plain text alone", () => {
    assert.equal(incompleteEscapeStart("\x1b[<64;1;1M"), -1);
    assert.equal(incompleteEscapeStart("\x1bx"), -1);
    assert.equal(incompleteEscapeStart("\x1bOA"), -1);
    assert.equal(incompleteEscapeStart("abc"), -1);
    assert.equal(incompleteEscapeStart("\x1b[1\x01"), -1);
  });

  test("does not hold a tail longer than MAX_HELD_ESCAPE", () => {
    const long = "\x1b[" + "1".repeat(MAX_HELD_ESCAPE);
    assert.equal(incompleteEscapeStart(long), -1);
    const fits = "\x1b[" + "1".repeat(MAX_HELD_ESCAPE - 2);
    assert.equal(incompleteEscapeStart(fits), 0);
  });
});

describe("KeyDecoder across reads (S2)", () => {
  test("a wheel report cut before its final byte decodes once, as wheeldown", () => {
    const decoder = new KeyDecoder();
    assert.deepEqual(decoder.feed("\x1b[<65;10;5"), []);
    assert.equal(decoder.pendingEscape, "\x1b[<65;10;5");
    const events = decoder.feed("M");
    assert.deepEqual(events.map((e) => e.key), ["wheeldown"]);
    assert.equal(decoder.pendingEscape, "");
    assertNoLeak(events);
  });

  test("a report cut right after its ESC is not an Esc keypress", () => {
    const decoder = new KeyDecoder();
    const first = decoder.feed("\x1b");
    assert.deepEqual(first, []);
    const second = decoder.feed("[<64;10;5M");
    assert.deepEqual(second.map((e) => e.key), ["wheelup"]);
    assertNoLeak([...first, ...second]);
  });

  test("a whole report before a cut one is delivered at once", () => {
    const decoder = new KeyDecoder();
    const first = decoder.feed("\x1b[<64;1;1M\x1b[<64;1");
    assert.deepEqual(first.map((e) => e.key), ["wheelup"]);
    const second = decoder.feed(";1M");
    assert.deepEqual(second.map((e) => e.key), ["wheelup"]);
    assertNoLeak([...first, ...second]);
  });

  test("a report cut in three decodes once", () => {
    const decoder = new KeyDecoder();
    const events = [...decoder.feed("\x1b["), ...decoder.feed("<64;12"), ...decoder.feed(";7M")];
    assert.deepEqual(events.map((e) => e.key), ["wheelup"]);
    assertNoLeak(events);
  });

  test("a paste start marker cut across reads still opens the paste", () => {
    const decoder = new KeyDecoder();
    assert.deepEqual(decoder.feed("\x1b[20"), []);
    const events = decoder.feed("0~abc\x1b[201~");
    assert.equal(events.length, 1);
    assert.equal(events[0].key, "paste");
    assert.equal(events[0].raw, "abc");
  });

  test("an unterminated CSI longer than MAX_HELD_ESCAPE decodes at once, as unknown", () => {
    const decoder = new KeyDecoder();
    const raw = "\x1b[" + "1".repeat(MAX_HELD_ESCAPE);
    const events = decoder.feed(raw);
    assert.deepEqual(events.map((e) => e.key), ["unknown"]);
    assert.equal(decoder.pendingEscape, "");
  });
});

describe("KeyDecoder lone ESC timeout (S3)", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  test("a held ESC that nothing follows is the Esc key after ESCAPE_TIMEOUT_MS", () => {
    const calls: KeyEvent[][] = [];
    const decoder = new KeyDecoder({ onTimeout: (events) => calls.push(events) });
    assert.deepEqual(decoder.feed("\x1b"), []);
    mock.timers.tick(ESCAPE_TIMEOUT_MS - 1);
    assert.equal(calls.length, 0);
    mock.timers.tick(1);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], [{ raw: "\x1b", key: "escape", ctrl: false, shift: false, alt: false }]);
    assert.equal(decoder.pendingEscape, "");

    const after = decoder.feed("x");
    assert.deepEqual(after.map((e) => [e.key, e.alt]), [["x", false]]);
    mock.timers.tick(ESCAPE_TIMEOUT_MS * 2);
    assert.equal(calls.length, 1);
  });

  test("flush decodes the held ESC at once and cancels the timer", () => {
    const calls: KeyEvent[][] = [];
    const decoder = new KeyDecoder({ onTimeout: (events) => calls.push(events) });
    decoder.feed("\x1b");
    assert.deepEqual(decoder.flush().map((e) => e.key), ["escape"]);
    assert.deepEqual(decoder.flush(), []);
    mock.timers.tick(ESCAPE_TIMEOUT_MS);
    assert.equal(calls.length, 0);
  });

  test("reset drops the held ESC and cancels the timer", () => {
    const calls: KeyEvent[][] = [];
    const decoder = new KeyDecoder({ onTimeout: (events) => calls.push(events) });
    decoder.feed("\x1b");
    decoder.reset();
    assert.equal(decoder.pendingEscape, "");
    mock.timers.tick(ESCAPE_TIMEOUT_MS);
    assert.equal(calls.length, 0);
  });

  test("the rest of the sequence arriving in time cancels the timeout", () => {
    const calls: KeyEvent[][] = [];
    const decoder = new KeyDecoder({ onTimeout: (events) => calls.push(events) });
    decoder.feed("\x1b[<64;1");
    mock.timers.tick(ESCAPE_TIMEOUT_MS - 1);
    assert.deepEqual(decoder.feed(";1M").map((e) => e.key), ["wheelup"]);
    mock.timers.tick(ESCAPE_TIMEOUT_MS);
    assert.equal(calls.length, 0);
  });
});
