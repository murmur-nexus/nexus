// 12b822cd: `remove_build_output`. When a run of such a stage ends, its cargo target folders are removed from its
// sessions' tmp/ and home/ and from its tmpdir workspace, after its files were read and before its result is written.
// The removal itself on plain folders first, then the engine: real board, fake launcher, real folders.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import {
  createTickEngine,
  formatEntry,
  SWEEP_LEASE_MS,
  sweepBuildOutput,
  type RunEnd,
  type SweepInput,
  type TickEngine,
  type TickEngineOptions,
  type TickEntry,
} from "../src/transit/run/index.js";
import { NO_STOPS } from "./support/deadDaemon.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { produce } from "./support/intervene.js";
import { makeReportStore, PASSING_PREFLIGHT, type ReportFileFields, type ReportStoreFixture } from "./support/reportStore.js";
import { fakeClock, type FakeClock } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, makeTracksProject, rosterExec, seedCards, type StageSpec } from "./support/transitRun.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-build-output-")));
const made: string[] = [TMP];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function write(root: string, ...files: string[]): void {
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    // The board reads a session's trace when its run ends, so a trace holds JSON lines.
    fs.writeFileSync(path.join(root, file), file.endsWith("trace.jsonl") ? "{}\n" : `${file}\n`);
  }
}

const there = (root: string, ...rel: string[]): boolean => fs.existsSync(path.join(root, ...rel));

let folders = 0;
/** An empty records folder of a session of its own, `<records root>/work/<session>`, and a workspace. */
function place(): { sessionId: string; recordsDir: string; workspace: string; input: SweepInput } {
  const n = ++folders;
  const sessionId = `ses_${n}`;
  const recordsDir = path.join(TMP, `records-${n}`, "work", sessionId);
  const workspace = path.join(TMP, `work-${n}`);
  fs.mkdirSync(recordsDir, { recursive: true });
  fs.mkdirSync(workspace);
  return { sessionId, recordsDir, workspace, input: { sessions: [{ sessionId, recordsDir }], workspace, keep: [] } };
}

// ── The removal ───────────────────────────────────────────────────────────

test("S1: marked folders go from tmp/, home/, delegated capsules and the workspace; the session's record and unmarked folders stay", async () => {
  const p = place();
  const outside = path.join(TMP, "outside-target");
  write(outside, "CACHEDIR.TAG", "lib.rlib");
  write(
    p.recordsDir,
    "trace.jsonl",
    "trace.jsonl.seal",
    "logs/CACHEDIR.TAG",
    "logs/run.log",
    "out/target/CACHEDIR.TAG",
    "blobs/CACHEDIR.TAG",
    "tmp/tgt-main/CACHEDIR.TAG",
    "tmp/tgt-main/debug/deps/a.rlib",
    "tmp/tgt-result/.rustc_info.json",
    "tmp/notes/plain.txt",
    "tmp/src/crates/a/target/CACHEDIR.TAG",
    "tmp/src/crates/a/lib.rs",
    "home/build/debug/.cargo-lock",
    "children/worker-0011223344556677/proj/target/CACHEDIR.TAG",
    "children/worker-0011223344556677/proj/src/main.rs",
    "children/never-started-8899aabbccddeeff/notes.txt",
  );
  // mur keeps a delegated capsule's records under the same records root, at the path of its work folder.
  const recordsRoot = path.dirname(path.dirname(p.recordsDir));
  const group = path.join(recordsRoot, p.recordsDir, "children/worker-0011223344556677");
  const child = path.join(group, "ses_child");
  write(child, "trace.jsonl", "logs/CACHEDIR.TAG", "out/result.txt", "tmp/tgt/CACHEDIR.TAG", "children/deeper-0123456789abcdef/target/.rustc_info.json");
  const grandchild = path.join(recordsRoot, child, "children/deeper-0123456789abcdef/ses_grandchild");
  write(grandchild, "trace.jsonl", "home/tgt/CACHEDIR.TAG");
  write(group, "not-a-session/tmp/tgt/CACHEDIR.TAG");
  fs.symlinkSync(outside, path.join(p.recordsDir, "tmp", "tgt-main", "linked"));
  fs.symlinkSync(outside, path.join(p.recordsDir, "tmp", "link"));
  write(p.workspace, "verification.md", "result/target/CACHEDIR.TAG", "result/src/main.rs");

  const r = await sweepBuildOutput(p.input);
  assert.deepEqual(r.problems, []);
  const gone = [
    "tmp/tgt-main",
    "tmp/tgt-result",
    "tmp/src/crates/a/target",
    "home/build/debug",
    "children/worker-0011223344556677/proj/target",
  ].map((g) => path.join(p.recordsDir, g));
  gone.push(
    path.join(child, "tmp/tgt"),
    path.join(child, "children/deeper-0123456789abcdef/target"),
    path.join(grandchild, "home/tgt"),
    path.join(p.workspace, "result/target"),
  );
  assert.deepEqual([...r.removed].sort(), gone.sort());
  for (const g of gone) assert.equal(there(g), false, g);
  for (const kept of [
    "trace.jsonl",
    "trace.jsonl.seal",
    "logs/CACHEDIR.TAG",
    "logs/run.log",
    "out/target/CACHEDIR.TAG",
    "blobs/CACHEDIR.TAG",
    "tmp/notes/plain.txt",
    "tmp/src/crates/a/lib.rs",
    "tmp/link",
    "children/worker-0011223344556677/proj/src/main.rs",
    "children/never-started-8899aabbccddeeff/notes.txt",
  ]) {
    assert.ok(there(p.recordsDir, kept), kept);
  }
  for (const kept of ["trace.jsonl", "logs/CACHEDIR.TAG", "out/result.txt"]) assert.ok(there(child, kept), `the delegated session's ${kept}`);
  assert.ok(there(grandchild, "trace.jsonl"));
  assert.ok(there(group, "not-a-session/tmp/tgt/CACHEDIR.TAG"));
  assert.deepEqual(fs.readdirSync(outside).sort(), ["CACHEDIR.TAG", "lib.rlib"], "what a link points at stays");
  for (const kept of ["verification.md", "result/src/main.rs"]) assert.ok(there(p.workspace, kept), kept);
});

test("S2: a starting folder that is itself a target folder stays; its marker files and marked children go", async () => {
  const p = place();
  for (const root of [path.join(p.recordsDir, "tmp"), p.workspace]) write(root, ".rustc_info.json", "debug/.cargo-lock", "debug/deps/a", "verification.md");
  const r = await sweepBuildOutput(p.input);
  assert.deepEqual(r.problems, []);
  for (const root of [path.join(p.recordsDir, "tmp"), p.workspace]) assert.deepEqual(fs.readdirSync(root), ["verification.md"]);
});

test("S2: an attached file inside a target folder keeps its bytes while the rest of the folder goes", async () => {
  const p = place();
  write(p.workspace, "tgt/CACHEDIR.TAG", "tgt/evidence.txt", "tgt/debug/a", "other/CACHEDIR.TAG", "other/deep/evidence.txt", "other/deep/b", "gone/CACHEDIR.TAG");
  const keep = ["tgt/evidence.txt", "other/deep/evidence.txt", "gone/never-written.txt"].map((f) => path.join(p.workspace, f));
  const r = await sweepBuildOutput({ ...p.input, keep });
  assert.deepEqual(r.problems, []);
  assert.equal(fs.readFileSync(keep[0], "utf8"), "tgt/evidence.txt\n");
  assert.deepEqual(fs.readdirSync(path.join(p.workspace, "tgt")), ["evidence.txt"]);
  assert.deepEqual(fs.readdirSync(path.join(p.workspace, "other", "deep")), ["evidence.txt"]);
  assert.equal(there(p.workspace, "gone"), false, "a file that was never there keeps nothing");
  assert.deepEqual([...r.removed].sort(), [path.join(p.workspace, "gone"), path.join(p.workspace, "tgt", "debug")]);
});

test("a kept path is recognised through a link in its spelling", async () => {
  const p = place();
  write(p.workspace, "tgt/CACHEDIR.TAG", "tgt/evidence.txt");
  const alias = path.join(TMP, "alias");
  fs.symlinkSync(p.workspace, alias);
  await sweepBuildOutput({ ...p.input, keep: [path.join(alias, "tgt", "evidence.txt")] });
  assert.deepEqual(fs.readdirSync(path.join(p.workspace, "tgt")), ["evidence.txt"]);
});

test("a records folder inside the workspace is still a record", async () => {
  const workspace = path.join(TMP, "holds-records");
  const recordsDir = path.join(workspace, "ses_inside");
  write(recordsDir, "logs/CACHEDIR.TAG", "tmp/tgt/CACHEDIR.TAG");
  const r = await sweepBuildOutput({ sessions: [{ sessionId: "ses_inside", recordsDir }], workspace, keep: [] });
  assert.deepEqual([r.problems, r.removed], [[], [path.join(recordsDir, "tmp", "tgt")]]);
  assert.ok(there(recordsDir, "logs/CACHEDIR.TAG"));
});

test("S7: an unknown or foreign records folder and a linked starting folder are problems and stay whole; a missing folder is neither", async () => {
  const p = place();
  write(p.recordsDir, "tmp/tgt/CACHEDIR.TAG");
  const linked = place();
  fs.symlinkSync(path.join(p.recordsDir, "tmp"), path.join(linked.recordsDir, "tmp"));
  const r = await sweepBuildOutput({
    sessions: [
      { sessionId: "ses_null", recordsDir: null },
      { sessionId: "ses_other", recordsDir: p.recordsDir },
      { sessionId: "ses_missing", recordsDir: path.join(TMP, "nowhere", "ses_missing") },
      { sessionId: linked.sessionId, recordsDir: linked.recordsDir },
    ],
    workspace: path.join(TMP, "no-workspace"),
    keep: [],
  });
  assert.deepEqual(r.removed, []);
  assert.deepEqual(r.problems, [
    "the records folder of session ses_null is not known",
    `${p.recordsDir} is not the records folder of session ses_other`,
    `${path.join(linked.recordsDir, "tmp")} is a symbolic link, which is not followed`,
  ]);
  assert.ok(there(p.recordsDir, "tmp/tgt/CACHEDIR.TAG"));
});

/** Root may write anywhere, so nothing fails for want of permission. */
const asRoot = process.getuid?.() === 0 ? "the tests run as root, whom no permission stops" : false;

test("S7: a folder without write permission is removed on the second try, and one that cannot be removed is one problem", { skip: asRoot }, async () => {
  const p = place();
  const outside = path.join(TMP, "outside-mode");
  fs.mkdirSync(outside, { mode: 0o500 });
  write(p.workspace, "tgt/CACHEDIR.TAG", "tgt/ro/a", "tgt/ro/b", "held/tgt/CACHEDIR.TAG", "held/tgt/a");
  fs.symlinkSync(outside, path.join(p.workspace, "tgt", "ro", "link"));
  fs.chmodSync(path.join(p.workspace, "tgt", "ro"), 0o500);
  fs.chmodSync(path.join(p.workspace, "held"), 0o500);
  const r = await sweepBuildOutput(p.input);
  fs.chmodSync(path.join(p.workspace, "held"), 0o700);
  assert.deepEqual(r.removed, [path.join(p.workspace, "tgt")]);
  assert.equal(there(p.workspace, "tgt"), false);
  assert.equal(r.problems.length, 1, r.problems.join("\n"));
  assert.ok(r.problems[0].startsWith(`${path.join(p.workspace, "held", "tgt")} could not be removed: EACCES`), r.problems[0]);
  assert.equal(fs.statSync(outside).mode & 0o777, 0o500, "no permission is given through a link");
});

// ── The engine ────────────────────────────────────────────────────────────

const DAEMON = dmn(1);
const VERIFIED = "## Verdict\n\nDone.\nTrack: Plan\n";

interface World {
  board: BoardService;
  engine: TickEngine;
  launcher: FakeLauncher;
  store: ReportStoreFixture;
  clock: FakeClock;
  cards: { cardId: string; number: number }[];
  records: (sessionId: string) => string;
  /** The workspace of run `i`. */
  workdir: (i: number) => string;
  /** What run `i` leaves: target folders in its session and its workspace, a trace, a log and verification.md. */
  leave: (i: number) => void;
  /** Whether run `i`'s target folders are still in its session and in its workspace. */
  left: (i: number) => { session: boolean; workspace: boolean };
  report: (i: number, fields: ReportFileFields) => void;
  restart: (opts: Partial<TickEngineOptions>) => Promise<TickEngine>;
}

const ATTACHED = { name: "verification", kind: "verification", uri: "verification.md" };
const SUCCESS: ReportFileFields = { outcome: "success", summary: "ok", deliverables: [ATTACHED] };

async function world(opts: { verify?: Partial<StageSpec>; cards?: number; recordsDir?: (sessionId: string) => string | null; raw?: Record<string, unknown>[]; engine?: Partial<TickEngineOptions> } = {}): Promise<World> {
  const root = fs.mkdtempSync(path.join(TMP, "world-"));
  const project =
    opts.raw !== undefined
      ? makeTracksProject({ manifests: ["a"], stages: opts.raw, top: { deliverable_kinds: [{ name: "verification" }] } })
      : makeRunProject({
          stages: [
            { name: "Verify", removeBuildOutput: true, produces: ["verification"], concurrency: "unlimited", workspace: "own-tmpdir", ...opts.verify },
            { name: "Ship", roster: null },
          ],
          deliverableKinds: ["verification"],
        });
  made.push(project.dir, project.workspaceRoot);
  if ("otherWorkspaceRoot" in project) made.push((project as { otherWorkspaceRoot: string }).otherWorkspaceRoot);
  const clock = fakeClock(1_800_000_000_000);
  const board = await openBoard({ projectDir: project.dir, clock });
  const cards = await seedCards(board, Array.from({ length: opts.cards ?? 1 }, (_, i) => ({ title: `Card ${i + 1}`, stage: "Verify" })));
  const records = (sessionId: string) => path.join(root, "records", sessionId);
  const launcher = fakeLauncher({ recordsDir: opts.recordsDir ?? records });
  const store = makeReportStore();
  made.push(store.stateDir);
  const preset = await loadTestPreset(project.presetFile);
  const start = (more: Partial<TickEngineOptions> = {}) =>
    createTickEngine({ board, preset, projectDir: project.dir, launcher, reports: store.reader, daemonId: DAEMON, preflight: PASSING_PREFLIGHT, clock, ...more });
  const workdir = (i: number): string => {
    const { request } = launcher.launches[i];
    assert.ok("workdir" in request && request.workdir !== null && request.workdir !== undefined);
    return request.workdir;
  };
  const session = (i: number) => records(launcher.launches[i].reportSessionId);
  return {
    board,
    engine: await start(opts.engine),
    launcher,
    store,
    clock,
    cards,
    records,
    workdir,
    leave(i) {
      write(session(i), "trace.jsonl", "logs/run.log", "tmp/tgt-main/CACHEDIR.TAG", "tmp/tgt-main/debug/a");
      write(workdir(i), "result/target/CACHEDIR.TAG");
      fs.writeFileSync(path.join(workdir(i), "verification.md"), VERIFIED);
    },
    left: (i) => ({ session: there(session(i), "tmp/tgt-main"), workspace: there(workdir(i), "result/target") }),
    report: (i, fields) => void store.write(launcher.launches[i].reportSessionId, fields),
    restart: start,
  };
}

/** A `stopFormation` whose `mur stop` stopped the team, or refused. */
function stopFormationReporting(stopped: boolean) {
  return async (formationId: string) => ({ stopped, lines: [stopped ? `stopped ${formationId}` : `could not stop ${formationId}`] });
}

const GONE = { session: false, workspace: false };
const LEFT = { session: true, workspace: true };
const warnings = (entries: TickEntry[]): string[] => entries.flatMap((e) => (e.kind === "warning" ? [`${e.stage}: ${e.message}`] : []));

/** Runs card 1 once, leaves build output, ends it as given; where the card then is, and what is left. */
async function endOne(w: World, fields: ReportFileFields | null, end: Partial<RunEnd> = {}) {
  await w.engine.tick();
  w.leave(0);
  if (fields !== null) w.report(0, fields);
  w.launcher.end(0, end);
  const { entries } = await w.engine.drain();
  const card = await w.board.getCard(w.cards[0].cardId);
  const ended = entries.find((e) => e.kind === "ended");
  const where = [card.stage, card.status, ended?.kind === "ended" ? ended.verdict.outcome : null, entries.at(-1)?.kind];
  assert.ok(fs.existsSync(path.join(w.records(w.launcher.launches[0].reportSessionId), "logs", "run.log")));
  assert.equal(fs.readFileSync(path.join(w.workdir(0), "verification.md"), "utf8"), VERIFIED);
  return { where, left: w.left(0), entries };
}

const verifyStages = (removes: boolean): Record<string, unknown>[] => [
  { name: "Plan", executor: null, advance_on: "manual" },
  {
    name: "Verify",
    executor: rosterExec("a", { timeout_secs: 100 }),
    advance_on: "executor_success",
    produces: ["verification"],
    post_conditions: [{ deliverable_kind: "verification", sections: ["Verdict"] }],
    on_outcome: { rejected: { to_chosen: { by: "verification", allowed: ["Plan", "Ship"] } }, blocked: { stall: true } },
    ...(removes ? { remove_build_output: true } : {}),
  },
  { name: "Ship", executor: null, advance_on: "manual" },
];

for (const [name, fields, end, where] of [
  ["succeeded", SUCCESS, {}, ["Ship", "idle", "success"]],
  ["was rejected, with its track chosen from verification.md", { ...SUCCESS, outcome: "rejected" }, {}, ["Plan", "idle", "rejected"]],
  ["reported failed", { outcome: "failed", summary: "no" }, {}, ["Verify", "stalled", "failed"]],
  ["was blocked", { outcome: "blocked", summary: "need a token" }, {}, ["Verify", "stalled", "blocked"]],
  ["missed a post-condition", { outcome: "success", summary: "ok" }, {}, ["Verify", "stalled", "failed"]],
  ["was stopped at its deadline", null, { exitCode: 124, stoppedByTransit: "deadline" }, ["Verify", "stalled", "failed"]],
  ["was stopped by hand", null, { exitCode: 143, stoppedByTransit: "stop" }, ["Verify", "stalled", "failed"]],
] as [string, ReportFileFields | null, Partial<RunEnd>, string[]][]) {
  test(`S4, S5: a run that ${name} leaves no build output, and the card is where it goes without the key`, async () => {
    const on = await world({ raw: verifyStages(true) });
    const off = await world({ raw: verifyStages(false) });
    const removed = await endOne(on, fields, end);
    const kept = await endOne(off, fields, end);
    assert.deepEqual(removed.where.slice(0, 3), where);
    assert.deepEqual(removed.where, kept.where);
    assert.deepEqual(removed.left, GONE);
    assert.deepEqual(kept.left, LEFT, "without the key nothing is removed");
    assert.deepEqual(warnings(removed.entries), warnings(kept.entries));
    await on.board.close();
    await off.board.close();
  });
}

test("what the run attached and what the card's earlier runs attached stay, also inside a target folder", async () => {
  const w = await world();
  await produce(w.board, w.cards[0].cardId, "Verify", [{ name: "old", kind: "verification", uri: "old/evidence.txt" }]);
  await w.engine.tick();
  w.leave(0);
  write(w.workdir(0), "old/CACHEDIR.TAG", "old/evidence.txt", "tgt/CACHEDIR.TAG", "tgt/evidence.txt");
  w.report(0, { ...SUCCESS, deliverables: [ATTACHED, { name: "evidence", kind: "verification", uri: "tgt/evidence.txt" }] });
  w.launcher.end(0);
  await w.engine.drain();
  assert.deepEqual(w.left(0), GONE);
  for (const dir of ["old", "tgt"]) assert.deepEqual(fs.readdirSync(path.join(w.workdir(0), dir)), ["evidence.txt"]);
  const [evidence] = (await w.board.listDeliverables(w.cards[0].cardId)).filter((d) => d.name === "evidence");
  assert.match(evidence.content.sha256 ?? "", /^[0-9a-f]{64}$/);
  await w.board.close();
});

/** A removal that waits for `release()` and then really removes; `calls` are its inputs. */
function heldSweep(only: (input: SweepInput) => boolean = () => true) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const calls: SweepInput[] = [];
  const sweep = async (input: SweepInput) => {
    calls.push(input);
    if (only(input)) await gate;
    return sweepBuildOutput(input);
  };
  return { sweep, calls, release };
}

test("S6: a removal holds up no tick and no other card; its own card has no result until it is done, and then one", async () => {
  let first = "";
  const held = heldSweep((input) => input.sessions[0].sessionId === first);
  const w = await world({ cards: 2, engine: { sweep: held.sweep } });
  await w.engine.tick();
  assert.equal(w.launcher.launches.length, 2);
  const cardOf = (i: number) => w.cards.find((c) => w.workdir(i).endsWith(c.cardId))!.cardId;
  first = w.launcher.launches[0].reportSessionId;
  for (const i of [0, 1]) {
    w.leave(i);
    w.report(i, SUCCESS);
    w.launcher.end(i);
  }
  await w.engine.tick();
  await w.engine.whenAnyRunEnds();
  const seen = (await w.engine.tick()).entries;
  assert.deepEqual([(await w.board.getCard(cardOf(1))).stage, w.left(1)], ["Ship", GONE]);
  // The first run had 360 s left on its lease. The removal outlasts that.
  w.clock.advance(SWEEP_LEASE_MS - 60_000);
  seen.push(...(await w.engine.tick()).entries);
  assert.deepEqual(seen.filter((e) => e.kind === "expired" || e.kind === "dispatched"), []);
  const waiting = await w.board.getCard(cardOf(0));
  assert.deepEqual([waiting.stage, waiting.running, w.left(0)], ["Verify", true, LEFT]);
  assert.deepEqual(await w.board.listReports(cardOf(0)), []);
  assert.equal(w.launcher.launches.length, 2);

  let drained = false;
  const draining = w.engine.drain().then((report) => ((drained = true), report));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(drained, false, "drain waits for the removal");
  held.release();
  await draining;
  assert.deepEqual([(await w.board.getCard(cardOf(0))).stage, w.left(0)], ["Ship", GONE]);
  assert.equal((await w.board.listReports(cardOf(0))).length, 1);
  assert.equal(held.calls.length, 2);
  assert.deepEqual(w.engine.inFlight(), []);
  await w.board.close();
});

test("S6: drain waits for a measure and then for the removal of the same run", async () => {
  const project = makeRunProject({
    stages: [{ name: "Observe", script: true, measureEffect: true, removeBuildOutput: true }, { name: "Done", roster: null }],
    effect: { measures: { good: "test -d result/target && echo seen" }, timeout_secs: 30 },
  });
  made.push(project.dir, project.workspaceRoot);
  const board = await openBoard({ projectDir: project.dir });
  const [card] = await seedCards(board, [{ title: "Measured", stage: "Observe" }]);
  await board.write((tx) => {
    for (const [name, value] of [["effect_claim", "c"], ["effect_expected", "e"], ["effect_measure", "good"]]) {
      tx.setField(card.cardId, { name, type: name === "effect_measure" ? "select" : "text", value });
    }
  });
  const engine = await createTickEngine({ board, preset: await loadTestPreset(project.presetFile), projectDir: project.dir, launcher: fakeLauncher(), daemonId: DAEMON, preflight: PASSING_PREFLIGHT });
  const dispatched = (await engine.tick()).entries.find((e) => e.kind === "dispatched");
  assert.ok(dispatched?.kind === "dispatched" && dispatched.workspace !== null);
  write(dispatched.workspace, "result/target/CACHEDIR.TAG");
  const { entries } = await engine.drain();
  const measured = entries.find((e) => e.kind === "measured");
  assert.ok(measured?.kind === "measured" && measured.result === "met", entries.map(formatEntry).join("\n"));
  assert.equal(there(dispatched.workspace, "result/target"), false);
  assert.equal((await board.getCard(card.cardId)).stage, "Done");
  await board.close();
});

test("a result write that fails is tried again without a second removal", async () => {
  const held = heldSweep(() => false);
  const w = await world({ engine: { sweep: held.sweep } });
  await w.engine.tick();
  w.leave(0);
  w.report(0, SUCCESS);
  w.launcher.end(0);
  const { writeFenced } = w.board;
  let failures = 1;
  w.board.writeFenced = ((...args: Parameters<typeof writeFenced>) => {
    if (failures-- > 0) return Promise.reject(new Error("the disk is full"));
    return writeFenced.apply(w.board, args);
  }) as typeof writeFenced;
  await assert.rejects(w.engine.drain(), /the disk is full/);
  await w.engine.drain();
  assert.equal(held.calls.length, 1);
  assert.equal((await w.board.getCard(w.cards[0].cardId)).stage, "Ship");
  await w.board.close();
});

test("S7: what cannot be removed is one warning, and the run's outcome and route stay", { skip: asRoot }, async () => {
  const w = await world();
  await w.engine.tick();
  w.leave(0);
  write(w.workdir(0), "held/tgt/CACHEDIR.TAG");
  fs.chmodSync(path.join(w.workdir(0), "held"), 0o500);
  w.report(0, SUCCESS);
  w.launcher.end(0);
  const { entries } = await w.engine.drain();
  fs.chmodSync(path.join(w.workdir(0), "held"), 0o700);
  const said = warnings(entries);
  assert.equal(said.length, 1, said.join("\n"));
  assert.ok(said[0].startsWith(`Verify: card 1: build output of run ${w.launcher.launches[0].runId.formationId} was left behind: ${path.join(w.workdir(0), "held", "tgt")} could not`), said[0]);
  assert.deepEqual([(await w.board.getCard(w.cards[0].cardId)).stage, w.left(0)], ["Ship", GONE]);
  await w.board.close();
});

for (const [name, recordsDir, why] of [
  ["is not known", () => null, /the records folder of session ses_\w+ is not known$/],
  ["is another session's", () => path.join(TMP, "someone-else"), /someone-else is not the records folder of session ses_\w+$/],
] as [string, () => string | null, RegExp][]) {
  test(`S7: a records folder that ${name} is one warning, and the run's outcome and route stay`, async () => {
    write(TMP, "someone-else/tmp/tgt/CACHEDIR.TAG");
    const w = await world({ recordsDir });
    const r = await endOne(w, SUCCESS);
    const said = warnings(r.entries);
    assert.equal(said.length, 1, said.join("\n"));
    assert.match(said[0], why);
    assert.deepEqual([r.where, r.left], [["Ship", "idle", "success", "advanced"], { session: true, workspace: false }]);
    assert.ok(there(TMP, "someone-else/tmp/tgt/CACHEDIR.TAG"));
    await w.board.close();
  });
}

test("S8: a restarted engine removes the old run's build output before it stalls the card and releases the lease", async () => {
  const w = await world();
  await w.engine.tick();
  w.leave(0);
  const runId = w.launcher.launches[0].runId.formationId!;
  const during: unknown[] = [];
  const b = await w.restart({
    stops: { ...NO_STOPS, stopFormation: stopFormationReporting(true) },
    sweep: async (input) => {
      const lease = await w.board.getLease(w.cards[0].cardId, "Verify");
      during.push((await w.board.getCard(w.cards[0].cardId)).status, lease?.daemonId, (lease?.expiresAt ?? 0) - w.clock());
      return sweepBuildOutput(input);
    },
  });
  const { entries } = await b.tick();
  assert.deepEqual(during, ["idle", DAEMON, SWEEP_LEASE_MS]);
  assert.deepEqual(entries, [
    {
      kind: "reconciled",
      cardId: w.cards[0].cardId,
      number: 1,
      stage: "Verify",
      runId,
      fence: 1,
      reason: `the transit driver restarted while run ${runId} was in flight (fence 1); transit stopped it, and it was not resumed.`,
      stop: "stopped",
      stalled: true,
    },
  ]);
  assert.deepEqual(w.left(0), GONE);
  assert.equal((await w.board.getLease(w.cards[0].cardId, "Verify"))?.daemonId, null);
  await w.board.close();
});

test("S8: when the old run could not be stopped nothing is removed, and a warning says so", async () => {
  const w = await world();
  await w.engine.tick();
  w.leave(0);
  const runId = w.launcher.launches[0].runId.formationId!;
  const b = await w.restart({ stops: { ...NO_STOPS, stopFormation: stopFormationReporting(false) } });
  const { entries } = await b.tick();
  assert.deepEqual(warnings(entries), [`Verify: card 1: build output of run ${runId} was left behind: the run could not be stopped, so nothing was removed`]);
  const reconciled = entries.find((e) => e.kind === "reconciled");
  assert.ok(reconciled?.kind === "reconciled" && reconciled.stop === "not-stopped" && reconciled.stalled);
  assert.deepEqual(w.left(0), LEFT);
  await w.board.close();
});

test("S8: a restarted engine removes nothing for a stage without the key", async () => {
  const w = await world({ verify: { removeBuildOutput: false } });
  await w.engine.tick();
  w.leave(0);
  const b = await w.restart({ stops: { ...NO_STOPS, stopFormation: stopFormationReporting(true) } });
  assert.deepEqual((await b.tick()).entries.map((e) => e.kind), ["reconciled"]);
  assert.deepEqual(w.left(0), LEFT);
  await w.board.close();
});

test("S9: a run that lost its lease is cleaned in its sessions only, as another run may be in the workspace", async () => {
  const w = await world();
  await w.engine.tick();
  w.leave(0);
  w.report(0, SUCCESS);
  const { cardId, address, fence } = w.engine.inFlight()[0];
  await w.board.release({ cardId, track: address, daemonId: DAEMON, fence });
  w.engine.stopDispatching();
  w.launcher.end(0);
  const { entries } = await w.engine.drain();
  assert.equal(entries.at(-1)?.kind, "fenced-out");
  assert.deepEqual(w.left(0), { session: false, workspace: true });
  await w.board.close();
});
