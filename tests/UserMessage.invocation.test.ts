// S6: a send a `/` entry made is one compact row, its source dimmed after it.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { UserMessage } from "../src/components/UserMessage.js";
import { visibleWidth } from "../src/tui/index.js";

const plain = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "");

describe("S6: UserMessage with a source", () => {
  test("one content row: the typed line, then ` · claude` dimmed", () => {
    const lines = new UserMessage("/hello banana", { source: "claude" }).render(80);
    const content = lines.filter((l) => plain(l).trim() !== "");
    assert.equal(content.length, 1, lines.map(plain).join("\n"));
    assert.ok(plain(content[0]).includes("› /hello banana · claude"), plain(content[0]));
    assert.match(content[0], /›\x1b\[39m \/hello banana\x1b\[2m · claude\x1b\[22m/);
    for (const line of lines) assert.equal(visibleWidth(line) <= 80, true);
  });

  test("control: without a source the row is the text alone", () => {
    const lines = new UserMessage("/hello banana").render(80);
    const content = lines.filter((l) => plain(l).trim() !== "");
    assert.equal(content.length, 1);
    assert.ok(!content[0].includes("\x1b[2m"));
    assert.equal(plain(content[0]).trim(), "› /hello banana");
  });

  test("a refused send keeps its source and adds the refused row", () => {
    const lines = new UserMessage("/hello", { source: "claude", refused: true }).render(80).map(plain);
    assert.ok(lines.some((l) => l.includes("› /hello · claude")));
    assert.ok(lines.some((l) => l.includes("✗ refused: not delivered")));
  });
});
