// Every `nexus transit` usage error is two lines on stderr — its reason, then a
// pointer to --help — and exit 2. Only --help prints the full usage, on stdout.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { TRANSIT_USAGE, TRANSIT_USAGE_HINT } from "../src/transit/usage.js";
import { cli } from "./support/intervene.js";

const scratch: string[] = [];
after(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-transit-usage-"));
  scratch.push(dir);
  return dir;
}

test("the hint names --help", () => {
  assert.equal(TRANSIT_USAGE_HINT, 'Run "nexus transit --help" for the full usage.');
});

test("an event name with a capital is two lines on stderr and exit 2", async () => {
  const dir = tempDir();
  const run = await cli(dir, ["event", "Bad_Name", "--card", "2"]);
  assert.deepEqual(run, {
    code: 2,
    out: "",
    err:
      'nexus transit event: an event name is lowercase letters, digits and -, starting with a letter; got "Bad_Name"\n' +
      'Run "nexus transit --help" for the full usage.\n',
  });
});

const CASES: string[][] = [
  ["event", "Bad_Name", "--card", "2"],
  ["tick", "--interval", "5"],
  ["status", "--frobnicate"],
  ["attach"],
  ["mv"],
  ["logs", "1", "--limit", "0"],
  ["import", "--watch", "a.toml"],
];

for (const argv of CASES) {
  test(`nexus transit ${argv.join(" ")}: the reason, then the hint, and exit 2`, async () => {
    const dir = tempDir();
    const run = await cli(dir, argv);
    assert.equal(run.code, 2, run.err);
    assert.equal(run.out, "");
    const lines = run.err.split("\n");
    assert.equal(lines.length, 3, run.err);
    assert.match(lines[0]!, new RegExp(`^nexus transit ${argv[0]}: `));
    assert.equal(lines[1], TRANSIT_USAGE_HINT);
    assert.equal(lines[2], "");
    assert.ok(!run.err.includes("Usage"), run.err);
    assert.deepEqual(fs.readdirSync(dir), [], "nothing was created");
  });
}

test("under --json a usage error is one error document on stdout, without the hint, and exit 2", async () => {
  const dir = tempDir();
  const run = await cli(dir, ["logs", "1", "--json", "--output"]);
  assert.deepEqual(run, {
    code: 2,
    out:
      JSON.stringify({
        error: {
          code: "usage",
          message: "nexus transit logs: --json prints the event log as JSON; --output prints a script's output, which is not JSON: drop one of them",
        },
      }) + "\n",
    err: "",
  });
  assert.deepEqual(fs.readdirSync(dir), [], "nothing was created");
});

test("--help still prints the full usage on stdout, exit 0", async () => {
  const dir = tempDir();
  assert.deepEqual(await cli(dir, ["--help"]), { code: 0, out: TRANSIT_USAGE, err: "" });
  assert.deepEqual(await cli(dir, ["event", "--help"]), { code: 0, out: TRANSIT_USAGE, err: "" });
});
