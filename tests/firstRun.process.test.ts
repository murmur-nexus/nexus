// The card's acceptance test: `nexus` in a directory with no murmur.yaml, with a mur
// that does not say it serves `mur run --json` (or none) first on $PATH, says so and
// exits 1 before the wizard opens and before anything is written or installed. Runs src/index.ts in its own process, with
// tsx as a loader. The child's cwd is a scratch project, where a bare `tsx` specifier
// would not resolve, so the loader is passed as the URL this file resolves it to.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { installMurStub, NO_COMMANDS_MAP } from "./support/murStub.js";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const indexTs = path.join(repoRoot, "src", "index.ts");
const tsxLoader = import.meta.resolve("tsx");

function scratchDir(prefix: string): string {
  return realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
}

/** Runs nexus with `args` in `project`, with `pathDirs` as its whole $PATH and stdin not a terminal. */
function runNexus(
  project: string,
  pathDirs: string[],
  scratch: string,
  args: string[] = [],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", tsxLoader, indexTs, ...args], {
      cwd: project,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PATH: pathDirs.join(path.delimiter), HOME: scratch, TMPDIR: scratch },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function nonEmptyLines(text: string): string[] {
  return text.split("\n").filter((line) => line.trim() !== "");
}

const systemDirs = [path.dirname(process.execPath), "/usr/bin", "/bin"];

describe("a first run with a mur nexus cannot use", () => {
  test("(a) a mur with no commands map: one message, exit 1, only `mur version --json` run, nothing written", async () => {
    const stub = installMurStub({ ...NO_COMMANDS_MAP, murVersion: "nexus-stub" });
    const project = scratchDir("nexus-first-run-");
    const scratch = scratchDir("nexus-first-run-home-");
    try {
      const { code, stderr } = await runNexus(project, [path.dirname(stub.bin), ...systemDirs], scratch);

      assert.equal(code, 1, stderr);
      const lines = nonEmptyLines(stderr);
      assert.deepEqual(lines, [
        `The mur on $PATH, ${stub.bin} (mur_version nexus-stub), has no \`commands\` map in its \`mur version --json\`, so it does not say whether it serves \`mur run --json\`.`,
        "Nexus needs a mur that serves `mur run --json` at schema 1.",
        "To use one, put its directory first on $PATH:",
        "  PATH=<directory holding that mur>:$PATH nexus",
      ]);
      assert.deepEqual(stub.calls(), [["version", "--json"]]);
      assert.deepEqual(readdirSync(project), []);
      for (const line of lines) {
        assert.ok(!/^\s+at /.test(line), line);
        assert.ok(!line.includes("murBinary"), line);
        assert.ok(!/\bmain\b/.test(line), line);
        assert.ok(!/\d+\.\d+/.test(line), line);
        assert.ok(!line.includes("E-REG-001"), line);
      }
    } finally {
      stub.restore();
      rmSync(project, { recursive: true, force: true });
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("(b) no mur on $PATH: says so first, exit 1, nothing written", async () => {
    const empty = scratchDir("nexus-no-mur-");
    const project = scratchDir("nexus-first-run-");
    const scratch = scratchDir("nexus-first-run-home-");
    try {
      const pathDirs = [empty, ...systemDirs];
      for (const dir of pathDirs) assert.equal(existsSync(path.join(dir, "mur")), false, `${dir} holds a mur`);

      const { code, stderr } = await runNexus(project, pathDirs, scratch);

      assert.equal(code, 1, stderr);
      const lines = nonEmptyLines(stderr);
      assert.equal(lines[0], "There is no mur on $PATH.");
      assert.equal(lines[1], "Nexus needs a mur whose `mur version --json` lists the commands nexus runs.");
      assert.ok(lines[lines.length - 1].endsWith("$PATH nexus"), lines[lines.length - 1]);
      assert.deepEqual(readdirSync(project), []);
      assert.ok(!stderr.includes("could not be started"), stderr);
    } finally {
      rmSync(empty, { recursive: true, force: true });
      rmSync(project, { recursive: true, force: true });
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe("a mur that serves the commands nexus runs", () => {
  test("`nexus --resume` with no terminal lists this project's sessions and exits 0, after the SDK read the map", async () => {
    const stub = installMurStub();
    const project = scratchDir("nexus-resume-");
    const scratch = scratchDir("nexus-resume-home-");
    try {
      const { code, stdout, stderr } = await runNexus(project, [path.dirname(stub.bin), ...systemDirs], scratch, ["--resume"]);

      assert.equal(code, 0, stderr);
      // None of the lines murCannotListLines words a mur nexus cannot use with.
      for (const line of nonEmptyLines(stderr + stdout)) {
        assert.ok(!line.startsWith("The mur on $PATH"), line);
        assert.ok(!line.startsWith("There is no mur"), line);
        assert.ok(!line.startsWith("Nexus needs a mur"), line);
        assert.ok(!line.includes("cannot list them"), line);
      }
      const calls = stub.calls();
      assert.deepEqual(calls[0], ["version", "--json"]);
      assert.ok(calls.some((argv) => argv[0] === "ps" && argv.includes("--json")), JSON.stringify(calls));
      assert.ok(calls.some((argv) => argv[0] === "trace" && argv[1] === "list" && argv.includes("--json")), JSON.stringify(calls));
      assert.deepEqual(readdirSync(project), []);
    } finally {
      stub.restore();
      rmSync(project, { recursive: true, force: true });
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
