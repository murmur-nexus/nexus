// f3316fa8: `.nexus/transit/learned-limits.json`, the memory limits a board learned, is the
// board's own file. Install excludes it from git through .git/info/exclude beside the machine
// files, and never reads, writes or deletes it; `preset verify` does not call it `extra`; a
// package may not ship a file at that path; and `board backup` carries it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { processFiles } from "../src/transit/backup/files.js";
import { isBoardOwnPath, reservedPathProblem } from "../src/transit/presetPackage/index.js";
import { LEARNED_LIMITS_FILE } from "../src/transit/resources/index.js";
import { MEMORY_RAISE_FIXTURE, installedProject, nexus, scratchDir, stubMur, transitPath } from "./support/memoryRaise.js";

const made: string[] = [];
const mur = stubMur();
after(() => {
  mur.restore();
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const LEARNED = `${JSON.stringify({ schema: 1, memory: { Build: { "mr-builder": { limitBytes: 4294967296, reachedBytes: 2147483648 } } } }, null, 2)}\n`;

async function project(name: string): Promise<string> {
  const dir = await installedProject(name, { installGiB: 5 });
  made.push(dir);
  return dir;
}

function excludeLines(dir: string): string[] {
  return fs.readFileSync(path.join(dir, ".git", "info", "exclude"), "utf8").split("\n");
}

test("install excludes learned-limits.json from git, and a second install leaves the file as it was", async () => {
  const dir = await project("exclude");
  assert.ok(excludeLines(dir).includes("/.nexus/transit/learned-limits.json"), excludeLines(dir).join("\n"));
  fs.writeFileSync(transitPath(dir, LEARNED_LIMITS_FILE), LEARNED);
  const status = execFileSync("git", ["-C", dir, "status", "--porcelain", "--untracked-files=all", "--", ".nexus/transit/learned-limits.json"], { encoding: "utf8" });
  assert.equal(status, "", "git does not see it");

  const again = await nexus(["preset", "install", MEMORY_RAISE_FIXTURE, "--project", dir, "--yes", "--no-install"], { cwd: dir });
  assert.equal(again.code, 0, `${again.out}\n${again.err}`);
  assert.equal(fs.readFileSync(transitPath(dir, LEARNED_LIMITS_FILE), "utf8"), LEARNED, "install never writes or deletes it");
  assert.equal(excludeLines(dir).filter((l) => l === "/.nexus/transit/learned-limits.json").length, 1, "the line is there once");
});

test("preset verify does not list learned-limits.json as extra", async () => {
  const dir = await project("verify");
  const before = await nexus(["preset", "verify", "--project", dir], { cwd: dir });
  assert.equal(before.code, 0, `${before.out}\n${before.err}`);
  fs.writeFileSync(transitPath(dir, LEARNED_LIMITS_FILE), LEARNED);
  const after = await nexus(["preset", "verify", "--project", dir], { cwd: dir });
  assert.equal(after.code, 0, `${after.out}\n${after.err}`);
  assert.doesNotMatch(after.out, /extra/);
  assert.doesNotMatch(after.out, /learned-limits/);
  assert.equal(isBoardOwnPath(LEARNED_LIMITS_FILE, Buffer.from(LEARNED)), true);
});

test("a package holding learned-limits.json is refused with the reserved path's reason", async () => {
  assert.equal(reservedPathProblem("learned-limits.json"), "learned-limits.json is the file of memory limits the board learned");
  assert.equal(reservedPathProblem("capsules/learned-limits.json"), null, "only the board's own path");
  const pkg = scratchDir("pkg");
  made.push(pkg);
  fs.cpSync(MEMORY_RAISE_FIXTURE, pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, LEARNED_LIMITS_FILE), LEARNED);
  const dir = scratchDir("refused");
  made.push(dir);
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  const ran = await nexus(["preset", "install", pkg, "--project", dir, "--yes", "--no-install"], { cwd: dir });
  assert.equal(ran.code, 1, `${ran.out}\n${ran.err}`);
  assert.match(ran.err, /learned-limits\.json is the file of memory limits the board learned; a package may not hold it/);
  assert.equal(fs.existsSync(transitPath(dir)), false, "nothing was written");
});

test("board backup carries learned-limits.json", async () => {
  const dir = await project("backup");
  const board = await openBoard({ projectDir: dir });
  await board.close();
  fs.writeFileSync(transitPath(dir, LEARNED_LIMITS_FILE), LEARNED);
  assert.ok(processFiles(transitPath(dir)).files.some((f) => f.rel === LEARNED_LIMITS_FILE));
  const dest = path.join(scratchDir("backup-dest"), "bk");
  made.push(path.dirname(dest));
  const ran = await nexus(["board", "backup", dest, "--project", dir], { cwd: dir });
  assert.equal(ran.code, 0, `${ran.out}\n${ran.err}`);
  const carried = execFileSync("find", [dest, "-name", LEARNED_LIMITS_FILE], { encoding: "utf8" }).trim().split("\n").filter((l) => l !== "");
  assert.equal(carried.length, 1, `${ran.out}\n${carried.join("\n")}`);
  assert.equal(fs.readFileSync(carried[0]!, "utf8"), LEARNED);
});
