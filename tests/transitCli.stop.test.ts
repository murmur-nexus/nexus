// Stopping `nexus transit daemon` with one Ctrl-C: the notice on stderr says
// whether any run was in flight, and the closing line on stdout says `stopped`.
// The signal is emitted in-process; a second one would exit the test process.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { openBoard } from "../src/transit/board/index.js";
import { formatStopNotice, runTransitCli } from "../src/transit/cli.js";
import { formatStopped } from "../src/transit/run/index.js";
import { makeRunProject, seedCards, type SeedCard, type StageSpec } from "./support/transitRun.js";

async function project(stages: StageSpec[], cards: SeedCard[]) {
  const p = makeRunProject({ stages, workspace: "none" });
  const board = await openBoard({ projectDir: p.dir });
  await seedCards(board, cards);
  await board.close();
  return p;
}

/** Starts a daemon with collected output and a bounded poll over it. */
function startDaemon(dir: string) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const seen = { out: "", err: "", settled: false };
  stdout.on("data", (c) => (seen.out += c));
  stderr.on("data", (c) => (seen.err += c));
  const exit = runTransitCli(["daemon", "--project", dir, "--interval", "60"], { cwd: dir, stdout, stderr, interactive: false });
  void exit.finally(() => (seen.settled = true));
  const until = async (what: string, ok: () => boolean) => {
    const by = Date.now() + 20_000;
    while (!ok()) {
      if (Date.now() > by) assert.fail(`timed out waiting for ${what}\nstdout:\n${seen.out}\nstderr:\n${seen.err}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  return { exit, seen, until };
}

function lastLine(out: string): string {
  const lines = out.split("\n").filter((l) => l !== "");
  return lines[lines.length - 1] ?? "";
}

test("S1: stopping a daemon with no run in flight says so, exits 0 at once, and closes with stopped", async () => {
  const p = await project(
    [{ name: "Build", script: { apply: "true" } }, { name: "Done", roster: null }],
    [
      { title: "One", stage: "Build" },
      { title: "Two", stage: "Build" },
    ],
  );
  const { exit, seen, until } = startDaemon(p.dir);
  let signalledAt = 0;
  try {
    await until("both advances", () => seen.out.includes("advanced   card 1  Build  to Done") && seen.out.includes("advanced   card 2  Build  to Done"));
  } finally {
    signalledAt = Date.now();
    process.emit("SIGINT");
  }
  await until("the exit", () => seen.settled);
  assert.ok(Date.now() - signalledAt < 5_000, `took ${Date.now() - signalledAt} ms to exit`);
  assert.equal(await exit, 0, seen.err);
  assert.equal(seen.err, "stopped: no runs were in flight\n");
  assert.equal(lastLine(seen.out), "stopped    2 dispatched, 2 advanced, 0 completed, 0 stalled since it started");
  assert.ok(!seen.out.split("\n").some((l) => l.startsWith("quiet")), seen.out);
});

test("S2: stopping a daemon with a run in flight names it, waits for it, and closes with stopped", async () => {
  const goFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-transit-stop-")), "go");
  const p = await project(
    [{ name: "Build", script: { apply: `while [ ! -f '${goFile}' ]; do sleep 0.1; done` } }, { name: "Done", roster: null }],
    [{ title: "Slow", stage: "Build" }],
  );
  const { exit, seen, until } = startDaemon(p.dir);
  try {
    await until("the dispatch", () => /^dispatched card 1  Build/m.test(seen.out));
  } finally {
    process.emit("SIGINT");
  }
  try {
    await until("the notice", () => seen.err.includes("\n"));
    assert.ok(
      seen.err.split("\n").includes("stopping: waiting for 1 run: card 1 at Build (Ctrl-C again to leave them running)"),
      seen.err,
    );
    assert.ok(!seen.err.includes("stopped: no runs were in flight"), seen.err);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(seen.settled, false, `the daemon exited with the run still in flight\nstdout:\n${seen.out}`);
  } finally {
    fs.writeFileSync(goFile, "");
  }
  assert.equal(await exit, 0, seen.err);
  assert.ok(seen.out.includes("advanced   card 1  Build  to Done"), seen.out);
  assert.equal(lastLine(seen.out), "stopped    1 dispatched, 1 advanced, 0 completed, 0 stalled since it started");
});

test("S3: the stop notice and the stopped line", () => {
  assert.equal(formatStopNotice([]), "stopped: no runs were in flight");
  assert.equal(
    formatStopNotice([{ number: 3, address: "Build" }]),
    "stopping: waiting for 1 run: card 3 at Build (Ctrl-C again to leave them running)",
  );
  assert.equal(
    formatStopNotice([
      { number: 5, address: "Review.b" },
      { number: 3, address: "Build" },
    ]),
    "stopping: waiting for 2 runs: card 3 at Build, card 5 at Review.b (Ctrl-C again to leave them running)",
  );
  assert.equal(
    formatStopNotice([
      { number: 4, address: "Review.b" },
      { number: 4, address: "Review.a" },
    ]),
    "stopping: waiting for 2 runs: card 4 at Review.a, card 4 at Review.b (Ctrl-C again to leave them running)",
  );
  assert.equal(formatStopped({}), "stopped    0 dispatched, 0 advanced, 0 completed, 0 stalled since it started");
  assert.equal(
    formatStopped({ dispatched: 2, advanced: 1, joined: 1, released: 2 }),
    "stopped    2 dispatched, 1 advanced, 0 completed, 0 stalled, 1 joined, 2 released since it started",
  );
});
