import { test } from "node:test";
import assert from "node:assert/strict";

import { readFileSync } from "node:fs";

import { NO_TERMINAL_MESSAGE, TOP_LEVEL_WORDS, hasTerminal, refusedFlagMessage, topLevelWord, unknownCommandMessage } from "../src/cliFlags.js";
import { COMMAND_WORD } from "../src/triggers/words.js";

const REFUSAL =
  "nexus: --registry is gone: mur resolves each artifact from its scope's source, the owner's murmur-artifacts repository, for a scope registry.scopes.allow in ~/.murmur/config.yaml lists";

test("--registry, --registry=<v> and -r are refused", () => {
  assert.equal(refusedFlagMessage(["--registry", "https://x"]), REFUSAL);
  assert.equal(refusedFlagMessage(["--registry=x"]), REFUSAL);
  assert.equal(refusedFlagMessage(["-r", "https://x"]), REFUSAL);
  assert.equal(refusedFlagMessage(["-m", "murmur.yaml", "--registry"]), REFUSAL);
});

test("every flag nexus still takes passes", () => {
  for (const argv of [
    [],
    ["--resume"],
    ["--resume", "abc"],
    ["-m", "murmur.yaml"],
    ["--manifest=murmur.yaml"],
    ["-u", "http://127.0.0.1:4000"],
    ["-w", "/tmp"],
    ["--sealed"],
    ["-c"],
    ["--continue"],
    ["--help"],
    ["--version"],
    ["-rx"],
    ["-rhttps://x"],
    ["--registry-mirror"],
    ["-w", "-r.d"],
  ]) {
    assert.equal(refusedFlagMessage(argv), undefined, argv.join(" "));
  }
});

test("acff45f7: an unknown word, and no terminal", () => {
  assert.equal(unknownCommandMessage("frob"), 'nexus: unknown command "frob"');
  assert.equal(unknownCommandMessage('a "b"'), 'nexus: unknown command "a \\"b\\""');
  assert.equal(NO_TERMINAL_MESSAGE, "nexus: the nexus window needs a terminal, and stdin or stdout is not one; nothing was started");
  assert.deepEqual(TOP_LEVEL_WORDS, ["transit", "slash", "skills", "attach", COMMAND_WORD]);
});

test("hasTerminal: only when both stdin and stdout are terminals", () => {
  assert.equal(hasTerminal({ isTTY: true }, { isTTY: true }), true);
  assert.equal(hasTerminal({ isTTY: true }, { isTTY: false }), false);
  assert.equal(hasTerminal({ isTTY: false }, { isTTY: true }), false);
  assert.equal(hasTerminal({ isTTY: false }, { isTTY: false }), false);
  assert.equal(hasTerminal({}, { isTTY: true }), false);
  assert.equal(hasTerminal({ isTTY: true }, {}), false);
  assert.equal(hasTerminal({}, {}), false);
});

test("topLevelWord names each top-level word and nothing else", () => {
  for (const word of TOP_LEVEL_WORDS) assert.equal(topLevelWord(word), word);
  for (const word of [undefined, "", "frob", "Transit", "--help", "-w"]) assert.equal(topLevelWord(word), null, String(word));
});

test("src/index.ts dispatches the top-level words through TOP_LEVEL_WORDS", () => {
  const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.ok(source.includes("topLevelWord(process.argv[2])"), "index.ts looks the word up in TOP_LEVEL_WORDS");
  assert.ok(!/process\.argv\[2\] ===/.test(source), "no word dispatched outside TOP_LEVEL_WORDS");
});
