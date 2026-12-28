// `merge_dependencies`: a conflicted merge is started by the board and finished by the run, which
// cannot run `git merge` in its capsule.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { fakeLauncher } from "./support/fakeLauncher.js";
import { world } from "./support/mergeDependencies.js";

type World = Awaited<ReturnType<typeof world>>;

/** Git as a capsule has it: `git` starts, but no subcommand it hands to its exec path may be executed. */
function capsuleGit(w: World, ...args: string[]) {
  const dir = path.join(w.repo.parent, "exec");
  fs.mkdirSync(dir, { recursive: true });
  const interpreter = path.join(dir, "not-executable");
  fs.writeFileSync(interpreter, "");
  fs.writeFileSync(path.join(dir, "git"), `#!${interpreter}\n`, { mode: 0o755 });
  return spawnSync("git", args, { cwd: w.clone(w.child), env: { ...process.env, GIT_EXEC_PATH: dir }, encoding: "utf8" });
}

/** Pushes `files` as `branch` of origin, built on main as it was first. */
function push(w: World, branch: string, files: Record<string, string>): string {
  w.repo.git(["checkout", "-q", "--detach", "main"]);
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(w.repo.dir, file), `${text}\n`);
  w.repo.git(["add", "-A"]);
  w.repo.git(["commit", "-q", "-m", branch]);
  const tip = w.repo.git(["rev-parse", "HEAD"]);
  w.repo.git(["push", "-q", w.bare, `HEAD:refs/heads/${branch}`]);
  w.repo.git(["checkout", "-q", "main"]);
  return tip;
}

async function conflicted(name: string, main?: Record<string, string>, rebuild?: number) {
  const launcher = fakeLauncher();
  const w = await world(name, { model: launcher, ...(rebuild === undefined ? {} : { rebuild }) });
  const branch = `transit/${w.parent.cardId}`;
  const tip = push(w, branch, { "parent.txt": "theirs" });
  push(w, `transit/${w.child.cardId}`, { "parent.txt": "ours", "child.txt": "mine" });
  const landed = push(w, "main", main ?? { "other.txt": "landed" });
  await w.board.write((tx) => {
    tx.moveCard(w.parent.cardId, { stage: "Hold" });
    tx.setCardStatus(w.parent.cardId, "complete");
    tx.appendEvent({ cardId: w.parent.cardId, kind: "workspace-pushed", payload: { branch, commit: tip }, needsHuman: false });
  });
  const launched = async (n: number) => {
    for (let i = 0; i < 6 && launcher.launches.length < n; i++) await w.engine.tick();
    assert.equal(launcher.launches.length, n, JSON.stringify(await w.board.needsHuman()));
    return launcher.launches[n - 1].briefing;
  };
  const git = (...args: string[]) => w.repo.git(args, w.clone(w.child));
  const resolve = (file: string, text: string) => {
    fs.writeFileSync(path.join(w.clone(w.child), file), `${text}\n`);
    for (const args of [["add", file], ["commit", "--no-edit"]]) {
      const ran = capsuleGit(w, ...args);
      assert.equal(ran.status, 0, ran.stderr);
    }
  };
  const end = async (exitCode: number) => {
    launcher.endAll({ exitCode });
    await w.engine.tick();
  };
  return { w, launcher, tip, landed, launched, git, resolve, end };
}

test("a run finishes a conflicted merge that its capsule could not start", async () => {
  const { w, tip, landed, launched, git, resolve, end } = await conflicted("merge-deps-conflict");
  const briefing = await launched(1);
  assert.match(briefing, /in progress in the workspace.*parent\.txt/);
  assert.ok(briefing.includes(tip));
  assert.equal(git("rev-parse", "MERGE_HEAD"), tip);
  assert.match(w.read(w.child, "parent.txt"), /<<<<<<</);
  // What main got meanwhile merged cleanly, and is not shown as the card's work.
  assert.equal(git("rev-parse", "origin/main"), landed);
  assert.deepEqual(git("diff", "--name-only", "origin/main...HEAD").split("\n"), ["child.txt", "parent.txt"]);
  const own = capsuleGit(w, "merge", tip);
  assert.notEqual(own.status, 0);
  resolve("parent.txt", "both");
  await end(0);
  assert.notEqual((await w.at(w.child)).split(" ")[0], "Build");
  assert.equal(git("rev-parse", "HEAD^2"), tip);
});

test("git merge does not run in a capsule", async () => {
  const { w, tip, launched, git } = await conflicted("merge-deps-shim");
  await launched(1);
  git("merge", "--abort");
  const ran = capsuleGit(w, "merge", tip);
  assert.notEqual(ran.status, 0);
  assert.match(ran.stderr, /cannot exec/);
});

for (const [what, act] of [
  ["left unfinished", () => undefined],
  ["aborted", (git: (...a: string[]) => string) => git("merge", "--abort")],
] as const) {
  test(`a success with the merge ${what} is a failure, and a retry finishes it`, async () => {
    const { w, tip, launched, git, resolve, end } = await conflicted(`merge-deps-${what.replace(" ", "-")}`);
    await launched(1);
    act(git);
    await end(0);
    assert.equal(await w.at(w.child), "Build stalled");
    const reason = (await w.board.needsHuman()).find((n) => n.cardId === w.child.cardId)!.reason;
    assert.ok(reason.includes(tip) && reason.includes("is not finished"), reason);
    await w.run("retry", "2", "--yes");
    await launched(2);
    assert.equal(git("rev-parse", "MERGE_HEAD"), tip);
    resolve("parent.txt", "both");
    await end(0);
    assert.notEqual((await w.at(w.child)).split(" ")[0], "Build");
  });
}

test("two conflicts are finished one run at a time", async () => {
  const { w, tip, landed, launched, git, resolve, end } = await conflicted("merge-deps-two", { "child.txt": "main" });
  await launched(1);
  assert.equal(git("rev-parse", "MERGE_HEAD"), tip);
  resolve("parent.txt", "both");
  await end(0);
  assert.match(await launched(2), /start point.*child\.txt/);
  assert.equal(git("rev-parse", "MERGE_HEAD"), landed);
  resolve("child.txt", "both");
  await end(0);
  assert.notEqual((await w.at(w.child)).split(" ")[0], "Build");
  assert.equal((await w.board.listEvents({ cardId: w.child.cardId })).filter((e) => e.kind === "dependency-conflict").length, 2);
});

test("uncommitted changes in the way stall the card and stay", async () => {
  const { w, launched, git, end } = await conflicted("merge-deps-dirty");
  await launched(1);
  git("merge", "--abort");
  await end(1);
  await w.run("retry", "2", "--yes");
  fs.writeFileSync(path.join(w.clone(w.child), "parent.txt"), "not committed\n");
  await w.engine.tick();
  assert.equal(await w.at(w.child), "Build stalled");
  assert.match((await w.board.needsHuman()).map((n) => n.reason).join("\n"), /uncommitted changes in the way: parent\.txt/);
  assert.equal(w.read(w.child, "parent.txt"), "not committed");
});

test("a run started again on the workspace as it was carries on with the merge in it", async () => {
  const { w, tip, launched, git, resolve, end } = await conflicted("merge-deps-resume");
  await launched(1);
  fs.writeFileSync(path.join(w.clone(w.child), "parent.txt"), "half\n");
  await end(1);
  // As a retry that continues the run's conversation leaves it: nothing is reset.
  await w.board.write((tx) => tx.setCardStatus(w.child.cardId, "idle"));
  assert.match(await launched(2), /in progress in the workspace.*parent\.txt/);
  assert.equal(git("rev-parse", "MERGE_HEAD"), tip);
  assert.equal(w.read(w.child, "parent.txt"), "half");
  resolve("parent.txt", "both");
  await end(0);
  assert.notEqual((await w.at(w.child)).split(" ")[0], "Build");
});

test("a rebuild drops a merge that was left in the clone", async () => {
  const { w, launched, git, end } = await conflicted("merge-deps-rebuild", undefined, 3);
  await launched(1);
  await end(1);
  await w.board.write((tx) => {
    tx.removeDependency(w.child.cardId, w.parent.cardId);
    tx.setCardStatus(w.child.cardId, "idle");
  });
  const briefing = await launched(2);
  assert.ok(!briefing.includes("in progress in the workspace"), briefing);
  assert.equal(git("status", "--porcelain"), "");
  assert.ok(!fs.existsSync(path.join(w.clone(w.child), ".git", "MERGE_HEAD")));
  await end(1);
});
