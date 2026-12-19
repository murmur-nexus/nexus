import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { mintConversationId, conversationIdForLaunch } from "../src/conversationId.js";

describe("mintConversationId", () => {
  test("produces murmur's own id shape: ctx_ and 32 hex digits", () => {
    assert.match(mintConversationId(), /^ctx_[0-9a-f]{32}$/);
  });

  test("stamps the UUIDv7 version and variant bits, so the id is a real v7", () => {
    // All-zero randomness isolates the bits this function sets itself.
    const id = mintConversationId(0x0192_3f4b_5c6d, () => new Uint8Array(16));
    const hex = id.slice("ctx_".length);
    assert.equal(hex.slice(0, 12), "01923f4b5c6d", "48-bit big-endian milliseconds first");
    assert.equal(hex[12], "7", "version nibble");
    assert.equal(hex[16], "8", "variant nibble");
  });

  test("ids minted later sort after earlier ones under a plain lexical sort", () => {
    const ids = [
      mintConversationId(3_000_000_000_000),
      mintConversationId(1_000_000_000_000),
      mintConversationId(2_000_000_000_000),
    ];
    assert.deepEqual([...ids].sort(), [ids[1], ids[2], ids[0]]);
  });

  test("two ids minted in the same millisecond still differ", () => {
    const now = 1_700_000_000_000;
    assert.notEqual(mintConversationId(now), mintConversationId(now));
  });
});

describe("conversationIdForLaunch", () => {
  test("a resumed launch reuses the id it was given, so one record keeps growing", () => {
    assert.equal(conversationIdForLaunch("ctx_01a09113baa5765eb7e1bb3ee5a9e050"), "ctx_01a09113baa5765eb7e1bb3ee5a9e050");
  });

  test("a fresh launch mints its own", () => {
    assert.match(conversationIdForLaunch(undefined), /^ctx_[0-9a-f]{32}$/);
  });
});
