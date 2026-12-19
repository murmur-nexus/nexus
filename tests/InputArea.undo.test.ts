// Undo as the session prompt drives it: Esc and Ctrl+L throw the text away
// and can be undone, while a send leaves nothing behind.
import { test } from "node:test";
import assert from "node:assert/strict";

import { InputArea } from "../src/components/InputArea.js";
import { resolveSlashEntries } from "../src/components/commandRegistry.js";
import { parseKey } from "../src/tui/keys.js";
import { stripAnsi } from "../src/tui/index.js";

function setup() {
  const area = new InputArea();
  area.focused = true;
  area.setMode("active");
  const submitted: string[] = [];
  let clears = 0;
  area.onSubmit = (v) => submitted.push(v);
  area.onClear = () => { clears++; };
  return { area, submitted, clears: () => clears };
}

function type(area: InputArea, text: string): void {
  for (const ch of text) area.handleInput(parseKey(ch));
}

function press(area: InputArea, key: string) {
  return area.handleInput(parseKey(key));
}

for (const [name, clearKey] of [["Esc", "\x1b"], ["Ctrl+L", "\x0c"]] as const) {
  test(`Ctrl+Z after ${name} brings back the text and the cursor`, () => {
    const { area, clears } = setup();
    type(area, "hello");
    press(area, "\x1b[D");
    press(area, "\x1b[D");
    press(area, clearKey);
    assert.equal(area.value, "");
    assert.equal(clears(), 1);
    press(area, "\x1a");
    assert.equal(area.value, "hello");
    assert.equal(stripAnsi(area.render(80)[0]), "  › hel█lo");
  });
}

test("after a send, Ctrl+Z does nothing and Up offers no cleared draft", () => {
  const { area, submitted } = setup();
  type(area, "hi");
  press(area, "\r");
  assert.deepEqual(submitted, ["hi"]);
  press(area, "\x1a");
  assert.equal(area.value, "");
  assert.equal(press(area, "\x1b[A"), undefined);
  assert.equal(area.value, "");
});

test("Up on the empty prompt shows the draft Esc threw away", () => {
  const { area } = setup();
  type(area, "hello world");
  press(area, "\x1b");
  assert.deepEqual(press(area, "\x1b[A"), { consume: true });
  assert.equal(area.value, "hello world");
});

test("a completion from the / list undoes as one step", () => {
  const { area } = setup();
  const { entries } = resolveSlashEntries([
    { name: "review", description: "Review a file", kind: "widget", source: "claude", scope: "user", rank: 200, run: () => {} },
  ]);
  area.setSlashSource(() => entries);
  type(area, "/rev");
  assert.equal(area.slashMenuOpen, true);
  press(area, "\r");
  assert.equal(area.value, "/review ");
  press(area, "\x1a");
  assert.equal(area.value, "/rev");
});
