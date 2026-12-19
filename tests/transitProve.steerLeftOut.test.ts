// 93c7c5a5: a steer's commit adds only the paths its `files` and `patch` name, never a
// git-ignored one (the force-adding provider would take it, and a board's Seal would
// refuse the card), and never a `write` copy. What a committing steer wrote and did not
// commit is reported once per canary as `left out:`, in report.json and on its
// `steer-committed` event. A steer that names an ignored path is refused at load.
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardEvent, type BoardService } from "../src/transit/board/index.js";
import { formatEventLine } from "../src/transit/intervene/eventLine.js";
import { ignoredInTestProject, ignoredInWorkspace } from "../src/transit/prove/ignored.js";
import { capsule, freshDir, listAll, makeProveFixture, prove, removeMade, restoreTmp, useEmptyTmp, type ProveFixtureSpec } from "./support/prove.js";

after(removeMade);
afterEach(restoreTmp);

const TOP = {
  workspace_provider: { type: "git-clone", config: { repo: ".", start_point: "main" } },
  commit_identity: { author: "Card Owner <owner@example.invalid>" },
};

const PLAN = { name: "Plan", executor: capsule("Plan it."), advance_on: "executor_success" };
const BUILD = { name: "Build", executor: capsule("Build it."), advance_on: "executor_success" };
const CHECK = { name: "Check", executor: { type: "script", apply: 'test "$(git show HEAD:src/value.txt)" = clean', reverse: "true" }, advance_on: "executor_success" };
const DONE = { name: "Done", executor: null, advance_on: "manual" };

const PROJECT = { "src/value.txt": "clean\n", ".gitignore": ".transit/\n" };
const PAD = `  ${"".padEnd(9)}`;

/** A steered canary created at `stage`, expecting `expect`, with one `[[canary.steer]]` per `steers` entry (`at`, then its lines). */
function canary(stage: string, expect: [string, string], steers: [string, string][]): string {
  return `title = "Value check"
stage = "${stage}"

[canary]
kind = "steered"

[canary.expect]
stage = "${expect[0]}"
status = "${expect[1]}"
${steers.map(([at, lines]) => `\n[[canary.steer]]\nat = "${at}"\noutcome = "success"\n${lines}`).join("")}`;
}

function spec(cards: Record<string, string>, more: Partial<ProveFixtureSpec> = {}): ProveFixtureSpec {
  return { top: TOP, stages: [BUILD, CHECK, DONE], cards, project: PROJECT, ...more };
}

function git(cwd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

interface Kept {
  out: string;
  card: { cardId: string; number: number; stage: string; status: string };
  events: BoardEvent[];
  board: BoardService;
  clone: string;
  done: () => Promise<void>;
}

/** `nexus transit prove . --keep` on `s`, expecting exit `code`, with the kept board open (closed by `done`). */
async function run(s: ProveFixtureSpec, code = 0): Promise<Kept> {
  useEmptyTmp();
  const fx = makeProveFixture(s);
  const r = await prove(fx.dir, [".", "--keep"]);
  assert.equal(r.code, code, r.out + r.err);
  const root = /^kept (\S+)$/m.exec(r.out)![1];
  const board = await openBoard({ projectDir: path.join(root, "project"), mustExist: true });
  const [c] = await board.listCards({ includeArchived: true });
  const events = await board.listEvents({ cardId: c.cardId });
  return {
    out: r.out + r.err,
    card: { cardId: c.cardId, number: c.number, stage: c.stage, status: c.status },
    events,
    board,
    clone: path.join(root, "clones", c.cardId),
    done: async () => {
      await board.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/** `nexus transit prove . --json` on `s`: the parsed document. */
async function runJson(s: ProveFixtureSpec): Promise<{ canaries: { name: string; leftOut: unknown; met: boolean }[] }> {
  useEmptyTmp();
  const fx = makeProveFixture(s);
  const r = await prove(fx.dir, [".", "--json"]);
  assert.equal(r.code, 0, r.out + r.err);
  return JSON.parse(r.out);
}

/** The report lines under the canary line of `name`, up to the next canary or section. */
function under(out: string, name: string): string[] {
  const lines = out.split("\n");
  const at = lines.findIndex((l) => new RegExp(`^ {2}(met|UNMET) +${name} `).test(l));
  assert.ok(at >= 0, `no canary line for ${name} in:\n${out}`);
  const rest: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (!l.startsWith(PAD)) break;
    rest.push(l);
  }
  return rest;
}

const count = (out: string, line: string) => out.split("\n").filter((l) => l === line).length;

test("S1: the commit holds only the files path; the ignored write and the plain write are written, left out and reported once", async () => {
  const k = await run(
    spec(
      {
        planted: canary("Build", ["Check", "stalled"], [
          ["Build", `commit = "Change the value for {number}"\nfiles = { "src/value.txt" = "planted\\n" }\nwrite = { ".transit/plan.md" = "plan.md", "notes/extra.md" = "extra.md" }\n`],
        ]),
      },
      { fixtures: { "plan.md": "# Plan\n", "extra.md": "extra\n" } },
    ),
  );
  try {
    assert.deepEqual([k.card.stage, k.card.status], ["Check", "stalled"], k.out);
    assert.match(k.out, /^ {2}met +planted +card 1 +ended Check stalled$/m);
    assert.equal(git(k.clone, ["show", "--name-only", "--format=", "HEAD"]).stdout.trim(), "src/value.txt");
    const status = git(k.clone, ["status", "--porcelain", "--ignored"]).stdout.split("\n");
    assert.ok(status.includes("!! .transit/"), status.join("\n"));
    assert.ok(status.includes("?? notes/"), status.join("\n"));
    assert.equal(fs.readFileSync(path.join(k.clone, ".transit", "plan.md"), "utf8"), "# Plan\n");

    const ignoredLine = `${PAD}left out: .transit/plan.md (git-ignored)`;
    const writeLine = `${PAD}left out: notes/extra.md (copied by write, not named in files or patch)`;
    assert.equal(ignoredLine, "           left out: .transit/plan.md (git-ignored)");
    assert.equal(count(k.out, ignoredLine), 1, k.out);
    assert.equal(count(k.out, writeLine), 1, k.out);
    assert.deepEqual(under(k.out, "planted"), [ignoredLine, writeLine]);

    const committed = k.events.filter((e) => e.kind === "steer-committed");
    assert.equal(committed.length, 1);
    const p = committed[0].payload as Record<string, unknown>;
    assert.equal(p.outcome, "committed");
    assert.deepEqual(p.paths, ["src/value.txt"]);
    assert.equal(p.pathCount, 1);
    assert.deepEqual(p.leftOut, [".transit/plan.md", "notes/extra.md"]);
    assert.equal(p.leftOutCount, 2);
    assert.match(formatEventLine(committed[0]), /\(1 file: src\/value\.txt\); left out 2 files: \.transit\/plan\.md, notes\/extra\.md {2}by dmn_/);
  } finally {
    await k.done();
  }
});

const TWO = spec(
  {
    twice: canary("Plan", ["Done", "idle"], [
      ["Plan", `commit = "Plan {number}"\nfiles = { "plan/{number}.txt" = "plan\\n" }\nwrite = { ".transit/plan.md" = "plan.md" }\n`],
      ["Build", `commit = "Build {number}"\nfiles = { "src/built.txt" = "built\\n" }\nwrite = { ".transit/plan.md" = "plan.md" }\n`],
    ]),
  },
  { stages: [PLAN, BUILD, DONE], fixtures: { "plan.md": "# Plan\n" } },
);

test("S2: a path two committing steers leave out is listed once per canary, in the text and in --json", async () => {
  const doc = await runJson(TWO);
  assert.equal(doc.canaries.length, 1);
  assert.equal(doc.canaries[0].met, true);
  assert.deepEqual(doc.canaries[0].leftOut, [{ path: ".transit/plan.md", reason: "git-ignored" }]);

  const k = await run(TWO);
  try {
    assert.deepEqual([k.card.stage, k.card.status], ["Done", "idle"], k.out);
    assert.equal(count(k.out, `${PAD}left out: .transit/plan.md (git-ignored)`), 1, k.out);
    const committed = k.events.filter((e) => e.kind === "steer-committed");
    assert.equal(committed.length, 2);
    for (const e of committed) assert.deepEqual((e.payload as Record<string, unknown>).leftOut, [".transit/plan.md"]);
    assert.equal(git(k.clone, ["ls-tree", "-r", "--name-only", "HEAD"]).stdout.includes(".transit/"), false);
  } finally {
    await k.done();
  }
});

const ADD_BOTH = `diff --git a/src/extra.txt b/src/extra.txt
new file mode 100644
--- /dev/null
+++ b/src/extra.txt
@@ -0,0 +1 @@
+extra
diff --git a/.transit/scratch.txt b/.transit/scratch.txt
new file mode 100644
--- /dev/null
+++ b/.transit/scratch.txt
@@ -0,0 +1 @@
+scratch
`;

test("S3: a patch read only at run time commits its unignored file and leaves out the ignored one", async () => {
  const k = await run(
    spec({ patched: canary("Build", ["Done", "idle"], [["Build", `commit = "Add the extra file"\npatch = "add-{number}.patch"\n`]]) }, { fixtures: { "add-1.patch": ADD_BOTH } }),
  );
  try {
    assert.deepEqual([k.card.stage, k.card.status], ["Done", "idle"], k.out);
    assert.equal(git(k.clone, ["show", "--name-only", "--format=", "HEAD"]).stdout.trim(), "src/extra.txt");
    assert.equal(fs.readFileSync(path.join(k.clone, ".transit", "scratch.txt"), "utf8"), "scratch\n");
    assert.deepEqual(under(k.out, "patched"), [`${PAD}left out: .transit/scratch.txt (git-ignored)`]);
    const [e] = k.events.filter((x) => x.kind === "steer-committed");
    const p = e.payload as Record<string, unknown>;
    assert.deepEqual([p.paths, p.leftOut, p.leftOutCount], [["src/extra.txt"], [".transit/scratch.txt"], 1]);
  } finally {
    await k.done();
  }
});

/** `prove .` refuses the canary `bad` with each of `lines` (after its path), creating nothing. */
async function refusedAtLoad(s: ProveFixtureSpec, lines: string[]): Promise<string[]> {
  const tmp = useEmptyTmp();
  const fx = makeProveFixture(s);
  const r = await prove(fx.dir, ["."]);
  assert.equal(r.code, 1, r.out + r.err);
  assert.equal(r.out, "");
  const rel = path.relative(fx.dir, fx.card("bad"));
  const got = r.err.trimEnd().split("\n");
  for (const l of lines) assert.ok(got.includes(`${rel}: ${l}`), `no line ${l} in:\n${r.err}`);
  assert.deepEqual(listAll(tmp), [], "nothing was created");
  return got;
}

const filesLine = (n: number, p: string) =>
  `[[canary.steer]] ${n} files "${p}" is git-ignored in the test project; a steer's commit never adds a git-ignored file: drop it from files, or drop commit`;

test("S4: a committing steer whose files name a git-ignored path is refused at load, one line per path", async () => {
  await refusedAtLoad(spec({ bad: canary("Build", ["Done", "idle"], [["Build", `commit = "c"\nfiles = { ".transit/plan.md" = "x" }\n`]]) }), [
    filesLine(1, ".transit/plan.md"),
  ]);
  // No proving/project/: only the scratch project's `.nexus/` exclude matches.
  const none = spec({ bad: canary("Build", ["Done", "idle"], [["Build", `commit = "c"\nfiles = { ".nexus/x.txt" = "x", "src/ok.txt" = "ok" }\n`]]) });
  delete none.project;
  const got = await refusedAtLoad(none, [filesLine(1, ".nexus/x.txt")]);
  assert.equal(got.filter((l) => l.includes("git-ignored")).length, 1, got.join("\n"));
  const two = await refusedAtLoad(
    spec({ bad: canary("Build", ["Done", "idle"], [["Build", `commit = "c"\nfiles = { ".transit/a.md" = "a", "src/ok.txt" = "ok", ".transit/b.md" = "b" }\n`]]) }),
    [filesLine(1, ".transit/a.md"), filesLine(1, ".transit/b.md")],
  );
  assert.equal(two.filter((l) => l.includes("git-ignored")).length, 2, two.join("\n"));
});

test("S5: a committing steer whose readable patch adds a git-ignored path is refused at load", async () => {
  const patch = `--- /dev/null\n+++ b/.transit/x.txt\n@@ -0,0 +1 @@\n+x\n`;
  await refusedAtLoad(spec({ bad: canary("Build", ["Done", "idle"], [["Build", `commit = "c"\npatch = "ignored.patch"\n`]]) }, { fixtures: { "ignored.patch": patch } }), [
    `[[canary.steer]] 1 patch "ignored.patch" adds ".transit/x.txt", which is git-ignored in the test project; a steer's commit never adds a git-ignored file: drop it from the patch, or drop commit`,
  ]);
});

test("S7a: a steer without commit writes an ignored path and a write copy, commits nothing and reports nothing left out", async () => {
  const s = spec(
    { plain: canary("Build", ["Done", "idle"], [["Build", `files = { ".transit/plan.md" = "x\\n" }\nwrite = { "notes/extra.md" = "extra.md" }\n`]]) },
    { fixtures: { "extra.md": "extra\n" } },
  );
  const k = await run(s);
  try {
    assert.deepEqual([k.card.stage, k.card.status], ["Done", "idle"], k.out);
    assert.equal(fs.readFileSync(path.join(k.clone, ".transit", "plan.md"), "utf8"), "x\n");
    assert.equal(fs.readFileSync(path.join(k.clone, "notes", "extra.md"), "utf8"), "extra\n");
    assert.equal(git(k.clone, ["log", "-1", "--format=%s"]).stdout.trim(), "nexus transit prove: test project");
    assert.ok(!k.out.includes("left out:"), k.out);
    assert.deepEqual(
      k.events.filter((e) => e.kind === "steer-committed"),
      [],
    );
  } finally {
    await k.done();
  }
  const doc = await runJson(s);
  assert.deepEqual(doc.canaries[0].leftOut, []);
});

// ── the checks themselves ──

function repo(files: Record<string, string>): string {
  const dir = freshDir("nexus-ignored-");
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

test("ignoredInWorkspace: nested .gitignore, negation and a tracked file that matches; no paths spawns nothing", () => {
  const dir = repo({ ".gitignore": "*.log\n!keep.log\n", "sub/.gitignore": "build/\n", "tracked.log": "t\n" });
  assert.equal(git(dir, ["init", "-q"]).status, 0);
  assert.equal(git(dir, ["add", "-f", "tracked.log"]).status, 0);
  assert.deepEqual(ignoredInWorkspace(dir, ["sub/build/a.o", "keep.log", "x.log", "tracked.log", "src/a.ts", "build/a.o"]), [
    "sub/build/a.o",
    "tracked.log",
    "x.log",
  ]);
  assert.deepEqual(ignoredInWorkspace(dir, ["src/a.ts"]), []);
  // No paths: no git runs, so even a folder that does not exist answers [].
  assert.deepEqual(ignoredInWorkspace(path.join(dir, "missing"), []), []);
  const failed = ignoredInWorkspace(path.join(dir, "missing"), ["a"]);
  assert.ok(!Array.isArray(failed) && failed.problem !== "", JSON.stringify(failed));
});

test("ignoredInTestProject: the project's .gitignore files in place plus .nexus/, leaving nothing in the temp folder", () => {
  const tmp = useEmptyTmp();
  assert.equal(os.tmpdir(), tmp);
  const project = repo({ ".gitignore": ".transit/\n*.log\n!keep.log\n", "sub/.gitignore": "out/\n" });
  assert.deepEqual(ignoredInTestProject(project, [".transit/plan.md", "keep.log", "a.log", "sub/out/x", ".nexus/a", "src/a.ts", "out/x"]), [
    ".nexus/a",
    ".transit/plan.md",
    "a.log",
    "sub/out/x",
  ]);
  assert.deepEqual(ignoredInTestProject(null, [".nexus/x.txt", ".transit/plan.md"]), [".nexus/x.txt"]);
  assert.deepEqual(ignoredInTestProject(project, []), []);
  assert.deepEqual(listAll(tmp), []);
  assert.deepEqual(listAll(project).filter((p) => p.startsWith(".git" + path.sep) || p === ".git"), [], "no .git made in the project");
});

test("both checks ignore the person's own git ignore file ($XDG_CONFIG_HOME/git/ignore)", () => {
  const xdg = freshDir("nexus-ignored-xdg-");
  fs.mkdirSync(path.join(xdg, "git"));
  fs.writeFileSync(path.join(xdg, "git", "ignore"), "notes/\n");
  const project = repo({ ".gitignore": ".transit/\n" });
  assert.equal(git(project, ["init", "-q"]).status, 0);
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = xdg;
  try {
    // The file is live for plain git under the same environment.
    assert.equal(git(project, ["check-ignore", "-q", "notes/a.md"]).status, 0);
    assert.deepEqual(ignoredInWorkspace(project, ["notes/a.md", ".transit/plan.md"]), [".transit/plan.md"]);
    assert.deepEqual(ignoredInTestProject(project, ["notes/a.md", ".transit/plan.md"]), [".transit/plan.md"]);
  } finally {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved;
  }
});
