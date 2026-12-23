// The stub's `commands` map is the one murmur documents, and covers every command the
// SDK can ask about, so a stub-driven test fails only where it says what the mur lacks.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import type { MurCommand } from "murmur-sdk-ts";

import { DOCUMENTED_COMMANDS, servedWithout } from "./support/murStub.js";

// Exhaustive: a command the SDK adds to MurCommand fails to compile here until it is listed,
// with the schema murmur-sdk-ts reads it at.
const SDK_COMMANDS: Record<MurCommand, number> = {
  "mur run --json": 1,
  "mur ps --json": 1,
  "mur token": 1,
  "mur trace list --json": 1,
  "mur trace rm --json": 1,
  "mur conversation show --json": 1,
  "mur run --roster --json": 1,
  "mur run --explain-scope --json": 4,
};

describe("the stub's commands map", () => {
  test("every command the SDK checks is in DOCUMENTED_COMMANDS, at the schema the SDK reads", () => {
    for (const [command, schema] of Object.entries(SDK_COMMANDS)) {
      const key = command.replace(/^mur /, "");
      assert.equal(DOCUMENTED_COMMANDS[key], schema, key);
    }
  });

  test("the map is murmur's fourteen documented keys: explain-scope at schema 4, every other at schema 1", () => {
    assert.equal(Object.keys(DOCUMENTED_COMMANDS).length, 14);
    assert.equal(DOCUMENTED_COMMANDS["doctor --json"], 1);
    for (const [key, schema] of Object.entries(DOCUMENTED_COMMANDS)) {
      assert.equal(schema, key === "run --explain-scope --json" ? 4 : 1, key);
    }
  });

  test("servedWithout() is the whole map, and servedWithout(X) drops only X's key", () => {
    assert.deepEqual(servedWithout(), DOCUMENTED_COMMANDS);
    const without = servedWithout("mur trace rm --json", "mur token");
    assert.equal("trace rm --json" in without, false);
    assert.equal("token" in without, false);
    assert.equal(Object.keys(without).length, 12);
    assert.equal(DOCUMENTED_COMMANDS["trace rm --json"], 1, "the documented map is left as it was");
  });
});
