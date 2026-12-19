import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { detectLanguage, highlightLine } from "../src/components/syntaxHighlight.js";

const KW = "\x1b[38;5;141m";
const ST = "\x1b[38;5;186m";
const CM = "\x1b[38;5;243m";
const RS = "\x1b[0m";

describe("detectLanguage", () => {
  test("detects known extensions", () => {
    assert.equal(detectLanguage("foo.ts"), "typescript");
    assert.equal(detectLanguage("foo.py"), "python");
    assert.equal(detectLanguage("foo.rs"), "rust");
    assert.equal(detectLanguage("foo.js"), "javascript");
  });

  test("falls back to plain for unknown extensions", () => {
    assert.equal(detectLanguage("foo.xyz"), "plain");
  });
});

describe("highlightLine", () => {
  test("plain lines are returned unchanged", () => {
    assert.equal(highlightLine('const x = "y"; // z', "plain"), 'const x = "y"; // z');
  });

  test("typescript: keyword, string, comment", () => {
    const result = highlightLine('const s = "hi"; // note', "typescript");
    assert.ok(result.includes(`${KW}const${RS}`));
    assert.ok(result.includes(`${ST}"hi"${RS}`));
    assert.ok(result.includes(`${CM}// note${RS}`));
  });

  test("python: keyword, string, comment", () => {
    const result = highlightLine('def f(): return "hi"  # note', "python");
    assert.ok(result.includes(`${KW}def${RS}`));
    assert.ok(result.includes(`${ST}"hi"${RS}`));
    assert.ok(result.includes(`${CM}# note${RS}`));
  });

  test("rust: keyword, string, comment", () => {
    const result = highlightLine('let s = "hi"; // note', "rust");
    assert.ok(result.includes(`${KW}let${RS}`));
    assert.ok(result.includes(`${ST}"hi"${RS}`));
    assert.ok(result.includes(`${CM}// note${RS}`));
  });
});
