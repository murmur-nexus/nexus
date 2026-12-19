// `shell` (S5) through the real entry point, in its own process: a real
// /bin/sh in the card's workspace, fed from a piped stdin.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openBoard } from "../src/transit/board/index.js";
import { createWorkspaceProvider } from "../src/transit/workspace/index.js";
import { makeRepo } from "./support/gitRepo.js";
import { patchPreset } from "./support/intervene.js";
import { makeProject } from "./support/transitBoard.js";
import { makeRunProject, seedCards } from "./support/transitRun.js";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const indexTs = path.join(repoRoot, "src", "index.ts");
const tsxLoader = import.meta.resolve("tsx");

const CLONE_NOTE = "note: this clone's .git can be written from inside the card's capsule; git you run here uses its config and hooks";

function nexus(cwd: string, stdin: string, ...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", tsxLoader, indexTs, ...args], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, HOME: makeProject("intervene-shell-home"), SHELL: "/bin/sh", NODE_TEST_CONTEXT: undefined },
    });
    child.stdin.end(stdin);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`nexus ${args.join(" ")} did not exit within 30s\n${stdout}\n${stderr}`));
    }, 30_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

test("S5: shell opens /bin/sh in the card's workspace with the card in its environment; no workspace refuses", async () => {
  const p = makeRunProject({ stages: [{ name: "Work" }, { name: "Plain", workspace: "none" }] });
  const board = await openBoard({ projectDir: p.dir });
  let workspace: string;
  try {
    const [card] = await seedCards(board, [
      { title: "Has a workspace", stage: "Work" },
      { title: "Provisions none", stage: "Plain" },
      { title: "Not yet", stage: "Work" },
    ]);
    const provider = (await createWorkspaceProvider({ type: "tmpdir", config: { root: p.workspaceRoot } }, { projectDir: p.dir }))!;
    workspace = (await provider.provision({ cardId: card.cardId, stage: "Work" })).handle.path;

    const run = await nexus(p.dir, 'pwd; echo "$NEXUS_TRANSIT_CARD"; exit 3\n', "transit", "shell", "1");
    assert.equal(run.code, 3, run.stderr);
    assert.equal(run.stdout, `${workspace}\n${card.cardId}\n`);
    assert.match(run.stderr, new RegExp(`card 1's workspace: ${workspace} \\(exit the shell to come back\\)`));
    assert.doesNotMatch(run.stderr, /note: /);

    const none = await nexus(p.dir, "echo spawned\n", "transit", "shell", "2");
    assert.equal(none.code, 1);
    assert.equal(none.stdout, "");
    assert.equal(none.stderr, 'nexus transit shell: card 2 has no workspace: stage "Plain" provisions none (workspace_provider: none)\n');

    const absent = await nexus(p.dir, "echo spawned\n", "transit", "shell", "3");
    assert.equal(absent.code, 1);
    assert.equal(absent.stdout, "");
    const third = (await board.findCard({ number: 3 }))!;
    assert.equal(
      absent.stderr,
      `nexus transit shell: card 3's workspace ${path.join(p.workspaceRoot, third.cardId)} is absent; the card's stage provisions it when it first runs\n`,
    );
  } finally {
    await board.close();
  }
});

test("S11: shell opens in a git-clone workspace, where git sees the clone as its own repository", async () => {
  const repo = makeRepo("intervene-shell-clone");
  const clones = makeProject("intervene-shell-clones");
  const spec = { type: "git-clone", config: { repo: repo.dir, base: clones } };
  const p = makeRunProject({ stages: [{ name: "Work" }] });
  patchPreset(p.presetFile, (_stages, preset) => {
    preset.workspace_provider = spec;
  });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [card] = await seedCards(board, [{ title: "Commit in a clone", stage: "Work" }]);
    const provider = (await createWorkspaceProvider(spec, { projectDir: p.dir, env: repo.env }))!;
    const clone = (await provider.provision({ cardId: card.cardId, stage: "Work" })).handle.path;
    assert.equal(clone, path.join(clones, card.cardId));

    const run = await nexus(p.dir, "git rev-parse --show-toplevel; git symbolic-ref --short HEAD; exit 0\n", "transit", "shell", "1");
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stdout, `${clone}\ntransit/${card.cardId}\n`);
    assert.match(run.stderr, new RegExp(`card 1's workspace: ${clone}`));
    assert.ok(run.stderr.includes(CLONE_NOTE), run.stderr);
  } finally {
    await board.close();
  }
});

test("S11: a git-worktree workspace's shell carries no clone note", async () => {
  const repo = makeRepo("intervene-shell-worktree");
  const worktrees = makeProject("intervene-shell-worktrees");
  const spec = { type: "git-worktree", config: { repo: repo.dir, base: worktrees } };
  const p = makeRunProject({ stages: [{ name: "Work" }] });
  patchPreset(p.presetFile, (_stages, preset) => {
    preset.workspace_provider = spec;
  });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [card] = await seedCards(board, [{ title: "Work in a worktree", stage: "Work" }]);
    const provider = (await createWorkspaceProvider(spec, { projectDir: p.dir, env: repo.env }))!;
    const worktree = (await provider.provision({ cardId: card.cardId, stage: "Work" })).handle.path;

    const run = await nexus(p.dir, "pwd; exit 0\n", "transit", "shell", "1");
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stdout, `${worktree}\n`);
    assert.match(run.stderr, new RegExp(`card 1's workspace: ${worktree}`));
    assert.doesNotMatch(run.stderr, /note: /);
  } finally {
    await board.close();
  }
});
