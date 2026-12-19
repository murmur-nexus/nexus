import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { finalizeItems, dedupeThinking } from "../src/state.js";
import type { DisplayItem } from "../src/state.js";

describe("finalizeItems", () => {
  test("marks incomplete text/thinking items complete", () => {
    const items: DisplayItem[] = [
      { kind: "text", content: "hello", complete: false },
      { kind: "thinking", content: "pondering", complete: false },
    ];
    const result = finalizeItems(items);
    assert.deepStrictEqual(result, [
      { kind: "text", content: "hello", complete: true },
      { kind: "thinking", content: "pondering", complete: true },
    ]);
  });

  test("collapses consecutive identical thinking items", () => {
    const items: DisplayItem[] = [
      { kind: "thinking", content: "same", complete: true },
      { kind: "thinking", content: "same", complete: true },
    ];
    const result = finalizeItems(items);
    assert.equal(result.length, 1);
  });

  test("leaves other items unchanged", () => {
    const items: DisplayItem[] = [
      { kind: "tool", source: "tool-git", summary: "commit created", fenceSource: undefined, outcome: undefined },
      { kind: "text", content: "already done", complete: true },
    ];
    const result = finalizeItems(items);
    assert.deepStrictEqual(result, items);
  });
});

describe("dedupeThinking", () => {
  test("removes consecutive thinking items with identical content", () => {
    const items: DisplayItem[] = [
      { kind: "thinking", content: "a", complete: true },
      { kind: "thinking", content: "a", complete: true },
      { kind: "thinking", content: "b", complete: true },
    ];
    const result = dedupeThinking(items);
    assert.deepStrictEqual(result, [
      { kind: "thinking", content: "a", complete: true },
      { kind: "thinking", content: "b", complete: true },
    ]);
  });

  test("passes through non-thinking items", () => {
    const items: DisplayItem[] = [
      { kind: "text", content: "hi", complete: true },
      { kind: "tool", source: "tool-read", summary: "read file", fenceSource: undefined, outcome: undefined },
    ];
    assert.deepStrictEqual(dedupeThinking(items), items);
  });
});
