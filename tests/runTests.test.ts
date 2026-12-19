// The per-file runner behind `npm test` must fail, and name, a file that stops
// terminating; and must never treat "nothing discovered" as a pass.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

const runner = path.resolve(here, "../scripts/run-tests.mjs");
const leaking = path.resolve(here, "fixtures/leaksAliveTimer.ts");

function run(args: string[], timeoutMs: number, env: NodeJS.ProcessEnv = {}) {
  const started = Date.now();
  const r = spawnSync(process.execPath, [runner, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, NEXUS_TEST_FILE_TIMEOUT_MS: String(timeoutMs), NODE_TEST_CONTEXT: undefined, ...env },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}`, ms: Date.now() - started };
}

describe("scripts/run-tests.mjs", () => {
  test("kills a file that passes but never exits, and names it", () => {
    const r = run([leaking], 6000);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /TIMEOUT .*leaksAliveTimer\.ts/);
    assert.match(r.out, /files discovered 1, run 1, passed 0, failed 0, timed out 1/);
    assert.ok(r.ms < 30_000, `runner returned in ${r.ms}ms`);
  });

  test("a failing file fails the run and is named", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-fail-"));
    try {
      fs.writeFileSync(
        path.join(dir, "bad.test.ts"),
        `import { test } from "node:test";\ntest("boom", () => { throw new Error("boom"); });\n`,
      );
      const r = run(["--dir", dir], 30_000);
      assert.notEqual(r.status, 0);
      assert.match(r.out, /FAIL .*bad\.test\.ts/);
      assert.match(r.out, /files discovered 1, run 1, passed 0, failed 1, timed out 0/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a passing file passes and its tests are counted", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-ok-"));
    try {
      fs.writeFileSync(
        path.join(dir, "good.test.ts"),
        `import { test } from "node:test";\ntest("a", () => {});\ntest("b", () => {});\n`,
      );
      const r = run(["--dir", dir], 30_000);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /files discovered 1, run 1, passed 1, failed 0, timed out 0/);
      assert.match(r.out, /tests 2, pass 2/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("each file gets its own temporary machine file when NEXUS_TRANSIT_MACHINE_FILE is unset", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-machine-"));
    try {
      const body = (name: string) =>
        `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport fs from "node:fs";\nimport os from "node:os";\n` +
        `test("${name}", () => {\n  const file = process.env.NEXUS_TRANSIT_MACHINE_FILE;\n  assert.ok(file && file.startsWith(os.tmpdir()), String(file));\n` +
        `  assert.ok(!fs.existsSync(file), "fresh per file");\n  fs.writeFileSync(file, "");\n});\n`;
      fs.writeFileSync(path.join(dir, "one.test.ts"), body("one"));
      fs.writeFileSync(path.join(dir, "two.test.ts"), body("two"));
      const r = run(["--dir", dir], 30_000, { NEXUS_TRANSIT_MACHINE_FILE: undefined });
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /tests 2, pass 2/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("zero discovered files is a failure", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-empty-"));
    try {
      const r = run(["--dir", dir], 30_000);
      assert.notEqual(r.status, 0);
      assert.match(r.out, /files discovered 0/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
