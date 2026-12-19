import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { installMurStub, type InstalledMurStub } from "./support/murStub.js";

// The real entry point, run as tests/formationCli.test.ts runs it: the tsx in
// node_modules/.bin, stdin not a terminal, a temp HOME and a stub `mur` first on $PATH.
// 203.0.113.7 is TEST-NET-3: nothing answers there, so a run that got past the check
// would hang on its probe rather than exit at once.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TSX = path.join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "tsx.cmd" : "tsx");
const ENTRY = path.join(ROOT, "src", "index.ts");
const TOKEN = "mdt_refuse_me_0123456789abcdef";
const TIMEOUT_MS = 30_000;

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  elapsedMs: number;
}

let home: string;
let mur: InstalledMurStub;

function nexus(env: Record<string, string | undefined>, ...args: string[]): Promise<Run> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(TSX, [ENTRY, ...args], {
      cwd: home,
      env: {
        ...process.env,
        HOME: home,
        PATH: `${path.dirname(mur.bin)}${path.delimiter}${process.env.PATH ?? ""}`,
        NODE_TEST_CONTEXT: undefined,
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => { stdout += c; });
    child.stderr.setEncoding("utf8").on("data", (c: string) => { stderr += c; });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`nexus ${args.join(" ")} did not exit within ${TIMEOUT_MS}ms\n${stdout}\n${stderr}`));
    }, TIMEOUT_MS);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, elapsedMs: Date.now() - started });
    });
  });
}

describe("nexus --url refuses to send MURMUR_DOOR_TOKEN over plain http to a remote address", () => {
  before(() => {
    home = mkdtempSync(path.join(tmpdir(), "nexus-transport-home-"));
    mur = installMurStub();
  });
  after(() => {
    mur.restore();
    rmSync(home, { recursive: true, force: true });
  });

  for (const url of ["http://203.0.113.7:9", "203.0.113.7:9"]) {
    test(`--url ${url}: exit 1 at once, the refusal on stderr, the token nowhere`, async () => {
      const run = await nexus({ MURMUR_DOOR_TOKEN: TOKEN }, "--url", url);
      assert.equal(run.code, 1, run.stderr);
      assert.ok(run.elapsedMs < TIMEOUT_MS / 2, `took ${run.elapsedMs}ms`);
      assert.equal(run.stdout, "");
      for (const needle of [url, "MURMUR_DOOR_TOKEN", "plain http", "unencrypted", "https", "loopback"]) {
        assert.ok(run.stderr.includes(needle), `missing ${JSON.stringify(needle)} in:\n${run.stderr}`);
      }
      assert.ok(!run.stderr.includes(TOKEN), run.stderr);
      assert.ok(!run.stdout.includes(TOKEN), run.stdout);
    });
  }
});
