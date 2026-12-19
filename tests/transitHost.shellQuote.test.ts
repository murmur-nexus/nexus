// The shell quoting of the commands nexus prints and sends over ssh (shellQuote).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import { shellQuote } from "../src/transit/host/shell.js";

describe("shellQuote", () => {
  test("plain words stay as they are; others are single-quoted", () => {
    assert.equal(shellQuote(["mur", "install", "-g", "murmur/tool-git@0.3.0", "HOME=/home/map", "a,b+c%d:e"]), "mur install -g murmur/tool-git@0.3.0 HOME=/home/map a,b+c%d:e");
    assert.equal(shellQuote(["a b", "", "it's"]), `'a b' '' 'it'\\''s'`);
  });

  test("round-trips through /bin/sh", () => {
    const words = ["plain", "with space", "it's", 'say "hi"', "$HOME and $(id)", "", "back\\slash", "tab\there", "new\nline", "*", "~"];
    const out = execFileSync("/bin/sh", ["-c", `printf '%s\\n' ${shellQuote(words)}`], { encoding: "utf8" });
    assert.deepEqual(out.split("\n").slice(0, -1), words.flatMap((w) => w.split("\n")));
    const viaArgs = execFileSync("/bin/sh", ["-c", `set -- ${shellQuote(words)}; for a in "$@"; do printf '[%s]' "$a"; done`], { encoding: "utf8" });
    assert.equal(viaArgs, words.map((w) => `[${w}]`).join(""));
  });
});
