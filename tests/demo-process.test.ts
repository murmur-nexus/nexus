import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const demo = path.join(repoRoot, "src", "tui", "demo.ts");
// One process, with tsx as a loader rather than the `tsx` CLI. The CLI runs the
// script in a child and relays SIGINT to it; a child still busy with its first
// render cannot acknowledge within the CLI's 30ms windows, so the CLI SIGKILLs
// it and the terminal is never restored. That made this test fail under the CPU
// contention of a full `npm test` run.
const demoArgs = ["--import", "tsx", demo];

const ENTER_ALT = "\x1b[?1049h";
const EXIT_ALT = "\x1b[?1049l";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const ENABLE_PASTE = "\x1b[?2004h";
const DISABLE_PASTE = "\x1b[?2004l";
const ENABLE_KEYBOARD_PROTOCOL = "\x1b[>1u";
const DISABLE_KEYBOARD_PROTOCOL = "\x1b[<u";

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

// Bracketed paste on once, after entering the alternate screen, and off once, before leaving it.
function assertBracketedPaste(s: string): void {
  assert.equal(countOccurrences(s, ENABLE_PASTE), 1);
  assert.equal(countOccurrences(s, DISABLE_PASTE), 1);
  assert.ok(s.indexOf(ENABLE_PASTE) > s.indexOf(ENTER_ALT));
  assert.ok(s.indexOf(DISABLE_PASTE) < s.lastIndexOf(EXIT_ALT));
}

// kitty keeps one mode stack per screen: the push has to land on the
// alternate screen and the pop before leaving it.
function assertKeyboardProtocolBracketed(s: string): void {
  assert.equal(countOccurrences(s, ENABLE_KEYBOARD_PROTOCOL), 1);
  assert.equal(countOccurrences(s, DISABLE_KEYBOARD_PROTOCOL), 1);
  assert.ok(s.indexOf(ENABLE_KEYBOARD_PROTOCOL) > s.indexOf(ENTER_ALT));
  assert.ok(s.indexOf(DISABLE_KEYBOARD_PROTOCOL) < s.lastIndexOf(EXIT_ALT));
}

test("demo.ts: SIGINT restores the terminal and exits 0", async () => {
  const child = spawn(process.execPath, demoArgs, {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let out = Buffer.alloc(0);
  let sawFirstByte = false;
  const firstByte = new Promise<void>((resolve) => {
    child.stdout.on("data", (d: Buffer) => {
      out = Buffer.concat([out, d]);
      if (!sawFirstByte) {
        sawFirstByte = true;
        resolve();
      }
    });
  });

  const result = await new Promise<{ code: number | null }>((resolve) => {
    // Wait for the child's first stdout byte — guaranteed by Terminal.start()'s
    // rawWrite(ENTER_ALT_SCREEN + HIDE_CURSOR) — before sending SIGINT. A fixed
    // wall-clock delay here raced tsx's own startup (loading the esbuild-register
    // loader, transpiling demo.ts and its imports): under the CPU contention of a
    // full concurrent `npm test` run, that startup can exceed a fixed timer, so
    // SIGINT arrived before Terminal.start() (and its SIGINT handler) had run.
    firstByte.then(() => child.kill("SIGINT"));
    // "exit" fires as soon as the process terminates, but stdout may still be
    // draining through the pipe at that point — "close" waits until all stdio
    // streams have finished, which is what made this test flake (~1 in 6 runs,
    // card d51a726e) on the escape-sequence counts below.
    child.on("close", (code) => resolve({ code }));
  });

  const s = out.toString("binary");
  assert.equal(countOccurrences(s, ENTER_ALT), 1);
  assert.equal(countOccurrences(s, EXIT_ALT), 1);
  assert.equal(countOccurrences(s, HIDE_CURSOR), 1);
  assert.equal(countOccurrences(s, SHOW_CURSOR), 1);
  assert.ok(s.lastIndexOf(EXIT_ALT) > s.indexOf(ENTER_ALT));
  assertBracketedPaste(s);
  assertKeyboardProtocolBracketed(s);
  assert.equal(result.code, 0);
});

test("demo.ts: uncaught exception still restores the terminal", async () => {
  const child = spawn(process.execPath, demoArgs, {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NEXUS_DEMO_CRASH: "1" },
  });

  let out = Buffer.alloc(0);
  child.stdout.on("data", (d: Buffer) => { out = Buffer.concat([out, d]); });
  let err = "";
  child.stderr.on("data", (d: Buffer) => { err += d.toString(); });

  await new Promise<void>((resolve) => child.on("exit", () => resolve()));

  const s = out.toString("binary");
  assert.equal(countOccurrences(s, ENTER_ALT), 1);
  assert.equal(countOccurrences(s, EXIT_ALT), 1);
  assert.equal(countOccurrences(s, SHOW_CURSOR), 1);
  assertBracketedPaste(s);
  assertKeyboardProtocolBracketed(s);
  assert.ok(err.includes("NEXUS_DEMO_CRASH"), "uncaught exception message must reach stderr");
});
