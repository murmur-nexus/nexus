// A flush registered with onProcessExit runs however nexus ends: a closed terminal
// (SIGHUP), SIGTERM, Ctrl+C delivered as SIGINT, or a plain process.exit. Each case runs
// in its own child, which starts the real terminal so its signal handlers are the ones
// under test.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const childTs = path.join(here, "support", "exitFlushChild.ts");
const tsxLoader = import.meta.resolve("tsx");

const children: ChildProcessWithoutNullStreams[] = [];
const scratch: string[] = [];
after(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function markerPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-exit-flush-"));
  scratch.push(dir);
  return path.join(dir, "marker");
}

interface Ended {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

/** Starts the child, waits for `ready`, runs `act`, and resolves once it has exited. */
function run(marker: string, mode: string | undefined, act: (child: ChildProcessWithoutNullStreams) => void): Promise<Ended> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", tsxLoader, childTs, marker, ...(mode ? [mode] : [])], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    });
    children.push(child);
    let stdout = "";
    let stderr = "";
    let acted = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (!acted && stdout.includes("ready\n")) {
        acted = true;
        act(child);
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve({ code, signal, stderr }));
  });
}

test("SIGHUP (a closed terminal) runs the flush and exits 129", async () => {
  const marker = markerPath();
  const ended = await run(marker, undefined, (child) => child.kill("SIGHUP"));
  assert.equal(ended.code, 129, ended.stderr);
  assert.equal(fs.readFileSync(marker, "utf8"), "flushed");
});

test("SIGTERM runs the flush", async () => {
  const marker = markerPath();
  const ended = await run(marker, undefined, (child) => child.kill("SIGTERM"));
  assert.equal(ended.code, 0, ended.stderr);
  assert.equal(fs.readFileSync(marker, "utf8"), "flushed");
});

test("SIGINT runs the flush", async () => {
  const marker = markerPath();
  const ended = await run(marker, undefined, (child) => child.kill("SIGINT"));
  assert.equal(ended.code, 0, ended.stderr);
  assert.equal(fs.readFileSync(marker, "utf8"), "flushed");
});

test("a plain process.exit runs the flush", async () => {
  const marker = markerPath();
  const ended = await run(marker, "exit", () => {});
  assert.equal(ended.code, 0, ended.stderr);
  assert.equal(fs.readFileSync(marker, "utf8"), "flushed");
});

test("a flush that throws does not keep the next one from running", async () => {
  const marker = markerPath();
  const ended = await run(marker, "throw-first", () => {});
  assert.equal(ended.code, 0, ended.stderr);
  assert.equal(fs.readFileSync(marker, "utf8"), "flushed");
});

test("an unregistered flush does not run, and unregistering twice is safe", async () => {
  const marker = markerPath();
  const ended = await run(marker, "unregister", () => {});
  assert.equal(ended.code, 0, ended.stderr);
  assert.ok(!fs.existsSync(marker));
});
