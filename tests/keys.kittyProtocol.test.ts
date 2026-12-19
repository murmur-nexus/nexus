// kitty keyboard protocol key reports (CSI ... u), which nexus turns on while
// its screen is up: every key it already knew still decodes to the same event,
// and a Super chord never acts as its bare key.
import { test } from "node:test";
import assert from "node:assert/strict";

import { KITTY_KEY, matchesKey, parseKey, splitKeySequences } from "../src/tui/keys.js";
import { Input } from "../src/tui/components/Input.js";
import { InputArea } from "../src/components/InputArea.js";
import { WatchLine } from "../src/components/WatchLine.js";
import { stripAnsi } from "../src/tui/index.js";

function pick(raw: string) {
  const e = parseKey(raw);
  return { key: e.key, ctrl: e.ctrl, shift: e.shift, alt: e.alt, super: e.super ?? false };
}

test("Esc report decodes to escape", () => {
  assert.deepEqual(pick("\x1b[27u"), { key: "escape", ctrl: false, shift: false, alt: false, super: false });
});

test("Ctrl+C report decodes to ctrl c and matches ctrl+c", () => {
  const e = parseKey("\x1b[99;5u");
  assert.deepEqual(pick("\x1b[99;5u"), { key: "c", ctrl: true, shift: false, alt: false, super: false });
  assert.equal(matchesKey(e, "ctrl+c"), true);
});

test("Ctrl+L report decodes to ctrl l", () => {
  assert.deepEqual(pick("\x1b[108;5u"), { key: "l", ctrl: true, shift: false, alt: false, super: false });
});

test("Alt+B report decodes to alt b", () => {
  assert.deepEqual(pick("\x1b[98;3u"), { key: "b", ctrl: false, shift: false, alt: true, super: false });
});

test("Shift+Tab report decodes to shift tab", () => {
  assert.deepEqual(pick("\x1b[9;2u"), { key: "tab", ctrl: false, shift: true, alt: false, super: false });
});

test("Shift+Enter report decodes to shift enter", () => {
  assert.deepEqual(pick("\x1b[13;2u"), { key: "enter", ctrl: false, shift: true, alt: false, super: false });
});

test("Super+Z report sets super and matches super+z, not z", () => {
  const e = parseKey("\x1b[122;9u");
  assert.equal(e.super, true);
  assert.equal(e.key, "z");
  assert.equal(matchesKey(e, "z"), false);
  assert.equal(matchesKey(e, "super+z"), true);
});

test("kitty's Ctrl+_ report decodes to ctrl+shift -", () => {
  assert.deepEqual(pick("\x1b[45;6u"), { key: "-", ctrl: true, shift: true, alt: false, super: false });
});

test("an unmodified key report is text an Input types, with or without a lock modifier", () => {
  for (const raw of ["\x1b[97u", "\x1b[97;65u"]) {
    const e = parseKey(raw);
    assert.equal(e.key, "a", raw);
    assert.equal(e.raw, "a", raw);
    const input = new Input();
    input.handleInput(e);
    assert.equal(input.getValue(), "a", raw);
  }
});

test("private-use keys with no legacy meaning and hyper/meta chords are unknown", () => {
  assert.equal(parseKey(`\x1b[${KITTY_KEY.MEDIA_PLAY}u`).key, "unknown");
  assert.equal(parseKey("\x1b[97;17u").key, "unknown");
});

// A kitty report for keypad key `name`, with an optional modifiers field.
function kp(name: keyof typeof KITTY_KEY, mods?: number): string {
  return `\x1b[${KITTY_KEY[name]}${mods === undefined ? "" : `;${mods}`}u`;
}

function inputHolding(text: string): Input {
  const input = new Input();
  input.focused = true;
  for (const ch of text) input.handleInput(parseKey(ch));
  return input;
}

function row(input: Input): string {
  return stripAnsi(input.render(80)[0]);
}

test("keypad Enter decodes to enter and sends the prompt", () => {
  const e = parseKey(kp("KP_ENTER"));
  assert.deepEqual({ key: e.key, ctrl: e.ctrl, shift: e.shift, alt: e.alt }, { key: "enter", ctrl: false, shift: false, alt: false });
  assert.equal("super" in e, false);
  const input = inputHolding("hi");
  const sent: string[] = [];
  input.onSubmit = (v) => sent.push(v);
  input.handleInput(e);
  assert.deepEqual(sent, ["hi"]);
  assert.deepEqual(pick(kp("KP_ENTER", 2)), { key: "enter", ctrl: false, shift: true, alt: false, super: false });
});

test("keypad navigation keys decode to the keys they stand for", () => {
  const named: [keyof typeof KITTY_KEY, string][] = [
    ["KP_LEFT", "left"], ["KP_RIGHT", "right"], ["KP_UP", "up"], ["KP_DOWN", "down"],
    ["KP_PAGE_UP", "pageup"], ["KP_PAGE_DOWN", "pagedown"], ["KP_HOME", "home"], ["KP_END", "end"],
    ["KP_INSERT", "insert"], ["KP_DELETE", "delete"],
  ];
  for (const [name, key] of named) {
    assert.deepEqual(pick(kp(name)), { key, ctrl: false, shift: false, alt: false, super: false }, name);
  }
  assert.deepEqual(pick(kp("KP_LEFT", 5)), { key: "left", ctrl: true, shift: false, alt: false, super: false });
});

test("keypad Left, Home and Delete edit an Input like the main keys", () => {
  const left = inputHolding("abc");
  left.handleInput(parseKey(kp("KP_LEFT")));
  assert.equal(row(left), "  › ab█c");
  const home = inputHolding("abc");
  home.handleInput(parseKey(kp("KP_HOME")));
  assert.equal(row(home), "  › █abc");
  home.handleInput(parseKey(kp("KP_DELETE")));
  assert.equal(home.getValue(), "bc");
});

test("keypad text keys decode to their characters, which an Input types", () => {
  const text: [keyof typeof KITTY_KEY, string][] = [
    ["KP_0", "0"], ["KP_1", "1"], ["KP_2", "2"], ["KP_3", "3"], ["KP_4", "4"],
    ["KP_5", "5"], ["KP_6", "6"], ["KP_7", "7"], ["KP_8", "8"], ["KP_9", "9"],
    ["KP_DECIMAL", "."], ["KP_DIVIDE", "/"], ["KP_MULTIPLY", "*"], ["KP_SUBTRACT", "-"],
    ["KP_ADD", "+"], ["KP_EQUAL", "="], ["KP_SEPARATOR", ","],
  ];
  for (const [name, ch] of text) {
    const e = parseKey(kp(name));
    assert.equal(e.key, ch, name);
    assert.equal(e.raw, ch, name);
  }
  const input = new Input();
  for (const name of ["KP_1", "KP_DECIMAL", "KP_5"] as const) input.handleInput(parseKey(kp(name)));
  assert.equal(input.getValue(), "1.5");
  const numLock = parseKey(kp("KP_7", 129));
  assert.equal(numLock.key, "7");
  assert.equal(numLock.raw, "7");
});

test("a keypad digit with Ctrl keeps the modifier and types nothing", () => {
  const e = parseKey(kp("KP_5", 5));
  assert.deepEqual({ key: e.key, ctrl: e.ctrl }, { key: "5", ctrl: true });
  const input = new Input();
  input.handleInput(e);
  assert.equal(input.getValue(), "");
});

test("Ctrl+[ alone decodes to escape and clears the prompt, which Ctrl+Z undoes", () => {
  assert.deepEqual(pick("\x1b[91;5u"), { key: "escape", ctrl: false, shift: false, alt: false, super: false });
  const area = new InputArea();
  area.focused = true;
  area.setMode("active");
  for (const ch of "hello") area.handleInput(parseKey(ch));
  area.handleInput(parseKey("\x1b[91;5u"));
  assert.equal(area.value, "");
  area.handleInput(parseKey("\x1a"));
  assert.equal(area.value, "hello");
});

test("Ctrl+I and Ctrl+M alone decode to tab and enter", () => {
  assert.deepEqual(pick("\x1b[105;5u"), { key: "tab", ctrl: false, shift: false, alt: false, super: false });
  assert.deepEqual(pick("\x1b[109;5u"), { key: "enter", ctrl: false, shift: false, alt: false, super: false });
});

test("Ctrl with another modifier decodes as reported", () => {
  assert.deepEqual(pick("\x1b[91;6u"), { key: "[", ctrl: true, shift: true, alt: false, super: false });
  const e = parseKey("\x1b[99;6u");
  assert.deepEqual(pick("\x1b[99;6u"), { key: "c", ctrl: true, shift: true, alt: false, super: false });
  assert.equal(matchesKey(e, "ctrl+c"), false);
});

test("a key release is not a keypress", () => {
  assert.equal(parseKey("\x1b[97;1:3u").key, "unknown");
  assert.equal(parseKey("\x1b[97;1:2u").key, "a", "a repeat still is");
});

test("a CSI-u report splits from the text after it", () => {
  assert.deepEqual(splitKeySequences("\x1b[99;5ua"), ["\x1b[99;5u", "a"]);
});

test("Super+Q does not match q", () => {
  assert.equal(matchesKey(parseKey("\x1b[113;9u"), "q"), false);
});

test("a Super chord types nothing into an Input", () => {
  const input = new Input();
  input.handleInput(parseKey("\x1b[97;9u"));
  assert.equal(input.getValue(), "");
});

test("Super+S does not open the steer question; s does", () => {
  const line = new WatchLine("m");
  line.setPhase("watching");
  let steers = 0;
  line.onSteerRequested = () => { steers++; };
  line.handleInput(parseKey("\x1b[115;9u"));
  assert.equal(steers, 0);
  line.handleInput(parseKey("s"));
  assert.equal(steers, 1);
});

test("legacy sequences still decode as before", () => {
  assert.equal(parseKey("\x1b[A").key, "up");
  assert.equal(parseKey("\x1b[Z").shift, true);
  assert.equal(parseKey("\x1b[1;5C").ctrl, true);
  assert.equal(parseKey("\x1b[3~").key, "delete");
  assert.equal(parseKey("\x1b[<64;10;5M").key, "wheelup");
});
