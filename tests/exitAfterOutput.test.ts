import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openBoard } from "../src/transit/board/index.js";
import { makeRunProject, seedCards } from "./support/transitRun.js";

const helper = fileURLToPath(new URL("../src/exitAfterOutput.ts", import.meta.url));
const indexTs = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const tsxLoader = import.meta.resolve("tsx");

test("output longer than a pipe's buffer arrives whole", () => {
  const script = `import { exitAfterOutput } from ${JSON.stringify(helper)};
process.stdout.write("x".repeat(1_000_000));
await exitAfterOutput(0);`;
  const out = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    encoding: "utf8",
    maxBuffer: 4_000_000,
  });
  assert.equal(out.length, 1_000_000);
});

test("stderr arrives whole too, and the exit code is the one given", () => {
  const script = `import { exitAfterOutput } from ${JSON.stringify(helper)};
process.stdout.write("x".repeat(1_000_000));
process.stderr.write("y".repeat(1_000_000));
await exitAfterOutput(3);`;
  const run = spawnSync(process.execPath, ["--import", tsxLoader, "--input-type=module", "-e", script], {
    encoding: "utf8",
    maxBuffer: 4_000_000,
  });
  assert.deepEqual([run.status, run.stdout.length, run.stderr.length], [3, 1_000_000, 1_000_000]);
});

test("a reader that goes away early changes neither the exit code nor stderr", async () => {
  const script = `import { exitAfterOutput } from ${JSON.stringify(helper)};
process.stdout.write("x".repeat(1_000_000));
await exitAfterOutput(3);`;
  const child = spawn(process.execPath, ["--import", tsxLoader, "--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  child.stdout.once("data", () => child.stdout.destroy());
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  assert.deepEqual([code, stderr], [3, ""]);
});

test("nexus transit ls --json gives a pipe the same bytes as a file", async () => {
  const project = makeRunProject({ stages: [{ name: "Backlog" }] });
  try {
    const board = await openBoard({ projectDir: project.dir });
    try {
      await seedCards(board, Array.from({ length: 100 }, (_, i) => ({ title: `card ${i} ${"x".repeat(1_000)}`, stage: "Backlog" })));
    } finally {
      await board.close();
    }
    // A shell's pipe, which holds 64 KiB on Linux. Node gives a child it spawns a socket pair,
    // which holds more, so a listing this long would arrive whole there either way.
    const sh = (script: string) =>
      spawnSync("/bin/sh", ["-c", script, "sh", process.execPath, "--import", tsxLoader, indexTs, "transit", "ls", "--json"], {
        cwd: project.dir,
        encoding: "utf8",
        maxBuffer: 4_000_000,
      });
    const toFile = sh('"$@" > ls.json; echo "exit $?" >&2');
    const toPipe = sh('{ "$@"; echo "exit $?" >&2; } | cat');
    assert.equal(toFile.stderr, "exit 0\n");
    assert.equal(toPipe.stderr, "exit 0\n");
    const written = fs.readFileSync(path.join(project.dir, "ls.json"), "utf8");
    assert.ok(Buffer.byteLength(written) > 65_536, "the listing is longer than a pipe's buffer");
    assert.equal(Buffer.byteLength(toPipe.stdout), Buffer.byteLength(written));
    assert.equal(JSON.parse(toPipe.stdout).length, 100);
  } finally {
    for (const dir of [project.dir, project.workspaceRoot]) fs.rmSync(dir, { recursive: true, force: true });
  }
});
