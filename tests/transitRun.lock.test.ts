// One driver per board: <board dir>/driver.lock, and the daemon id a driver uses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

import { openBoard } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import { acquireDriverLock, daemonIdFor, DriverLockHeldError } from "../src/transit/run/index.js";
import { makeProject } from "./support/transitBoard.js";
import { installMurStub } from "./support/murStub.js";
import { dmn, makeRunProject, seedCards } from "./support/transitRun.js";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const runIndex = pathToFileURL(path.join(repoRoot, "src", "transit", "run", "index.ts")).href;
const tsxLoader = import.meta.resolve("tsx");

function boardLike(dir: string) {
  return { paths: { projectDir: dir, transitDir: dir, gitignoreFile: "", dir, contentFile: "", leaseFile: "", gcStampFile: "", capFile: "", movedOutFile: "", targetFile: "" } };
}

/** Tries the lock from a child process; prints what happened as JSON. */
function acquireInChild(dir: string): { outcome: string; message?: string; pid?: number; command?: string } {
  const code = `
    const { acquireDriverLock, DriverLockHeldError } = await import(${JSON.stringify(runIndex)});
    try {
      const lock = acquireDriverLock({ paths: { dir: ${JSON.stringify(dir)} } }, { command: "daemon", daemonId: ${JSON.stringify(dmn(2))} });
      lock.release();
      console.log(JSON.stringify({ outcome: "acquired" }));
    } catch (err) {
      console.log(JSON.stringify(err instanceof DriverLockHeldError
        ? { outcome: "held", message: err.message, pid: err.holder.pid, command: err.holder.command }
        : { outcome: "error", message: String(err) }));
    }
  `;
  const child = spawnSync(process.execPath, ["--import", tsxLoader, "--input-type=module", "-e", code], {
    encoding: "utf8",
    env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout.trim().split("\n").pop()!);
}

test("a second driver, in another process, is refused naming the holder's command and pid", () => {
  const dir = makeProject("transit-lock");
  const lock = acquireDriverLock(boardLike(dir), { command: "run", daemonId: dmn(1) });
  try {
    const held = JSON.parse(fs.readFileSync(path.join(dir, "driver.lock"), "utf8"));
    assert.equal(held.pid, process.pid);
    assert.equal(held.command, "run");
    assert.equal(held.daemonId, dmn(1));
    assert.equal(typeof held.startToken, "string");
    const child = acquireInChild(dir);
    assert.equal(child.outcome, "held");
    assert.equal(child.pid, process.pid);
    assert.equal(child.command, "run");
    assert.match(child.message!, new RegExp(`^another nexus transit run \\(pid ${process.pid}, started .*\\) is driving this board; stop it first$`));
  } finally {
    lock.release();
  }
  assert.equal(fs.existsSync(path.join(dir, "driver.lock")), false);
  assert.equal(acquireInChild(dir).outcome, "acquired");
});

test("a lock left by a process that has died is taken over", () => {
  const dir = makeProject("transit-lock");
  const dead = spawnSync(process.execPath, ["-e", ""]);
  fs.writeFileSync(
    path.join(dir, "driver.lock"),
    JSON.stringify({ pid: dead.pid, startToken: "1", command: "daemon", daemonId: dmn(3), startedAt: 0 }),
  );
  const lock = acquireDriverLock(boardLike(dir), { command: "tick", daemonId: dmn(1) });
  assert.equal(JSON.parse(fs.readFileSync(lock.path, "utf8")).pid, process.pid);
  lock.release();
  // Our own pid with another start token is a recycled pid, not a live holder.
  fs.writeFileSync(lock.path, JSON.stringify({ pid: process.pid, startToken: "not-ours", command: "daemon", daemonId: dmn(3), startedAt: 0 }));
  acquireDriverLock(boardLike(dir), { command: "tick", daemonId: dmn(1) }).release();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("release leaves a lock that is no longer this process's", () => {
  const dir = makeProject("transit-lock");
  const lock = acquireDriverLock(boardLike(dir), { command: "tick", daemonId: dmn(1) });
  fs.writeFileSync(lock.path, "someone else's");
  lock.release();
  assert.equal(fs.readFileSync(lock.path, "utf8"), "someone else's");
});

test("nexus transit tick while another driver holds the lock exits 1 and claims nothing", async (t) => {
  // A capsule stage: the driver checks the mur on $PATH before it opens the board.
  const mur = installMurStub();
  t.after(() => mur.restore());
  const project = makeRunProject({ stages: [{ name: "Build" }] });
  const board = await openBoard({ projectDir: project.dir });
  const [card] = await seedCards(board, [{ title: "Card", stage: "Build" }]);
  const lock = acquireDriverLock(board, { command: "daemon", daemonId: dmn(1) });
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  try {
    const code = await runTransitCli(["tick", "--project", project.dir], { cwd: project.dir, stdout, stderr });
    assert.equal(code, 1, out + err);
    assert.match(err, new RegExp(`another nexus transit daemon \\(pid ${process.pid}, started .*\\) is driving this board; stop it first`));
    assert.equal(out, "");
    assert.deepEqual(await board.listLeases(), []);
    assert.equal((await board.getCard(card.cardId)).status, "idle");
  } finally {
    lock.release();
    await board.close();
  }
});

test("daemonIdFor is stable, and varies by host and by project", () => {
  const a = makeProject("transit-lock-a");
  const b = makeProject("transit-lock-b");
  assert.match(daemonIdFor(a), /^dmn_[0-9a-f]{32}$/);
  assert.equal(daemonIdFor(a, "host1"), daemonIdFor(a, "host1"));
  assert.notEqual(daemonIdFor(a, "host1"), daemonIdFor(a, "host2"));
  assert.notEqual(daemonIdFor(a, "host1"), daemonIdFor(b, "host1"));
  // The project is named by its real path.
  const link = path.join(makeProject("transit-lock-link"), "via");
  fs.symlinkSync(a, link);
  assert.equal(daemonIdFor(link, "host1"), daemonIdFor(a, "host1"));
  assert.ok(DriverLockHeldError);
});
