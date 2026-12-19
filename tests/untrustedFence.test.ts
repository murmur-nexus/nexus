import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { FENCE_OPEN_PREFIX, FENCE_CLOSE, stripUntrustedFence, stripArtifactFence } from "../src/untrustedFence.js";

function fence(source: string, content: string): string {
  return `<untrusted-content source=${source}>\n${content}\n</untrusted-content>`;
}

describe("stripUntrustedFence", () => {
  test("passes unfenced text through unchanged", () => {
    const text = "just a regular prompt";
    assert.equal(stripUntrustedFence(text), text);
  });

  test("strips a properly closed fence to its inner content", () => {
    const wrapped = fence("tool:read_file", "line one\nline two");
    assert.equal(stripUntrustedFence(wrapped), "line one\nline two");
  });

  test("preserves !MURMUR-NEUTRALISED! rewrites inside a closed fence", () => {
    const wrapped = fence("tool:read_file", "before !MURMUR-NEUTRALISED! after");
    assert.equal(stripUntrustedFence(wrapped), "before !MURMUR-NEUTRALISED! after");
  });

  test("strips a truncated fence (opener + boundary present, no closing tag)", () => {
    const truncated = `${FENCE_OPEN_PREFIX}tool:read_file>\npartial content that got cut off`;
    assert.equal(stripUntrustedFence(truncated), "partial content that got cut off");
  });

  test("leaves a fence unchanged if even the opener's >\\n boundary hasn't arrived", () => {
    const midTag = `${FENCE_OPEN_PREFIX}tool:read_fi`;
    assert.equal(stripUntrustedFence(midTag), midTag);
  });

  test("is idempotent: stripping twice equals stripping once", () => {
    const wrapped = fence("tool:read_file", "content here");
    const once = stripUntrustedFence(wrapped);
    assert.equal(stripUntrustedFence(once), once);

    const truncated = `${FENCE_OPEN_PREFIX}tool:read_file>\npartial`;
    const strippedTruncated = stripUntrustedFence(truncated);
    assert.equal(stripUntrustedFence(strippedTruncated), strippedTruncated);
  });

  test("streaming chunk boundary: split prefix then completed fence strips cleanly once whole", () => {
    const splitChunk = FENCE_OPEN_PREFIX.slice(0, 10);
    assert.equal(stripUntrustedFence(splitChunk), splitChunk);

    const fullChunk = fence("tool:read_file", "streamed content");
    assert.equal(stripUntrustedFence(fullChunk), "streamed content");
  });

  test("sanity: FENCE_CLOSE constant matches the closing tag used above", () => {
    assert.ok(fence("x", "y").endsWith(FENCE_CLOSE));
  });
});

describe("stripArtifactFence", () => {
  test("fence_source: null leaves adversarial content with literal fence markers untouched", () => {
    const content =
      "<untrusted-content source=tool:bash>\nnot actually fenced\n</untrusted-content>";
    assert.equal(stripArtifactFence(content, null), content);
  });

  test("fence_source: a string strips using the existing boundary-slicing strip", () => {
    const content =
      "<untrusted-content source=tool:bash>\nreal command output\n</untrusted-content>";
    assert.equal(stripArtifactFence(content, "tool:bash"), "real command output");
  });

  test("fence_source: null with the tool's own dispatch fence is stripped (transport: process)", () => {
    const content = `${FENCE_OPEN_PREFIX}tool:bash>\n$ ls\nExit code: 0\n${FENCE_CLOSE}`;
    assert.equal(stripArtifactFence(content, null, "bash"), "$ ls\nExit code: 0");
  });

  test("fence_source: null with a fence naming a different tool is left untouched", () => {
    const content = `${FENCE_OPEN_PREFIX}tool:bash>\nnot this tool's\n${FENCE_CLOSE}`;
    assert.equal(stripArtifactFence(content, null, "tool-edit"), content);
    assert.equal(stripArtifactFence(content, null, "bas"), content);
  });

  test("fence_source: null never touches content that does not open with the fence", () => {
    const json = '{"files":[{"added_lines":2}]}';
    assert.equal(stripArtifactFence(json, null, "hook-diff-summary"), json);
  });

  test("fence_source: undefined falls back to marker-sniffing", () => {
    const content = "<untrusted-content source=tool:bash>\nfallback text\n</untrusted-content>";
    assert.equal(stripArtifactFence(content, undefined), "fallback text");
  });
});
