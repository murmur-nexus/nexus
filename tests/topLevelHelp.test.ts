// The top-level `nexus --help` lists Transit's preset install and prove commands, one
// line each, beside `nexus transit --help`.
import { spawn } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { TRANSIT_HELP_LINES } from "../src/transitHelp.js";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const indexTs = path.join(repoRoot, "src", "index.ts");
const tsxLoader = import.meta.resolve("tsx");

test("S11: TRANSIT_HELP_LINES holds one single-line preset install line, one prove line and the two board lines", () => {
  const lines = TRANSIT_HELP_LINES.split("\n");
  assert.equal(lines.length, 5);
  // ddeef8b7: board backup and restore.
  assert.match(lines[3], /^ {4}\$ nexus transit board backup <dir> \[--move\] {3}Write a board/);
  assert.match(lines[4], /^ {4}\$ nexus transit board restore <dir> {3}Put a board backup back/);
  const install = lines.filter((l) => l.includes("nexus transit preset install"));
  const prove = lines.filter((l) => l.includes("nexus transit prove"));
  assert.equal(install.length, 1);
  assert.equal(prove.length, 1);
  assert.match(install[0], /^ {4}\$ nexus transit preset install <source> .*\[--set <name>=<value>\]\.\.\. {3}Install a preset package/);
  assert.match(prove[0], /^ {4}\$ nexus transit prove <preset> \[--set <name>=<value>\]\.\.\. {3}Run a preset's canary cards/);
  assert.equal(lines[0], "    $ nexus transit --help      Every Transit board command");
});

test("S11: nexus --help prints the Transit lines, and S14: the attach lines", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-help-")));
  try {
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", tsxLoader, indexTs, "--help"], {
        cwd: repoRoot,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, HOME: home, TMPDIR: home },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(result.code, 0, result.stderr);
    const out = result.stdout.split("\n");
    // S14: the command and both of its forms.
    for (const line of [
      "$ nexus attach              List the capsules running on this machine",
      "$ nexus attach <session>    Open a window on one: @1, a ses_ id, or its last 4 or more characters",
    ]) {
      assert.ok(out.some((l) => l.trim() === line), `no line ${JSON.stringify(line)} in:\n${result.stdout}`);
    }
    for (const line of TRANSIT_HELP_LINES.split("\n")) {
      // meow trims the help's common indent; the line's text is there, whole, on one line.
      assert.ok(out.some((l) => l.trim() === line.trim()), `no line ${JSON.stringify(line.trim())} in:\n${result.stdout}`);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
