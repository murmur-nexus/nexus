// `nexus transit run|tick` end to end through the SDK, with the stub mur
// serving each run from its own process.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { applyInferenceOverride, modelManifestPath } from "../src/manifestOverlay.js";
import { openBoard } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import { sdkRunLauncher, transitContextId } from "../src/transit/run/index.js";
import { installMurStub, runningCapsule, type InstalledMurStub } from "./support/murStub.js";
import { reportFile } from "./support/reportStore.js";
import { makeRunProject, makeTracksProject, rosterExec, seedCards, type RunProjectSpec, type SeedCard } from "./support/transitRun.js";
import { READY } from "./fixtures/murDoctorJson.js";

let stub: InstalledMurStub | null = null;
afterEach(() => {
  stub?.restore();
  stub = null;
});

async function project(spec: RunProjectSpec, cards: SeedCard[]) {
  const p = makeRunProject(spec);
  const board = await openBoard({ projectDir: p.dir });
  const seeded = await seedCards(board, cards);
  const { boardId } = await board.info();
  await board.close();
  return { ...p, cards: seeded, boardId };
}

async function nexus(args: string[], cwd: string): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(args, { cwd, stdout, stderr });
  return { code, out, err };
}

function flagValue(argv: string[], name: string): string | undefined {
  return argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
}

test("run: a single capsule gets its workspace, context id and deadline, then its briefing over A2A", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build" }, { name: "Done", roster: null }] }, [{ title: "Teach the dog to sit", stage: "Build" }]);
  const card = p.cards[0];
  const run = await nexus(["run", "--project", p.dir], p.dir);
  assert.equal(run.code, 0, run.out + run.err);

  const [argv, ...more] = stub.runCalls();
  assert.equal(more.length, 0);
  const workspace = path.join(p.workspaceRoot, card.cardId);
  const contextId = transitContextId(p.boardId, card.cardId, "Build");
  assert.ok(argv.includes("--json"));
  assert.equal(flagValue(argv, "--manifest"), p.manifest);
  assert.equal(flagValue(argv, "--workdir"), workspace);
  assert.equal(flagValue(argv, "--context"), contextId);
  assert.equal(flagValue(argv, "--deadline"), "300");

  const messages = stub.receivedMessages();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].contextId, contextId);
  assert.match(messages[0].text, /Card 1: Teach the dog to sit/);
  assert.ok(messages[0].text.includes(workspace));

  const board = await openBoard({ projectDir: p.dir });
  try {
    const lease = await board.getLease(card.cardId, "Build");
    assert.equal(lease?.sessionId, messages[0].sessionId);
    assert.equal(lease?.daemonId, null);
    const now = await board.getCard(card.cardId);
    assert.equal(now.stage, "Done");
    assert.equal(now.status, "idle");
  } finally {
    await board.close();
  }
  assert.match(run.out, /^dispatched +card 1 {2}Build {2}ses_/m);
  assert.match(run.out, new RegExp(`^ended +card 1  Build  ${messages[0].sessionId} exit 0  no report; exit code decides$`, "m"));
  assert.match(run.out, /^advanced +card 1 {2}Build {2}to Done$/m);
  assert.match(run.out.trimEnd().split("\n").pop()!, /^quiet +1 dispatched, 1 advanced, 0 completed, 0 stalled$/);
});

test("tick: a multi-member stage gets --roster, --task naming the briefing file, and --deadline; nothing else", async () => {
  stub = installMurStub();
  const p = await project(
    { workspace: "none", stages: [{ name: "Panel", roster: { path: "../../rosters/panel" } }, { name: "Done", roster: null }] },
    [{ title: "Review as a panel", stage: "Panel" }],
  );
  const rosterDir = path.join(p.dir, "rosters", "panel");
  stub.setDoctor(rosterDir, { exit: 0, stdout: READY });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);

  const [argv] = stub.runCalls();
  assert.equal(flagValue(argv, "--roster"), rosterDir);
  assert.ok(argv.includes("--json"));
  const task = flagValue(argv, "--task")!;
  assert.ok(task.startsWith(path.join(os.tmpdir(), "nexus-transit-briefings") + path.sep), task);
  assert.equal(flagValue(argv, "--deadline"), "300");
  assert.equal(flagValue(argv, "--workdir"), undefined);
  assert.equal(flagValue(argv, "--context"), undefined);

  const [received] = stub.receivedTasks();
  assert.match(received.task, /Card 1: Review as a panel/);
  assert.match(received.task, /none: this stage runs without a workspace/);
  assert.equal(fs.existsSync(task), false);

  const board = await openBoard({ projectDir: p.dir });
  try {
    const lease = await board.getLease(p.cards[0].cardId, "Panel");
    assert.equal(lease?.formationId, received.formationId);
    assert.match(lease!.formationId!, /^frm_[0-9a-f]{32}$/);
    assert.equal(lease?.capsules, 2);
    assert.equal((await board.getCard(p.cards[0].cardId)).stage, "Done");
    const events = await board.listEvents({ cardId: p.cards[0].cardId });
    assert.deepEqual(events.map((e) => e.kind), ["capsule-starting", "formation-start", "card-claimed", "formation-stop", "card-reported", "card-advanced"]);
    assert.deepEqual(events[0].payload, { track: "Panel", fence: 1, visit: 1, roster: rosterDir, members: 2 });
    const { startedAt, readyAt, launchMs, sessions, ...start } = events[1].payload as Record<string, number> & { sessions: { sessionId: string }[] };
    assert.deepEqual(start, { track: "Panel", fence: 1, formationId: received.formationId, roster: rosterDir, members: 2 });
    // The stub's roster run has no peers: the entry member alone, as its readiness line named it.
    const entryId = sessions[0]?.sessionId ?? "";
    assert.deepEqual(sessions, [
      { member: "lead", entry: true, sessionId: entryId, recordsDir: `/nowhere/${entryId}`, workdirRoot: rosterDir, capsule: "stub-capsule", version: "0.1.0" },
    ]);
    assert.match(entryId, /^ses_[0-9a-f]{32}$/);
    assert.ok(events[0].at <= startedAt && startedAt <= readyAt && launchMs === readyAt - startedAt, JSON.stringify(events[1].payload));
    assert.equal("contextId" in (events[2].payload as Record<string, unknown>), false);
    assert.equal((events[3].payload as { formationId: string; exitCode: number }).formationId, received.formationId);
    assert.equal((events[3].payload as { exitCode: number }).exitCode, 0);
  } finally {
    await board.close();
  }
});

test("tick: a run that exits 1 stalls its card with mur's first error line", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build" }, { name: "Check" }] }, [{ title: "Fails", stage: "Build" }]);
  stub.setRun(p.manifest, { exit: 1, stderr: "[mur run] starting\nerror[E-RUN-040]: the task failed\nhint: read the trace" });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  assert.match(tick.out, /^stalled +card 1 {2}Build {2}run ses_[0-9a-f]+ ended with exit code 1: error\[E-RUN-040\]: the task failed$/m);
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [report] = await board.listReports(p.cards[0].cardId);
    assert.equal(report.outcome, "failed");
    assert.equal((report.extra as { source: string }).source, "exit-code");
    assert.equal((await board.getCard(p.cards[0].cardId)).status, "stalled");
  } finally {
    await board.close();
  }
});

test("deadline: an agent capsule takes --deadline and mur ends it there", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build", timeoutSecs: 1 }, { name: "Check" }] }, [{ title: "Slow", stage: "Build" }]);
  stub.setRun(p.manifest, { delayMs: 5000 });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  assert.equal(flagValue(stub.runCalls()[0], "--deadline"), "1");
  assert.match(tick.out, /^stalled .*exit code 1: error\[E-RUN-053\]/m);
  assert.deepEqual(stub.runSignals(), []);
});

test("deadline: a manifest with no inference: block gets no --deadline, and transit sends SIGTERM at it", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build", roster: "plain-manifest", timeoutSecs: 1 }, { name: "Check" }] }, [
    { title: "Tool", stage: "Build" },
  ]);
  stub.setRun(p.plainManifest, { delayMs: 5000 });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  assert.equal(flagValue(stub.runCalls()[0], "--deadline"), undefined);
  const [signal] = stub.runSignals();
  assert.equal(signal.signal, "SIGTERM");
  assert.ok(signal.afterMs >= 800 && signal.afterMs < 4000, `SIGTERM after ${signal.afterMs} ms`);
  assert.match(tick.out, /^dispatched .*deadline 1s \(transit\)/m);
  const board = await openBoard({ projectDir: p.dir });
  try {
    const stalled = (await board.listEvents({ cardId: p.cards[0].cardId })).find((e) => e.kind === "card-stalled");
    assert.match((stalled?.payload as { reason: string }).reason, /stopped by transit at its 1s deadline/);
  } finally {
    await board.close();
  }
});

test("run: a fan_out stage runs each track as its own run on the card's one workspace, then joins and advances", async () => {
  stub = installMurStub();
  const p = makeTracksProject({
    manifests: ["security", "style"],
    stages: [
      {
        name: "Panel",
        mode: "fan_out",
        tracks: [
          { name: "security", executor: rosterExec("security") },
          { name: "style", executor: rosterExec("style") },
        ],
        advance_on: "executor_success",
      },
      { name: "Merge", join: "all", executor: null, advance_on: "manual" },
    ],
  });
  const seededBoard = await openBoard({ projectDir: p.dir });
  const [card] = await seedCards(seededBoard, [{ title: "Review the change", stage: "Panel" }]);
  const { boardId } = await seededBoard.info();
  await seededBoard.close();

  const run = await nexus(["run", "--project", p.dir], p.dir);
  assert.equal(run.code, 0, run.out + run.err);

  const calls = stub.runCalls();
  assert.equal(calls.length, 2);
  const workspace = path.join(p.workspaceRoot, card.cardId);
  const byManifest = new Map(calls.map((argv) => [flagValue(argv, "--manifest"), argv]));
  const contexts: string[] = [];
  for (const track of ["security", "style"]) {
    const argv = byManifest.get(p.manifests[track]);
    assert.ok(argv, `a run --manifest for ${track}`);
    const contextId = transitContextId(boardId, card.cardId, `Panel.${track}`);
    assert.equal(flagValue(argv, "--context"), contextId);
    assert.equal(flagValue(argv, "--workdir"), workspace);
    contexts.push(contextId);
  }
  assert.notEqual(contexts[0], contexts[1]);

  const messages = stub.receivedMessages();
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((m) => m.contextId).sort(), [...contexts].sort());
  for (const m of messages) {
    const track = m.contextId === contexts[0] ? "security" : "style";
    assert.match(m.text, new RegExp(`Do the ${track} work\\.`));
  }

  assert.equal(run.out.match(/^dispatched +card 1 {2}Panel\.(security|style) {2}ses_/gm)?.length, 2, run.out);
  assert.match(run.out, /^joining +card 1 {2}Panel\.(security|style) {2}ended; waiting for (security|style)$/m);
  assert.match(run.out, /^joined +card 1 {2}Panel {2}join all: security success; style success$/m);
  assert.match(run.out, /^advanced +card 1 {2}Panel {2}to Merge$/m);
  assert.match(run.out.trimEnd().split("\n").pop()!, /^quiet +2 dispatched, 1 advanced, 0 completed, 0 stalled, 1 joined$/);

  const board = await openBoard({ projectDir: p.dir });
  try {
    const now = await board.getCard(card.cardId);
    assert.deepEqual([now.stage, now.status], ["Merge", "idle"]);
    const reports = await board.listReports(card.cardId);
    assert.deepEqual(reports.map((r) => [r.track, r.visit, r.outcome]).sort(), [["security", 1, "success"], ["style", 1, "success"]]);
    assert.equal(await board.getLease(card.cardId, "Panel"), null);
  } finally {
    await board.close();
  }
});

test("tick: a card behind an unfinished dependency prints one waiting line with its one reason", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build" }] }, [
    { title: "Lay the foundation", stage: "Build" },
    { title: "Raise the walls", stage: "Build", dependsOn: [0] },
  ]);
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  const lines = tick.out.split("\n").filter((l) => l.startsWith("waiting"));
  assert.deepEqual(lines, [
    'waiting    card 2  Build  dependencies: 1 of 1 dependencies has not cleared Build; held by #1 "Lay the foundation" (Build); released when each has moved past Build',
  ]);
  assert.equal(stub.runCalls().length, 1);
});

/** A tool-report store directory for the stub's explain-scope row. */
function reportStoreDir(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-stub-reports-")));
}

test("tick: a run whose capsule reports blocked stalls with its summary, read from the store mur named, by the launched session", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build" }, { name: "Check" }] }, [{ title: "Needs creds", stage: "Build" }]);
  const hostPath = reportStoreDir();
  stub.setExplainScope(p.manifest, { stateStores: [{ artifact: "murmur/tool-report", store: "stub-agent", host_path: hostPath }] });
  stub.setRun(p.manifest, { report: reportFile(null, { outcome: "blocked", summary: "waiting on credentials from ops" }) });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);

  const [explain] = stub.explainScopeCalls();
  assert.deepEqual(explain, ["run", "--explain-scope", "--json", `--manifest=${p.manifest}`]);
  assert.equal(stub.runCalls().length, 1);
  const [message] = stub.receivedMessages();
  assert.match(tick.out, new RegExp(`^ended +card 1  Build  ${message.sessionId} exit 0  reported blocked$`, "m"));
  assert.match(tick.out, /^stalled +card 1 {2}Build {2}waiting on credentials from ops$/m);

  const board = await openBoard({ projectDir: p.dir });
  try {
    const card = p.cards[0];
    assert.equal((await board.getCard(card.cardId)).status, "stalled");
    const [item] = await board.needsHuman();
    assert.equal(item.reason, "waiting on credentials from ops");
    const lease = await board.getLease(card.cardId, "Build");
    const claimed = (await board.listEvents({ cardId: card.cardId })).find((e) => e.kind === "card-claimed")!;
    const report = (claimed.payload as { report: { sessionId: string; stateDir: string | null; problem: string | null } }).report;
    assert.equal(report.stateDir, hostPath);
    assert.equal(report.problem, null);
    assert.equal(report.sessionId, lease?.sessionId);
    assert.equal(report.sessionId, message.sessionId);
    const [row] = await board.listReports(card.cardId);
    assert.deepEqual([row.outcome, (row.extra as { source: string }).source], ["blocked", "report"]);
    assert.equal((row.extra as { report: { path: string } }).report.path, path.join(hostPath, "reports", `${message.sessionId}.json`));
  } finally {
    await board.close();
  }
});

const LEAD = "local/demo-lead@0.1.0";
/** The session id the stub's formation readiness line gives its entry member. */
const LEAD_SESSION = "ses_e1ead0000000000000000000000000";

/** A Panel roster stage, then Done; the stub names `hostPath` as the panel lead's tool-report store. */
async function panelProject(title: string, report: object, spec: Partial<RunProjectSpec> = {}) {
  const p = await project(
    { workspace: "none", stages: [{ name: "Panel", roster: { path: "../../rosters/panel" } }, { name: "Done", roster: null }], ...spec },
    [{ title, stage: "Panel" }],
  );
  const rosterDir = path.join(p.dir, "rosters", "panel");
  const hostPath = reportStoreDir();
  stub!.setDoctor(rosterDir, { exit: 0, stdout: READY });
  stub!.setExplainScope(LEAD, { stateStores: [{ artifact: "local/tool-report", store: "demo-lead", host_path: hostPath }] });
  stub!.setRun(rosterDir, { sessionId: LEAD_SESSION, name: "demo-lead", reportScope: LEAD, report });
  return { ...p, rosterDir, hostPath };
}

test("tick: a formation whose lead reports blocked stalls with the lead's summary, read from the store mur names for the entry member", async () => {
  stub = installMurStub();
  const p = await panelProject("Discuss the plan", reportFile(null, { outcome: "blocked", summary: "Blocked by marker." }));
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);

  const [explain, ...more] = stub.explainScopeCalls();
  assert.equal(more.length, 0);
  assert.ok(explain.includes("--capsule=local/demo-lead"), explain.join(" "));
  assert.ok(explain.includes("--capsule-version=0.1.0"), explain.join(" "));
  assert.equal(flagValue(explain, "--workdir"), p.rosterDir);
  assert.match(tick.out, /^ended +card 1 {2}Panel {2}frm_[0-9a-f]+ exit 0 {2}reported blocked$/m);
  assert.match(tick.out, /^stalled +card 1 {2}Panel {2}Blocked by marker\.$/m);

  const board = await openBoard({ projectDir: p.dir });
  try {
    const card = p.cards[0];
    const now = await board.getCard(card.cardId);
    assert.deepEqual([now.stage, now.status], ["Panel", "stalled"]);
    const [item] = await board.needsHuman();
    assert.equal(item.reason, "Blocked by marker.");
    // A formation's lease holds its formation id; the entry member's session is in the claim.
    const lease = await board.getLease(card.cardId, "Panel");
    assert.match(lease!.formationId!, /^frm_[0-9a-f]{32}$/);
    const claimed = (await board.listEvents({ cardId: card.cardId })).find((e) => e.kind === "card-claimed")!;
    assert.deepEqual((claimed.payload as { report: unknown }).report, { sessionId: LEAD_SESSION, stateDir: p.hostPath, problem: null });
    const [row, ...rows] = await board.listReports(card.cardId);
    assert.equal(rows.length, 0);
    assert.equal(row.outcome, "blocked");
    assert.equal((row.extra as { source: string }).source, "report");
    assert.equal(row.formationId, lease!.formationId);
    assert.equal((row.extra as { report: { path: string } }).report.path, path.join(p.hostPath, "reports", `${LEAD_SESSION}.json`));
  } finally {
    await board.close();
  }
});

test("tick: a formation whose lead reports success advances with its deliverable and note attached", async () => {
  stub = installMurStub();
  const p = await panelProject(
    "Answer the question",
    reportFile(null, {
      outcome: "success",
      summary: "worker said: yes",
      deliverables: [{ name: "answer", kind: "draft", uri: "file:///tmp/answer.md" }],
      notes_for: [{ stage: "Done", body: "ship it" }],
    }),
    { deliverableKinds: ["draft"] },
  );
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  assert.match(tick.out, /exit 0 {2}reported success$/m);

  const board = await openBoard({ projectDir: p.dir });
  try {
    const card = p.cards[0];
    const now = await board.getCard(card.cardId);
    assert.deepEqual([now.stage, now.status], ["Done", "idle"]);
    const [row] = await board.listReports(card.cardId, { stage: "Panel" });
    assert.equal((row.extra as { source: string }).source, "report");
    assert.equal(row.summary, "worker said: yes");
    const deliverables = await board.listDeliverables(card.cardId);
    assert.deepEqual(deliverables.map((d) => [d.name, d.kind, d.producedBy]), [["answer", "draft", "Panel"]]);
    const notes = await board.listStageNotes(card.cardId);
    assert.deepEqual(notes.map((n) => [n.stage, n.originStage, n.body]), [["Done", "Panel", "ship it"]]);
  } finally {
    await board.close();
  }
});

test("tick: a reported success completes the card with its deliverable attached", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build" }] }, [{ title: "Write notes", stage: "Build" }]);
  const hostPath = reportStoreDir();
  stub.setExplainScope(p.manifest, { stateStores: [{ artifact: "local/tool-report", store: "notes", host_path: hostPath }] });
  stub.setRun(p.manifest, {
    report: reportFile(null, { outcome: "success", summary: "Notes written.", deliverables: [{ name: "notes", kind: "notes", uri: "notes.md" }] }),
  });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  assert.match(tick.out, /exit 0 {2}reported success$/m);
  assert.match(tick.out, /^completed +card 1 {2}Build {2}complete$/m);
  const board = await openBoard({ projectDir: p.dir });
  try {
    const deliverables = await board.listDeliverables(p.cards[0].cardId);
    assert.deepEqual(deliverables.map((d) => [d.name, d.kind, d.uri, d.producedBy]), [["notes", "notes", "notes.md", "Build"]]);
  } finally {
    await board.close();
  }
});

test("tick: a manifest with no tool-report store completes on exit 0, and the record says the exit code decided", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build" }] }, [{ title: "No reports", stage: "Build" }]);
  stub.setExplainScope(p.manifest, { stateStores: [{ artifact: "murmur/tool-memory", store: "mem", host_path: reportStoreDir() }] });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  assert.match(tick.out, /exit 0 {2}no report; exit code decides$/m);
  const board = await openBoard({ projectDir: p.dir });
  try {
    const card = p.cards[0];
    assert.equal((await board.getCard(card.cardId)).status, "complete");
    const [row] = await board.listReports(card.cardId);
    assert.equal((row.extra as { source: string }).source, "exit-code");
    const claimed = (await board.listEvents({ cardId: card.cardId })).find((e) => e.kind === "card-claimed")!;
    const report = (claimed.payload as { report: { stateDir: string | null; problem: string } }).report;
    assert.equal(report.stateDir, null);
    assert.match(report.problem, /^No report store for .*: no tool-report entry declares capabilities\.state/);
  } finally {
    await board.close();
  }
});

const INSTALLED = { capsule: "local/stub-agent", version: "0.1.0" } as const;
const INSTALLED_KEY = "local/stub-agent@0.1.0";

/** A project whose Build stage runs the installed stub agent, admitted by the stub's doctor. */
async function installedProject(stub: InstalledMurStub, build: { timeoutSecs?: number } = {}) {
  stub.setDoctor(INSTALLED_KEY, { exit: 0, stdout: READY });
  return project({ stages: [{ name: "Build", roster: INSTALLED, ...build }, { name: "Done", roster: null }] }, [
    { title: "Teach the dog to fetch", stage: "Build" },
  ]);
}

async function cardEvents(projectDir: string, cardId: string) {
  const board = await openBoard({ projectDir });
  try {
    return await board.listEvents({ cardId });
  } finally {
    await board.close();
  }
}

test("run: an installed capsule gets --capsule and --capsule-version, its workspace, context id and deadline, then its briefing over A2A", async () => {
  stub = installMurStub();
  const p = await installedProject(stub);
  const card = p.cards[0];
  const run = await nexus(["run", "--project", p.dir], p.dir);
  assert.equal(run.code, 0, run.out + run.err);

  const [argv, ...more] = stub.runCalls();
  assert.equal(more.length, 0);
  const workspace = path.join(p.workspaceRoot, card.cardId);
  const contextId = transitContextId(p.boardId, card.cardId, "Build");
  assert.ok(argv.includes("--json"));
  assert.equal(flagValue(argv, "--capsule"), "local/stub-agent");
  assert.equal(flagValue(argv, "--capsule-version"), "0.1.0");
  assert.equal(flagValue(argv, "--manifest"), undefined);
  assert.equal(flagValue(argv, "--workdir"), workspace);
  assert.equal(flagValue(argv, "--context"), contextId);
  assert.equal(flagValue(argv, "--deadline"), "300");

  const messages = stub.receivedMessages();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].contextId, contextId);
  assert.match(messages[0].text, /Card 1: Teach the dog to fetch/);

  const events = await cardEvents(p.dir, card.cardId);
  assert.deepEqual(events.slice(0, 3).map((e) => e.kind), ["capsule-starting", "capsule-spawned", "card-claimed"]);
  const [starting, spawned] = events;
  assert.deepEqual(starting.payload, { track: "Build", fence: 1, visit: 1, capsule: "local/stub-agent", version: "0.1.0", model: null, modelFrom: null, effort: null, effortFrom: null, thinking: null, thinkingFrom: null });
  const { startedAt, readyAt, launchMs, sessions, ...ready } = spawned.payload as Record<string, unknown>;
  assert.deepEqual(ready, { track: "Build", fence: 1, sessionId: messages[0].sessionId, capsule: "local/stub-agent", version: "0.1.0", model: null, modelFrom: null, effort: null, effortFrom: null, thinking: null, thinkingFrom: null });
  // `ps --json` lists nothing here, so the records directory is not known; the run still advances.
  assert.deepEqual(sessions, [
    { member: null, entry: true, sessionId: messages[0].sessionId, recordsDir: null, workdirRoot: workspace, capsule: "stub-capsule", version: "0.1.0" },
  ]);
  assert.ok(typeof startedAt === "number" && typeof readyAt === "number" && typeof launchMs === "number", JSON.stringify(spawned.payload));
  assert.equal(launchMs, readyAt - startedAt);
  // The ready mark is read before the briefing reaches the door.
  assert.ok(starting.at <= startedAt && startedAt <= readyAt && readyAt <= messages[0].at, JSON.stringify({ starting: starting.at, startedAt, readyAt, sent: messages[0].at }));
  assert.match(run.out, /^dispatched +card 1 {2}Build {2}ses_\S+ {2}started \d\d:\d\d:\d\d\.\d{3} UTC {2}launch \d+\.\d\ds {2}fence 1 {2}deadline 300s \(mur\)/m);
  assert.doesNotMatch(run.out, /^skipped/m);
  assert.match(run.out, /^advanced +card 1 {2}Build {2}to Done$/m);
});

test("tick: an installed capsule reporting blocked stalls with its summary, read from the store mur names for it", async () => {
  stub = installMurStub();
  const p = await installedProject(stub);
  const card = p.cards[0];
  const hostPath = reportStoreDir();
  stub.setExplainScope(INSTALLED_KEY, { stateStores: [{ artifact: "local/tool-report", store: "stub-agent", host_path: hostPath }] });
  stub.setRun(INSTALLED_KEY, { report: reportFile(null, { outcome: "blocked", summary: "waiting on credentials from ops" }) });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);

  const workspace = path.join(p.workspaceRoot, card.cardId);
  const explains = stub.explainScopeCalls();
  assert.ok(explains.length >= 1);
  for (const argv of explains) {
    assert.equal(flagValue(argv, "--capsule"), "local/stub-agent");
    assert.equal(flagValue(argv, "--capsule-version"), "0.1.0");
    assert.equal(flagValue(argv, "--workdir"), workspace);
    assert.equal(flagValue(argv, "--manifest"), undefined);
  }
  assert.equal(flagValue(stub.runCalls()[0], "--workdir"), workspace);
  const [message] = stub.receivedMessages();
  assert.match(tick.out, new RegExp(`^ended +card 1  Build  ${message.sessionId} exit 0  reported blocked$`, "m"));
  assert.match(tick.out, /^stalled +card 1 {2}Build {2}waiting on credentials from ops$/m);

  const claimed = (await cardEvents(p.dir, card.cardId)).find((e) => e.kind === "card-claimed")!;
  const report = (claimed.payload as { report: { sessionId: string; stateDir: string | null; problem: string | null } }).report;
  assert.deepEqual(report, { sessionId: message.sessionId, stateDir: hostPath, problem: null });
  const board = await openBoard({ projectDir: p.dir });
  try {
    assert.equal((await board.getCard(card.cardId)).status, "stalled");
    const [row] = await board.listReports(card.cardId);
    assert.deepEqual([row.outcome, (row.extra as { source: string }).source], ["blocked", "report"]);
  } finally {
    await board.close();
  }
});

test("tick: an installed capsule reporting success completes the card with its deliverable attached", async () => {
  stub = installMurStub();
  stub.setDoctor(INSTALLED_KEY, { exit: 0, stdout: READY });
  const p = await project({ stages: [{ name: "Build", roster: INSTALLED }] }, [{ title: "Write notes", stage: "Build" }]);
  const hostPath = reportStoreDir();
  stub.setExplainScope(INSTALLED_KEY, { stateStores: [{ artifact: "local/tool-report", store: "notes", host_path: hostPath }] });
  stub.setRun(INSTALLED_KEY, {
    report: reportFile(null, { outcome: "success", summary: "Notes written.", deliverables: [{ name: "notes", kind: "notes", uri: "notes.md" }] }),
  });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  assert.match(tick.out, /exit 0 {2}reported success$/m);
  assert.match(tick.out, /^completed +card 1 {2}Build {2}complete$/m);
  const board = await openBoard({ projectDir: p.dir });
  try {
    const deliverables = await board.listDeliverables(p.cards[0].cardId);
    assert.deepEqual(deliverables.map((d) => [d.name, d.kind, d.uri, d.producedBy]), [["notes", "notes", "notes.md", "Build"]]);
  } finally {
    await board.close();
  }
});

test("tick: an installed capsule with no tool-report store completes on exit 0, and the record says the exit code decided", async () => {
  stub = installMurStub();
  stub.setDoctor(INSTALLED_KEY, { exit: 0, stdout: READY });
  const p = await project({ stages: [{ name: "Build", roster: INSTALLED }] }, [{ title: "No reports", stage: "Build" }]);
  stub.setExplainScope(INSTALLED_KEY, { stateStores: [{ artifact: "murmur/tool-memory", store: "mem", host_path: reportStoreDir() }] });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  assert.match(tick.out, /exit 0 {2}no report; exit code decides$/m);
  const board = await openBoard({ projectDir: p.dir });
  try {
    const card = p.cards[0];
    assert.equal((await board.getCard(card.cardId)).status, "complete");
    const [row] = await board.listReports(card.cardId);
    assert.equal((row.extra as { source: string }).source, "exit-code");
    const claimed = (await board.listEvents({ cardId: card.cardId })).find((e) => e.kind === "card-claimed")!;
    const report = (claimed.payload as { report: { stateDir: string | null; problem: string } }).report;
    assert.equal(report.stateDir, null);
    assert.ok(report.problem.includes("No report store for local/stub-agent@0.1.0"), report.problem);
  } finally {
    await board.close();
  }
});

test("deadline: an installed capsule mur refuses a deadline for is relaunched once without one, and transit sends SIGTERM at it", async () => {
  stub = installMurStub();
  const p = await installedProject(stub, { timeoutSecs: 1 });
  stub.setRun(INSTALLED_KEY, { noInference: true, delayMs: 5000 });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  const calls = stub.runCalls();
  assert.equal(calls.length, 2);
  assert.equal(flagValue(calls[0], "--deadline"), "1");
  assert.equal(flagValue(calls[1], "--deadline"), undefined);
  assert.equal(flagValue(calls[1], "--capsule"), "local/stub-agent");
  assert.match(tick.out, /^dispatched .*deadline 1s \(transit\)/m);
  const signals = stub.runSignals();
  assert.equal(signals.length, 1);
  assert.equal(signals[0].signal, "SIGTERM");
  const stalled = (await cardEvents(p.dir, p.cards[0].cardId)).find((e) => e.kind === "card-stalled");
  assert.match((stalled?.payload as { reason: string }).reason, /stopped by transit at its 1s deadline/);
});

test("tick: an installed capsule mur cannot find stalls with mur's E-RUN-008 line and is launched once", async () => {
  stub = installMurStub();
  const p = await installedProject(stub);
  stub.setRun(INSTALLED_KEY, { refuse: "error[E-RUN-008]: capsule 'local/stub-agent@0.1.0' is not installed: run mur install" });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  assert.equal(stub.runCalls().length, 1);
  const stalled = (await cardEvents(p.dir, p.cards[0].cardId)).find((e) => e.kind === "card-stalled");
  const reason = (stalled?.payload as { reason: string }).reason;
  assert.ok(reason.startsWith("the run did not start:"), reason);
  assert.ok(reason.includes("error[E-RUN-008]"), reason);
});

test("tick: an effort word the driver does not take stalls with mur's E-RUN-070 line; the copy is what mur was given (6a489f68)", async () => {
  stub = installMurStub();
  const p = makeTracksProject({
    manifests: ["writer"],
    stages: [
      { name: "Check", executor: rosterExec("writer", { effort: "turbo" }), advance_on: "executor_success" },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  });
  const seededBoard = await openBoard({ projectDir: p.dir });
  const [card] = await seedCards(seededBoard, [{ title: "Think hard", stage: "Check" }]);
  await seededBoard.close();
  const original = p.manifests.writer;
  const text = fs.readFileSync(original, "utf8");
  const copy = modelManifestPath(original, applyInferenceOverride(text, { model: null, effort: "turbo", thinking: null }).text);
  // The shape of mur's own refusal (murmur's diagnostics reference, E-RUN-070); nexus passes it through unparsed.
  const line = "error[E-RUN-070]: inference.effort is 'turbo', which driver murmur/driver-stub@0.1.0 does not take for model 'stub'; it takes: low, high";
  stub.setRun(copy, { refuse: line });

  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  const calls = stub.runCalls();
  assert.equal(calls.length, 1);
  assert.equal(flagValue(calls[0], "--manifest"), copy);
  assert.equal(fs.readFileSync(copy, "utf8").includes("effort: turbo"), true);
  assert.equal(fs.readFileSync(original, "utf8"), text, "the original is never written");

  const events = await cardEvents(p.dir, card.cardId);
  const stalled = events.find((e) => e.kind === "card-stalled");
  const reason = (stalled?.payload as { reason: string }).reason;
  assert.ok(reason.startsWith("the run did not start:"), reason);
  assert.ok(reason.includes("error[E-RUN-070]: inference.effort is 'turbo'"), reason);
  const starting = events.find((e) => e.kind === "capsule-starting");
  const payload = starting?.payload as Record<string, unknown>;
  assert.deepEqual(
    [payload.model, payload.modelFrom, payload.effort, payload.effortFrom, payload.thinking, payload.thinkingFrom, payload.modelManifest],
    ["stub", "manifest", "turbo", "preset", null, null, copy],
  );
  fs.rmSync(p.dir, { recursive: true, force: true });
  fs.rmSync(p.workspaceRoot, { recursive: true, force: true });
});

// ── 9ec3df39: the sessions a run started, recorded at launch ───────────────

const WORKER_A = "ses_a0000000000000000000000000000a";
const WORKER_B = "ses_b0000000000000000000000000000b";

function psCalls(s: InstalledMurStub, from = 0): number {
  return s.calls().slice(from).filter((argv) => argv[0] === "ps").length;
}

/** A records directory with an empty trace.jsonl, as mur would have named it. */
function recordsDir(name: string): string {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-trace-records-")), name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "trace.jsonl"), "");
  return dir;
}

/** The stub's roster run for `rosterDir` names peers worker-a and worker-b, and ps lists them with their records directories. */
function teamRun(s: InstalledMurStub, rosterDir: string): { a: string; b: string } {
  const a = recordsDir(WORKER_A);
  const b = recordsDir(WORKER_B);
  s.setRun(rosterDir, {
    sessionId: LEAD_SESSION,
    peers: [
      { name: "worker-a", sessionId: WORKER_A, workdir: "/frm/worker-a" },
      { name: "worker-b", sessionId: WORKER_B, workdir: "/frm/worker-b" },
    ],
  });
  s.setRunning([
    runningCapsule({ session_id: WORKER_A, records_dir: a, capsule_name: "demo-worker", capsule_version: "0.2.0" }),
    runningCapsule({ session_id: WORKER_B, records_dir: b, capsule_name: "demo-worker", capsule_version: "0.2.0" }),
  ]);
  return { a, b };
}

test("tick: a team stage records its lead and both workers on formation-start", async () => {
  stub = installMurStub();
  const p = await project(
    { workspace: "none", stages: [{ name: "Panel", roster: { path: "../../rosters/panel" } }, { name: "Done", roster: null }] },
    [{ title: "Review as a team", stage: "Panel" }],
  );
  const rosterDir = path.join(p.dir, "rosters", "panel");
  stub.setDoctor(rosterDir, { exit: 0, stdout: READY });
  const dirs = teamRun(stub, rosterDir);
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);

  const events = await cardEvents(p.dir, p.cards[0].cardId);
  const start = events.find((e) => e.kind === "formation-start")!;
  const sessions = (start.payload as { sessions: unknown[] }).sessions;
  assert.deepEqual(sessions, [
    { member: "lead", entry: true, sessionId: LEAD_SESSION, recordsDir: `/nowhere/${LEAD_SESSION}`, workdirRoot: rosterDir, capsule: "stub-capsule", version: "0.1.0" },
    { member: "worker-a", entry: false, sessionId: WORKER_A, recordsDir: dirs.a, workdirRoot: "/frm/worker-a", capsule: "demo-worker", version: "0.2.0" },
    { member: "worker-b", entry: false, sessionId: WORKER_B, recordsDir: dirs.b, workdirRoot: "/frm/worker-b", capsule: "demo-worker", version: "0.2.0" },
  ]);

});

test("launchFormation: one ps --json read gives the peers' records directories; none without peers; a refused read leaves them null", async () => {
  stub = installMurStub();
  const p = makeRunProject({ workspace: "none", stages: [{ name: "Panel", roster: { path: "../../rosters/panel" } }] });
  const rosterDir = path.join(p.dir, "rosters", "panel");
  const briefingFile = path.join(p.dir, "briefing.md");
  fs.writeFileSync(briefingFile, "go");
  const dirs = teamRun(stub, rosterDir);
  let from = stub.calls().length;
  const team = await sdkRunLauncher().launchFormation({ rosterDir, deadlineSecs: 30, briefingFile });
  assert.equal(psCalls(stub, from), 1);
  assert.deepEqual(team.sessions.map((s) => [s.member, s.recordsDir]), [["lead", `/nowhere/${LEAD_SESSION}`], ["worker-a", dirs.a], ["worker-b", dirs.b]]);
  await team.ended;

  stub.setRun(rosterDir, { sessionId: LEAD_SESSION });
  from = stub.calls().length;
  const alone = await sdkRunLauncher().launchFormation({ rosterDir, deadlineSecs: 30, briefingFile });
  assert.equal(psCalls(stub, from), 0, "a team with no peers reads no listing");
  assert.equal(alone.sessions.length, 1);
  await alone.ended;
  stub.restore();

  stub = installMurStub({ commands: { ps: { exit: 1, stderr: "error[E-RUN-099]: cannot list\n" } } });
  teamRun(stub, rosterDir);
  const refused = await sdkRunLauncher().launchFormation({ rosterDir, deadlineSecs: 30, briefingFile });
  assert.deepEqual(
    refused.sessions.map((s) => [s.member, s.recordsDir, s.capsule, s.version, s.workdirRoot]),
    [
      ["lead", `/nowhere/${LEAD_SESSION}`, "stub-capsule", "0.1.0", rosterDir],
      ["worker-a", null, null, null, "/frm/worker-a"],
      ["worker-b", null, null, null, "/frm/worker-b"],
    ],
  );
  await refused.ended;
});

test("launchSingle: a manifest or installed capsule's one session takes its records directory from the ps read the briefing already makes", async () => {
  const s = installMurStub();
  stub = s;
  const p = makeRunProject({ stages: [{ name: "Build" }] });
  const records = recordsDir("ses_single");
  const sessionId = "ses_51000000000000000000000000000e";
  s.setRunning([runningCapsule({ session_id: sessionId, records_dir: records })]);
  const targets: [string, { manifestPath: string } | { installed: { name: string; version: string } }][] = [
    [p.manifest!, { manifestPath: p.manifest! }],
    [INSTALLED_KEY, { installed: { name: "local/stub-agent", version: "0.1.0" } }],
  ];
  for (const [key, target] of targets) {
    s.setRun(key, { sessionId });
    const from: number = s.calls().length;
    const launched = await sdkRunLauncher().launchSingle({ ...target, workdir: p.dir, contextId: "ctx_1", deadlineSecs: 30, briefing: "hi" });
    // As many as before sessions were recorded: the SDK's own read after spawning, and the briefing's.
    assert.equal(psCalls(s, from), 2);
    assert.deepEqual(launched.sessions, [
      { member: null, entry: true, sessionId, recordsDir: records, workdirRoot: p.dir, capsule: "stub-capsule", version: "0.1.0" },
    ]);
    await launched.ended;
  }
});

test("tick: a manifest stage records its session with the records directory ps names; a script run records no sessions key", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build" }, { name: "Check", script: { apply: "true" } }, { name: "Done", roster: null }] }, [
    { title: "Records", stage: "Build" },
  ]);
  const records = recordsDir("ses_build");
  const sessionId = "ses_b1000000000000000000000000000d";
  stub.setRun(p.manifest, { sessionId });
  stub.setRunning([runningCapsule({ session_id: sessionId, records_dir: records })]);
  const run = await nexus(["run", "--project", p.dir], p.dir);
  assert.equal(run.code, 0, run.out + run.err);
  const events = await cardEvents(p.dir, p.cards[0].cardId);
  const spawned = events.find((e) => e.kind === "capsule-spawned")!;
  assert.deepEqual((spawned.payload as { sessions: unknown }).sessions, [
    { member: null, entry: true, sessionId, recordsDir: records, workdirRoot: path.join(p.workspaceRoot, p.cards[0].cardId), capsule: "stub-capsule", version: "0.1.0" },
  ]);
  const script = events.find((e) => e.kind === "script-started")!;
  assert.equal("sessions" in (script.payload as object), false);
});
