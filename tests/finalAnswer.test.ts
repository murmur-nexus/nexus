import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { reconcileAnswer } from "../src/finalAnswer.js";
import type { DisplayItem } from "../src/state.js";

const text = (content: string, complete = false): DisplayItem => ({ kind: "text", content, complete });

describe("reconcileAnswer", () => {
  test("an item equal to the response is untouched", () => {
    const items = [text("accepted answer")];
    assert.equal(reconcileAnswer(items, "accepted answer"), items);
    assert.equal(reconcileAnswer(items, "  accepted answer\n"), items);
  });

  test("a longer item ending with the response is replaced and complete", () => {
    const items = [text("rejected answer\n\naccepted answer")];
    const out = reconcileAnswer(items, "accepted answer");
    assert.notEqual(out, items);
    assert.deepEqual(out, [{ kind: "text", content: "accepted answer", complete: true }]);
    assert.equal((items[0] as { content: string }).content, "rejected answer\n\naccepted answer", "input not mutated");
  });

  test("a response that is not a suffix leaves the items untouched", () => {
    const items = [text("some other text")];
    assert.equal(reconcileAnswer(items, "accepted answer"), items);
  });

  test("an empty or missing response leaves the items untouched", () => {
    const items = [text("rejected\naccepted")];
    assert.equal(reconcileAnswer(items, undefined), items);
    assert.equal(reconcileAnswer(items, ""), items);
    assert.equal(reconcileAnswer(items, "  \n"), items);
  });

  test("no text item leaves the items untouched", () => {
    const items: DisplayItem[] = [];
    assert.equal(reconcileAnswer(items, "answer"), items);
  });

  test("only the last text item is considered", () => {
    const items = [text("old\nanswer"), text("unrelated")];
    assert.equal(reconcileAnswer(items, "answer"), items);
  });
});
