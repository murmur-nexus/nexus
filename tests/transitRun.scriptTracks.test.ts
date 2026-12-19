// A script executor on a branch or fan-out track: the tick runs its `apply`
// under the track's lease exactly as a stage's own script runs, the join and
// the branch read its exit, stop ends its group, and a backward move runs each
// track's `reverse` in track order. Real /bin/sh; the fake launcher stands in
// for mur on the capsule tracks.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openBoard, type BoardService, type Deliverable, type Lease, type Report } from "../src/transit/board/index.js";
import { defaultRunScript } from "../src/transit/intervene/context.js";
import { reversedTracks } from "../src/transit/intervene/reverse.js";
import type { Preset, Stage } from "../src/transit/preset/index.js";
import {
  createTickEngine,
  parseScriptId,
  SCRIPT_ID_PATTERN,
  reverseOutputPath,
  scriptEnv,
  scriptOutputPath,
  stopScriptGroup,
  transitContextId,
  type ScriptLauncher,
  type TickEngine,
  type TickEntry,
  type TickReport,
} from "../src/transit/run/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { cli } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeTracksProject, rosterExec, seedCards, type TracksProjectSpec } from "./support/transitRun.js";

interface Setup {
  dir: string;
  board: BoardService;
  preset: Preset;
  launcher: FakeLauncher;
  engine: TickEngine;
  boardId: string;
  cardId: string;
}

async function setup(spec: TracksProjectSpec, stage: string, opts: { scripts?: ScriptLauncher } = {}): Promise<Setup> {
  const project = makeTracksProject(spec);
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const [card] = await seedCards(board, [{ title: "The card", stage }]);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({
    board,
    preset,
    projectDir: project.dir,
    launcher,
    reports: NO_REPORT_STORE,
    daemonId: dmn(1),
    preflight: PASSING_PREFLIGHT,
    scripts: opts.scripts,
  });
  const { boardId } = await board.info();
  return { dir: project.dir, board, preset, launcher, engine, boardId, cardId: card.cardId };
}

function kinds(report: TickReport): string[] {
  return report.entries.map((e) => e.kind);
}

function find<K extends TickEntry["kind"]>(report: TickReport, kind: K, address?: string): Extract<TickEntry, { kind: K }> {
  const entry = report.entries.find((e) => e.kind === kind && (address === undefined || ("address" in e && e.address === address)));
  assert.ok(entry, `no ${kind}${address === undefined ? "" : ` at ${address}`} entry in ${JSON.stringify(report.entries, null, 2)}`);
  return entry as Extract<TickEntry, { kind: K }>;
}

function all<K extends TickEntry["kind"]>(report: TickReport, kind: K): Extract<TickEntry, { kind: K }>[] {
  return report.entries.filter((e) => e.kind === kind) as Extract<TickEntry, { kind: K }>[];
}

/** Index of the fake launch whose context id is the card's own at `address`. */
function launchAt(s: Setup, address: string): number {
  const ctx = transitContextId(s.boardId, s.cardId, address);
  const i = s.launcher.launches.findIndex((l) => l.kind === "single" && l.request.contextId === ctx);
  assert.ok(i >= 0, `no launch at ${address}`);
  return i;
}

/** Ticks until one tick reaps a run at `address` (bounded), and returns that tick. */
async function tickUntilEnded(s: Setup, address: string, ms = 10_000): Promise<TickReport> {
  const until = Date.now() + ms;
  for (;;) {
    const report = await s.engine.tick();
    if (report.entries.some((e) => e.kind === "ended" && e.address === address)) return report;
    if (Date.now() > until) assert.fail(`timed out waiting for ${address} to end`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function waitFor<T>(read: () => T | null, what: string, ms = 10_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== null) return value;
    if (Date.now() > until) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function readPid(file: string): number | null {
  try {
    const text = fs.readFileSync(file, "utf8").trim();
    return text === "" ? null : Number(text);
  } catch {
    return null;
  }
}

function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    assert.equal((err as NodeJS.ErrnoException).code, "ESRCH");
    return false;
  }
}

async function events(s: Setup, kind: string) {
  return (await s.board.listEvents({ cardId: s.cardId })).filter((e) => e.kind === kind);
}

const SLEEPER = 'sleep 60 & echo $! > "$workspace/child.pid"; wait';
const LINT_APPLY = 'printf "%s %s %s\\n" "$track" "$stage" "$number" > "$workspace/lint-$track.txt"';
const LINT_REVERSE = 'rm -f "$workspace/lint-$track.txt"; touch "$workspace/reversed-$track"';

type ScriptSpec = { apply: string; reverse?: string };

function script(spec: ScriptSpec) {
  return { type: "script", apply: spec.apply, reverse: spec.reverse ?? "true" };
}

/** Spread (review roster, lint script, and any `more` script tracks after it), then Gather; `inbox` adds an Inbox first. */
function spread(opts: { lint?: ScriptSpec; join?: "all" | "any"; more?: Record<string, ScriptSpec>; inbox?: boolean } = {}): TracksProjectSpec {
  const more = Object.entries(opts.more ?? {}).map(([name, spec]) => ({ name, executor: script(spec) }));
  return {
    manifests: ["review"],
    stages: [
      ...(opts.inbox ? [{ name: "Inbox", executor: null, advance_on: "manual" }] : []),
      {
        name: "Spread",
        mode: "fan_out",
        advance_on: "executor_success",
        reverse_unattended: true,
        tracks: [
          { name: "review", executor: rosterExec("review") },
          { name: "lint", executor: script(opts.lint ?? { apply: LINT_APPLY, reverse: LINT_REVERSE }) },
          ...more,
        ],
      },
      { name: "Gather", join: opts.join ?? "all", executor: null, advance_on: "manual" },
    ],
  };
}

test("scriptEnv adds track only on a track, after workspace, replacing a card field of that name", () => {
  const card = { cardId: "crd_1", number: 1, title: "t", stage: "Spread", epic: null };
  const fields = [{ name: "track", type: "text", value: "from-field" }] as Parameters<typeof scriptEnv>[1];
  const stageOwn = scriptEnv(card, fields, "/ws", {});
  assert.equal(stageOwn.track, "from-field");
  assert.deepEqual(scriptEnv(card, fields, "/ws", {}, null, null), stageOwn);
  assert.deepEqual(scriptEnv(card, [], "/ws", {}), { card_id: "crd_1", number: "1", title: "t", stage: "Spread", epic: "", workspace: "/ws" });
  assert.deepEqual(scriptEnv(card, fields, "/ws", {}, null, "lint"), { ...stageOwn, track: "lint" });
  // The deliverables file still comes last, so not even a track's variables can set it.
  assert.deepEqual(scriptEnv(card, fields, "/ws", {}, "/d", "lint"), { ...stageOwn, track: "lint", TRANSIT_DELIVERABLES: "/d" });
});

// ── S1, S2: fan-out ─────────────────────────────────────────────────────────

test("S1: a fan-out of one capsule track and one script track joins on both", async () => {
  const s = await setup(spread(), "Spread");
  try {
    const t1 = await s.engine.tick();
    assert.deepEqual(kinds(t1), ["dispatched", "dispatched"]);
    const review = find(t1, "dispatched", "Spread.review");
    assert.equal(review.output, null);
    assert.equal(review.contextId, transitContextId(s.boardId, s.cardId, "Spread.review"));
    const lint = find(t1, "dispatched", "Spread.lint");
    assert.match(lint.runId, SCRIPT_ID_PATTERN);
    assert.equal(lint.output, scriptOutputPath(s.dir, s.cardId, "Spread.lint", 1));
    assert.equal(s.launcher.launches.length, 1, "only the review track launched a capsule");
    const leases = await s.board.listLeases({ cardId: s.cardId });
    assert.deepEqual(leases.map((l) => [l.track, l.fence, l.capsules]).sort(), [["Spread.lint", 1, 0], ["Spread.review", 1, 1]]);
    const [started] = await events(s, "script-started");
    assert.equal((started.payload as { track: string }).track, "Spread.lint");

    const t2 = await tickUntilEnded(s, "Spread.lint");
    assert.deepEqual(kinds(t2), ["ended", "joining"]);
    const ended = find(t2, "ended", "Spread.lint");
    assert.equal(ended.exitCode, 0);
    assert.equal(ended.verdict.source, "script");
    assert.deepEqual(find(t2, "joining").waitingOn, ["review"]);
    let card = await s.board.getCard(s.cardId);
    assert.deepEqual([card.stage, card.status], ["Spread", "idle"]);
    assert.equal(fs.readFileSync(path.join(lint.workspace!, "lint-lint.txt"), "utf8"), "lint Spread 1\n");

    s.launcher.end(launchAt(s, "Spread.review"));
    const t3 = await s.engine.tick();
    assert.deepEqual(kinds(t3), ["ended", "joined", "advanced"]);
    const joined = find(t3, "joined");
    assert.equal(joined.passed, true);
    assert.deepEqual(joined.tracks, [
      { track: "review", outcome: "success" },
      { track: "lint", outcome: "success" },
    ]);
    assert.equal(find(t3, "advanced").to, "Gather");
    card = await s.board.getCard(s.cardId);
    assert.deepEqual([card.stage, card.status], ["Gather", "idle"]);

    const reports = await s.board.listReports(s.cardId);
    assert.equal(reports.length, 2);
    const lintReport = reports.find((r) => r.track === "lint")!;
    const reviewReport = reports.find((r) => r.track === "review")!;
    assert.equal(lintReport.visit, 1);
    assert.equal(reviewReport.visit, 1);
    assert.equal(lintReport.scriptId, lint.runId);
    assert.equal((lintReport.extra as { source?: string } | null)?.source, "script");
    assert.equal(lintReport.summary, `the apply script of "Spread.lint" exited 0; its output is in ${lint.output}`);
    assert.ok(reviewReport.sessionId !== null);
    const [cardJoined] = await events(s, "card-joined");
    const ids = (cardJoined.payload as { tracks: { reportId: string }[] }).tracks.map((t) => t.reportId).sort();
    assert.deepEqual(ids, [lintReport.reportId, reviewReport.reportId].sort());
  } finally {
    await s.board.close();
  }
});

async function failingLint(join: "all" | "any") {
  const s = await setup(spread({ join, lint: { apply: "echo lint-broke >&2; exit 3" } }), "Spread");
  await s.engine.tick();
  const t2 = await tickUntilEnded(s, "Spread.lint");
  // The join waits for the review track, which is still running.
  assert.deepEqual(kinds(t2), ["ended", "joining"]);
  assert.deepEqual(find(t2, "joining").waitingOn, ["review"]);
  assert.equal((await s.board.getCard(s.cardId)).status, "idle");
  assert.deepEqual(await events(s, "card-stalled"), []);
  s.launcher.end(launchAt(s, "Spread.review"));
  return { s, t3: await s.engine.tick() };
}

test("S2: a failing script track fails join all; join any still passes; neither resolves while review runs", async () => {
  {
    const { s, t3 } = await failingLint("all");
    try {
      assert.equal(find(t3, "joined").passed, false);
      const card = await s.board.getCard(s.cardId);
      assert.deepEqual([card.stage, card.status], ["Spread", "stalled"]);
      const [stalled] = await events(s, "card-stalled");
      const reason = (stalled.payload as { reason: string }).reason;
      assert.ok(
        reason.startsWith(
          'join all at "Spread": review success; lint failed (the apply script of "Spread.lint" failed (exit 3): lint-broke; its output is in ',
        ),
        reason,
      );
      const [joined] = await events(s, "card-joined");
      assert.equal((joined.payload as { outcome: string }).outcome, "failed");
    } finally {
      await s.board.close();
    }
  }
  {
    const { s, t3 } = await failingLint("any");
    try {
      assert.equal(find(t3, "joined").passed, true);
      assert.equal(find(t3, "advanced").to, "Gather");
      assert.equal((await s.board.getCard(s.cardId)).stage, "Gather");
    } finally {
      await s.board.close();
    }
  }
});

test("a track's apply attaches deliverables produced by Stage.track, its kinds checked against the stage's produces", async () => {
  const spec = spread({ lint: { apply: 'echo report lint.md >> "$TRANSIT_DELIVERABLES"; echo lint > "$workspace/lint.md"' } });
  spec.top = { deliverable_kinds: [{ name: "report" }, { name: "other" }] };
  (spec.stages[0] as Record<string, unknown>).produces = ["report"];
  const s = await setup(spec, "Spread");
  try {
    await s.engine.tick();
    await tickUntilEnded(s, "Spread.lint");
    const [d] = await s.board.listDeliverables(s.cardId);
    assert.deepEqual([d.kind, d.uri, d.producedBy], ["report", "lint.md", "Spread.lint"]);
  } finally {
    await s.board.close();
  }
  const refused = spread({ lint: { apply: 'echo other x.md >> "$TRANSIT_DELIVERABLES"' } });
  refused.top = { deliverable_kinds: [{ name: "report" }, { name: "other" }] };
  (refused.stages[0] as Record<string, unknown>).produces = ["report"];
  const r = await setup(refused, "Spread");
  try {
    await r.engine.tick();
    const t2 = await tickUntilEnded(r, "Spread.lint");
    const ended = find(t2, "ended", "Spread.lint");
    assert.equal(ended.verdict.outcome, "failed");
    assert.match(ended.summary ?? "", /^the apply script of "Spread\.lint" exited 0, but its deliverables did not check: line 1 "other x\.md": stage "Spread" does not list kind "other" in produces; /);
    assert.deepEqual(await r.board.listDeliverables(r.cardId), []);
  } finally {
    await r.board.close();
  }
});

// ── S3: branch ──────────────────────────────────────────────────────────────

function branch(scripted: string): TracksProjectSpec {
  return {
    manifests: ["triage", "keep"],
    stages: [
      { name: "Triage", executor: rosterExec("triage"), advance_on: "executor_success", on_outcome: { failed: { to: "Settle.scripted" } } },
      {
        name: "Settle",
        mode: "branch",
        default_track: "keep",
        tracks: [
          { name: "keep", executor: rosterExec("keep") },
          { name: "scripted", executor: script({ apply: scripted }) },
        ],
        advance_on: "executor_success",
      },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  };
}

/** Runs Triage to a failure, which routes the card to Settle.scripted, and returns the tick that dispatched it. */
async function routedToScripted(s: Setup): Promise<TickReport> {
  await s.engine.tick();
  s.launcher.end(0, { exitCode: 1 });
  const t2 = await s.engine.tick();
  assert.equal(find(t2, "routed").to, "Settle.scripted");
  return t2;
}

test("S3: a branch routed to a script track runs it; exit 0 advances, a failure and a launch that did not start stall on the track", async () => {
  {
    const s = await setup(branch('test "$track" = scripted'), "Triage");
    try {
      const t2 = await routedToScripted(s);
      const dispatched = find(t2, "dispatched", "Settle.scripted");
      assert.match(dispatched.runId, SCRIPT_ID_PATTERN);
      const t3 = await tickUntilEnded(s, "Settle.scripted");
      assert.equal(find(t3, "advanced").to, "Done");
      assert.equal(s.launcher.launches.length, 1, "no capsule launched at Settle");
      assert.equal((await s.board.getCard(s.cardId)).stage, "Done");
    } finally {
      await s.board.close();
    }
  }
  {
    const s = await setup(branch("exit 5"), "Triage");
    try {
      await routedToScripted(s);
      const t3 = await tickUntilEnded(s, "Settle.scripted");
      const ended = find(t3, "ended", "Settle.scripted");
      assert.match(ended.summary ?? "", /the apply script of "Settle\.scripted" failed \(exit 5\)/);
      const card = await s.board.getCard(s.cardId);
      assert.deepEqual([card.stage, card.status], ["Settle", "stalled"]);
      const stall = (await s.board.listTransitions(s.cardId)).find((t) => t.outcome === "stalled")!;
      assert.equal(stall.fromTrack, "scripted");
    } finally {
      await s.board.close();
    }
  }
  {
    const refusing: ScriptLauncher = {
      launch: async () => {
        throw new Error("no shell here");
      },
      stop: async () => ({ ended: true, line: "" }),
    };
    const s = await setup(branch("true"), "Triage", { scripts: refusing });
    try {
      const t2 = await routedToScripted(s);
      const stalled = find(t2, "stalled");
      assert.equal(stalled.reason, "the apply script did not start: no shell here");
      const card = await s.board.getCard(s.cardId);
      assert.deepEqual([card.stage, card.status], ["Settle", "stalled"]);
      const stall = (await s.board.listTransitions(s.cardId)).find((t) => t.outcome === "stalled")!;
      assert.equal(stall.fromTrack, "scripted");
    } finally {
      await s.board.close();
    }
  }
});

// ── S4: stop ────────────────────────────────────────────────────────────────

test("S4: stop mid-run ends the track script's whole group and fences its result out", async () => {
  const s = await setup(spread({ lint: { apply: SLEEPER } }), "Spread");
  try {
    const t1 = await s.engine.tick();
    const lint = find(t1, "dispatched", "Spread.lint");
    const child = await waitFor(() => readPid(path.join(lint.workspace!, "child.pid")), "child.pid");
    s.launcher.end(launchAt(s, "Spread.review"));
    const t2 = await s.engine.tick();
    assert.deepEqual(kinds(t2), ["ended", "joining"]);
    assert.deepEqual(find(t2, "joining").waitingOn, ["lint"]);

    const stop = await cli(s.dir, ["stop", "1", "--yes"], { interventions: { stopScript: stopScriptGroup } });
    assert.equal(stop.code, 0, stop.err);
    assert.ok(stop.out.includes(`stop run ${lint.runId} at Spread.lint`), stop.out);
    assert.equal((await s.board.getCard(s.cardId)).status, "stalled");
    assert.equal((await events(s, "card-stopped")).length, 1);
    assert.equal(exists(-parseScriptId(lint.runId)!.pgid), false);
    assert.equal(exists(child), false);

    const drained = await s.engine.drain();
    const fenced = all(drained, "fenced-out");
    assert.deepEqual(fenced.map((f) => f.runId), [lint.runId]);
    assert.deepEqual((await s.board.listReports(s.cardId)).filter((r) => r.track === "lint"), []);
    assert.deepEqual(await events(s, "card-joined"), []);
  } finally {
    await s.board.close();
  }
});

// ── S5: reverse ─────────────────────────────────────────────────────────────

const DOCS = { docs: { apply: "true", reverse: 'touch "$workspace/reversed-$track"' } };

/** S1's run to Gather, with docs after lint and an Inbox first; returns the shared workspace. */
async function ranToGather(lint?: ScriptSpec): Promise<{ s: Setup; workspace: string }> {
  const s = await setup(spread({ inbox: true, more: DOCS, ...(lint ? { lint } : {}) }), "Spread");
  const t1 = await s.engine.tick();
  const workspace = find(t1, "dispatched", "Spread.lint").workspace!;
  const until = Date.now() + 10_000;
  while ((await s.board.listReports(s.cardId)).length < 2) {
    if (Date.now() > until) assert.fail("timed out waiting for the lint and docs scripts to be reaped");
    await s.engine.tick();
    await new Promise((r) => setTimeout(r, 25));
  }
  s.launcher.end(launchAt(s, "Spread.review"));
  assert.equal(find(await s.engine.tick(), "advanced").to, "Gather");
  return { s, workspace };
}

test("S5a: a backward move runs each script track's reverse in track order, and the plan lists every track", async () => {
  const { s, workspace } = await ranToGather();
  try {
    assert.ok(fs.existsSync(path.join(workspace, "lint-lint.txt")));
    const mv = await cli(s.dir, ["mv", "1", "Inbox", "--yes"], { interventions: { runScript: defaultRunScript } });
    assert.equal(mv.code, 0, mv.err);
    const lines = mv.out.split("\n").filter((l) => l.includes("reverse"));
    const lintOut = reverseOutputPath(s.dir, s.cardId, "Spread.lint", 0).replace(/-reverse-0\.log$/, "");
    const docsOut = reverseOutputPath(s.dir, s.cardId, "Spread.docs", 0).replace(/-reverse-0\.log$/, "");
    assert.equal(lines.length, 3, mv.out);
    assert.equal(lines[0], '  reverse "Spread.review": remove its run claims (a roster track gets no reverse task in this build)');
    const scriptLine = (address: string, prefix: string) =>
      new RegExp(`^  run the reverse script of "${address.replace(".", "\\.")}" in ${workspace}; its output goes to (${prefix}-reverse-\\d+\\.log)$`);
    const lintLog = scriptLine("Spread.lint", lintOut).exec(lines[1])?.[1];
    const docsLog = scriptLine("Spread.docs", docsOut).exec(lines[2])?.[1];
    assert.ok(lintLog !== undefined && docsLog !== undefined, lines.join("\n"));
    assert.ok(!mv.out.includes('reverse "Spread":'), mv.out);
    assert.ok(fs.existsSync(path.join(workspace, "reversed-lint")));
    assert.ok(fs.existsSync(path.join(workspace, "reversed-docs")));
    assert.equal(fs.existsSync(path.join(workspace, "lint-lint.txt")), false);
    const card = await s.board.getCard(s.cardId);
    assert.deepEqual([card.stage, card.status], ["Inbox", "idle"]);
    const [reversed] = await events(s, "card-reversed");
    const payload = reversed.payload as { reversed: string[]; addresses: string[]; outputs: unknown[] };
    assert.deepEqual(payload.reversed, ["Spread"]);
    assert.deepEqual(payload.addresses, ["Spread.review", "Spread.lint", "Spread.docs"]);
    assert.deepEqual(payload.outputs, [
      { stage: "Spread", address: "Spread.lint", output: lintLog },
      { stage: "Spread", address: "Spread.docs", output: docsLog },
    ]);
  } finally {
    await s.board.close();
  }
});

test("S5b: a failing track reverse stops the move, naming the address, and no later track's reverse runs", async () => {
  const { s, workspace } = await ranToGather({ apply: LINT_APPLY, reverse: "echo nope >&2; exit 4" });
  try {
    const mv = await cli(s.dir, ["mv", "1", "Inbox", "--yes"], { interventions: { runScript: defaultRunScript } });
    assert.notEqual(mv.code, 0);
    const card = await s.board.getCard(s.cardId);
    assert.deepEqual([card.stage, card.status], ["Gather", "stalled"]);
    const [stalled] = await events(s, "card-stalled");
    const payload = stalled.payload as { reason: string; output: string; stage: string; address: string };
    assert.deepEqual([payload.stage, payload.address], ["Spread", "Spread.lint"]);
    const reason = `the reverse script of "Spread.lint" failed (exit 4): nope; its output is in ${payload.output}; card 1 was not moved`;
    assert.equal(payload.reason, reason);
    assert.ok(mv.err.includes(reason), mv.err);
    assert.equal(fs.existsSync(path.join(workspace, "reversed-docs")), false);
  } finally {
    await s.board.close();
  }
});

test("S5c: reversedTracks gives the tracks that produced output on the card, in declaration order", async () => {
  const project = makeTracksProject(spread({ more: DOCS }));
  const preset = await loadTestPreset(project.presetFile);
  const spreadStage = preset.stages.find((st) => st.name === "Spread")!;
  const gather = preset.stages.find((st) => st.name === "Gather")!;
  const report = (cardId: string, stage: string, track: string) => ({ cardId, stage, track }) as Report;
  const deliverable = (cardId: string, producedBy: string) => ({ cardId, producedBy }) as Deliverable;
  const lease = (cardId: string, track: string) => ({ cardId, track }) as Lease;
  const none = { reports: [], deliverables: [], live: [] };
  const names = (stage: Stage, facts: Partial<Parameters<typeof reversedTracks>[2]>) =>
    reversedTracks(stage, "crd_a", { ...none, ...facts }).map((t) => t.name);

  const cases: [string, Partial<Parameters<typeof reversedTracks>[2]>, string[]][] = [
    ["a report at Spread with track review", { reports: [report("crd_a", "Spread", "review")] }, ["review"]],
    ["a deliverable produced by Spread.lint", { deliverables: [deliverable("crd_a", "Spread.lint")] }, ["lint"]],
    ["a live lease on Spread.docs", { live: [lease("crd_a", "Spread.docs")] }, ["docs"]],
    [
      "all three, given in reverse order",
      { live: [lease("crd_a", "Spread.docs")], deliverables: [deliverable("crd_a", "Spread.lint")], reports: [report("crd_a", "Spread", "review")] },
      ["review", "lint", "docs"],
    ],
    ["a report at another stage with track lint", { reports: [report("crd_a", "Gather", "lint")] }, []],
    ["another card's report at Spread with track lint", { reports: [report("crd_b", "Spread", "lint")] }, []],
    ["a deliverable produced by the bare stage", { deliverables: [deliverable("crd_a", "Spread")] }, []],
  ];
  for (const [what, facts, expected] of cases) assert.deepEqual(names(spreadStage, facts), expected, what);
  assert.deepEqual(names(gather, { reports: [report("crd_a", "Gather", "lint")], live: [lease("crd_a", "Gather")] }), []);
});
