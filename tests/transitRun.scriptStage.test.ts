// A stage whose executor is a script: the tick runs its `apply` on the host,
// judges it by its exit status and post_conditions, and the interventions and
// a restarted driver end it with its whole process group. Real /bin/sh.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { defaultRunScript } from "../src/transit/intervene/context.js";
import {
  createTickEngine,
  formatEntry,
  parseScriptId,
  processStartToken,
  SCRIPT_ID_PATTERN,
  stopScriptGroup,
  type LaunchedScript,
  type PreflightProbeFn,
  type ScriptEnd,
  type ScriptLauncher,
  type TickEntry,
  type TickReport,
} from "../src/transit/run/index.js";
import { startScriptDriver, type ScriptDriver } from "./fixtures/scriptDriver.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { cli } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProjectSpec, type StageSpec } from "./support/transitRun.js";

async function setup(stages: StageSpec[], extra: Partial<RunProjectSpec> = {}) {
  const project = makeRunProject({ stages, ...extra });
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const launcher = fakeLauncher();
  const engine = (daemon = 1, scripts?: ScriptLauncher) =>
    createTickEngine({
      board,
      preset,
      projectDir: project.dir,
      launcher,
      reports: NO_REPORT_STORE,
      daemonId: dmn(daemon),
      preflight: PASSING_PREFLIGHT,
      scripts,
    });
  return { project, board, preset, launcher, engine };
}

function only<K extends TickEntry["kind"]>(report: TickReport, kind: K): Extract<TickEntry, { kind: K }> {
  const found = report.entries.filter((e) => e.kind === kind);
  assert.equal(found.length, 1, `${kind} in ${JSON.stringify(report.entries)}`);
  return found[0] as Extract<TickEntry, { kind: K }>;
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

async function waitFor<T>(read: () => Promise<T | null> | T | null, what: string, ms = 10_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await read();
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

const BUILD_DONE = (script: StageSpec["script"], more: Partial<StageSpec> = {}): StageSpec[] => [
  { name: "Build", script, ...more },
  { name: "Done", roster: null },
];

const SLEEPER = 'sleep 60 & echo $! > "$workspace/child.pid"; wait';

async function eventKinds(board: BoardService, cardId: string): Promise<string[]> {
  return (await board.listEvents({ cardId })).map((e) => e.kind);
}

test("S1: a script stage runs in the card's workspace with the card's environment, and the card advances", async () => {
  const s = await setup(
    BUILD_DONE({
      apply:
        'printf \'%s|%s|%s|%s|%s\\n\' "$card_id" "$title" "$stage" "$workspace" "$ticket" > "$workspace/OUT"; echo done-on-stdout; echo note-on-stderr >&2',
    }),
  );
  try {
    const [card] = await seedCards(s.board, [{ title: "Bump it", stage: "Build" }]);
    await s.board.write((tx) => tx.setField(card.cardId, { name: "ticket", type: "text", value: "T-1" }));
    const engine = await s.engine();
    const first = await engine.tick();
    const dispatched = only(first, "dispatched");
    assert.match(dispatched.runId, SCRIPT_ID_PATTERN);
    assert.equal(dispatched.deadlineEnforcedBy, "transit");
    assert.equal(dispatched.deadlineSecs, 300);
    assert.equal(dispatched.contextId, null);
    const output = dispatched.output!;
    assert.equal(path.dirname(output), path.join(s.project.dir, ".nexus", "transit", "scripts", card.cardId));
    const workspace = dispatched.workspace!;
    assert.equal(s.launcher.launches.length, 0, "no capsule was launched");

    const drained = await engine.drain();
    assert.deepEqual(drained.entries.map((e) => e.kind), ["ended", "advanced"]);
    const ended = only(drained, "ended");
    assert.deepEqual([ended.runId, ended.exitCode, ended.signal, ended.stoppedByTransit], [dispatched.runId, 0, null, null]);
    assert.deepEqual(ended.verdict, { outcome: "success", source: "script", guarded: false });
    assert.equal(ended.firstError, "note-on-stderr");
    assert.equal(ended.summary, `the apply script of "Build" exited 0; its output is in ${output}`);
    assert.equal(only(drained, "advanced").to, "Done");
    assert.equal(
      formatEntry(dispatched),
      `dispatched card 1  Build  ${dispatched.runId}  fence 1  deadline 300s (transit)  workspace ${workspace}  output ${output}`,
    );
    assert.equal(formatEntry(ended), `ended      card 1  Build  ${dispatched.runId} exit 0  script; exit code decides`);
    assert.equal(formatEntry(only(drained, "advanced")), "advanced   card 1  Build  to Done");

    assert.equal(fs.readFileSync(path.join(workspace, "OUT"), "utf8"), `${card.cardId}|Bump it|Build|${workspace}|T-1\n`);
    const log = fs.readFileSync(output, "utf8");
    assert.ok(log.includes("done-on-stdout") && log.includes("note-on-stderr"), log);
    assert.equal(fs.statSync(output).mode & 0o777, 0o600);

    const reports = await s.board.listReports(card.cardId);
    assert.equal(reports.length, 1);
    const [report] = reports;
    assert.deepEqual([report.scriptId, report.sessionId, report.formationId, report.outcome], [dispatched.runId, null, null, "success"]);
    assert.deepEqual(report.extra, {
      source: "script",
      exitCode: 0,
      signal: null,
      stoppedByTransit: null,
      stderr: "note-on-stderr",
      output,
      postConditions: null,
      deliverables: { file: output.replace(/\.log$/, ".deliverables"), attached: 0, problems: [] },
      attached: [],
      notes: [],
    });

    const events = await s.board.listEvents({ cardId: card.cardId });
    const kinds = events.map((e) => e.kind);
    for (const kind of ["script-started", "card-claimed", "script-done", "card-reported", "card-advanced"]) assert.ok(kinds.includes(kind), kinds.join(" "));
    const started = events.find((e) => e.kind === "script-started")!.payload as Record<string, unknown>;
    assert.deepEqual(started, { track: "Build", fence: 1, scriptId: dispatched.runId, pid: parseScriptId(dispatched.runId)!.pgid, output, deliverables: output.replace(/\.log$/, ".deliverables"), cwd: workspace });
    const claimed = events.find((e) => e.kind === "card-claimed")!.payload as Record<string, unknown>;
    assert.deepEqual(claimed, {
      track: "Build",
      fence: 1,
      visit: 1,
      daemonId: dmn(1),
      scriptId: dispatched.runId,
      taskId: null,
      deadlineSecs: 300,
      deadlineEnforcedBy: "transit",
      workspace,
      output,
    });
    const { endedAt, ...scriptDone } = events.find((e) => e.kind === "script-done")!.payload as Record<string, unknown>;
    assert.equal(typeof endedAt, "number");
    assert.deepEqual(scriptDone, {
      track: "Build",
      fence: 1,
      scriptId: dispatched.runId,
      exitCode: 0,
      signal: null,
      stoppedByTransit: null,
    });
    assert.equal(kinds.includes("capsule-starting"), false, "a script run writes no capsule-starting");
    const reported = events.find((e) => e.kind === "card-reported")!.payload as Record<string, unknown>;
    assert.deepEqual([reported.source, reported.reportState, reported.deliverables], ["script", null, 0]);

    const transitions = await s.board.listTransitions(card.cardId);
    assert.deepEqual(transitions.map((t) => [t.fromStage, t.toStage, t.outcome, t.scriptId, t.reportId]), [["Build", "Done", "advanced", dispatched.runId, report.reportId]]);
    const lease = await s.board.getLease(card.cardId, "Build");
    assert.deepEqual([lease?.daemonId, lease?.scriptId, lease?.sessionId, lease?.capsules], [null, dispatched.runId, null, 0]);
  } finally {
    await s.board.close();
  }
});

test("S2: a failing script stalls the card with its exit status and only the first stderr line", async () => {
  const s = await setup(BUILD_DONE({ apply: "echo first-line >&2; echo second-line >&2; exit 3" }));
  try {
    const [card] = await seedCards(s.board, [{ title: "Fails", stage: "Build" }]);
    const engine = await s.engine();
    const output = only(await engine.tick(), "dispatched").output!;
    const drained = await engine.drain();
    const reason = `the apply script of "Build" failed (exit 3): first-line; its output is in ${output}`;
    assert.equal(only(drained, "stalled").reason, reason);
    assert.ok(!reason.includes("second-line"));
    assert.ok(fs.readFileSync(output, "utf8").includes("second-line"));
    assert.equal(only(drained, "ended").verdict.source, "script");
    assert.equal((await s.board.getCard(card.cardId)).status, "stalled");
    const [item] = await s.board.needsHuman({ cardId: card.cardId });
    assert.deepEqual([item.kind, item.reason], ["card-stalled", reason]);
    assert.equal((await s.board.listReports(card.cardId))[0].outcome, "failed");
  } finally {
    await s.board.close();
  }
});

test("S3: a script that overruns timeout_secs is ended with everything it started", async () => {
  const s = await setup(BUILD_DONE({ apply: SLEEPER, timeoutSecs: 1 }));
  try {
    const [card] = await seedCards(s.board, [{ title: "Slow", stage: "Build" }]);
    const engine = await s.engine();
    const dispatched = only(await engine.tick(), "dispatched");
    const started = Date.now();
    const drained = await engine.drain();
    assert.ok(Date.now() - started < 10_000, `drain took ${Date.now() - started}ms`);
    assert.equal(only(drained, "ended").stoppedByTransit, "deadline");
    assert.match(only(drained, "stalled").reason, /^the apply script of "Build" failed \(timed out after 1s\); its output is in /);
    assert.equal((await s.board.getCard(card.cardId)).status, "stalled");
    const pgid = parseScriptId(dispatched.runId)!.pgid;
    const child = readPid(path.join(dispatched.workspace!, "child.pid"))!;
    assert.equal(exists(-pgid), false);
    assert.equal(exists(child), false);
  } finally {
    await s.board.close();
  }
});

test("S4: stop ends a running script and its group, and the daemon's result is fenced out; a script left alone finishes", async () => {
  const s = await setup(BUILD_DONE({ apply: SLEEPER }));
  const control = await setup(BUILD_DONE({ apply: "sleep 1" }));
  try {
    const [card] = await seedCards(s.board, [{ title: "Stop me", stage: "Build" }]);
    const engine = await s.engine();
    const dispatched = only(await engine.tick(), "dispatched");
    const child = await waitFor(() => readPid(path.join(dispatched.workspace!, "child.pid")), "child.pid");

    const stop = await cli(s.project.dir, ["stop", "1", "--yes"], { interventions: { stopScript: stopScriptGroup } });
    assert.equal(stop.code, 0, stop.err);
    assert.ok(stop.out.includes(dispatched.runId), stop.out);
    const now = await s.board.getCard(card.cardId);
    assert.equal(now.status, "stalled");
    assert.ok((await eventKinds(s.board, card.cardId)).includes("card-stopped"));
    assert.equal(exists(-parseScriptId(dispatched.runId)!.pgid), false);
    assert.equal(exists(child), false);

    const drained = await engine.drain();
    const fenced = only(drained, "fenced-out");
    assert.equal(fenced.runId, dispatched.runId);
    assert.deepEqual(await s.board.listReports(card.cardId), []);
    assert.deepEqual((await s.board.listTransitions(card.cardId)).filter((t) => t.actor === dmn(1)), []);

    const [other] = await seedCards(control.board, [{ title: "Leave me", stage: "Build" }]);
    const controlEngine = await control.engine();
    only(await controlEngine.tick(), "dispatched");
    const finished = await controlEngine.drain();
    assert.equal(only(finished, "ended").exitCode, 0);
    assert.equal(only(finished, "advanced").to, "Done");
    assert.equal((await control.board.getCard(other.cardId)).stage, "Done");
  } finally {
    await s.board.close();
    await control.board.close();
  }
});

const PLAN_PUBLISH = (apply: string, reverse: string): StageSpec[] => [
  { name: "Plan", roster: null },
  { name: "Publish", script: { apply, reverse }, reverseUnattended: true },
  { name: "Done", roster: null },
];

test("S5: mv mid-run stops the script, runs its reverse and fences its result out", async () => {
  const s = await setup(PLAN_PUBLISH("sleep 60", 'touch "$workspace/REVERSED"'));
  try {
    const [card] = await seedCards(s.board, [{ title: "Publish me", stage: "Publish" }]);
    const engine = await s.engine();
    const dispatched = only(await engine.tick(), "dispatched");
    await waitFor(async () => ((await eventKinds(s.board, card.cardId)).includes("script-started") ? true : null), "script-started");

    const mv = await cli(s.project.dir, ["mv", "1", "Plan", "--yes"], { interventions: { stopScript: stopScriptGroup, runScript: defaultRunScript } });
    assert.equal(mv.code, 0, mv.err);
    assert.ok(mv.out.includes(`stop run ${dispatched.runId} at Publish`), mv.out);
    assert.ok(mv.out.includes('run the reverse script of "Publish"'), mv.out);
    assert.ok(fs.existsSync(path.join(dispatched.workspace!, "REVERSED")));
    const now = await s.board.getCard(card.cardId);
    assert.deepEqual([now.stage, now.status], ["Plan", "idle"]);

    assert.equal(only(await engine.drain(), "fenced-out").runId, dispatched.runId);
    assert.equal(exists(-parseScriptId(dispatched.runId)!.pgid), false);
  } finally {
    await s.board.close();
  }
});

test("S6: mv back past a Publish that ran runs its reverse, because Publish has a report", async () => {
  const s = await setup(PLAN_PUBLISH('touch "$workspace/PUBLISHED"', 'rm -f "$workspace/PUBLISHED"; touch "$workspace/REVERSED"'));
  try {
    const [card] = await seedCards(s.board, [{ title: "Publish me", stage: "Publish" }]);
    const engine = await s.engine();
    const workspace = only(await engine.tick(), "dispatched").workspace!;
    assert.equal(only(await engine.drain(), "advanced").to, "Done");
    assert.ok(fs.existsSync(path.join(workspace, "PUBLISHED")));

    const mv = await cli(s.project.dir, ["mv", "1", "Plan", "--yes"], { interventions: { runScript: defaultRunScript } });
    assert.equal(mv.code, 0, mv.err);
    assert.ok(mv.out.includes('run the reverse script of "Publish"'), mv.out);
    assert.equal(fs.existsSync(path.join(workspace, "PUBLISHED")), false);
    assert.ok(fs.existsSync(path.join(workspace, "REVERSED")));
    assert.equal((await s.board.getCard(card.cardId)).stage, "Plan");
  } finally {
    await s.board.close();
  }
});

test("S7: a restarted driver ends a script it inherited, stalls the card and relaunches nothing", async () => {
  const s = await setup(BUILD_DONE({ apply: SLEEPER }));
  try {
    const [card] = await seedCards(s.board, [{ title: "Orphan", stage: "Build" }]);
    const a = await s.engine(7);
    const dispatched = only(await a.tick(), "dispatched");
    const child = await waitFor(() => readPid(path.join(dispatched.workspace!, "child.pid")), "child.pid");
    // Engine A is dropped here, never drained.

    const b = await s.engine(7);
    const t = await b.tick();
    const reconciled = only(t, "reconciled");
    assert.equal(t.entries.length, 1, JSON.stringify(t.entries));
    assert.equal(reconciled.runId, dispatched.runId);
    assert.equal(
      reconciled.reason,
      `the transit driver restarted while script ${dispatched.runId} was in flight (fence 1); it was not resumed: ` +
        `transit ended script ${dispatched.runId} and every process in its group with SIGTERM`,
    );
    assert.equal(reconciled.stop, "stopped");
    assert.equal(exists(-parseScriptId(dispatched.runId)!.pgid), false);
    assert.equal(exists(child), false);
    assert.equal((await s.board.getCard(card.cardId)).status, "stalled");
    assert.equal((await s.board.getLease(card.cardId, "Build"))?.daemonId, null);
    assert.deepEqual(b.inFlight(), []);
    const transitions = await s.board.listTransitions(card.cardId);
    assert.deepEqual(transitions.map((tr) => [tr.outcome, tr.scriptId]), [["stalled", dispatched.runId]]);
    assert.equal((await b.tick()).entries.some((e) => e.kind === "dispatched"), false);
  } finally {
    await s.board.close();
  }
});

test("S8: post_conditions guard a script's success, read against the deliverables this run attached", async () => {
  const stages = (apply: string): StageSpec[] => [
    { name: "Plan", roster: null },
    {
      name: "Build",
      script: { apply },
      produces: ["artifact"],
      postConditions: [{ deliverable_kind: "artifact", non_empty: true }],
    },
    { name: "Done", roster: null },
  ];
  const bare = await setup(stages('echo built > "$workspace/art.txt"'), { deliverableKinds: ["artifact"] });
  const attached = await setup(stages('echo built > "$workspace/art.txt" && echo "artifact art.txt" >> "$TRANSIT_DELIVERABLES"'), {
    deliverableKinds: ["artifact"],
  });
  try {
    await seedCards(bare.board, [{ title: "Nothing attached", stage: "Build" }]);
    const engine = await bare.engine();
    const output = only(await engine.tick(), "dispatched").output!;
    const drained = await engine.drain();
    assert.equal(
      only(drained, "stalled").reason,
      `post_conditions failed: no deliverable of kind "artifact" was attached. The run reported: the apply script of "Build" exited 0; its output is in ${output}`,
    );
    assert.deepEqual(only(drained, "ended").verdict, { outcome: "failed", source: "script", guarded: true });

    await seedCards(attached.board, [{ title: "Attached by the run", stage: "Build" }]);
    const second = await attached.engine();
    only(await second.tick(), "dispatched");
    const passed = await second.drain();
    assert.deepEqual(only(passed, "ended").verdict, { outcome: "success", source: "script", guarded: false });
    assert.equal(only(passed, "advanced").to, "Done");
  } finally {
    await bare.board.close();
    await attached.board.close();
  }
});

test("D-13: preflight on a script stage: network runs, credentials is unchecked once with the script's reason", async () => {
  const project = makeRunProject({ stages: [{ name: "Build", script: { apply: "true" }, preflight: ["credentials", "network"] }, { name: "Done", roster: null }] });
  const board = await openBoard({ projectDir: project.dir });
  const asked: [string, unknown][] = [];
  const preflight: PreflightProbeFn = async (probe, roster) => {
    asked.push([probe, roster]);
    return { ok: true };
  };
  try {
    await seedCards(board, [{ title: "One", stage: "Build" }, { title: "Two", stage: "Build" }]);
    const engine = await createTickEngine({
      board,
      preset: await loadTestPreset(project.presetFile),
      projectDir: project.dir,
      launcher: fakeLauncher(),
      reports: NO_REPORT_STORE,
      daemonId: dmn(1),
      preflight,
    });
    const t = await engine.tick();
    const warnings = t.entries.filter((e) => e.kind === "warning");
    assert.deepEqual(warnings, [
      {
        kind: "warning",
        stage: "Build",
        message: "preflight credentials not checked: a script stage binds no manifest; the script runs with the daemon's own environment",
      },
    ]);
    assert.equal(t.entries.filter((e) => e.kind === "dispatched").length, 2);
    assert.deepEqual(asked, [["network", null]], "credentials never reaches the probe; network is probed once per tick");
    await engine.drain();
  } finally {
    await board.close();
  }
});

/**
 * A ScriptLauncher whose scripts run in a driver process of their own
 * (tests/fixtures/scriptDriver.ts), so a test can crash the driver: `ended`
 * never resolves and `stop()` does nothing, as for a driver that has died.
 */
function crashableScripts(): ScriptLauncher & { drivers: ScriptDriver[] } {
  const drivers: ScriptDriver[] = [];
  return {
    drivers,
    async launch(req): Promise<LaunchedScript> {
      const driver = await startScriptDriver(req.script, req.cwd, req.env);
      drivers.push(driver);
      return {
        runId: { scriptId: driver.scriptId },
        sessions: [],
        reportSessionId: null,
        taskId: null,
        deadlineEnforcedBy: "transit",
        readiness: null,
        ended: new Promise<ScriptEnd>(() => {}),
        stop: async () => {},
        outputFile: req.outputFile,
        pid: parseScriptId(driver.scriptId)!.pgid,
      };
    },
    stop: (scriptId) => stopScriptGroup(scriptId),
  };
}

const LEAVES_A_CHILD = 'sleep 60 & echo $! > "$workspace/child.pid"; while [ ! -e "$workspace/go" ]; do sleep 0.05; done';

/**
 * Dispatches LEAVES_A_CHILD from a driver process, crashes that driver and
 * lets the shell exit: what is left is the script's background child, alone
 * in its group, with no driver to end it.
 */
async function crashedDriverLeftovers(s: Awaited<ReturnType<typeof setup>>) {
  const scripts = crashableScripts();
  const [card] = await seedCards(s.board, [{ title: "Orphan", stage: "Build" }]);
  const a = await s.engine(7, scripts);
  const dispatched = only(await a.tick(), "dispatched");
  const pgid = parseScriptId(dispatched.runId)!.pgid;
  const child = await waitFor(() => readPid(path.join(dispatched.workspace!, "child.pid")), "child.pid");
  await scripts.drivers[0]!.crash();
  fs.writeFileSync(path.join(dispatched.workspace!, "go"), "");
  await waitFor(async () => ((await processStartToken(pgid)) === null ? true : null), "the shell to exit and be reaped");
  assert.equal(exists(child), true, "the background child outlived its shell and the driver");
  return { card, dispatched, pgid, child, scripts };
}

function killQuietly(pid: number | null | undefined): void {
  if (pid === null || pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

test("a restarted driver ends the leftover processes of a script whose driver crashed; the shell had exited", async () => {
  const s = await setup(BUILD_DONE({ apply: LEAVES_A_CHILD }));
  let left: Awaited<ReturnType<typeof crashedDriverLeftovers>> | undefined;
  try {
    left = await crashedDriverLeftovers(s);
    const { card, dispatched, pgid, child } = left;
    const b = await s.engine(7);
    const t = await b.tick();
    const reconciled = only(t, "reconciled");
    assert.equal(t.entries.length, 1, JSON.stringify(t.entries));
    assert.equal(
      reconciled.reason,
      `the transit driver restarted while script ${dispatched.runId} was in flight (fence 1); it was not resumed: ` +
        `transit ended the processes left in script ${dispatched.runId}'s group with SIGTERM; its shell had exited`,
    );
    assert.equal(reconciled.stop, "stopped");
    assert.equal(exists(child), false);
    assert.equal(exists(-pgid), false);
    assert.equal((await s.board.getCard(card.cardId)).status, "stalled");
  } finally {
    for (const driver of left?.scripts.drivers ?? []) await driver.crash();
    killQuietly(left?.child);
    await s.board.close();
  }
});

test("nexus transit stop ends the leftover processes of a script whose driver crashed; the shell had exited", async () => {
  const s = await setup(BUILD_DONE({ apply: LEAVES_A_CHILD }));
  let left: Awaited<ReturnType<typeof crashedDriverLeftovers>> | undefined;
  try {
    left = await crashedDriverLeftovers(s);
    const { card, dispatched, pgid, child } = left;
    const stop = await cli(s.project.dir, ["stop", "1", "--yes"], { interventions: { stopScript: stopScriptGroup } });
    assert.equal(stop.code, 0, stop.err);
    assert.ok(stop.out.includes(dispatched.runId), stop.out);
    assert.equal(exists(child), false);
    assert.equal(exists(-pgid), false);
    assert.equal((await s.board.getCard(card.cardId)).status, "stalled");
    assert.ok((await eventKinds(s.board, card.cardId)).includes("card-stopped"));
  } finally {
    for (const driver of left?.scripts.drivers ?? []) await driver.crash();
    killQuietly(left?.child);
    await s.board.close();
  }
});
