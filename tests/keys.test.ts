import { test } from "node:test";
import assert from "node:assert/strict";

import { parseKey, splitKeySequences } from "../src/tui/keys.js";
import { Input } from "../src/tui/components/Input.js";

test("unmatched CSI sequence parses to a non-printable sentinel, not the raw sequence", () => {
  // "\x1b[99~" (CSI + "99~") does not match any recognized case.
  const event = parseKey("\x1b[99~");
  assert.equal(event.key, "unknown");
  assert.notEqual(event.key, event.raw);
});

test("unmatched SS3 sequence (synthetic F1) parses to the same sentinel", () => {
  const event = parseKey("\x1bOP");
  assert.equal(event.key, "unknown");
});

test("SGR mouse wheel-up parses to key: wheelup", () => {
  const event = parseKey("\x1b[<64;10;5M");
  assert.equal(event.key, "wheelup");
  assert.equal(event.ctrl, false);
});

test("SGR mouse wheel-down parses to key: wheeldown", () => {
  const event = parseKey("\x1b[<65;10;5M");
  assert.equal(event.key, "wheeldown");
});

test("SGR mouse click (non-wheel) parses to an explicit non-printable key, not unknown or raw text", () => {
  const event = parseKey("\x1b[<0;10;5M");
  assert.equal(event.key, "mouse");
  assert.notEqual(event.key, event.raw);
});

test("Shift+Tab (CSI Z, back-tab) parses to tab with shift set", () => {
  assert.deepStrictEqual(parseKey("\x1b[Z"), { raw: "\x1b[Z", key: "tab", ctrl: false, shift: true, alt: false });
  assert.deepStrictEqual(parseKey("\t"), { raw: "\t", key: "tab", ctrl: false, shift: false, alt: false });
  assert.deepEqual(splitKeySequences("\x1b[Z"), ["\x1b[Z"]);
});

test("Shift/Ctrl Page Up/Down parse with modifiers set", () => {
  assert.deepStrictEqual(parseKey("\x1b[5;2~"), { raw: "\x1b[5;2~", key: "pageup", ctrl: false, shift: true, alt: false });
  assert.deepStrictEqual(parseKey("\x1b[5;5~"), { raw: "\x1b[5;5~", key: "pageup", ctrl: true, shift: false, alt: false });
  assert.deepStrictEqual(parseKey("\x1b[6;2~"), { raw: "\x1b[6;2~", key: "pagedown", ctrl: false, shift: true, alt: false });
  assert.deepStrictEqual(parseKey("\x1b[6;5~"), { raw: "\x1b[6;5~", key: "pagedown", ctrl: true, shift: false, alt: false });
});

test("bare ESC byte still parses to key: escape", () => {
  const event = parseKey("\x1b");
  assert.equal(event.key, "escape");
});

test("legitimate multi-byte printable input (non-escape) is unaffected", () => {
  // Two-byte UTF-8 character (e.g. "é") arriving as one chunk.
  const event = parseKey("é");
  assert.equal(event.raw, "é");
  assert.equal(event.key, "é");
});

test("Input.handleInput does not splice raw bytes for an unmatched-escape event", () => {
  const input = new Input();
  const event = parseKey("\x1bOP");
  input.handleInput(event);
  assert.equal(input.getValue(), "");
});

test("Input.handleInput does not splice raw bytes for wheelup/wheeldown events", () => {
  const input = new Input();
  input.handleInput(parseKey("\x1b[<64;10;5M"));
  input.handleInput(parseKey("\x1b[<65;10;5M"));
  assert.equal(input.getValue(), "");
});

test("Input.handleInput still inserts legitimate printable text", () => {
  const input = new Input();
  input.handleInput(parseKey("h"));
  input.handleInput(parseKey("i"));
  assert.equal(input.getValue(), "hi");
});

// ── splitKeySequences ─────────────────────────────────────────────────────────
//
// One stdin read is not one keypress: a wheel spin, a held arrow key or a drag
// all arrive coalesced. Before these were split, the whole batch parsed as a
// single "unknown" and every event in it was dropped.

test("a batch of wheel reports yields one event per tick", () => {
  const tick = "\x1b[<64;10;5M";
  const events = splitKeySequences(tick + tick + tick).map((s) => parseKey(s).key);
  assert.deepEqual(events, ["wheelup", "wheelup", "wheelup"]);
});

test("mixed wheel directions in one chunk keep their order", () => {
  const raw = "\x1b[<64;10;5M\x1b[<65;10;5M\x1b[<64;10;5M";
  assert.deepEqual(splitKeySequences(raw).map((s) => parseKey(s).key), ["wheelup", "wheeldown", "wheelup"]);
});

test("a held arrow key yields one event per repeat", () => {
  assert.deepEqual(splitKeySequences("\x1b[B\x1b[B\x1b[B").map((s) => parseKey(s).key), ["down", "down", "down"]);
});

test("an escape sequence followed by a character splits into both", () => {
  assert.deepEqual(splitKeySequences("\x1b[Ba").map((s) => parseKey(s).key), ["down", "a"]);
});

test("a run of printable text stays one token, so a paste is one event", () => {
  assert.deepEqual(splitKeySequences("hello world"), ["hello world"]);
});

test("a control character terminates a text run instead of being swallowed by it", () => {
  assert.deepEqual(splitKeySequences("abc\r").map((s) => parseKey(s).key), ["abc", "enter"]);
});

test("SGR parameter bytes are not mistaken for a sequence terminator", () => {
  // `<`, digits and `;` are all in the CSI parameter range; only M/m ends it.
  assert.deepEqual(splitKeySequences("\x1b[<32;118;24M"), ["\x1b[<32;118;24M"]);
});

test("a single sequence is unchanged, and an empty chunk yields nothing", () => {
  assert.deepEqual(splitKeySequences("\x1b[<64;10;5M"), ["\x1b[<64;10;5M"]);
  assert.deepEqual(splitKeySequences(""), []);
});

test("a truncated escape sequence is returned whole rather than dropped", () => {
  assert.deepEqual(splitKeySequences("\x1b["), ["\x1b["]);
  assert.deepEqual(splitKeySequences("\x1b"), ["\x1b"]);
});

// ── non-ASCII input ───────────────────────────────────────────────────────────
//
// stdin is decoded as UTF-8. Read as latin1 — which "binary" means — a typed `∞`
// arrives as its three bytes and is inserted as three pieces of mojibake.

test("a multi-byte character is one keystroke, not one per byte", () => {
  assert.deepEqual(splitKeySequences("∞"), ["∞"]);
  assert.equal(parseKey("∞").key, "∞");
});

test("a run of them survives intact, spaces and digits included", () => {
  const typed = "∞  ∿  8  ∿  ∞";
  assert.deepEqual(splitKeySequences(typed), [typed], "one printable run, one event");
  assert.equal(parseKey(typed).key, typed);
});

test("what latin1 would have made of it is not what arrives", () => {
  const mojibake = Buffer.from("∞", "utf8").toString("binary");
  assert.notEqual(mojibake, "∞");
  assert.equal([...mojibake].length, 3, "three characters where there should be one");
});

test("an escape sequence beside a multi-byte character still splits correctly", () => {
  // Escape sequences are ASCII under either decoding, so the tokenizer is
  // unaffected — but a chunk can carry both.
  assert.deepEqual(splitKeySequences("\x1b[B∿"), ["\x1b[B", "∿"]);
});

test("the terminal decodes stdin as UTF-8", async () => {
  const source = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../src/tui/terminal.ts", import.meta.url), "utf8"),
  );
  assert.match(source, /setEncoding\("utf8"\)/);
  assert.ok(!source.includes('setEncoding("binary")'), "latin1 mangles every non-ASCII keystroke");
});

test("the Tab byte parses to key: tab, not Ctrl+I; other control bytes are still Ctrl+letter", () => {
  assert.deepEqual(parseKey("\t"), { raw: "\t", key: "tab", ctrl: false, shift: false, alt: false });
  assert.deepEqual(parseKey("\x03"), { raw: "\x03", key: "c", ctrl: true, shift: false, alt: false });
  assert.equal(parseKey("\r").key, "enter");
});
