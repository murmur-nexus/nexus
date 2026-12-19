// ddeef8b7: every refusal of `nexus transit board backup`. Each exits 1 (2 for usage),
// names the card on stderr, ends with "nothing was backed up", leaves <dir> absent, and
// leaves the source as it was: its content dump, its clone's refs and status, the shelf's
// refs, and no moved-out marker.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { boardPaths, openBoard, writeMovedOut, type BoardDump } from "../src/transit/board/index.js";
import { acquireDriverLock, daemonIdFor } from "../src/transit/run/index.js";
import { holdCardForChat } from "../src/transit/run/chatHold.js";
import { createWorkspaceProvider } from "../src/transit/workspace/index.js";
import { dumpOf, makeWorld, PRESET, treeFingerprint, useHome, type BackupWorld } from "./support/boardBackup.js";
import { cli, type CliRun } from "./support/intervene.js";
import { dmn } from "./support/transitRun.js";

const worlds: BackupWorld[] = [];
let restoreEnv: (() => void) | null = null;
after(() => {
  restoreEnv?.();
  for (const w of worlds) fs.rmSync(w.root, { recursive: true, force: true });
});

function ok(run: CliRun, what: string): CliRun {
  assert.equal(run.code, 0, `${what}: exit ${run.code}\n${run.out}\n${run.err}`);
  return run;
}

/** A world whose card 1 sits at Check, idle, with its clone present (one commit). */
let main: { w: BackupWorld; A: string; id: string; clone: string };

before(async () => {
  const w = makeWorld("board-backup-refusals");
  worlds.push(w);
  restoreEnv = useHome(w.homeA);
  const A = w.projA;
  ok(await cli(A, ["add", "one"]), "add");
  ok(await cli(A, ["tick"]), "tick");
  const id = (JSON.parse((await cli(A, ["show", "1", "--json"])).out) as { card: { cardId: string } }).card.cardId;
  main = { w, A, id, clone: path.join(w.homeA, "proj-clones", id) };
});

interface SourceState {
  dump: BoardDump;
  refs: string;
  status: string;
  shelf: string;
  moved: boolean;
}

async function sourceState(A: string, clone: string, w: BackupWorld): Promise<SourceState> {
  const store = path.join(path.dirname(clone), ".nexus-transit", "shelf.git");
  return {
    dump: await dumpOf(A),
    refs: fs.existsSync(path.join(clone, ".git")) ? w.git(["for-each-ref", "--format=%(refname) %(objectname)"], clone) : "",
    status: fs.existsSync(path.join(clone, ".git")) ? w.git(["status", "--porcelain=v1", "--untracked-files=all"], clone) : [...treeFingerprint(clone)].join("\n"),
    shelf: fs.existsSync(store) ? w.git(["for-each-ref", "--format=%(refname) %(objectname)"], store) : "",
    moved: fs.existsSync(boardPaths(A).movedOutFile),
  };
}

/** Runs backup `argv` (dir `bk`), expects `code` and each of `wants` on stderr, nothing written and the source unchanged. */
async function refused(
  opts: { A: string; clone: string; w: BackupWorld; argv: string[]; bk: string | null; code?: number; wants: (string | RegExp)[]; keepDir?: boolean },
): Promise<CliRun> {
  const before = await sourceState(opts.A, opts.clone, opts.w);
  const bkBefore = opts.bk !== null && fs.existsSync(opts.bk) ? fs.readdirSync(opts.bk) : null;
  const run = await cli(opts.A, ["board", ...opts.argv]);
  const what = `${opts.argv.join(" ")}: ${run.err}`;
  assert.equal(run.code, opts.code ?? 1, what);
  for (const want of opts.wants) {
    if (typeof want === "string") assert.ok(run.err.includes(want), `${what}\nwants: ${want}`);
    else assert.match(run.err, want, what);
  }
  if ((opts.code ?? 1) === 1) assert.equal(run.err.trimEnd().split("\n").at(-1), "nothing was backed up", what);
  assert.equal(run.out, "", what);
  if (opts.bk !== null) {
    if (bkBefore === null) assert.equal(fs.existsSync(opts.bk), false, `${what}: ${opts.bk} was made`);
    else assert.deepEqual(fs.readdirSync(opts.bk), bkBefore, what);
  }
  assert.deepEqual(await sourceState(opts.A, opts.clone, opts.w), before, `${what}: the source changed`);
  return run;
}

test("usage errors exit 2 and write nothing", async () => {
  const { A, clone, w } = main;
  const bk = path.join(w.root, "usage-bk");
  for (const [argv, want] of [
    [[], 'nexus transit board: unknown subcommand ""; subcommands: backup, restore'],
    [["copy", bk], 'nexus transit board: unknown subcommand "copy"; subcommands: backup, restore'],
    [["backup"], "nexus transit board backup: name the backup folder"],
    [["backup", bk, "other"], "nexus transit board backup: takes one backup folder, got 2"],
    [["backup", bk, "--bogus"], "nexus transit board backup: "],
    [["restore", bk, "--move"], "nexus transit board restore: --move applies to backup"],
    [["backup", bk, "--reason", "  "], "nexus transit board backup: --reason needs text"],
  ] as const) {
    await refused({ A, clone, w, argv: [...argv], bk, code: 2, wants: [want] });
  }
});

test("a running card, a chat hold and a live driver refuse, naming the card or the driver", async () => {
  const { A, clone, w, id } = main;
  const bk = path.join(w.root, "bk-running");
  const board = await openBoard({ projectDir: A, mustExist: true });
  try {
    const claimed = await board.claim({ cardId: id, track: "Check", daemonId: dmn(2), ttlMs: 600_000, capsules: 0 });
    assert.equal(claimed.claimed, true);
    await refused({
      A,
      clone,
      w,
      argv: ["backup", bk],
      bk,
      wants: ["nexus transit board backup: card 1 is running at Check; wait for it to finish, or stop it with nexus transit stop 1, then back up again"],
    });
    if (claimed.claimed) await board.release(claimed.run);
  } finally {
    await board.close();
  }

  const held = holdCardForChat({ paths: boardPaths(A) }, id);
  assert.equal(held.kind, "held");
  try {
    await refused({ A, clone, w, argv: ["backup", bk], bk, wants: [`nexus transit board backup: card 1 is held open by a nexus transit chat (pid ${process.pid}); end it first`] });
  } finally {
    if (held.kind === "held") held.hold.release();
  }

  const lock = acquireDriverLock({ paths: boardPaths(A) }, { command: "daemon", daemonId: daemonIdFor(A) });
  try {
    await refused({ A, clone, w, argv: ["backup", bk], bk, wants: [/^nexus transit board backup: another nexus transit daemon \(pid \d+, started .*\) is driving this board; stop it first$/m] });
  } finally {
    lock.release();
  }
});

test("a clone with a stash, a merge in progress or an untrusted config, and a foreign workspace, refuse naming the card", async () => {
  const { A, clone, w, id } = main;
  const bk = path.join(w.root, "bk-clone");
  fs.appendFileSync(path.join(clone, "README"), "stashed\n");
  w.git(["stash", "push", "-q"], clone);
  try {
    await refused({ A, clone, w, argv: ["backup", bk], bk, wants: [`nexus transit board backup: card 1: workspace ${clone} holds a stash (refs/stash)`] });
  } finally {
    w.git(["stash", "drop", "-q"], clone);
  }

  // A merge in progress: two branches that change README differently.
  const head = w.git(["rev-parse", "HEAD"], clone);
  w.git(["checkout", "-q", "-b", "side"], clone);
  fs.writeFileSync(path.join(clone, "README"), "side\n");
  w.git(["commit", "-q", "-am", "side"], clone);
  w.git(["checkout", "-q", `transit/${id}`], clone);
  fs.writeFileSync(path.join(clone, "README"), "mine\n");
  w.git(["commit", "-q", "-am", "mine"], clone);
  try {
    execMergeExpectingConflict(w, clone);
    await refused({ A, clone, w, argv: ["backup", bk], bk, wants: [`nexus transit board backup: card 1: workspace ${clone} has 1 unmerged path(s) in its index: README`] });
  } finally {
    w.git(["merge", "--abort"], clone);
    w.git(["reset", "-q", "--hard", head], clone);
    w.git(["branch", "-q", "-D", "side"], clone);
  }

  w.git(["config", "core.fsmonitor", "true"], clone);
  try {
    await refused({ A, clone, w, argv: ["backup", bk], bk, wants: [`nexus transit board backup: card 1: workspace ${clone} has git config nexus will not run git under: core.fsmonitor`] });
  } finally {
    w.git(["config", "--unset", "core.fsmonitor"], clone);
  }

  // Foreign: a second card's clone path holds something the provider did not make.
  ok(await cli(A, ["add", "two"]), "add two");
  const id2 = (JSON.parse((await cli(A, ["show", "2", "--json"])).out) as { card: { cardId: string } }).card.cardId;
  const foreign = path.join(w.homeA, "proj-clones", id2);
  fs.mkdirSync(foreign, { recursive: true });
  fs.writeFileSync(path.join(foreign, "x"), "x\n");
  try {
    await refused({
      A,
      clone,
      w,
      argv: ["backup", bk],
      bk,
      wants: [`nexus transit board backup: card 2's workspace ${foreign} was not made by this board's git-clone provider; move it away first`],
    });
  } finally {
    fs.rmSync(foreign, { recursive: true, force: true });
    ok(await cli(A, ["delete", "2", "--yes"]), "delete 2");
  }
});

function execMergeExpectingConflict(w: BackupWorld, clone: string): void {
  try {
    w.git(["merge", "-q", "side"], clone);
  } catch {
    return;
  }
  assert.fail("the merge did not conflict");
}

test("the backup folder: not empty, inside the board's folder; a moved-out copy and a project with no board", async () => {
  const { A, clone, w } = main;
  const full = path.join(w.root, "full");
  fs.mkdirSync(full);
  fs.writeFileSync(path.join(full, "keep"), "keep\n");
  await refused({ A, clone, w, argv: ["backup", full], bk: full, wants: [`nexus transit board backup: ${full} is not empty`] });
  assert.deepEqual(fs.readdirSync(full), ["keep"]);

  const inside = path.join(A, ".nexus", "transit", "backups", "one");
  await refused({ A, clone, w, argv: ["backup", inside], bk: inside, wants: [`nexus transit board backup: ${inside} is inside the board's own folder`] });
  const inClone = path.join(clone, "bk");
  await refused({ A, clone, w, argv: ["backup", inClone], bk: inClone, wants: [/is inside the board's own folder \(card 1's workspace /] });

  const paths = boardPaths(A);
  writeMovedOut(paths, { kind: "moved", boardId: "brd_x", at: Date.UTC(2026, 11, 1, 10, 0), actor: "me", head: "h", commits: 1, to: { host: "h1", user: null, dir: "/elsewhere" }, backup: "/elsewhere" });
  try {
    const bk = path.join(w.root, "bk-moved");
    const before = fs.readFileSync(paths.movedOutFile, "utf8");
    const run = await cli(A, ["board", "backup", bk]);
    assert.equal(run.code, 1);
    assert.ok(run.err.includes("nexus transit board backup: this board was moved out to the backup h1:/elsewhere on 2026-12-01 10:00 UTC, by me; this copy is read only"), run.err);
    assert.equal(run.err.trimEnd().split("\n").at(-1), "nothing was backed up");
    assert.equal(fs.existsSync(bk), false);
    assert.equal(fs.readFileSync(paths.movedOutFile, "utf8"), before);
  } finally {
    fs.rmSync(paths.movedOutFile);
  }

  const empty = path.join(w.root, "no-board");
  fs.mkdirSync(empty);
  const bk = path.join(w.root, "bk-none");
  const run = await cli(empty, ["board", "backup", bk]);
  assert.equal(run.code, 1);
  assert.equal(run.err, `nexus transit board backup: no board at ${empty}\nnothing was backed up\n`);
  assert.equal(fs.existsSync(bk), false);
  assert.deepEqual(fs.readdirSync(empty), []);
});

/** A preset like PRESET whose Build stage fails, with `provider` as the board's workspace_provider. */
function failingPreset(provider: string): string {
  return `version: 2
name: Backup refusal
mode: transit
workspace_provider: ${provider}
stages:
  - name: Build
    executor:
      type: script
      apply: |
        cd "$workspace" || exit 2
        echo work > work.txt
        exit 1
      reverse: "true"
    advance_on: executor_success
  - name: Done
    executor: null
    advance_on: manual
`;
}

test("git-worktree and tmpdir workspaces cannot be carried: refused, naming the card and archive", async () => {
  for (const [kind, provider] of [
    ["git-worktree", "{ type: git-worktree, config: { repo: . } }"],
    ["tmpdir", "{ type: tmpdir }"],
  ] as const) {
    const w = makeWorld(`board-backup-${kind}`, failingPreset(provider));
    worlds.push(w);
    restoreEnv?.();
    restoreEnv = useHome(w.homeA);
    const A = w.projA;
    ok(await cli(A, ["add", "one"]), "add");
    await cli(A, ["tick"]);
    const id = (JSON.parse((await cli(A, ["show", "1", "--json"])).out) as { card: { cardId: string } }).card.cardId;
    const made = await createWorkspaceProvider({ type: kind, config: kind === "git-worktree" ? { repo: "." } : {} }, { projectDir: A });
    const handle = made!.locate({ cardId: id, stage: "Build" });
    assert.equal((await made!.describe(handle)).state, "present", kind);
    const bk = path.join(w.root, "bk");
    await refused({
      A,
      clone: handle.path,
      w,
      argv: ["backup", bk],
      bk,
      wants: [`nexus transit board backup: card 1's ${kind} workspace ${handle.path} cannot be carried by a backup; finish or archive card 1 first (nexus transit archive 1)`],
    });
  }
});

test("a card with clones under two git-clone providers is refused", async () => {
  const preset = PRESET.replace(
    "  - name: Check\n",
    "  - name: Check\n    workspace_provider:\n      type: git-clone\n      config:\n        repo: .\n        base: ../other-clones\n",
  ).replace('git log --format=%s | grep -qx "build $title" || exit 1', "exit 1");
  const w = makeWorld("board-backup-two", preset);
  worlds.push(w);
  restoreEnv?.();
  restoreEnv = useHome(w.homeA);
  const A = w.projA;
  ok(await cli(A, ["add", "one"]), "add");
  await cli(A, ["tick"]);
  await cli(A, ["tick"]);
  const id = (JSON.parse((await cli(A, ["show", "1", "--json"])).out) as { card: { cardId: string } }).card.cardId;
  const clone = path.join(w.homeA, "proj-clones", id);
  assert.ok(fs.existsSync(clone), "Build's clone");
  assert.ok(fs.existsSync(path.join(w.homeA, "other-clones", id)), "Check's clone");
  const bk = path.join(w.root, "bk");
  await refused({ A, clone, w, argv: ["backup", bk], bk, wants: ["nexus transit board backup: card 1 has clones under two git-clone providers; a backup carries one per card"] });
});
