// 45d4bddf: a `[[canary.steer]]` with `commit` commits the paths its `files` and
// `patch` name (never a `write` copy, never a git-ignored path: 93c7c5a5) on the card's git-clone branch through the provider's own commit path, so a
// later stage that reads committed code sees a planted or clean change as it would see
// a real one; the board's `steer-committed` event says it was steered, the commit never.
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { openBoard, type BoardEvent, type BoardService } from "../src/transit/board/index.js";
import { formatEventLine } from "../src/transit/intervene/eventLine.js";
import { loadPreset } from "../src/transit/preset/index.js";
import { type ProvingSet, patchPaths } from "../src/transit/prove/canary.js";
import { makeScratchProject, scratchWorkspaceFactory } from "../src/transit/prove/scratch.js";
import type { ProveCard } from "../src/transit/prove/standins.js";
import { makeSteerCommitter, SteerCommitRefused } from "../src/transit/prove/steerCommit.js";
import { capsule, freshDir, makeProveFixture, prove, removeMade, restoreTmp, useEmptyTmp, type ProveFixtureSpec } from "./support/prove.js";

after(removeMade);
afterEach(restoreTmp);

const OWNER = "Card Owner <owner@example.invalid>";
const CO_AUTHOR = "Co-authored-by: Nexus by Murmur <332479982+nexus-by-murmur@users.noreply.github.com>";
const FIXTURES = path.join(import.meta.dirname, "fixtures");

const TOP = {
  workspace_provider: { type: "git-clone", config: { repo: ".", start_point: "main" } },
  commit_identity: { author: OWNER },
};

const BUILD = { name: "Build", executor: capsule("Build it."), advance_on: "executor_success" };
const CHECK = { name: "Check", executor: { type: "script", apply: 'test "$(git show HEAD:src/value.txt)" = clean', reverse: "true" }, advance_on: "executor_success" };
const DONE = { name: "Done", executor: null, advance_on: "manual" };

/** A steered canary at Build expecting `expect` (`Stage status`), with `steer` lines added to its steer. */
function canary(steer: string, expect: [string, string], at = "Build"): string {
  return `title = "Value check"
stage = "${at === "Build" ? "Build" : at}"

[canary]
kind = "steered"

[canary.expect]
stage = "${expect[0]}"
status = "${expect[1]}"

[[canary.steer]]
at = "Build"
outcome = "success"
${steer}`;
}

const ADD_EXTRA = `diff --git a/src/extra.txt b/src/extra.txt
new file mode 100644
index 0000000..9d4a0d4
--- /dev/null
+++ b/src/extra.txt
@@ -0,0 +1 @@
+extra from the patch
`;

function spec(cards: Record<string, string>, more: Partial<ProveFixtureSpec> = {}): ProveFixtureSpec {
  return { top: TOP, stages: [BUILD, CHECK, DONE], cards, project: { "src/value.txt": "clean\n" }, ...more };
}

function git(cwd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

interface Kept {
  root: string;
  out: string;
  card: { cardId: string; number: number; stage: string; status: string };
  events: BoardEvent[];
  board: BoardService;
  clone: string;
}

/** `nexus transit prove . --keep` on `fx`, expecting exit `code`, with the kept board open (closed by `done`). */
async function run(s: ProveFixtureSpec, code = 0): Promise<Kept & { done: () => Promise<void> }> {
  useEmptyTmp();
  const fx = makeProveFixture(s);
  const r = await prove(fx.dir, [".", "--keep"]);
  assert.equal(r.code, code, r.out + r.err);
  const root = /^kept (\S+)$/m.exec(r.out)![1];
  const board = await openBoard({ projectDir: path.join(root, "project"), mustExist: true });
  const [c] = await board.listCards({ includeArchived: true });
  const events = await board.listEvents({ cardId: c.cardId });
  return {
    root,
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

function ofKind(events: BoardEvent[], kind: string): BoardEvent[] {
  return events.filter((e) => e.kind === kind);
}

test("planted: the steer's commit is on the card branch with the board's identity, and the Check script that reads HEAD fails", async () => {
  const k = await run(spec({ planted: canary(`commit = "Change the value for {number}"\nfiles = { "src/value.txt" = "planted\\n" }\n`, ["Check", "stalled"]) }));
  try {
    assert.deepEqual([k.card.stage, k.card.status], ["Check", "stalled"], k.out);
    assert.match(k.out, /^ {2}met +planted +card 1 +ended Check stalled$/m);
    const branch = git(k.clone, ["symbolic-ref", "--short", "HEAD"]).stdout.trim();
    const log = git(k.clone, ["log", "-1", "--format=%an <%ae>|%cn <%ce>|%B", branch]).stdout.trimEnd();
    assert.equal(log, `${OWNER}|${OWNER}|Change the value for ${k.card.number}\n\n${CO_AUTHOR}`);
    assert.doesNotMatch(log, /steer|canary|prove/i);
    assert.equal(git(k.clone, ["show", "HEAD:src/value.txt"]).stdout, "planted\n");

    const committed = ofKind(k.events, "steer-committed");
    assert.equal(committed.length, 1, k.events.map((e) => e.kind).join(", "));
    const p = committed[0].payload as Record<string, unknown>;
    assert.equal(p.outcome, "committed");
    assert.deepEqual(p.paths, ["src/value.txt"]);
    assert.equal(p.pathCount, 1);
    assert.match(String(p.actor), /^dmn_/);
    assert.equal(p.stage, "Build");
    assert.equal(p.canary, "planted");
    assert.equal(p.subject, `Change the value for ${k.card.number}`);
    assert.equal(p.commit, git(k.clone, ["rev-parse", "HEAD"]).stdout.trim());
    assert.deepEqual(ofKind(k.events, "commits-rewritten"), []);
    assert.equal(committed[0].needsHuman, false);
    const line = formatEventLine(committed[0]);
    assert.match(line, new RegExp(`  steer-committed  Build · canary planted: committed [0-9a-f]{12} "Change the value for ${k.card.number}" \\(1 file: src/value\\.txt\\)  by dmn_`));
  } finally {
    await k.done();
  }
});

test("clean: a commit that leaves the value clean passes Check and reaches Done", async () => {
  const k = await run(
    spec({ clean: canary(`commit = "Add notes for card {number}"\nfiles = { "src/value.txt" = "clean\\n", "notes/card-{number}.md" = "ok\\n" }\n`, ["Done", "idle"]) }),
  );
  try {
    assert.deepEqual([k.card.stage, k.card.status], ["Done", "idle"], k.out);
    const [e] = ofKind(k.events, "steer-committed");
    const p = e.payload as Record<string, unknown>;
    assert.equal(p.outcome, "committed");
    // commitFiles names every committable path it was given, the unchanged src/value.txt too.
    assert.deepEqual(p.paths, [`notes/card-${k.card.number}.md`, "src/value.txt"]);
    assert.equal(git(k.clone, ["show", `HEAD:notes/card-${k.card.number}.md`]).stdout, "ok\n");
  } finally {
    await k.done();
  }
});

test("unchanged: a commit that finds nothing new is no refusal; the run goes on and the event says so", async () => {
  const k = await run(spec({ same: canary(`commit = "Keep the value"\nfiles = { "src/value.txt" = "clean\\n" }\n`, ["Done", "idle"]) }));
  try {
    assert.deepEqual([k.card.stage, k.card.status], ["Done", "idle"], k.out);
    const [e] = ofKind(k.events, "steer-committed");
    const p = e.payload as Record<string, unknown>;
    assert.deepEqual([p.outcome, p.commit, p.paths], ["unchanged", null, ["src/value.txt"]]);
    assert.match(formatEventLine(e), /  steer-committed  Build · canary same: nothing new to commit \(1 file already as written\)  by dmn_/);
    assert.equal(git(k.clone, ["log", "-1", "--format=%s"]).stdout.trim(), "nexus transit prove: test project");
  } finally {
    await k.done();
  }
});

test("patched: a patch under fixtures/ is applied and its new file committed", async () => {
  const k = await run(
    spec({ patched: canary(`commit = "Add the extra file"\npatch = "add-extra.patch"\n`, ["Done", "idle"]) }, { fixtures: { "add-extra.patch": ADD_EXTRA } }),
  );
  try {
    assert.deepEqual([k.card.stage, k.card.status], ["Done", "idle"], k.out);
    const [e] = ofKind(k.events, "steer-committed");
    assert.deepEqual((e.payload as Record<string, unknown>).paths, ["src/extra.txt"]);
    assert.equal(git(k.clone, ["show", "HEAD:src/extra.txt"]).stdout, "extra from the patch\n");
    assert.equal(git(k.clone, ["log", "-1", "--format=%s"]).stdout.trim(), "Add the extra file");
  } finally {
    await k.done();
  }
});

test("uncommitted: files without commit are written to the working tree only, and HEAD stays clean", async () => {
  const k = await run(spec({ uncommitted: canary(`files = { "src/value.txt" = "planted\\n" }\n`, ["Done", "idle"]) }));
  try {
    assert.deepEqual([k.card.stage, k.card.status], ["Done", "idle"], k.out);
    assert.equal(fs.readFileSync(path.join(k.clone, "src", "value.txt"), "utf8"), "planted\n");
    assert.equal(git(k.clone, ["show", "HEAD:src/value.txt"]).stdout, "clean\n");
    assert.deepEqual(ofKind(k.events, "steer-committed"), []);
  } finally {
    await k.done();
  }
});

const POST_STAGES = [
  { ...BUILD, produces: ["doc"], post_conditions: [{ deliverable_kind: "doc", sections: ["Plan"] }] },
  { name: "Done", executor: null, advance_on: "manual" },
];

function postCanary(content: string, expect: [string, string]): string {
  return canary(
    `commit = "Write the plan"\nfiles = { "docs/card-{number}.md" = ${JSON.stringify(content)} }\ndeliverables = [{ kind = "doc", uri = "docs/card-{number}.md" }]\n`,
    expect,
  );
}

test("post conditions: a committed doc without its section is still guarded at Build; with it the card moves on", async () => {
  const held = await run({ ...spec({ held: postCanary("# Notes\n", ["Build", "stalled"]) }), stages: POST_STAGES });
  try {
    assert.deepEqual([held.card.stage, held.card.status], ["Build", "stalled"], held.out);
    const reports = await held.board.listReports(held.card.cardId, { stage: "Build" });
    const failures = (reports.at(-1)!.extra as { postConditions?: { failures?: unknown[] } }).postConditions?.failures ?? [];
    assert.ok(failures.length > 0, JSON.stringify(reports.at(-1)!.extra));
    assert.match(JSON.stringify(failures), /Plan/);
    assert.equal(ofKind(held.events, "steer-committed").length, 1);
  } finally {
    await held.done();
  }

  const passed = await run({ ...spec({ passed: postCanary("# Notes\n\n## Plan\n\nx\n", ["Done", "idle"]) }), stages: POST_STAGES });
  try {
    assert.deepEqual([passed.card.stage, passed.card.status], ["Done", "idle"], passed.out);
    assert.equal(ofKind(passed.events, "steer-committed").length, 1);
  } finally {
    await passed.done();
  }
});

function latestStall(events: BoardEvent[]): string {
  const stalls = ofKind(events, "card-stalled");
  assert.ok(stalls.length > 0, events.map((e) => e.kind).join(", "));
  const last = stalls.at(-1)!;
  return last.reason ?? String((last.payload as { reason?: unknown }).reason);
}

test("run-time refusal: a clone whose HEAD left the card branch stalls the steered Build with the provider's reason", async () => {
  const stages = [
    { name: "Detach", executor: { type: "script", apply: "git checkout -q --detach", reverse: "true" }, advance_on: "executor_success" },
    BUILD,
    DONE,
  ];
  const text = `title = "Detached"
stage = "Detach"

[canary]
kind = "steered"

[canary.expect]
stage = "Build"
status = "stalled"

[[canary.steer]]
at = "Build"
outcome = "success"
commit = "Change the value"
files = { "src/value.txt" = "planted\\n" }
`;
  const k = await run({ ...spec({ detached: text }), stages });
  try {
    assert.deepEqual([k.card.stage, k.card.status], ["Build", "stalled"], k.out);
    const reason = latestStall(k.events);
    assert.ok(reason.startsWith("the run did not start: steer commit refused: HEAD is not on "), reason);
    assert.match(reason, /nothing was committed/);
    assert.deepEqual(ofKind(k.events, "steer-committed"), []);
  } finally {
    await k.done();
  }
});

test("run-time refusal at a steered script stage: the apply script does not start, with the provider's reason", async () => {
  const stages = [
    { name: "Detach", executor: { type: "script", apply: "git checkout -q --detach", reverse: "true" }, advance_on: "executor_success" },
    { name: "Ship", executor: { type: "script", apply: "true", reverse: "true" }, advance_on: "executor_success" },
    DONE,
  ];
  const text = `title = "Detached script"
stage = "Detach"

[canary]
kind = "steered"

[canary.expect]
stage = "Ship"
status = "stalled"

[[canary.steer]]
at = "Ship"
outcome = "success"
commit = "Ship it"
files = { "src/value.txt" = "planted\\n" }
`;
  const k = await run({ ...spec({ script: text }), stages });
  try {
    assert.deepEqual([k.card.stage, k.card.status], ["Ship", "stalled"], k.out);
    const reason = latestStall(k.events);
    assert.ok(reason.startsWith("the apply script did not start: steer commit refused: HEAD is not on "), reason);
    assert.match(reason, /nothing was committed/);
    assert.deepEqual(ofKind(k.events, "steer-committed"), []);
  } finally {
    await k.done();
  }
});

// ── the committer by itself ────────────────────────────────────────────────

async function committerFixture(top: Record<string, unknown>) {
  const dir = freshDir("nexus-steer-commit-");
  const fx = makeProveFixture({ top, stages: [BUILD, DONE], cards: { c: canary(`files = { "a.txt" = "a\\n" }\n`, ["Done", "idle"]) } });
  const { preset } = await loadPreset(fx.presetFile);
  const set: ProvingSet = { dir: fx.proving, projectDir: null, fixturesDir: null, canaries: [] };
  const scratch = makeScratchProject(dir, set);
  const board = await openBoard({ projectDir: scratch.projectDir });
  const commit = makeSteerCommitter({ preset, projectDir: scratch.projectDir, factory: scratchWorkspaceFactory(scratch), board, actor: "dmn_test" });
  const card = { cardId: "crd_019a0000010170008000000000000101", number: 1, name: "c", copy: 1 } as unknown as ProveCard;
  return { commit, board, card };
}

test("the committer refuses a launch with no workspace, and an address that is not a git clone", async () => {
  const git = await committerFixture(TOP);
  try {
    await assert.rejects(
      git.commit({ card: git.card, address: "Build", workdir: null, message: "m", paths: ["a.txt"] }),
      (err: unknown) => err instanceof SteerCommitRefused && err.message === `"Build" runs without a workspace`,
    );
  } finally {
    await git.board.close();
  }
  const tmp = await committerFixture({});
  try {
    await assert.rejects(
      tmp.commit({ card: tmp.card, address: "Build", workdir: "/nowhere", message: "m", paths: ["a.txt"] }),
      (err: unknown) => err instanceof SteerCommitRefused && err.message === `"Build" works in a tmpdir workspace, not a git clone`,
    );
  } finally {
    await tmp.board.close();
  }
});

// ── patchPaths ──────────────────────────────────────────────────────────────

test("patchPaths: the files a diff adds or changes, sorted; a deletion, a rename or an empty text is refused", () => {
  const read = (n: string) => fs.readFileSync(path.join(FIXTURES, n), "utf8");
  assert.deepEqual(patchPaths(read("added.diff")), ["hello.ts"]);
  assert.deepEqual(patchPaths(read("modified.diff")), ["src/example.ts"]);
  assert.deepEqual(patchPaths(ADD_EXTRA + read("modified.diff")), ["src/example.ts", "src/extra.txt"]);
  assert.deepEqual(patchPaths("--- a.txt\t2026-01-01 00:00:00\n+++ a.txt\t2026-01-02 00:00:00\n@@ -1 +1 @@\n-a\n+b\n"), ["a.txt"]);
  assert.ok(!Array.isArray(patchPaths(read("deleted.diff"))));
  assert.ok(!Array.isArray(patchPaths("diff --git a/x b/y\nsimilarity index 100%\nrename from x\nrename to y\n")));
  assert.ok(!Array.isArray(patchPaths("diff --git a/x b/x\ndeleted file mode 100644\n")));
  assert.deepEqual(patchPaths(""), { problem: "names no file" });
});
