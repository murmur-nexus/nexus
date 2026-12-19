// acff45f7 S13, S14: `nexus <unknown word>` exits 2 with the help, and `nexus` never
// opens its window without a terminal. Runs src/index.ts in its own process with tsx as
// a loader, stdin and stdout not terminals, a stub mur first on $PATH and a scratch HOME.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { NO_TERMINAL_MESSAGE } from "../src/cliFlags.js";
import { CLI_USAGE, usageUnknownSubcommand } from "../src/triggers/words.js";
import { installMurStub, psFormationEntry, runningCapsule, type InstalledMurStub } from "./support/murStub.js";
import { formationId } from "./support/capsuleRecord.js";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const indexTs = path.join(repoRoot, "src", "index.ts");
const tsxLoader = import.meta.resolve("tsx");
const systemDirs = [path.dirname(process.execPath), "/usr/bin", "/bin"];

function scratchDir(prefix: string): string {
  return realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
}

function runNexus(project: string, murDir: string, home: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", tsxLoader, indexTs, ...args], {
      cwd: project,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PATH: [murDir, ...systemDirs].join(path.delimiter), HOME: home, TMPDIR: home, NEXUS_TRIGGER_KEY_FILE: path.join(home, "key") },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** A scratch project (empty, or with the repo's murmur.yaml), a scratch HOME and a stub mur; cleaned after `fn`. */
async function inScratch(withManifest: boolean, fn: (ctx: { project: string; home: string; murDir: string; stub: InstalledMurStub; runs: () => string[][] }) => Promise<void>): Promise<void> {
  const stub = installMurStub();
  const project = scratchDir("nexus-top-level-");
  const home = scratchDir("nexus-top-level-home-");
  if (withManifest) copyFileSync(path.join(repoRoot, "murmur.yaml"), path.join(project, "murmur.yaml"));
  try {
    await fn({ project, home, murDir: path.dirname(stub.bin), stub, runs: () => stub.calls().filter((argv) => argv[0] === "run") });
  } finally {
    stub.restore();
    rmSync(project, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}

describe("S13: an unknown word", () => {
  for (const withManifest of [false, true]) {
    test(`nexus frob ${withManifest ? "with a murmur.yaml" : "in an empty folder"}: exit 2, the message and the help, nothing written, no run`, async () => {
      await inScratch(withManifest, async ({ project, home, murDir, runs }) => {
        const before = readdirSync(project);
        const { code, stdout, stderr } = await runNexus(project, murDir, home, ["frob"]);
        assert.equal(code, 2, stderr);
        assert.equal(stdout, "");
        assert.equal(stderr.split("\n")[0], 'nexus: unknown command "frob"');
        assert.ok(stderr.includes("Usage"), stderr);
        assert.deepEqual(readdirSync(project), before);
        assert.deepEqual(runs(), []);
      });
    });
  }

  test("nexus trigger frob: exit 2 with the trigger usage", async () => {
    await inScratch(false, async ({ project, home, murDir, runs }) => {
      const { code, stderr } = await runNexus(project, murDir, home, ["trigger", "frob"]);
      assert.equal(code, 2, stderr);
      assert.equal(stderr, `${usageUnknownSubcommand("frob")}\n${CLI_USAGE}\n`);
      assert.deepEqual(readdirSync(project), []);
      assert.deepEqual(runs(), []);
    });
  });
});

describe("S14: no terminal", () => {
  for (const [name, args] of [
    ["nexus with a murmur.yaml", []],
    ["nexus --url http://127.0.0.1:9", ["--url", "http://127.0.0.1:9"]],
  ] as const) {
    test(`${name}: exit 2, the refusal and the help, no run, nothing written`, async () => {
      await inScratch(true, async ({ project, home, murDir, runs }) => {
        const { code, stdout, stderr } = await runNexus(project, murDir, home, [...args]);
        assert.equal(code, 2, stderr);
        assert.ok(stderr.startsWith(`${NO_TERMINAL_MESSAGE}\n`), stderr);
        assert.ok(stderr.includes("Usage"), stderr);
        assert.ok(!stdout.includes("\x1b["), "nothing drawn");
        assert.deepEqual(readdirSync(project), ["murmur.yaml"]);
        assert.deepEqual(runs(), []);
      });
    });
  }
});

// With stdin a terminal and stdout a pipe, the listings print instead of drawing. A
// spawned child can only get a terminal on stdin through a pty, so `script` gives it one
// and the command pipes stdout into `cat`.
const SCRIPT = "/usr/bin/script";
const FRM = formationId("a");

function shellQuote(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`;
}

function runUnderPty(project: string, murDir: string, home: string, args: string[]): Promise<{ code: number | null; out: string }> {
  const command = [process.execPath, "--import", tsxLoader, indexTs, ...args].map(shellQuote).join(" ");
  return new Promise((resolve, reject) => {
    // The pipeline's status is cat's, so nexus's own exit status is printed into the pipe.
    const child = spawn(SCRIPT, ["-qec", `(${command}; echo "nexus-exit $?") | cat`, "/dev/null"], {
      cwd: project,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, SHELL: "/bin/sh", PATH: [murDir, ...systemDirs].join(path.delimiter), HOME: home, TMPDIR: home, NEXUS_TRIGGER_KEY_FILE: path.join(home, "key"), NODE_TEST_CONTEXT: undefined },
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    // The old behaviour drew the team screen and waited for keys; never wait that out.
    const timer = setTimeout(() => child.kill("SIGKILL"), 40_000);
    child.on("error", reject);
    child.on("close", () => {
      clearTimeout(timer);
      const status = /nexus-exit (\d+)/.exec(out);
      resolve({ code: status ? Number(status[1]) : null, out });
    });
  });
}

describe("no terminal on stdout alone", () => {
  const skip = existsSync(SCRIPT) ? false : `${SCRIPT} is not here, so no pty can be given to stdin`;

  test("--formation with stdin a terminal and stdout a pipe lists and exits 0", { skip }, async () => {
    await inScratch(false, async ({ project, home, murDir, stub, runs }) => {
      stub.setRunning([
        runningCapsule({
          session_id: "ses_lead",
          url: "localhost:41001",
          capsule_name: "demo-lead",
          formation_id: FRM,
          formation_member: "lead",
          formation_entry: true,
          records_dir: path.join(home, "r", "ses_lead"),
        }),
      ], { formations: [psFormationEntry(FRM, { listed: 1, entryMember: "lead" })] });
      const { code, out } = await runUnderPty(project, murDir, home, ["--formation", FRM]);
      assert.equal(code, 0, out);
      assert.ok(out.includes(`Team ${FRM}: 1 running`), out);
      assert.ok(!out.includes("\x1b[?1049h"), "no alternate screen");
      assert.deepEqual(readdirSync(project), []);
      assert.deepEqual(runs(), []);
    });
  });

  test("--resume with stdin a terminal and stdout a pipe lists and exits 0", { skip }, async () => {
    await inScratch(false, async ({ project, home, murDir, runs }) => {
      const { code, out } = await runUnderPty(project, murDir, home, ["--resume"]);
      assert.equal(code, 0, out);
      assert.ok(!out.includes("\x1b[?1049h"), "no alternate screen");
      assert.deepEqual(readdirSync(project), []);
      assert.deepEqual(runs(), []);
    });
  });
});

test("src/index.ts asks hasTerminal, never stdin alone", () => {
  const source = readFileSync(indexTs, "utf8");
  assert.ok(!source.includes("process.stdin.isTTY"), "a bare process.stdin.isTTY in src/index.ts");
  assert.equal(source.match(/hasTerminal\(process\.stdin, process\.stdout\)/g)?.length, 3);
});
