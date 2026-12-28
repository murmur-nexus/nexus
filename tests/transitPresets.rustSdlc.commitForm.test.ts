// b298cdfa: no `#<number>` of a preset-runtime-rust-sdlc commit subject points at somebody's issue.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { PACKAGE } from "./support/rustSdlcBoard.js";

test("no file of the package builds a subject or a title with a card number", () => {
  const found: string[] = [];
  for (const e of fs.readdirSync(PACKAGE, { recursive: true, withFileTypes: true })) {
    // The changelog says what older versions did.
    if (!e.isFile() || e.name === "CHANGELOG.md" || e.name.endsWith(".wasm")) continue;
    const file = path.join(e.parentPath, e.name);
    fs.readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      if (/[\w>}]\(#/.test(line)) found.push(`${path.relative(PACKAGE, file)}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(found, []);
});
