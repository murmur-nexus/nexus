// `refreshBoardFiles(handle, files)`: what a stage start asks a git-clone for when
// the preset lists board_files (ade67059). The board's files are copied into the
// clone, only when absent or different, and kept out of git through
// `.git/info/exclude`; a refusal leaves the clone and everything outside it as it
// was. tmpdir and git-worktree have no clone and return null. Real git.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  DirectoryProvider,
  GitCloneProvider,
  GitWorktreeProvider,
  WorkspaceError,
  type BoardFileCopy,
  type WorkspaceContext,
  type WorkspaceHandle,
} from "../src/transit/workspace/index.js";
import { planBoardFileExclude } from "../src/transit/workspace/boardFiles.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function ctx(r: TestRepo): WorkspaceContext {
  return { projectDir: r.dir, env: r.env, clock: () => 1_700_000_000_000 };
}

let seq = 0;
function card(): string {
  seq += 1;
  return `crd_0193e0b0c0d07a1b8c2d3e4f5a6f${seq.toString(16).padStart(4, "0")}`;
}

interface World {
  r: TestRepo;
  p: GitCloneProvider;
  handle: WorkspaceHandle;
  ws: string;
  /** The board's folder, holding the board files. */
  board: string;
  /** A folder outside both the clone and the board, for links to point at. */
  outside: string;
}

async function world(name: string): Promise<World> {
  const r = makeRepo(name);
  made.push(r.parent);
  const p = await GitCloneProvider.create({ start_point: "main", base: "<parent>/clones" }, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Build" });
  const board = path.join(r.parent, "board");
  const outside = path.join(r.parent, "outside");
  fs.mkdirSync(path.join(board, "scripts"), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "target.txt"), "outside\n");
  return { r, p, handle, ws: handle.path, board, outside };
}

/** Writes board file `name` and returns its copy entry for `to`. */
function boardFile(w: World, name: string, text: string, to: string, mode = 0o644): BoardFileCopy {
  const source = path.join(w.board, "scripts", name);
  fs.writeFileSync(source, text);
  fs.chmodSync(source, mode);
  return { source, from: `scripts/${name}`, to };
}

/** Every path under `dir` with its bytes, mode or link target; `.git` included. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string): void => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      const rel = path.relative(dir, full);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) out[rel] = `link ${fs.readlinkSync(full)}`;
      else if (st.isDirectory()) {
        out[rel] = `dir ${(st.mode & 0o777).toString(8)}`;
        walk(full);
      } else out[rel] = `file ${(st.mode & 0o777).toString(8)} ${fs.readFileSync(full).toString("base64")}`;
    }
  };
  walk(dir);
  return out;
}

function exclude(w: World): string {
  return fs.readFileSync(path.join(w.ws, ".git", "info", "exclude"), "utf8");
}

function status(w: World): string {
  return w.r.git(["status", "--porcelain", "--untracked-files=all"], w.ws);
}

test("created, then updated for bytes and for mode only; unchanged writes nothing", async () => {
  const w = await world("board-files-change");
  const check = boardFile(w, "check.sh", "v1\n", ".transit/check.sh", 0o755);
  const lib = boardFile(w, "lib.sh", "lib\n", "tools/deep/lib.sh");

  assert.deepEqual(await w.p.refreshBoardFiles(w.handle, [check, lib]), {
    outcome: "refreshed",
    files: [
      { to: ".transit/check.sh", from: "scripts/check.sh", change: "created" },
      { to: "tools/deep/lib.sh", from: "scripts/lib.sh", change: "created" },
    ],
    unchanged: 0,
  });
  const dest = path.join(w.ws, ".transit", "check.sh");
  assert.equal(fs.readFileSync(dest, "utf8"), "v1\n");
  assert.equal(fs.statSync(dest).mode & 0o777, 0o755);
  assert.equal(fs.readFileSync(path.join(w.ws, "tools", "deep", "lib.sh"), "utf8"), "lib\n");

  // Same input: nothing written, so the mtime stays.
  const past = new Date(1_600_000_000_000);
  fs.utimesSync(dest, past, past);
  const before = tree(w.ws);
  assert.deepEqual(await w.p.refreshBoardFiles(w.handle, [check, lib]), { outcome: "refreshed", files: [], unchanged: 2 });
  assert.equal(fs.statSync(dest).mtimeMs, past.getTime());
  assert.deepEqual(tree(w.ws), before);

  // New bytes.
  fs.writeFileSync(check.source, "v2\n");
  assert.deepEqual(await w.p.refreshBoardFiles(w.handle, [check, lib]), {
    outcome: "refreshed",
    files: [{ to: ".transit/check.sh", from: "scripts/check.sh", change: "updated" }],
    unchanged: 1,
  });
  assert.equal(fs.readFileSync(dest, "utf8"), "v2\n");

  // Mode only.
  fs.chmodSync(check.source, 0o700);
  assert.deepEqual(await w.p.refreshBoardFiles(w.handle, [check, lib]), {
    outcome: "refreshed",
    files: [{ to: ".transit/check.sh", from: "scripts/check.sh", change: "updated" }],
    unchanged: 1,
  });
  assert.equal(fs.statSync(dest).mode & 0o777, 0o700);
  // No temporary file is left beside a destination.
  assert.deepEqual(fs.readdirSync(path.join(w.ws, ".transit")), ["check.sh"]);
  assert.deepEqual(fs.readdirSync(path.join(w.ws, ".git", "info")), ["exclude"]);
});

test("exclude lines are appended once, keeping what the file held, a missing final newline included", async () => {
  const w = await world("board-files-exclude");
  const excludeFile = path.join(w.ws, ".git", "info", "exclude");
  fs.writeFileSync(excludeFile, "# mine\n*.log\n/.transit/check.sh-not");
  const check = boardFile(w, "check.sh", "v1\n", ".transit/check.sh");
  const lib = boardFile(w, "lib.sh", "lib\n", ".transit/lib.sh");

  await w.p.refreshBoardFiles(w.handle, [check]);
  assert.equal(exclude(w), "# mine\n*.log\n/.transit/check.sh-not\n/.transit/check.sh\n");
  await w.p.refreshBoardFiles(w.handle, [check, lib]);
  assert.equal(exclude(w), "# mine\n*.log\n/.transit/check.sh-not\n/.transit/check.sh\n/.transit/lib.sh\n");
  await w.p.refreshBoardFiles(w.handle, [check, lib]);
  assert.equal(exclude(w), "# mine\n*.log\n/.transit/check.sh-not\n/.transit/check.sh\n/.transit/lib.sh\n");
  // Dropping an entry keeps its line and its file.
  await w.p.refreshBoardFiles(w.handle, [lib]);
  assert.equal(exclude(w), "# mine\n*.log\n/.transit/check.sh-not\n/.transit/check.sh\n/.transit/lib.sh\n");
  assert.ok(fs.existsSync(path.join(w.ws, ".transit", "check.sh")));
});

test("a clone with no .git/info gets one, holding only the exclude lines", async () => {
  const w = await world("board-files-no-info");
  fs.rmSync(path.join(w.ws, ".git", "info"), { recursive: true, force: true });
  await w.p.refreshBoardFiles(w.handle, [boardFile(w, "check.sh", "v1\n", ".transit/check.sh")]);
  assert.equal(exclude(w), "/.transit/check.sh\n");
  assert.equal(status(w), "");
});

test("planBoardFileExclude: nothing to add is null; a CRLF line counts as present", () => {
  assert.equal(planBoardFileExclude(Buffer.from("/a\r\n/b\n"), ["a", "b"]), null);
  assert.equal(planBoardFileExclude(null, ["a"])?.toString(), "/a\n");
  assert.equal(planBoardFileExclude(Buffer.from(""), ["a", "a"])?.toString(), "/a\n");
  assert.equal(planBoardFileExclude(Buffer.from("x"), ["a"])?.toString(), "x\n/a\n");
});

test("a clean clone stays clean, and the card's uncommitted, staged and untracked work is untouched", async () => {
  const w = await world("board-files-untouched");
  const check = boardFile(w, "check.sh", "v1\n", ".transit/check.sh");
  await w.p.refreshBoardFiles(w.handle, [check]);
  assert.equal(status(w), "", "a clean clone stays clean");

  fs.writeFileSync(path.join(w.ws, "a.txt"), "changed a\n");
  fs.writeFileSync(path.join(w.ws, "b.txt"), "staged b\n");
  w.r.git(["add", "b.txt"], w.ws);
  fs.writeFileSync(path.join(w.ws, "new.txt"), "untracked\n");
  fs.mkdirSync(path.join(w.ws, ".transit", "own"), { recursive: true });
  fs.writeFileSync(path.join(w.ws, ".transit", "own", "note.txt"), "mine\n");
  fs.writeFileSync(check.source, "v2\n");

  const before = tree(w.ws);
  const cached = w.r.git(["diff", "--cached"], w.ws);
  const statusBefore = status(w);
  const result = await w.p.refreshBoardFiles(w.handle, [check]);
  assert.equal(result?.outcome, "refreshed");
  const after = tree(w.ws);
  const changed = Object.keys({ ...before, ...after }).filter((k) => before[k] !== after[k]);
  assert.deepEqual(changed, [".transit/check.sh"]);
  assert.equal(w.r.git(["diff", "--cached"], w.ws), cached);
  assert.equal(status(w), statusBefore);
});

test("git add -A and a commit after a refresh leave the board file out of the commit", async () => {
  const w = await world("board-files-commit");
  await w.p.refreshBoardFiles(w.handle, [boardFile(w, "check.sh", "v1\n", ".transit/check.sh")]);
  fs.writeFileSync(path.join(w.ws, "work.txt"), "work\n");
  w.r.git(["add", "-A"], w.ws);
  w.r.git(["commit", "-q", "-m", "work"], w.ws);
  const files = w.r.git(["ls-tree", "-r", "--name-only", "HEAD"], w.ws).split("\n");
  assert.ok(files.includes("work.txt"));
  assert.ok(!files.some((f) => f.startsWith(".transit")), files.join(","));
});

test("tracked: a destination in the index or in HEAD is refused, and nothing is written", async () => {
  const w = await world("board-files-tracked");
  const check = boardFile(w, "check.sh", "v1\n", ".transit/check.sh");
  const lib = boardFile(w, "lib.sh", "lib\n", ".transit/lib.sh");
  fs.mkdirSync(path.join(w.ws, ".transit"));
  fs.writeFileSync(path.join(w.ws, ".transit", "check.sh"), "card's own\n");
  w.r.git(["add", ".transit/check.sh"], w.ws);

  let before = tree(w.ws);
  assert.deepEqual(await w.p.refreshBoardFiles(w.handle, [check, lib]), {
    outcome: "refused",
    reason: "tracked",
    message: `.transit/check.sh is tracked in the card's clone, so a refreshed copy would be committed with the card's work; remove it from the card's branch (git rm --cached .transit/check.sh in ${w.ws}, then commit) or drop it from board_files`,
  });
  assert.deepEqual(tree(w.ws), before);

  // Committed, then dropped from the index only: HEAD still tracks it. A second tracked path counts.
  fs.writeFileSync(path.join(w.ws, ".transit", "lib.sh"), "card's lib\n");
  w.r.git(["add", ".transit/lib.sh"], w.ws);
  w.r.git(["commit", "-q", "-m", "track"], w.ws);
  w.r.git(["rm", "-q", "--cached", ".transit/check.sh", ".transit/lib.sh"], w.ws);
  before = tree(w.ws);
  assert.deepEqual(await w.p.refreshBoardFiles(w.handle, [check, lib]), {
    outcome: "refused",
    reason: "tracked",
    message: `.transit/check.sh (and 1 more) is tracked in the card's clone, so a refreshed copy would be committed with the card's work; remove it from the card's branch (git rm --cached .transit/check.sh in ${w.ws}, then commit) or drop it from board_files`,
  });
  assert.deepEqual(tree(w.ws), before);

  // Once the removal is committed the refresh goes ahead.
  w.r.git(["commit", "-q", "-m", "untrack"], w.ws);
  const done = await w.p.refreshBoardFiles(w.handle, [check, lib]);
  assert.equal(done?.outcome, "refreshed");
  assert.equal(fs.readFileSync(path.join(w.ws, ".transit", "check.sh"), "utf8"), "v1\n");
});

test("unsafe-path: a symbolic link or a file on the way refuses, and the link's target is untouched", async () => {
  const w = await world("board-files-unsafe");
  const check = boardFile(w, "check.sh", "v1\n", ".transit/check.sh");
  const target = path.join(w.outside, "target.txt");
  const refused = async (message: string) => {
    const before = { ws: tree(w.ws), outside: tree(w.outside) };
    assert.deepEqual(await w.p.refreshBoardFiles(w.handle, [check]), { outcome: "refused", reason: "unsafe-path", message });
    assert.deepEqual({ ws: tree(w.ws), outside: tree(w.outside) }, before);
    assert.equal(fs.readFileSync(target, "utf8"), "outside\n");
  };

  // The destination itself is a link.
  fs.mkdirSync(path.join(w.ws, ".transit"));
  fs.symlinkSync(target, path.join(w.ws, ".transit", "check.sh"));
  await refused(`.transit/check.sh in ${w.ws} ends at a symbolic link; nexus writes no board file there`);
  fs.rmSync(path.join(w.ws, ".transit"), { recursive: true });

  // A parent is a link.
  fs.symlinkSync(w.outside, path.join(w.ws, ".transit"));
  await refused(`.transit/check.sh in ${w.ws} passes through the symbolic link .transit; nexus writes no board file there`);
  assert.ok(!fs.existsSync(path.join(w.outside, "check.sh")));
  fs.unlinkSync(path.join(w.ws, ".transit"));

  // A parent is a file.
  fs.writeFileSync(path.join(w.ws, ".transit"), "a file\n");
  await refused(`.transit/check.sh in ${w.ws} has .transit, which is not a folder; nexus writes no board file there`);
  fs.unlinkSync(path.join(w.ws, ".transit"));

  // The destination is a folder.
  fs.mkdirSync(path.join(w.ws, ".transit", "check.sh"), { recursive: true });
  await refused(`.transit/check.sh in ${w.ws} is not a regular file; nexus writes no board file there`);
  fs.rmSync(path.join(w.ws, ".transit"), { recursive: true });

  // .git/info is a link.
  const info = path.join(w.ws, ".git", "info");
  fs.rmSync(info, { recursive: true, force: true });
  fs.symlinkSync(w.outside, info);
  await refused(`.git/info/exclude in ${w.ws} passes through the symbolic link .git/info; nexus writes no board file there`);
  assert.ok(!fs.existsSync(path.join(w.outside, "exclude")));
  fs.unlinkSync(info);

  // .git/info/exclude is a link.
  fs.mkdirSync(info);
  fs.symlinkSync(target, path.join(info, "exclude"));
  await refused(`.git/info/exclude in ${w.ws} ends at a symbolic link; nexus writes no board file there`);
});

test("unreadable: a board file that has gone missing refuses, writing nothing", async () => {
  const w = await world("board-files-unreadable");
  const check = boardFile(w, "check.sh", "v1\n", ".transit/check.sh");
  const lib = boardFile(w, "lib.sh", "lib\n", ".transit/lib.sh");
  fs.unlinkSync(lib.source);
  const before = tree(w.ws);
  assert.deepEqual(await w.p.refreshBoardFiles(w.handle, [check, lib]), {
    outcome: "refused",
    reason: "unreadable",
    message: `${lib.source} (board_files from "scripts/lib.sh") is missing`,
  });
  assert.deepEqual(tree(w.ws), before);

  fs.mkdirSync(lib.source);
  assert.deepEqual(await w.p.refreshBoardFiles(w.handle, [check, lib]), {
    outcome: "refused",
    reason: "unreadable",
    message: `${lib.source} (board_files from "scripts/lib.sh") is not a regular file`,
  });
  assert.deepEqual(tree(w.ws), before);
});

test("untrusted: a clone whose git config sets core.fsmonitor refuses, writing nothing", async () => {
  const w = await world("board-files-untrusted");
  const check = boardFile(w, "check.sh", "v1\n", ".transit/check.sh");
  w.r.git(["config", "core.fsmonitor", path.join(w.outside, "monitor.sh")], w.ws);
  const before = tree(w.ws);
  const result = await w.p.refreshBoardFiles(w.handle, [check]);
  assert.equal(result?.outcome, "refused");
  assert.equal(result.outcome === "refused" && result.reason, "untrusted");
  assert.ok(result.outcome === "refused" && result.message.includes("core.fsmonitor"), JSON.stringify(result));
  assert.deepEqual(tree(w.ws), before);
});

test("a clone that is not there throws", async () => {
  const w = await world("board-files-absent");
  fs.rmSync(w.ws, { recursive: true, force: true });
  await assert.rejects(w.p.refreshBoardFiles(w.handle, [boardFile(w, "check.sh", "v1\n", ".transit/check.sh")]), WorkspaceError);
});

test("tmpdir and git-worktree have no clone: refreshBoardFiles is null", async () => {
  const r = makeRepo("board-files-other");
  made.push(r.parent);
  const files: BoardFileCopy[] = [{ source: path.join(r.dir, "a.txt"), from: "a.txt", to: ".transit/a.txt" }];
  const tmp = await DirectoryProvider.create({ root: path.join(r.parent, "tmp") }, ctx(r));
  const th = (await tmp.provision({ cardId: card(), stage: "Build" })).handle;
  assert.equal(await tmp.refreshBoardFiles(th, files), null);
  assert.ok(!fs.existsSync(path.join(th.path, ".transit")));
  const wt = await GitWorktreeProvider.create({ base: "<parent>/worktrees" }, ctx(r));
  const wh = (await wt.provision({ cardId: card(), stage: "Build" })).handle;
  assert.equal(await wt.refreshBoardFiles(wh, files), null);
  assert.ok(!fs.existsSync(path.join(wh.path, ".transit")));
});
