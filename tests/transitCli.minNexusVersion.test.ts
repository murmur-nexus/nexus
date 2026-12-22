// A preset's `min_nexus_version` against the running nexus: `tick`, `run` and `daemon` on an
// older nexus refuse before any mur runs or the board opens, and a daemon that takes up an
// edited preset needing a newer nexus stops dispatching, drains and exits 1. Read commands
// still load the preset.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { PassThrough } from "node:stream";

import { parse, stringify } from "yaml";

import { openBoard } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { makeRunProject, seedCards, type RunProject } from "./support/transitRun.js";

const RUNNING = "1.0.0";

let stub: InstalledMurStub | null = null;
test.afterEach(() => {
  stub?.restore();
  stub = null;
});

function setMin(p: RunProject, min: string | null): void {
  const doc = parse(fs.readFileSync(p.presetFile, "utf8")) as Record<string, unknown>;
  if (min === null) delete doc.min_nexus_version;
  else doc.min_nexus_version = min;
  fs.writeFileSync(p.presetFile, stringify(doc));
}

async function project(min: string | null): Promise<RunProject> {
  const p = makeRunProject({ stages: [{ name: "Build" }, { name: "Done", roster: null }], workspace: "none" });
  setMin(p, min);
  const board = await openBoard({ projectDir: p.dir });
  await seedCards(board, [{ title: "Card", stage: "Build" }]);
  await board.close();
  return p;
}

async function nexus(version: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(args, { cwd: os.tmpdir(), stdout, stderr, interactive: false, nexusVersion: version });
  return { code, out, err };
}

async function commitCount(p: RunProject): Promise<number> {
  const board = await openBoard({ projectDir: p.dir });
  try {
    return (await board.history()).commits.length;
  } finally {
    await board.close();
  }
}

/** The board after a refused start: no lease, no report row, card idle, and no commit since `commits`. */
async function untouched(p: RunProject, commits: number): Promise<void> {
  const board = await openBoard({ projectDir: p.dir });
  try {
    assert.deepEqual(await board.listLeases(), []);
    const [card] = await board.listCards();
    assert.equal(card.status, "idle");
    assert.deepEqual(await board.listReports(card.cardId), []);
    const history = await board.history();
    assert.equal(history.commits.length, commits, "no commit was made");
    assert.equal(history.uncommitted, false);
  } finally {
    await board.close();
  }
}

for (const command of ["tick", "run", "daemon"]) {
  test(`${command}: a board needing a newer nexus exits 1 with one line, and no mur runs and nothing is written`, async () => {
    stub = installMurStub();
    const p = await project("1.0.1");
    const before = await commitCount(p);
    const run = await nexus(RUNNING, command, "--project", p.dir);
    assert.equal(run.code, 1, run.out + run.err);
    assert.equal(run.out, "");
    assert.equal(
      run.err,
      `nexus transit ${command}: this board needs nexus 1.0.1 or later (min_nexus_version in ${p.presetFile}); ` +
        "this is nexus 1.0.0. Install it with: npm install -g @murmur-nexus/nexus-cli@1.0.1. Nothing was dispatched.\n",
    );
    assert.deepEqual(stub.calls(), [], "the version check comes before any mur");
    await untouched(p, before);
  });
}

for (const min of ["1.0.0", "0.9.9", null]) {
  test(`tick: min ${min ?? "absent"} on nexus 1.0.0 starts and launches`, async () => {
    stub = installMurStub();
    const p = await project(min);
    const run = await nexus(RUNNING, "tick", "--project", p.dir);
    assert.equal(run.code, 0, run.err);
    assert.equal(stub.runCalls().length, 1, run.out + run.err);
  });
}

test("a pre-release of the minimum is older than it and refuses", async () => {
  stub = installMurStub();
  const p = await project("1.0.0");
  const run = await nexus("1.0.0-rc.1", "tick", "--project", p.dir);
  assert.equal(run.code, 1, run.err);
  assert.match(run.err, /this board needs nexus 1\.0\.0 or later .* this is nexus 1\.0\.0-rc\.1\./);
  assert.deepEqual(stub.calls(), []);
});

test("status reads a board whose preset needs a newer nexus", async () => {
  const p = await project("99.0.0");
  const run = await nexus(RUNNING, "status", "--project", p.dir);
  assert.equal(run.code, 0, run.err);
  assert.equal(run.err, "");
  assert.match(run.out, /nothing needs you/);
});

test("a daemon taking up an edited preset that needs a newer nexus stops dispatching, drains and exits 1", async (t) => {
  stub = installMurStub();
  const p = await project(null);

  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const seen = { out: "", err: "", settled: false };
  stdout.on("data", (c) => (seen.out += c));
  stderr.on("data", (c) => (seen.err += c));
  const exit = runTransitCli(["daemon", "--project", p.dir, "--interval", "1"], { cwd: p.dir, stdout, stderr, interactive: false, nexusVersion: RUNNING });
  void exit.finally(() => (seen.settled = true));
  t.after(() => {
    if (!seen.settled) process.emit("SIGINT");
  });
  const until = async (what: string, ok: () => boolean) => {
    const by = Date.now() + 20_000;
    while (!ok()) {
      if (Date.now() > by) assert.fail(`timed out waiting for ${what}\nstdout:\n${seen.out}\nstderr:\n${seen.err}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  const refusal =
    `nexus transit daemon: the edited preset ${p.presetFile} needs nexus 2.0.0 or later (min_nexus_version); ` +
    "this is nexus 1.0.0. Install it with: npm install -g @murmur-nexus/nexus-cli@2.0.0, then start the daemon again. " +
    "The daemon stops once its runs in flight end; nothing new is dispatched.";
  await until("the first run", () => stub!.runCalls().length === 1);
  setMin(p, "2.0.0");
  // Seeded once the daemon has taken the edit up: a pass already past its preset check when the
  // file changed may still dispatch what it finds, and takes the edit up at the next pass.
  await until("the refusal", () => seen.err.includes(refusal));
  const board = await openBoard({ projectDir: p.dir });
  try {
    await seedCards(board, [{ title: "Second", stage: "Build" }]);
  } finally {
    await board.close();
  }
  await until("the exit", () => seen.settled);
  assert.equal(await exit, 1, seen.out + seen.err);
  assert.equal(seen.err.split(refusal).length, 2, seen.err);
  assert.ok(!seen.out.includes("reloaded from"), seen.out);
  assert.equal(stub.runCalls().length, 1, "nothing is launched after the refusal");

  // The lock was released: a tick on the same project, back on a preset this nexus runs, starts.
  setMin(p, null);
  const tick = await nexus(RUNNING, "tick", "--project", p.dir);
  assert.equal(tick.code, 0, tick.err);
  assert.equal(stub.runCalls().length, 2, tick.out + tick.err);
});
