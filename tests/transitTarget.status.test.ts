// f19c466b S6: `target status` reads a provisioned board and writes nothing: its stages in
// preset order (archived cards left out), what needs a person exactly as `status --json`
// gives it, the board's spend summed from run traces, the daemon and the operator, the cap,
// and the last provision's hand-over. An unknown id refuses with no-board.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { boardPaths } from "../src/transit/board/paths.js";
import { boundCapsules } from "../src/transit/readiness/index.js";
import { MISSING_ARTIFACT_FINDING } from "./fixtures/murDoctorJson.js";
import { cli } from "./support/intervene.js";
import { installMurStub } from "./support/murStub.js";
import { doltLog } from "./support/transitBoard.js";
import { dmn, loadTestPreset, seedCards } from "./support/transitRun.js";
import { capsulePackage, fakeDaemon, makeTargetLibrary, runTarget, writePackage } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-status-")));
const MACHINE_DIR = path.join(TMP, "machine");
fs.mkdirSync(MACHINE_DIR);
const MACHINE_FILE = path.join(MACHINE_DIR, "machine.sqlite");
const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
process.env.NEXUS_TRANSIT_MACHINE_FILE = MACHINE_FILE;
const LIBRARY = makeTargetLibrary(TMP);
after(() => {
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
  fs.rmSync(TMP, { recursive: true, force: true });
});

const T = 1_790_000_000_000;
const NOW = T + 60_000;
const daemon = fakeDaemon(4800);
const io = { cwd: TMP, machineFile: MACHINE_FILE, presetLibrary: LIBRARY, hostName: "host-st", now: () => NOW, target: { ...daemon.io } };
const PROJECT = path.join(MACHINE_DIR, "boards", "st-1");

const line = (event_type: string, at: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ event_type, event_id: `e${at}`, parent_id: null, session_id: "ses_s", timestamp: T + at, ...extra });

test("status reports stages, what needs a person, spend, and the daemon and operator", async () => {
  const provisioned = await runTarget(["provision", "local", "--board", "st-1", "--preset", "demo", "--max-cards", "5"], io);
  assert.equal(provisioned.code, 0, provisioned.out + provisioned.err);

  // A run whose trace sums to 1000 in and 200 out.
  const records = path.join(TMP, "records", "ses_s");
  fs.mkdirSync(records, { recursive: true });
  fs.writeFileSync(
    path.join(records, "trace.jsonl"),
    [
      line("session_start", 0),
      line("inference", 1000, { input_tokens: 1000, output_tokens: 200 }),
      line("session_end", 2000, { total_input_tokens: 1000, total_output_tokens: 200, duration_ms: 2000, exit_status: "success" }),
    ].join("\n") + "\n",
  );
  const board = await openBoard({ projectDir: PROJECT, mustExist: true, clock: () => T });
  try {
    const [idle, stalled] = await seedCards(board, [
      { title: "idle at Build", stage: "Build" },
      { title: "stalled at Build", stage: "Build" },
      { title: "to archive", stage: "Backlog" },
    ]);
    await board.write((tx) => {
      tx.appendEvent({
        cardId: idle!.cardId,
        kind: "capsule-spawned",
        payload: { track: "Build", fence: 1, sessionId: "ses_s", startedAt: T, sessions: [{ member: null, entry: true, sessionId: "ses_s", recordsDir: records, workdirRoot: "/ws", capsule: "local/a", version: "0.1.0" }] },
      });
      tx.appendEvent({ cardId: idle!.cardId, kind: "capsule-done", payload: { track: "Build", fence: 1, sessionId: "ses_s", endedAt: T + 2000 } });
      tx.setCardStatus(stalled!.cardId, "stalled");
      tx.appendEvent({ cardId: stalled!.cardId, kind: "card-stalled", needsHuman: true, reason: "card-stalled: a person decides" });
    });
  } finally {
    await board.close();
  }
  const archived = await cli(TMP, ["archive", "3", "--yes", "--project", PROJECT]);
  assert.equal(archived.code, 0, archived.err + archived.out);

  const contentFile = boardPaths(PROJECT).contentFile;
  const head = doltLog(contentFile)[0].hash;
  const r = await runTarget(["status", "local", "--board", "st-1"], io);
  assert.equal(r.code, 0, r.out + r.err);
  const doc = r.doc;
  assert.equal(doc.verb, "status");
  assert.equal(doc.state, "ready");
  assert.deepEqual(doc.changes, []);
  assert.deepEqual(doc.stages, [
    { stage: "Backlog", cards: 0, idle: 0, running: 0, awaiting: 0, stalled: 0 },
    { stage: "Build", cards: 2, idle: 1, running: 0, awaiting: 0, stalled: 1 },
    { stage: "Done", cards: 0, idle: 0, running: 0, awaiting: 0, stalled: 0 },
  ]);

  const status = await cli(TMP, ["status", "--json", "--project", PROJECT], { now: () => NOW });
  assert.equal(status.code, 0, status.err);
  assert.deepEqual(doc.needsYou, JSON.parse(status.out).needsYou);
  assert.equal(doc.needsYou.needs.length, 1);

  assert.equal(doc.spend.inputTokens, 1000);
  assert.equal(doc.spend.outputTokens, 200);
  assert.equal(doc.spend.runs, 1);
  assert.equal(doc.spend.notCounted, 0);
  assert.deepEqual(doc.daemon, { running: true, pid: 4800, env: [], group: null });
  assert.deepEqual(doc.operator, { requested: false, state: "not-requested", running: false, name: null, door: null });
  assert.deepEqual(doc.cap, { maxCards: 5, maxTokens: null, cardsStarted: 0, tokensUsed: 1200, held: 0 });
  assert.deepEqual(doc.lastProvision.handOver, provisioned.doc.handOver);
  assert.deepEqual(doc.lastProvision.readiness, provisioned.doc.readiness);
  assert.equal(typeof doc.lastProvision.at, "number");
  assert.equal(doc.readiness, null);

  assert.equal(doltLog(contentFile)[0].hash, head, "status writes nothing");

  // A dead daemon reads as not running.
  daemon.stop(PROJECT);
  const dead = await runTarget(["status", "local", "--board", "st-1"], io);
  assert.deepEqual(dead.doc.daemon, { running: false, pid: null, env: null, group: null });
});

test("a refused capsule stage is in needsYou and leaves state alone", async () => {
  writePackage(LIBRARY, "agent", capsulePackage("agent", []));
  const stub = installMurStub({ murVersion: "99.0.0" });
  try {
    const provisioned = await runTarget(["provision", "local", "--board", "st-2", "--preset", "agent"], { ...io, presetInstall: { run: async () => ({ exit: 0, stdout: "", stderr: "" }) } });
    assert.equal(provisioned.code, 0, provisioned.out + provisioned.err);
    assert.equal(provisioned.doc.state, "ready", JSON.stringify(provisioned.doc.handOver));
    const project = path.join(MACHINE_DIR, "boards", "st-2");
    const status = async () => (await runTarget(["status", "local", "--board", "st-2"], io)).doc;
    const before = await status();
    assert.deepEqual(before.needsYou, { needs: [], notComputed: null });

    const board = await openBoard({ projectDir: project, mustExist: true, clock: () => T });
    try {
      await seedCards(board, [{ title: "at Work", stage: "Work" }]);
      const preset = await loadTestPreset(path.join(project, ".nexus", "transit", "preset.yaml"));
      const [capsule] = boundCapsules(preset, project);
      await board.recordStageReadiness(
        [{ address: "Work", stage: "Work", track: null, host: "host-st", verdict: "refused", capsule: capsule.label, errors: [MISSING_ARTIFACT_FINDING], warnings: 0, reason: null }],
        dmn(1),
      );
    } finally {
      await board.close();
    }
    const calls = stub.calls().length;
    const doc = await status();
    assert.equal(doc.state, "ready");
    assert.deepEqual(doc.needsYou.needs.map((n: any) => [n.kind, n.card, n.unready.stages.map((s: any) => [s.address, s.cards.length])]), [["unready", null, [["Work", 1]]]]);
    const needs = await cli(TMP, ["needs", "--json", "--project", project], { now: () => NOW });
    assert.deepEqual(doc.needsYou, JSON.parse(needs.out));
    assert.equal(stub.calls().length, calls, "status and needs ran no mur");
  } finally {
    stub.restore();
  }
});

test("status of an unknown id refuses with no-board", async () => {
  const r = await runTarget(["status", "local", "--board", "nope"], io);
  assert.equal(r.code, 1);
  assert.equal(r.doc.error.code, "no-board");
  assert.match(r.doc.error.message, /no board nope on target local/);
  assert.ok(!fs.existsSync(path.join(MACHINE_DIR, "boards", "nope")), "status makes no folder");
});
