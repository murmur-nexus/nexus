// The token count on the working line is an estimate, not a tokenizer — see
// tokens.ts for why. These pin the shape of the estimate and how it reads.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { estimateTokens, estimateItemTokens, formatTokens } from "../src/tokens.js";
import type { DisplayItem } from "../src/state.js";

describe("estimating tokens", () => {
  test("empty text is no tokens", () => {
    assert.equal(estimateTokens(""), 0);
    assert.equal(estimateTokens("   \n  "), 0);
  });

  test("a short word is one token", () => {
    assert.equal(estimateTokens("the"), 1);
    assert.equal(estimateTokens("word"), 1);
  });

  test("a long word costs more than a short one", () => {
    assert.ok(estimateTokens("internationalisation") > estimateTokens("word"));
    assert.equal(estimateTokens("internationalisation"), 5); // 20 chars, four to a token
  });

  test("it lands within a fifth of the usual four-characters-a-token rule for prose", () => {
    const prose =
      "The quick brown fox jumps over the lazy dog, and then it does so again " +
      "because that is what the sentence is for.";
    const rough = prose.length / 4;
    const estimate = estimateTokens(prose);
    assert.ok(
      Math.abs(estimate - rough) / rough < 0.2,
      `estimate ${estimate} should be near ${rough.toFixed(0)}`,
    );
  });

  test("it counts everything a turn has streamed, whatever kind it is", () => {
    const items: DisplayItem[] = [
      { kind: "thinking", content: "one two three four", complete: true },
      { kind: "text", content: "five six", complete: true },
      { kind: "tool", source: "shell", summary: "$ ls -la", fenceSource: undefined, outcome: undefined },
    ];
    assert.equal(estimateItemTokens(items), estimateTokens("one two three four five six $ ls -la"));
  });
});

describe("reading the count back", () => {
  test("counts under a thousand are given exactly, and singular reads as singular", () => {
    assert.equal(formatTokens(0), "0 tokens");
    assert.equal(formatTokens(1), "1 token");
    assert.equal(formatTokens(812), "812 tokens");
  });

  test("past a thousand it rounds, keeping a decimal only while that is worth a character", () => {
    assert.equal(formatTokens(1200), "1.2k tokens");
    assert.equal(formatTokens(9800), "9.8k tokens");
    assert.equal(formatTokens(12400), "12k tokens");
  });
});
