import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { parseDiffSummary } from "../src/parseDiff.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function fixture(name: string): string {
  return readFileSync(path.join(__dirname, "fixtures", name), "utf8");
}

describe("parseDiffSummary", () => {
  test("added file", () => {
    const json = JSON.stringify({
      session_id: "s1",
      files: [{ path: "hello.ts", language: "typescript", diff: fixture("added.diff") }],
    });
    const result = parseDiffSummary(json);
    assert.equal(result.length, 1);
    assert.equal(result[0].status, "added");
    assert.equal(result[0].path, "hello.ts");
    assert.equal(result[0].hunks.length, 1);
  });

  test("deleted file", () => {
    const json = JSON.stringify({
      files: [{ path: "old.ts", language: "typescript", diff: fixture("deleted.diff") }],
    });
    const result = parseDiffSummary(json);
    assert.equal(result.length, 1);
    assert.equal(result[0].status, "deleted");
  });

  test("modified file with multiple hunks", () => {
    const json = JSON.stringify({
      files: [{ path: "src/example.ts", language: "typescript", diff: fixture("modified.diff") }],
    });
    const result = parseDiffSummary(json);
    assert.equal(result.length, 1);
    const file = result[0];
    assert.equal(file.status, "modified");
    assert.equal(file.hunks.length, 2);

    const hunk1 = file.hunks[0];
    assert.deepStrictEqual(hunk1.lines, [
      { type: "context", content: "function greet(name: string) {", oldNo: 1, newNo: 1 },
      { type: "removed", content: '  return "hi " + name;', oldNo: 2 },
      { type: "added", content: '  return "hello " + name;', newNo: 2 },
      { type: "context", content: "}", oldNo: 3, newNo: 3 },
    ]);

    const hunk2 = file.hunks[1];
    assert.deepStrictEqual(hunk2.lines, [
      { type: "context", content: "const x = 1;", oldNo: 10, newNo: 10 },
      { type: "added", content: "const y = 2;", newNo: 11 },
      { type: "context", content: "export { x };", oldNo: 11, newNo: 12 },
    ]);
  });

  test("malformed JSON returns empty array", () => {
    assert.deepStrictEqual(parseDiffSummary("not json"), []);
  });

  test("binary and diff-less files are filtered out", () => {
    const json = JSON.stringify({
      files: [
        { path: "image.png", language: "plain", binary: true, diff: "irrelevant" },
        { path: "empty.ts", language: "typescript" },
        { path: "hello.ts", language: "typescript", diff: fixture("added.diff") },
      ],
    });
    const result = parseDiffSummary(json);
    assert.equal(result.length, 1);
    assert.equal(result[0].path, "hello.ts");
  });
});
