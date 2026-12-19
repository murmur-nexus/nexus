// Prompt history as the input area drives it: every send saved through the store,
// Up/Down walking it, an edited recall saving nothing, and the `/` list shut while
// recalling. Each store is a PromptHistory on a temp file; no terminal, no capsule.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { InputArea } from "../src/components/InputArea.js";
import { builtinSlashProvider, resolveSlashEntries } from "../src/components/commandRegistry.js";
import type { ResolvedSlashEntry, SlashEntry } from "../src/components/commandRegistry.js";
import { PromptHistory } from "../src/promptHistory.js";
import { parseKey } from "../src/tui/keys.js";
import { stripAnsi } from "../src/tui/index.js";
import { DEFAULT_CONFIG } from "../src/config.js";

function entry(name: string, source: string, extra: Partial<SlashEntry> = {}): SlashEntry {
  return { name, description: `${name} entry`, kind: "widget", source, scope: "user", rank: 200, run: () => {}, ...extra };
}

const ENTRIES: readonly ResolvedSlashEntry[] = resolveSlashEntries([
  ...builtinSlashProvider.list({ cwd: "/", home: "/", env: {}, config: DEFAULT_CONFIG, warn: () => {} }),
  entry("review", "claude", { argumentHint: "[file]", description: "Review a file" }),
]).entries;

const ENTER = "\r";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const LEFT = "\x1b[D";

function store(): { file: string; history: PromptHistory } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-areahist-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-areahist-project-"));
  const file = path.join(dir, "nexus-prompt-history.json");
  return { file, history: new PromptHistory(project, file) };
}

function area(history: PromptHistory | null, slash = false): { area: InputArea; submitted: string[] } {
  const a = new InputArea();
  a.focused = true;
  a.setMode("active");
  if (slash) a.setSlashSource(() => ENTRIES);
  a.setHistory(history);
  const submitted: string[] = [];
  a.onSubmit = (v) => submitted.push(v);
  return { area: a, submitted };
}

function type(a: InputArea, text: string): void {
  for (const ch of text) a.handleInput(parseKey(ch));
}

function send(a: InputArea, text: string): void {
  type(a, text);
  a.handleInput(parseKey(ENTER));
}

const press = (a: InputArea, raw: string) => a.handleInput(parseKey(raw));
const inputRow = (a: InputArea) => stripAnsi(a.render(80).at(-1)!);

describe("sent prompts come back on Up", () => {
  test("three sends, then Up×4 gives three, two, one, one", () => {
    const { history } = store();
    const { area: a, submitted } = area(history);
    send(a, "one");
    send(a, "two");
    send(a, "three");
    assert.deepEqual(submitted, ["one", "two", "three"]);
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) {
      assert.deepEqual(press(a, UP), { consume: true });
      seen.push(a.value);
    }
    assert.deepEqual(seen, ["three", "two", "one", "one"]);
  });

  test("Down past the newest restores the draft, cursor included, and a further Down is not consumed", () => {
    const { history } = store();
    const { area: a } = area(history);
    send(a, "one");
    send(a, "two");
    type(a, "draft");
    press(a, LEFT);
    press(a, LEFT);
    press(a, UP);
    press(a, UP);
    press(a, DOWN);
    assert.equal(a.value, "two");
    press(a, DOWN);
    assert.equal(a.value, "draft");
    assert.equal(inputRow(a), "  › dra█ft");
    assert.equal(press(a, DOWN), undefined);
  });

  test("the prompt is recorded trimmed, before onSubmit, even when the send is then refused", () => {
    const { history } = store();
    const { area: a } = area(history);
    const seenAtSubmit: (readonly string[])[] = [];
    a.onSubmit = () => seenAtSubmit.push([...history.entries()]);
    send(a, "  padded  ");
    assert.deepEqual(seenAtSubmit, [["padded"]]);
  });

  test("an edited recall that is not sent leaves the file and entries() unchanged", () => {
    const { file, history } = store();
    const { area: a } = area(history);
    send(a, "one");
    send(a, "two");
    const before = fs.readFileSync(file, "utf8");
    press(a, UP);
    type(a, " edited");
    assert.equal(a.value, "two edited");
    press(a, "\x1b"); // Esc clears without sending
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.deepEqual(history.entries(), ["two", "one"]);
  });

  test("sending hi twice in a row saves one entry", () => {
    const { file, history } = store();
    const { area: a } = area(history);
    send(a, "hi");
    press(a, UP);
    press(a, ENTER);
    send(a, "hi");
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).projects[history.project], ["hi"]);
    assert.deepEqual(history.entries(), ["hi"]);
  });

  test("a fresh folder: Up does nothing and no file is created", () => {
    const { file, history } = store();
    const { area: a } = area(history);
    type(a, "x");
    assert.equal(press(a, UP), undefined);
    assert.equal(a.value, "x");
    assert.equal(fs.existsSync(file), false);
  });

  test("no history set: Up is not consumed and sending writes nothing", () => {
    const { file } = store();
    const { area: a, submitted } = area(null);
    send(a, "hello");
    assert.deepEqual(submitted, ["hello"]);
    assert.equal(press(a, UP), undefined);
    assert.equal(fs.existsSync(file), false);
  });
});

describe("the / list stays shut while recalling", () => {
  test("a recalled /config does not open the list; an edit after it does; Enter sends it as recalled", () => {
    const { history } = store();
    const { area: a, submitted } = area(history, true);
    send(a, "/review src/a.ts");
    type(a, "/config");
    assert.equal(a.slashMenuOpen, true);
    press(a, ENTER); // fills `/config `
    assert.equal(a.value, "/config ");
    press(a, ENTER); // sends
    assert.deepEqual(submitted, ["/review src/a.ts", "/config"]);

    press(a, UP);
    assert.equal(a.value, "/config");
    assert.equal(a.slashMenuOpen, false);
    press(a, UP);
    assert.equal(a.value, "/review src/a.ts");
    press(a, DOWN);
    assert.equal(a.value, "/config");
    assert.equal(a.slashMenuOpen, false);
    type(a, "x");
    assert.equal(a.value, "/configx");
    assert.equal(a.slashMenuOpen, true);

    const fresh = area(history, true);
    press(fresh.area, UP);
    assert.equal(fresh.area.value, "/config");
    assert.equal(fresh.area.slashMenuOpen, false);
    press(fresh.area, ENTER);
    assert.deepEqual(fresh.submitted, ["/config"]);
  });

  test("with the list open, Up and Down move its selection and never recall", () => {
    const { history } = store();
    const { area: a } = area(history, true);
    send(a, "older prompt");
    type(a, "/");
    assert.equal(a.slashMenuOpen, true);
    const first = a.selectedAddress();
    assert.deepEqual(press(a, DOWN), { consume: true });
    assert.notEqual(a.selectedAddress(), first);
    assert.deepEqual(press(a, UP), { consume: true });
    assert.equal(a.selectedAddress(), first);
    assert.equal(a.value, "/");
  });
});
