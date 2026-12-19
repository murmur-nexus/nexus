// The `.gitignore` opening a board writes in `<project>/.nexus/transit/`: what
// it says, which paths git then ignores, when it is written back, and that a
// file a person already has there is never touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  BOARD_GITIGNORE_TEXT,
  boardPaths,
  ensureBoardGitignore,
  openBoard,
} from "../src/transit/board/index.js";
import { doltliteLockFile } from "../src/transit/board/doltliteFile.js";
import { cid } from "./support/cardFiles.js";
import { cli } from "./support/intervene.js";
import { fileFingerprint, makeProject } from "./support/transitBoard.js";

const GIT_ENV: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete GIT_ENV[name];

async function openAndClose(projectDir: string, mustExist = false): Promise<void> {
  const board = await openBoard({ projectDir, mustExist });
  await board.close();
}

function tempLeftovers(transitDir: string): string[] {
  return fs.readdirSync(transitDir).filter((n) => n.startsWith(".gitignore.") && n.endsWith(".tmp"));
}

test("S1: opening a fresh board writes .nexus/transit/.gitignore with the shipped text; BoardPaths names it", async () => {
  const p = makeProject("gitignore-s1");
  const paths = boardPaths(p);
  assert.equal(paths.transitDir, path.join(p, ".nexus", "transit"));
  assert.equal(paths.gitignoreFile, path.join(p, ".nexus", "transit", ".gitignore"));
  assert.equal(paths.dir, path.join(paths.transitDir, "board"));
  await openAndClose(p);
  assert.equal(fs.readFileSync(paths.gitignoreFile, "utf8"), BOARD_GITIGNORE_TEXT);
  assert.deepEqual(tempLeftovers(paths.transitDir), []);
  const board = await openBoard({ projectDir: p });
  try {
    assert.equal(board.paths.gitignoreFile, paths.gitignoreFile);
    assert.equal(board.paths.transitDir, paths.transitDir);
  } finally {
    await board.close();
  }
});

test("S2: git ignores the board's state and sees the board's process", async () => {
  const p = makeProject("gitignore-s2");
  execFileSync("git", ["init", "-q", "-b", "main", p], { env: GIT_ENV });
  await openAndClose(p);
  const t = ".nexus/transit";
  const contentFile = boardPaths(p).contentFile;
  const lockRel = path.relative(p, doltliteLockFile(contentFile));
  const ignored = [
    `${t}/board/content.doltlite`,
    `${t}/board/leases.sqlite`,
    `${t}/board/driver.lock`,
    `${t}/board/gc.json`,
    `${t}/board/chat-holds/${cid(1)}.json`,
    `${t}/board/content.sqlite`,
    lockRel,
    `${t}/scripts/${cid(1)}/1a2b3c4d-1.log`,
    `${t}/capsules/coding-agent/murmur.nexus-chat.yaml`,
    `${t}/capsules/coding-agent/murmur.nexus-launch.yaml`,
    // A copy with a preset's executor.model, beside any manifest name (d3497c63).
    `${t}/capsules/coding-agent/murmur.nexus-model-0123456789ab.yaml`,
    `${t}/capsules/judge.nexus-model-ba9876543210.yaml`,
  ];
  const seen = [
    `${t}/.gitignore`,
    `${t}/preset.yaml`,
    `${t}/flow-free.yaml`,
    `${t}/templates/design.md`,
    `${t}/capsules/coding-agent/murmur.yaml`,
    `${t}/capsules/judge.yaml`,
    `${t}/cards/${cid(1)}.toml`,
    `${t}/docs/card-1/slice.md`,
    `${t}/scripts/publish.sh`,
  ];
  assert.ok(lockRel.startsWith(`${t}/board/`), lockRel);
  for (const rel of [...ignored, ...seen]) {
    const full = path.join(p, rel);
    if (fs.existsSync(full)) continue;
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "x\n");
  }
  for (const rel of ignored) {
    const r = spawnSync("git", ["check-ignore", "-q", rel], { cwd: p, env: GIT_ENV });
    assert.equal(r.status, 0, `${rel} should be ignored`);
  }
  for (const rel of seen) {
    const r = spawnSync("git", ["check-ignore", "-q", rel], { cwd: p, env: GIT_ENV });
    assert.equal(r.status, 1, `${rel} should not be ignored`);
  }
});

test("S8: the shipped text ignores the manifest copies a preset's executor.model writes, beside the launch and chat manifests", () => {
  const lines = BOARD_GITIGNORE_TEXT.split("\n");
  const section = lines.indexOf("# Manifests nexus writes beside a capsule's own when it launches or resumes it.");
  assert.ok(section >= 0);
  assert.deepEqual(lines.slice(section + 1, section + 4), ["murmur.nexus-launch.yaml", "murmur.nexus-chat.yaml", "*.nexus-model-*.yaml"]);
});

test("S3: a deleted .gitignore comes back on the next open, mustExist and `status` included", async () => {
  const p = makeProject("gitignore-s3");
  const { gitignoreFile } = boardPaths(p);
  await openAndClose(p);
  fs.rmSync(gitignoreFile);
  await openAndClose(p, true);
  assert.equal(fs.readFileSync(gitignoreFile, "utf8"), BOARD_GITIGNORE_TEXT);
  fs.rmSync(gitignoreFile);
  const r = await cli(p, ["status"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.readFileSync(gitignoreFile, "utf8"), BOARD_GITIGNORE_TEXT);
});

test("S4: whatever is already at the path is kept exactly as it is", async (t) => {
  const cases: { name: string; plant(file: string, dir: string): void }[] = [
    { name: "an edited file", plant: (f) => fs.writeFileSync(f, BOARD_GITIGNORE_TEXT + "/extra/\n") },
    { name: "an empty file", plant: (f) => fs.writeFileSync(f, "") },
    { name: "a directory", plant: (f) => fs.mkdirSync(f) },
    {
      name: "a symlink to a file",
      plant: (f, dir) => {
        fs.writeFileSync(path.join(dir, "elsewhere"), "only/\n");
        fs.symlinkSync("elsewhere", f);
      },
    },
    { name: "a dangling symlink", plant: (f) => fs.symlinkSync("nowhere", f) },
  ];
  for (const c of cases) {
    await t.test(c.name, async () => {
      const p = makeProject("gitignore-s4");
      const { gitignoreFile, transitDir } = boardPaths(p);
      await openAndClose(p);
      fs.rmSync(gitignoreFile);
      c.plant(gitignoreFile, transitDir);
      const before = fs.lstatSync(gitignoreFile);
      const link = before.isSymbolicLink() ? fs.readlinkSync(gitignoreFile) : null;
      const print = before.isFile() ? fileFingerprint(gitignoreFile) : null;
      const target = link !== null && fs.existsSync(gitignoreFile) ? fileFingerprint(gitignoreFile) : null;

      await openAndClose(p, true);
      assert.equal(ensureBoardGitignore(gitignoreFile), "kept");

      const after = fs.lstatSync(gitignoreFile);
      assert.equal(after.isFile(), before.isFile());
      assert.equal(after.isDirectory(), before.isDirectory());
      assert.equal(after.isSymbolicLink(), before.isSymbolicLink());
      assert.equal(after.ino, before.ino);
      if (link !== null) assert.equal(fs.readlinkSync(gitignoreFile), link);
      if (print !== null) assert.deepEqual(fileFingerprint(gitignoreFile), print);
      if (target !== null) assert.deepEqual(fileFingerprint(gitignoreFile), target);
      if (before.isDirectory()) assert.deepEqual(fs.readdirSync(gitignoreFile), []);
      assert.deepEqual(tempLeftovers(transitDir), []);
    });
  }
});

test("S5: a read-only .nexus/transit/ still opens; the .gitignore fails quietly and is written once it can be", { skip: process.getuid?.() === 0 }, async () => {
  const p = makeProject("gitignore-s5");
  const { gitignoreFile, transitDir } = boardPaths(p);
  const first = await openBoard({ projectDir: p });
  const card = await first.write((tx) => tx.createCard({ title: "Read-only", stage: "Backlog" }));
  await first.close();
  fs.rmSync(gitignoreFile);
  fs.chmodSync(transitDir, 0o555);
  try {
    const board = await openBoard({ projectDir: p, mustExist: true });
    try {
      assert.deepEqual((await board.listCards()).map((c) => c.cardId), [card.cardId]);
    } finally {
      await board.close();
    }
    assert.equal(ensureBoardGitignore(gitignoreFile), "failed");
    assert.equal(fs.existsSync(gitignoreFile), false);
    assert.deepEqual(tempLeftovers(transitDir), []);
  } finally {
    fs.chmodSync(transitDir, 0o755);
  }
  await openAndClose(p, true);
  assert.equal(fs.readFileSync(gitignoreFile, "utf8"), BOARD_GITIGNORE_TEXT);
});

test("S6a: a command on a project with no board writes no .gitignore and no board folder", async () => {
  const p = makeProject("gitignore-s6a");
  const transitDir = path.join(p, ".nexus", "transit");
  fs.mkdirSync(transitDir, { recursive: true });
  fs.writeFileSync(path.join(transitDir, "preset.yaml"), "version: 2\n");
  for (const argv of [["status"], ["show", "1"]]) {
    const r = await cli(p, argv);
    assert.equal(r.code, 1, argv.join(" "));
    assert.ok(r.err.includes(`nexus transit: no board in ${p}: ${boardPaths(p).contentFile} does not exist`), r.err);
    assert.deepEqual(fs.readdirSync(transitDir), ["preset.yaml"]);
  }
});

test("S6b: the desktop app's files under .nexus/ are never touched", async () => {
  const p = makeProject("gitignore-s6b");
  const nexus = path.join(p, ".nexus");
  const files = {
    ".gitignore": "config.local.toml\n",
    "config.toml": "[board]\nname = \"x\"\n",
    "cards/x.toml": "title = \"x\"\n",
    "workspace/note.md": "# note\n",
  };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(nexus, rel)), { recursive: true });
    fs.writeFileSync(path.join(nexus, rel), text);
  }
  const prints = Object.fromEntries(Object.keys(files).map((rel) => [rel, fileFingerprint(path.join(nexus, rel))]));
  const listing = (): string[] =>
    (fs.readdirSync(nexus, { recursive: true }) as string[]).filter((rel) => !rel.startsWith(path.join("transit", "board") + path.sep)).sort();
  const before = listing();

  const board = await openBoard({ projectDir: p });
  try {
    await board.write((tx) => tx.createCard({ title: "Written", stage: "Backlog" }));
  } finally {
    await board.close();
  }

  for (const rel of Object.keys(files)) assert.deepEqual(fileFingerprint(path.join(nexus, rel)), prints[rel], rel);
  const added = listing().filter((rel) => !before.includes(rel));
  assert.deepEqual(added, ["transit", path.join("transit", ".gitignore"), path.join("transit", "board")].sort());
});
