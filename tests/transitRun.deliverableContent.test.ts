// A deliverable's content can be found again after its file is overwritten: the
// engine records each attached file's sha256 and size, and on a git workspace
// its blob and the commit holding it; `deliverables --all` shows each version's
// record and `--show --at` prints one version from git or the unchanged file.
// The fake launcher stands in for mur; the test does each run's work in its
// workspace, with real git.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardService, type Deliverable } from "../src/transit/board/index.js";
import { createTickEngine, formatEntry, utcMinute, type TickEngine, type TickReport } from "../src/transit/run/index.js";
import { createWorkspaceProvider } from "../src/transit/workspace/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { cli, patchPreset } from "./support/intervene.js";
import { markerDir, plantFsmonitor, plantHooks } from "./support/plantedGit.js";
import { makeReportStore, PASSING_PREFLIGHT, type ReportStoreFixture } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeTracksProject, rosterExec, seedCards } from "./support/transitRun.js";

// Every git in this process, the providers' and the test's, runs without the user's own config.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-deliverable-content-git-")));
fs.writeFileSync(path.join(GIT_HOME, "gitconfig"), "");
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: path.join(GIT_HOME, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
});
const made: string[] = [GIT_HOME];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Commits every change in `ws` as the capsule would (`git -c user.name=t -c user.email=t@t commit`); returns HEAD. */
function commitAll(ws: string, message: string): string {
  git(["add", "-A"], ws);
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", message], ws);
  return git(["rev-parse", "HEAD"], ws);
}

interface Setup {
  dir: string;
  board: BoardService;
  engine: TickEngine;
  launcher: FakeLauncher;
  store: ReportStoreFixture;
  cardId: string;
  repo: TestRepo | null;
}

/** Work then Review, Review's rejection returning to Work, under `provider`: git-clone or git-worktree over a `makeRepo`, or tmpdir. */
async function setup(provider: "git-clone" | "git-worktree" | "tmpdir"): Promise<Setup> {
  const p = makeTracksProject({
    manifests: ["work", "review"],
    stages: [
      { name: "Work", executor: rosterExec("work"), advance_on: "executor_success" },
      { name: "Review", executor: rosterExec("review"), advance_on: "executor_success", on_outcome: { rejected: { return_to: "Work" } } },
    ],
  });
  made.push(p.dir, p.workspaceRoot);
  let repo: TestRepo | null = null;
  if (provider !== "tmpdir") {
    repo = makeRepo("deliverable-content");
    made.push(repo.parent);
    const config = { repo: repo.dir, base: path.join(repo.parent, provider === "git-clone" ? "clones" : "worktrees") };
    patchPreset(p.presetFile, (_stages, preset) => {
      preset.workspace_provider = { type: provider, config };
      // These tests compare a row's commit with the commit made inside the run; the after-run rewrite of commit_identity would rename it.
      preset.commit_identity = false;
    });
  }
  const board = await openBoard({ projectDir: p.dir });
  const preset = await loadTestPreset(p.presetFile);
  const [card] = await seedCards(board, [{ title: "Build it", stage: "Work" }]);
  const launcher = fakeLauncher();
  const store = makeReportStore();
  const engine = await createTickEngine({
    board,
    preset,
    projectDir: p.dir,
    launcher,
    daemonId: dmn(1),
    reports: store.reader,
    preflight: PASSING_PREFLIGHT,
  });
  return { dir: p.dir, board, engine, launcher, store, cardId: card.cardId, repo };
}

/** The workdir of launch `i`. */
function workdir(s: Setup, i: number): string {
  const launch = s.launcher.launches[i];
  assert.equal(launch.kind, "single");
  return launch.kind === "single" ? launch.request.workdir! : "";
}

/** Ends launch `i` with a concluded report of `outcome`, attaching `build.md` as kind `build` when `attach`, and ticks. */
async function finish(s: Setup, i: number, outcome: "success" | "rejected", attach: boolean): Promise<TickReport> {
  s.store.write(s.launcher.launches[i].reportSessionId, {
    outcome,
    summary: outcome === "success" ? "Built it." : "Not yet.",
    deliverables: attach ? [{ name: `build-${i}`, kind: "build", uri: "build.md" }] : [],
  });
  s.launcher.end(i);
  return await s.engine.tick();
}

/** All Work `build` rows, oldest first. */
async function builds(s: Setup): Promise<Deliverable[]> {
  return (await s.board.listDeliverables(s.cardId, { includeSuperseded: true })).filter((d) => d.kind === "build");
}

/**
 * Work writes `first`, Review rejects, Work writes `second`; `work(ws, run)`
 * does each Work run's writing, `review(ws)` the Review run's.
 */
async function twoBuilds(
  s: Setup,
  work: (ws: string, run: 1 | 2) => void,
  review: (ws: string) => void = () => undefined,
): Promise<string> {
  await s.engine.tick();
  const ws = workdir(s, 0);
  work(ws, 1);
  const t2 = await finish(s, 0, "success", true);
  assert.ok(t2.entries.some((e) => e.kind === "advanced"), t2.entries.map(formatEntry).join("\n"));
  review(workdir(s, 1));
  const t3 = await finish(s, 1, "rejected", false);
  assert.ok(t3.entries.some((e) => e.kind === "routed"), t3.entries.map(formatEntry).join("\n"));
  assert.equal(workdir(s, 2), ws, "Work runs again in the same workspace");
  work(ws, 2);
  await finish(s, 2, "success", true);
  return ws;
}

test("S1: on a git-clone, each build records its hash, blob and commit; --all shows both versions and --show --at 1 prints the first from its commit", async () => {
  const s = await setup("git-clone");
  try {
    const commits: string[] = [];
    const ws = await twoBuilds(s, (dir, run) => {
      fs.writeFileSync(path.join(dir, "build.md"), run === 1 ? "first\n" : "second\n");
      commits.push(commitAll(dir, `Work ${run}`));
    });
    const [c1, c2] = commits;
    const [v1, v2] = await builds(s);
    assert.notEqual(v1.supersededAt, null);
    assert.deepEqual(v1.content, {
      sha256: sha("first\n"),
      size: 6,
      contentNote: null,
      gitBlob: git(["rev-parse", `${c1}:build.md`], ws),
      gitCommit: c1,
      commitNote: null,
    });
    assert.deepEqual([v2.supersededAt, v2.content.sha256, v2.content.gitCommit, v2.content.commitNote], [null, sha("second\n"), c2, null]);

    const all = await cli(s.dir, ["deliverables", "1", "--all"]);
    assert.equal(all.code, 0, all.err);
    const lines = all.out.split("\n");
    const at = lines.indexOf(`  build v1  build-0  build.md → ${ws}/build.md (superseded ${utcMinute(v1.supersededAt!)})`);
    assert.ok(at > 0, all.out);
    assert.deepEqual(lines.slice(at + 1, at + 4), [
      `      sha256 ${sha("first\n").slice(0, 12)} · 6 bytes · commit ${c1.slice(0, 12)} · the file now holds other content`,
      `  build v2  build-2  build.md → ${ws}/build.md`,
      `      sha256 ${sha("second\n").slice(0, 12)} · 7 bytes · commit ${c2.slice(0, 12)}`,
    ]);

    const first = await cli(s.dir, ["deliverables", "1", "--show", "build", "--at", "1"]);
    assert.equal(first.code, 0, first.err);
    assert.equal(first.out, "first\n");
    const header = first.err.split("\n");
    assert.match(header[0], new RegExp(`^card 1 build v1 from Work \\(superseded ${utcMinute(v1.supersededAt!)}\\): build\\.md$`));
    assert.equal(header[1], `sha256 ${sha("first\n")} · 6 bytes · read from blob ${v1.content.gitBlob} in ${ws} (commit ${c1})`);
    const latest = await cli(s.dir, ["deliverables", "1", "--show", "build"]);
    assert.deepEqual([latest.code, latest.out], [0, "second\n"]);
  } finally {
    await s.board.close();
  }
});

test("S2 (control): on a tmpdir workspace the first build keeps only its hash, so --show --at 1 says it was overwritten", async () => {
  const s = await setup("tmpdir");
  try {
    const ws = await twoBuilds(s, (dir, run) => fs.writeFileSync(path.join(dir, "build.md"), run === 1 ? "first\n" : "second\n"));
    const [v1] = await builds(s);
    assert.deepEqual(v1.content, {
      sha256: sha("first\n"),
      size: 6,
      contentNote: null,
      gitBlob: null,
      gitCommit: null,
      commitNote: "no commit: the workspace keeps no history",
    });
    const all = await cli(s.dir, ["deliverables", "1", "--all"]);
    assert.ok(
      all.out.includes(`      sha256 ${sha("first\n").slice(0, 12)} · 6 bytes · no commit: the workspace keeps no history · the file now holds other content\n`),
      all.out,
    );
    const first = await cli(s.dir, ["deliverables", "1", "--show", "build", "--at", "1"]);
    assert.deepEqual(first, {
      code: 1,
      out: "",
      err:
        `nexus transit deliverables: card 1's build v1 was overwritten: ${ws}/build.md now holds other content ` +
        `(sha256 ${sha("second\n").slice(0, 12)}, recorded ${sha("first\n").slice(0, 12)}), and no commit holds what was recorded\n`,
    });
    const latest = await cli(s.dir, ["deliverables", "1", "--show", "build"]);
    assert.deepEqual([latest.code, latest.out], [0, "second\n"]);
  } finally {
    await s.board.close();
  }
});

test("S3 (A): bytes committed later than recorded are read from the blob, the header saying they were not committed when recorded", async () => {
  const s = await setup("git-clone");
  try {
    let appended = "";
    await twoBuilds(
      s,
      (dir, run) => {
        if (run === 1) {
          fs.writeFileSync(path.join(dir, "build.md"), "first\n");
          const c1 = commitAll(dir, "Work 1");
          appended = `first\n## Git ${c1}\n`;
          fs.writeFileSync(path.join(dir, "build.md"), appended);
        } else {
          fs.writeFileSync(path.join(dir, "build.md"), "second\n");
          commitAll(dir, "Work 2");
        }
      },
      (dir) => commitAll(dir, "Review commits the record"),
    );
    const [v1] = await builds(s);
    assert.equal(v1.content.sha256, sha(appended));
    assert.equal(v1.content.gitCommit, null);
    assert.equal(v1.content.commitNote, "not committed: HEAD holds other content at build.md");
    const first = await cli(s.dir, ["deliverables", "1", "--show", "build", "--at", "1"]);
    assert.equal(first.code, 0, first.err);
    assert.equal(first.out, appended);
    assert.match(first.err.split("\n")[1], /\(not committed when recorded: not committed: HEAD holds other content at build\.md\)$/);
  } finally {
    await s.board.close();
  }
});

test("S3 (B): bytes never committed are read from the blob Review's entry snapshot saved; once that is gone they are found nowhere, and --show names the clone, the source checkout and the blob", async () => {
  const s = await setup("git-clone");
  try {
    const ws = await twoBuilds(s, (dir, run) => fs.writeFileSync(path.join(dir, "build.md"), run === 1 ? "first\n" : "second\n"));
    const [v1] = await builds(s);
    assert.equal(v1.content.commitNote, "not committed: build.md is not in HEAD");
    const blob = v1.content.gitBlob!;
    // Review entered with build.md uncommitted, so its entry snapshot (e6a55c01) holds the first bytes.
    const saved = await cli(s.dir, ["deliverables", "1", "--show", "build", "--at", "1"]);
    assert.equal(saved.code, 0, saved.err);
    assert.equal(saved.out, "first\n");
    assert.ok(saved.err.includes(`read from blob ${blob} in ${ws} (not committed when recorded:`), saved.err);

    // Without the snapshots, nothing holds those bytes.
    for (const ref of git(["for-each-ref", "--format=%(refname)", "refs/worktree/transit/"], ws).split("\n").filter((r) => r !== "")) {
      git(["update-ref", "-d", ref], ws);
    }
    git(["gc", "-q", "--prune=now"], ws);
    const first = await cli(s.dir, ["deliverables", "1", "--show", "build", "--at", "1"]);
    assert.deepEqual(first, {
      code: 1,
      out: "",
      err:
        `nexus transit deliverables: card 1's build v1 was overwritten: ${ws}/build.md now holds other content ` +
        `(sha256 ${sha("second\n").slice(0, 12)}, recorded ${sha("first\n").slice(0, 12)}); ` +
        `clone ${ws}: does not hold blob ${blob.slice(0, 12)}; source checkout ${s.repo!.dir}: does not hold blob ${blob.slice(0, 12)}\n`,
    });
  } finally {
    await s.board.close();
  }
});

/** Work runs once, writing and committing `build.md`, and the card advances to Review. */
async function oneBuild(s: Setup, extra: (ws: string) => void = () => undefined): Promise<string> {
  await s.engine.tick();
  const ws = workdir(s, 0);
  fs.writeFileSync(path.join(ws, "build.md"), "first\n");
  commitAll(ws, "Work 1");
  extra(ws);
  await finish(s, 0, "success", true);
  return ws;
}

test("S4: a torn-down git-worktree's committed build is read from the checkout; a torn-down clone whose commits never reached the source is found nowhere", async () => {
  const wt = await setup("git-worktree");
  try {
    const ws = await oneBuild(wt);
    const provider = (await createWorkspaceProvider(
      { type: "git-worktree", config: { repo: wt.repo!.dir, base: path.join(wt.repo!.parent, "worktrees") } },
      { projectDir: wt.dir },
    ))!;
    assert.equal((await provider.teardown(provider.locate({ cardId: wt.cardId, stage: "Work" }))).outcome, "removed");
    assert.equal(fs.existsSync(ws), false);
    const shown = await cli(wt.dir, ["deliverables", "1", "--show", "build"]);
    assert.equal(shown.code, 0, shown.err);
    assert.equal(shown.out, "first\n");
    assert.match(shown.err.split("\n")[1], new RegExp(` · read from blob [0-9a-f]+ in ${wt.repo!.dir} \\(commit [0-9a-f]{40}\\)$`));
  } finally {
    await wt.board.close();
  }

  const clone = await setup("git-clone");
  try {
    // As if pushed: a remote-tracking ref lets teardown go ahead, though the source never got the commit.
    const ws = await oneBuild(clone, (dir) => git(["update-ref", `refs/remotes/origin/transit/${clone.cardId}`, "HEAD"], dir));
    const [v1] = await builds(clone);
    const provider = (await createWorkspaceProvider(
      { type: "git-clone", config: { repo: clone.repo!.dir, base: path.join(clone.repo!.parent, "clones") } },
      { projectDir: clone.dir },
    ))!;
    assert.equal((await provider.teardown(provider.locate({ cardId: clone.cardId, stage: "Work" }))).outcome, "removed");
    const shown = await cli(clone.dir, ["deliverables", "1", "--show", "build"]);
    assert.deepEqual(shown, {
      code: 1,
      out: "",
      err:
        `nexus transit deliverables: card 1's build v1 was overwritten: ${ws}/build.md no longer exists; ` +
        `clone ${ws}: gone; source checkout ${clone.repo!.dir}: does not hold blob ${v1.content.gitBlob!.slice(0, 12)}\n`,
    });
  } finally {
    await clone.board.close();
  }
});

test("S5: a clone planted with an fsmonitor and hooks keeps the hash with the refusal as its commit note; --show skips it for the source checkout; nothing planted runs", async () => {
  const s = await setup("git-clone");
  try {
    const markers = markerDir(s.repo!.parent);
    const ws = await twoBuilds(s, (dir, run) => {
      fs.writeFileSync(path.join(dir, "build.md"), run === 1 ? "first\n" : "second\n");
      commitAll(dir, `Work ${run}`);
      if (run === 2) {
        plantFsmonitor(dir, markers);
        plantHooks(dir, markers);
      }
    });
    const [v1, v2] = await builds(s);
    assert.equal(v1.content.gitBlob !== null && v1.content.gitCommit !== null, true, "v1 was recorded before the plant");
    assert.deepEqual([v2.content.sha256, v2.content.size, v2.content.gitBlob, v2.content.gitCommit], [sha("second\n"), 7, null, null]);
    assert.match(v2.content.commitNote ?? "", new RegExp(`^workspace ${ws} has git config nexus will not run git under: core\\.fsmonitor;`));

    const first = await cli(s.dir, ["deliverables", "1", "--show", "build", "--at", "1"]);
    assert.equal(first.code, 1);
    assert.equal(first.out, "");
    assert.ok(
      first.err.includes(`; clone ${ws}: ${v2.content.commitNote}; source checkout ${s.repo!.dir}: does not hold blob ${v1.content.gitBlob!.slice(0, 12)}\n`),
      first.err,
    );
    const latest = await cli(s.dir, ["deliverables", "1", "--show", "build"]);
    assert.deepEqual([latest.code, latest.out], [0, "second\n"]);
    assert.match(latest.err, /read from .*build\.md, which still holds it/);
    assert.deepEqual(fs.readdirSync(markers), []);
  } finally {
    await s.board.close();
  }
});
