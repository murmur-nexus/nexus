// A git-clone board with `push: stage`: after each run the card's branch goes
// to a bare origin, a deleted clone comes back at the last pushed commit, an
// unreachable origin makes the card wait (no further stage, no release) until
// a push succeeds, and `commit_deliverables` commits a run's attached files
// before the push. Real git, real /bin/sh scripts, the in-process CLI for
// `rerun` and `clear`.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { defaultInterventionDeps, type InterventionContext } from "../src/transit/intervene/context.js";
import { formatEventLine } from "../src/transit/intervene/eventLine.js";
import { contentLine, formatShow, loadShow } from "../src/transit/intervene/read.js";
import type { Preset } from "../src/transit/preset/index.js";
import { createTickEngine, formatEntry, type TickEngine, type TickEntry } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { cli, NO_EFFECTS, setStageKeys } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type StageSpec } from "./support/transitRun.js";

// Every git in this process, the provider's, the scripts' and the test's, runs without the user's own config.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-pushstage-git-")));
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

/** A script line that commits `<file>` with fresh content in the run's workspace (its cwd). */
const COMMIT = (file: string) => `echo "$(date +%s%N) $$" > ${file} && git add ${file} && git commit -qm ${file}`;

interface World {
  repo: TestRepo;
  bare: string;
  url: string;
  base: string;
  dir: string;
  board: BoardService;
  preset: Preset;
  engine: TickEngine;
  cardId: string;
  clone: string;
  branch: string;
  /** The source checkout's HEAD, refs and status: what nothing may change. */
  checkout(): string;
  originRef(): string | null;
  head(): string;
  events(kind: string): Promise<{ payload: unknown; kind: string }[]>;
  close(): void;
}

async function world(
  name: string,
  stages: StageSpec[],
  opts: { origin?: boolean; stageKeys?: Record<string, Record<string, unknown>>; deliverableKinds?: string[] } = {},
): Promise<World> {
  const repo = makeRepo(name);
  made.push(repo.parent);
  const base = path.join(repo.parent, "clones");
  const bare = path.join(repo.parent, "origin.git");
  const url = pathToFileURL(bare).href;
  if (opts.origin !== false) repo.git(["clone", "-q", "--bare", repo.dir, bare], repo.parent);
  const project = makeRunProject({
    stages,
    gitClone: { repo: repo.dir, base, config: { push: "stage", origin: url } },
    ...(opts.deliverableKinds === undefined ? {} : { deliverableKinds: opts.deliverableKinds }),
  });
  made.push(project.dir, project.workspaceRoot);
  if (opts.stageKeys !== undefined) setStageKeys(project.presetFile, opts.stageKeys);
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const engine = await createTickEngine({
    board,
    preset,
    projectDir: project.dir,
    launcher: fakeLauncher(),
    reports: NO_REPORT_STORE,
    daemonId: dmn(1),
    preflight: PASSING_PREFLIGHT,
  });
  const [card] = await seedCards(board, [{ title: "Push", stage: stages[0]!.name }]);
  const branch = `transit/${card.cardId}`;
  const clone = path.join(base, card.cardId);
  return {
    repo,
    bare,
    url,
    base,
    dir: project.dir,
    board,
    preset,
    engine,
    cardId: card.cardId,
    clone,
    branch,
    checkout: () =>
      [repo.git(["rev-parse", "HEAD"]), repo.git(["for-each-ref", "--format=%(refname) %(objectname)"]), repo.git(["status", "--porcelain", "--ignored"])].join("\n"),
    originRef: () => {
      try {
        return repo.git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], bare);
      } catch {
        return null;
      }
    },
    head: () => repo.git(["rev-parse", "HEAD"], clone),
    events: async (kind) => (await board.listEvents({ cardId: card.cardId })).filter((e) => e.kind === kind),
    close: () => board.close(),
  };
}

function of<K extends TickEntry["kind"]>(entries: TickEntry[], kind: K): Extract<TickEntry, { kind: K }>[] {
  return entries.filter((e) => e.kind === kind) as Extract<TickEntry, { kind: K }>[];
}

function lines(entries: TickEntry[]): string {
  return entries.map(formatEntry).join("\n");
}

/** One tick, then waits for every run it started and reaps them. */
async function step(w: World): Promise<TickEntry[]> {
  const ticked = (await w.engine.tick()).entries;
  const drained = (await w.engine.drain()).entries;
  return [...ticked, ...drained];
}

function showContext(w: World): InterventionContext {
  return { board: w.board, preset: w.preset, projectDir: w.dir, command: "show", actor: "test", deps: { ...defaultInterventionDeps(), ...NO_EFFECTS } };
}

async function showLines(w: World): Promise<string[]> {
  return formatShow(await loadShow(showContext(w), await w.board.getCard(w.cardId)));
}

const ABC: StageSpec[] = [
  { name: "A", script: { apply: COMMIT("a-stage.txt") } },
  { name: "B", script: { apply: COMMIT("b-stage.txt") } },
  { name: "Done", roster: null },
];

// ── S1, S2: the push, and a clone made again from it ────────────────────────

test("S1, S2a: after A the card's branch is on origin; a missing clone comes back at A's commit", async () => {
  const w = await world("push-s1", ABC);
  try {
    const checkout = w.checkout();
    const first = await step(w);
    const pushed = of(first, "pushed");
    assert.equal(pushed.length, 1, lines(first));
    const commit = w.head();
    assert.equal(w.originRef(), commit);
    assert.equal(w.repo.git(["rev-parse", `refs/remotes/origin/${w.branch}`], w.clone), commit);
    assert.equal(formatEntry(pushed[0]!), `pushed     card 1  A  ${w.branch} at ${commit.slice(0, 12)} to ${w.url}`);
    const [event] = await w.events("workspace-pushed");
    assert.deepEqual(event!.payload, { stage: "A", branch: w.branch, url: w.url, commit, forced: false, unchanged: false, actor: dmn(1) });
    assert.equal((await w.board.getCard(w.cardId)).stage, "B");
    assert.equal(w.checkout(), checkout, "the source checkout is never written");

    // The clone is deleted on this host; its record stays (missing).
    fs.rmSync(w.clone, { recursive: true, force: true });
    const second = await w.engine.tick();
    assert.equal(of(second.entries, "dispatched").length, 1, lines(second.entries));
    const [restored] = await w.events("workspace-restored");
    assert.deepEqual(restored!.payload, { stage: "B", path: w.clone, url: w.url, ref: `refs/heads/${w.branch}`, commit, actor: dmn(1) });
    assert.match(formatEventLine(restored as never), new RegExp(`workspace-restored  B · clone ${w.clone} made from refs/heads/${w.branch} at ${commit.slice(0, 12)} on `));
    const record = JSON.parse(fs.readFileSync(path.join(w.base, ".nexus-transit", `${w.cardId}.json`), "utf8"));
    assert.equal(record.detail.baseCommit, commit);
    assert.equal(record.detail.restored, "true");
    assert.equal(record.detail.fetchedRef, `refs/heads/${w.branch}`);
    assert.equal(record.detail.fetchedFrom, w.url);
    // B's entry point is A's commit, and B builds on it.
    await w.engine.drain();
    assert.equal(w.repo.git(["rev-parse", "HEAD~1"], w.clone), commit);
    assert.ok(fs.existsSync(path.join(w.clone, "a-stage.txt")));
    const show = await showLines(w);
    assert.ok(
      show.includes(`workspace ${w.clone} · present · base ${commit.slice(0, 12)} from refs/heads/${w.branch} fetched from ${w.url}`),
      show.join("\n"),
    );
    assert.equal(w.originRef(), w.head(), "B's commit was pushed too");
    assert.equal(w.checkout(), checkout);
  } finally {
    w.close();
  }
});

test("S2b: an absent clone (directory and record gone, another host) starts from the card's branch on origin", async () => {
  const w = await world("push-s2b", ABC);
  try {
    await step(w);
    const commit = w.head();
    fs.rmSync(w.clone, { recursive: true, force: true });
    fs.rmSync(path.join(w.base, ".nexus-transit", `${w.cardId}.json`));
    const second = await w.engine.tick();
    assert.equal(of(second.entries, "dispatched").length, 1, lines(second.entries));
    assert.equal((await w.events("workspace-restored")).length, 1);
    await w.engine.drain();
    assert.equal(w.repo.git(["rev-parse", "HEAD~1"], w.clone), commit);
  } finally {
    w.close();
  }
});

// ── S4, S5: origin unreachable ──────────────────────────────────────────────

test("S4: an unreachable origin: the result is applied, the card waits with one event, B never starts; once origin is back the push and B go in one tick", async () => {
  // A commits, then takes origin away: the push after it cannot reach it.
  const w = await world("push-s4", [
    { name: "A", script: { apply: `${COMMIT("a-stage.txt")} && mv "$ORIGIN_DIR" "$ORIGIN_DIR.away"` } },
    { name: "B", script: { apply: COMMIT("b-stage.txt") } },
    { name: "Done", roster: null },
  ]);
  process.env.ORIGIN_DIR = w.bare;
  try {
    const first = await step(w);
    const waits = of(first, "push-waiting");
    assert.equal(waits.length, 1, lines(first));
    const reason = waits[0]!.reason;
    assert.match(reason, new RegExp(`^card branch "${w.branch}" could not be pushed to ${w.url}: `));
    assert.equal(of(first, "advanced").length, 1, "the run's result was applied");
    assert.equal((await w.board.getCard(w.cardId)).stage, "B");
    const failed = await w.events("workspace-push-failed");
    assert.equal(failed.length, 1);
    assert.deepEqual(failed[0]!.payload, { stage: "A", branch: w.branch, url: w.url, reason, actor: dmn(1) });

    for (const n of [2, 3]) {
      const entries = (await w.engine.tick()).entries;
      const again = of(entries, "push-waiting");
      assert.equal(again.length, 1, `tick ${n}: ${lines(entries)}`);
      assert.equal(formatEntry(again[0]!), `waiting    card 1  A  ${reason}; the next tick tries again`);
      assert.equal(of(entries, "dispatched").length, 0, lines(entries));
      assert.equal((await w.events("workspace-push-failed")).length, 1, "one event for the streak");
      const show = await showLines(w);
      assert.ok(show.includes(`waiting  ${reason}; the next tick tries again`), show.join("\n"));
    }
    assert.equal(fs.existsSync(path.join(w.clone, "b-stage.txt")), false, "B never ran");

    fs.renameSync(`${w.bare}.away`, w.bare);
    const back = (await w.engine.tick()).entries;
    assert.equal(of(back, "pushed").length, 1, lines(back));
    assert.equal(of(back, "dispatched").length, 1, lines(back));
    assert.ok(back.findIndex((e) => e.kind === "pushed") < back.findIndex((e) => e.kind === "dispatched"));
    await w.engine.drain();
    assert.equal(w.originRef(), w.head());
    const show = await showLines(w);
    assert.ok(!show.some((l) => l.startsWith("waiting  ")), show.join("\n"));
  } finally {
    delete process.env.ORIGIN_DIR;
    w.close();
  }
});

test("S5: an origin that cannot be reached for the lookup waits as workspace-fetch-failed with the card-branch wording", async () => {
  const w = await world("push-s5", ABC, { origin: false });
  try {
    const entries = (await w.engine.tick()).entries;
    const waits = of(entries, "fetch-waiting");
    assert.equal(waits.length, 1, lines(entries));
    assert.match(waits[0]!.reason, new RegExp(`^card branch "${w.branch}" could not be looked up on ${w.url}: `));
    assert.equal((await w.events("workspace-fetch-failed")).length, 1);
    assert.equal(fs.existsSync(w.clone), false);
  } finally {
    w.close();
  }
});

// ── S6, S7, S8: the lease ───────────────────────────────────────────────────

const HELD: StageSpec[] = [
  { name: "A", script: { apply: COMMIT("a-stage.txt") }, advanceOn: "manual" },
  { name: "Done", roster: null },
];

test("S6: a rerun rewrites the card's branch, and the push goes over the commit this board pushed, with the lease", async () => {
  const w = await world("push-s6", HELD);
  try {
    await step(w);
    const c1 = w.head();
    assert.equal(w.originRef(), c1);
    const rerun = await cli(w.dir, ["rerun", "1", "--yes"]);
    assert.equal(rerun.code, 0, rerun.err + rerun.out);
    const entries = await step(w);
    const pushed = of(entries, "pushed");
    assert.equal(pushed.length, 1, lines(entries));
    const c2 = w.head();
    assert.notEqual(c2, c1);
    assert.equal(pushed[0]!.forced, true);
    assert.equal(pushed[0]!.replaced, c1);
    assert.equal(formatEntry(pushed[0]!), `pushed     card 1  A  ${w.branch} at ${c2.slice(0, 12)} to ${w.url} (forced over ${c1.slice(0, 12)})`);
    assert.equal(w.originRef(), c2);
  } finally {
    w.close();
  }
});

test("S7: a card branch someone else moved on origin is refused and the card waits; once it is deleted there the push goes through", async () => {
  const w = await world("push-s7", HELD);
  try {
    await step(w);
    const c1 = w.head();
    // Someone else adds a commit to the card's branch on origin.
    const other = path.join(w.repo.parent, "other");
    w.repo.git(["clone", "-q", "--branch", w.branch, w.url, other], w.repo.parent);
    fs.writeFileSync(path.join(other, "theirs.txt"), "theirs\n");
    w.repo.git(["add", "theirs.txt"], other);
    w.repo.git(["commit", "-qm", "theirs"], other);
    w.repo.git(["push", "-q", "origin", `HEAD:refs/heads/${w.branch}`], other);
    const theirs = w.repo.git(["rev-parse", "HEAD"], other);

    assert.equal((await cli(w.dir, ["rerun", "1", "--yes"])).code, 0);
    const entries = await step(w);
    const waits = of(entries, "push-waiting");
    assert.equal(waits.length, 1, lines(entries));
    const c2 = w.head();
    assert.equal(
      waits[0]!.reason,
      `card branch "${w.branch}" on ${w.url} is not where this board last pushed it (${c1.slice(0, 12)}), and ${c2.slice(0, 12)} does not build on it; push or delete that branch there yourself`,
    );
    assert.equal(w.originRef(), theirs, "nothing was forced");
    assert.equal(of((await w.engine.tick()).entries, "push-waiting").length, 1);

    w.repo.git(["update-ref", "-d", `refs/heads/${w.branch}`], w.bare);
    const back = (await w.engine.tick()).entries;
    const pushed = of(back, "pushed");
    assert.equal(pushed.length, 1, lines(back));
    assert.equal(pushed[0]!.forced, false);
    assert.equal(w.originRef(), c2);
  } finally {
    w.close();
  }
});

test("S11: commit_deliverables commits the attached file only, with its message; the row names the commit, origin has it, and a second run commits nothing", async () => {
  const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-pushstage-out-")));
  made.push(outsideDir);
  const outside = path.join(outsideDir, "outside.md");
  const write = `echo "# Spec" > doc.md && echo stray > stray.md && echo "# Out" > ${outside} && echo "specification doc.md" >> "$TRANSIT_DELIVERABLES" && ln -sf ${outside} link.md && echo "specification link.md" >> "$TRANSIT_DELIVERABLES" && echo "specification https://example.invalid/pr/1" >> "$TRANSIT_DELIVERABLES"`;
  const w = await world(
    "push-s11",
    [
      { name: "A", script: { apply: write }, produces: ["specification"] },
      { name: "B", script: { apply: write }, produces: ["specification"] },
      { name: "Done", roster: null },
    ],
    { deliverableKinds: ["specification"], stageKeys: { A: { commit_deliverables: true }, B: { commit_deliverables: true } } },
  );
  try {
    assert.equal(w.preset.stages[0]!.commitDeliverables, true);
    const first = await step(w);
    assert.equal(of(first, "warning").length, 0, lines(first));
    const commit = w.head();
    assert.equal(w.repo.git(["log", "-1", "--format=%s"], w.clone), "transit: A deliverables for card 1");
    assert.equal(w.repo.git(["show", "--name-only", "--format=", "HEAD"], w.clone), "doc.md");
    // The link to a file outside the clone, the stray file and the URL are not committed.
    assert.equal(w.repo.git(["status", "--porcelain"], w.clone), "?? link.md\n?? stray.md");
    assert.equal(w.originRef(), commit);
    const rows = await w.board.listDeliverables(w.cardId);
    const doc = rows.find((d) => d.uri === "doc.md")!;
    const link = rows.find((d) => d.uri === "link.md")!;
    const url = rows.find((d) => d.uri.startsWith("https:"))!;
    assert.equal(doc.content.gitCommit, commit);
    assert.equal(link.content.gitCommit, null);
    assert.equal(url.content.gitCommit, null);
    assert.equal(url.content.contentNote, "a URL, not a local file");

    const second = await step(w);
    assert.equal(w.head(), commit, "the same bytes again: no commit");
    const pushed = of(second, "pushed");
    assert.equal(pushed.length, 1, lines(second));
    assert.equal(pushed[0]!.unchanged, true);
    assert.match(formatEntry(pushed[0]!), / \(already there\)$/);
  } finally {
    w.close();
  }
});

test("S16: without commit_deliverables a deliverable nothing committed still reads not committed", async () => {
  const w = await world(
    "push-s16",
    [
      { name: "A", script: { apply: `echo "# Spec" > doc.md && echo "specification doc.md" >> "$TRANSIT_DELIVERABLES"` }, produces: ["specification"] },
      { name: "Done", roster: null },
    ],
    { deliverableKinds: ["specification"] },
  );
  try {
    await step(w);
    const [doc] = await w.board.listDeliverables(w.cardId);
    assert.equal(doc!.content.gitCommit, null);
    assert.match(contentLine(doc!, false), / · not committed: doc\.md is not in HEAD$/);
  } finally {
    w.close();
  }
});

// ── S14, S15: release ───────────────────────────────────────────────────────

test("S14: a pushed card's clone tears down at a release_workspace stage, with no workspace-kept", async () => {
  const w = await world("push-s14", [
    { name: "A", script: { apply: COMMIT("a-stage.txt") } },
    { name: "Done", roster: null, releaseWorkspace: true },
  ]);
  try {
    await step(w);
    assert.equal((await w.board.getCard(w.cardId)).stage, "Done");
    const entries = (await w.engine.tick()).entries;
    assert.equal(of(entries, "released").length, 1, lines(entries));
    assert.equal(of(entries, "kept").length, 0);
    assert.equal((await w.events("workspace-kept")).length, 0);
    assert.equal(fs.existsSync(w.clone), false);
  } finally {
    w.close();
  }
});

test("S15: a pending push keeps the card's clone out of the release pass until the push succeeds", async () => {
  const w = await world("push-s15", [
    { name: "A", script: { apply: `${COMMIT("a-stage.txt")} && mv "$ORIGIN_DIR15" "$ORIGIN_DIR15.away"` } },
    { name: "Done", roster: null, releaseWorkspace: true },
  ]);
  process.env.ORIGIN_DIR15 = w.bare;
  try {
    const first = await step(w);
    assert.equal(of(first, "push-waiting").length, 1, lines(first));
    const held = (await w.engine.tick()).entries;
    assert.equal(of(held, "released").length + of(held, "kept").length, 0, lines(held));
    assert.ok(fs.existsSync(w.clone));
    fs.renameSync(`${w.bare}.away`, w.bare);
    const back = (await w.engine.tick()).entries;
    assert.equal(of(back, "pushed").length, 1, lines(back));
    assert.equal(of(back, "released").length, 1, lines(back));
    assert.equal(fs.existsSync(w.clone), false);
  } finally {
    delete process.env.ORIGIN_DIR15;
    w.close();
  }
});
