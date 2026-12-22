// `nexus transit show`: the card's header and its run block, each line exactly; the
// machine read and the probe faked; then through runTransitCli on a real board.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";

import { MurBinaryNotFoundError } from "murmur-sdk-ts";

import type { CapsuleRecord, Formation, FormationMember, MachineCapsules } from "../src/capsuleRegistry.js";
import type { MemberState } from "../src/memberStates.js";
import { murCannotListLines } from "../src/murCannotList.js";
import { openBoard, type Card, type Report } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import { createTickEngine } from "../src/transit/run/index.js";
import type { CardRun } from "../src/transit/session/cardRun.js";
import { offersResume } from "../src/transit/session/resume.js";
import { cleanText, formatCardRun, readCardRunStatus, type CardRunStatus } from "../src/transit/session/status.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { fakeClock, makeProject } from "./support/transitBoard.js";
import { dispatchedScript, dmn, loadTestPreset, makeRunProject, seedCards, THREADED_AGENT_MANIFEST } from "./support/transitRun.js";
import { cli } from "./support/intervene.js";
import { stopScriptGroup } from "../src/transit/run/index.js";

const FRM = formationId("e");
const ENDED_NOTE = "Ended members are the ones mur found; a member that left no record or trace where mur looks is not shown.";

function card(over: Partial<Card> = {}): Card {
  return {
    cardId: "crd_x",
    boardId: "brd_x",
    number: 12,
    title: "Teach the dog to sit",
    stage: "Build",
    status: "idle",
    position: 0,
    epic: null,
    legacyId: null,
    archivedAt: null,
    createdAt: 0,
    updatedAt: 0,
    dependsOn: [],
    touches: [],
    running: true,
    ...over,
  };
}
const NO_TIMING = { startedAt: null, readyAt: null, endedAt: null };
const NOW = 1_790_000_000_000;
const noHint = () => false;
const sesRun = (over: Partial<CardRun> = {}): CardRun => ({
  address: "Build",
  live: true,
  id: { kind: "session", sessionId: "ses_one" },
  acquiredAt: 1,
  workspace: null,
  output: null,
  contextId: null,
  timing: NO_TIMING,
  model: null,
  modelFrom: null,
  effort: null,
  effortFrom: null,
  thinking: null,
  thinkingFrom: null,
  entrySessionId: null,
  ...over,
});
const frmRun = (over: Partial<CardRun> = {}) => sesRun({ id: { kind: "formation", formationId: FRM }, ...over });

function member(name: string, entry = false): FormationMember {
  return { name, status: "running", record: capsuleRecord({ sessionId: `ses_${name}`, formationId: FRM, formationMember: name, formationEntry: entry }) };
}
const worker = member("worker");
const lead = member("lead", true);
const team: Formation = {
  formationId: FRM,
  // mur's order: by name, so the lead is not first.
  members: [lead, worker].sort((a, b) => (a.name! < b.name! ? 1 : -1)),
  ended: { members: [{ name: "critic", sessionId: "ses_critic", reason: "its session recorded its end" }], unreadableRoots: 0 },
};
const teamStates = new Map<string, MemberState>([
  ["ses_lead", { kind: "working", tasks: 1 }],
  ["ses_worker", { kind: "waiting", tasks: 1 }],
]);

const HEADER = ["card 12  Teach the dog to sit", "stage    Build · idle · running"];

test("formatCardRun gives every line of the run block exactly", () => {
  const cases: [CardRunStatus[], string[]][] = [
    [[{ run: sesRun(), kind: "capsule", state: { kind: "working", tasks: 1 } }], ["run      Build · session ses_one · working · launch not recorded"]],
    [[{ run: sesRun(), kind: "capsule", state: "unlisted" }], ["run      Build · session ses_one · not listed by mur: it has ended · launch not recorded"]],
    [[{ run: sesRun({ live: false }), kind: "stopped" }], ["run      Build · session ses_one · stopped · launch not recorded"]],
    [
      [{ run: frmRun(), kind: "team", formation: team, states: teamStates }],
      [
        `run      Build · team ${FRM} · 1 working · 1 waiting for input · 1 ended · launch not recorded`,
        "  lead (lead)  working            ses_lead",
        "  worker       waiting for input  ses_worker",
        "  critic       ended              ses_critic  its session recorded its end",
        `  ${ENDED_NOTE}`,
      ],
    ],
    [[{ run: frmRun(), kind: "team-gone" }], [`run      Build · team ${FRM} · not running on this machine · launch not recorded`]],
    [[{ run: sesRun({ id: null }), kind: "starting" }], ["run      Build · starting: its run has not launched yet"]],
    [[], ["run      none at Build"]],
    [
      [{ run: frmRun(), kind: "unknown", lines: ["There is no mur on $PATH.", "  PATH=x"] }],
      [`run      Build · team ${FRM} · members unknown: mur cannot list the capsules on this machine · launch not recorded`, "  There is no mur on $PATH.", "    PATH=x"],
    ],
    [
      [
        { run: sesRun({ address: "Build.a" }), kind: "capsule", state: { kind: "idle" } },
        { run: sesRun({ address: "Build.b", id: { kind: "session", sessionId: "ses_two" } }), kind: "capsule", state: { kind: "working", tasks: 2 } },
      ],
      ["run      Build.a · session ses_one · idle · launch not recorded", "run      Build.b · session ses_two · working on 2 tasks · launch not recorded"],
    ],
  ];
  for (const [statuses, lines] of cases) assert.deepEqual(formatCardRun(card(), statuses, noHint, NOW), [...HEADER, ...lines]);
  assert.deepEqual(formatCardRun(card({ running: false, status: "stalled" }), [], noHint, NOW).slice(1, 2), ["stage    Build · stalled"]);
  // S7: the stopped line names nexus transit resume only where the predicate holds for its run.
  const stopped: CardRunStatus[] = [{ run: sesRun({ live: false }), kind: "stopped" }];
  assert.deepEqual(formatCardRun(card(), stopped, () => true, NOW).slice(2), ["run      Build · session ses_one · stopped (nexus transit resume 12) · launch not recorded"]);
  assert.deepEqual(formatCardRun(card(), stopped, () => false, NOW).slice(2), ["run      Build · session ses_one · stopped · launch not recorded"]);
  // Only a stopped run asks it.
  const asked: CardRun[] = [];
  formatCardRun(card(), [{ run: sesRun(), kind: "capsule", state: { kind: "idle" } }, ...stopped], (run) => (asked.push(run), true), NOW);
  assert.deepEqual(asked, [stopped[0].run]);
});

test("S6: a launched run's first line ends with its launch time and how long it ran or has been running", () => {
  const t = NOW - 600_000;
  const recorded = { startedAt: t, readyAt: t + 420, endedAt: t + 420 + 252_000 };
  const line = (status: CardRunStatus, now = NOW) => formatCardRun(card(), [status], noHint, now).slice(2);
  assert.deepEqual(line({ run: sesRun({ live: false, timing: recorded }), kind: "stopped" }), [
    "run      Build · session ses_one · stopped · launch 0.42s · ran 4m12s",
  ]);
  const live = { startedAt: NOW - 65_420, readyAt: NOW - 65_000, endedAt: null };
  assert.deepEqual(line({ run: sesRun({ timing: live }), kind: "capsule", state: { kind: "working", tasks: 1 } }), [
    "run      Build · session ses_one · working · launch 0.42s · running 1m05s",
  ]);
  assert.deepEqual(line({ run: sesRun({ live: false }), kind: "stopped" }), ["run      Build · session ses_one · stopped · launch not recorded"]);
  const script = { startedAt: t, readyAt: null, endedAt: t + 12_000 };
  assert.deepEqual(line({ run: sesRun({ live: false, id: { kind: "script", scriptId: "scr_1" }, timing: script }), kind: "script", running: false }), [
    "run      Build · script scr_1 · ended · ran 12s",
  ]);
  assert.deepEqual(line({ run: sesRun({ id: null, timing: recorded }), kind: "starting" }), ["run      Build · starting: its run has not launched yet"]);
  // A team's launch time goes on its summary line, above the member lines.
  const team1 = line({ run: frmRun({ live: false, timing: recorded }), kind: "team-gone" });
  assert.deepEqual(team1, [`run      Build · team ${FRM} · not running on this machine · launch 0.42s · ran 4m12s`]);
  // A stopped run that ended without its end recorded shows no length; a live one without stamps, no running time.
  assert.deepEqual(line({ run: sesRun({ live: false, timing: { ...recorded, endedAt: null } }), kind: "stopped" }), [
    "run      Build · session ses_one · stopped · launch 0.42s",
  ]);
});

test("a title's escape sequences and tabs are not printed", () => {
  const [header] = formatCardRun(card({ title: "Red\x1b[31m dog\tsits\x07\x9b" }), [], noHint, NOW);
  assert.equal(header, "card 12  Red dog sits");
  assert.equal(cleanText("a\tb\x1b[0m\x00c"), "a bc");
});

function machine(opts: { capsules?: CapsuleRecord[]; formations?: Formation[] }): () => Promise<MachineCapsules> {
  const capsules = new Map<string, CapsuleRecord>();
  for (const r of opts.capsules ?? []) capsules.set(r.sessionId, r);
  for (const f of opts.formations ?? []) for (const m of f.members) capsules.set(m.record.sessionId, m.record);
  return async () => ({ capsules, formations: opts.formations ?? [], standalone: opts.capsules ?? [] });
}

test("readCardRunStatus reads the machine once, probes each listed record once, and asks nothing for stopped runs", async () => {
  let reads = 0;
  const probed: string[] = [];
  const one = capsuleRecord({ sessionId: "ses_one" });
  const read = machine({ capsules: [one], formations: [team] });
  const deps = {
    readMachine: async () => {
      reads++;
      return read();
    },
    probe: async (r: CapsuleRecord): Promise<MemberState> => {
      probed.push(r.sessionId);
      return teamStates.get(r.sessionId) ?? { kind: "idle" };
    },
  };
  const runs = [
    sesRun({ address: "Build.a" }),
    frmRun({ address: "Build.b" }),
    sesRun({ address: "Build.c", id: { kind: "session", sessionId: "ses_gone" } }),
    sesRun({ address: "Build.d", live: false }),
    sesRun({ address: "Build.e", id: null }),
    frmRun({ address: "Build.f", live: false, id: { kind: "formation", formationId: formationId("f") } }),
  ];
  const statuses = await readCardRunStatus(runs, deps);
  assert.equal(reads, 1);
  assert.deepEqual(probed.sort(), ["ses_lead", "ses_one", "ses_worker"]);
  assert.deepEqual(
    statuses.map((s) => s.kind),
    ["capsule", "team", "capsule", "stopped", "starting", "team-gone"],
  );
  assert.deepEqual((statuses[0] as { state: MemberState }).state, { kind: "idle" });
  assert.equal((statuses[2] as { state: string }).state, "unlisted");
  assert.deepEqual((statuses[1] as { states: Map<string, MemberState> }).states, teamStates);

  reads = 0;
  await readCardRunStatus([sesRun({ live: false }), sesRun({ id: null })], deps);
  assert.equal(reads, 0, "a stopped session and a starting run need no mur");
});

test("readCardRunStatus says a mur that cannot list as unknown, and rejects any other error", async () => {
  const err = new MurBinaryNotFoundError();
  const statuses = await readCardRunStatus([frmRun(), sesRun({ live: false })], {
    readMachine: async () => Promise.reject(err),
    rerun: "nexus transit show 12",
  });
  assert.deepEqual(statuses, [
    { run: frmRun(), kind: "unknown", lines: murCannotListLines(err, "nexus transit show 12") },
    { run: sesRun({ live: false }), kind: "stopped" },
  ]);
  await assert.rejects(readCardRunStatus([sesRun()], { readMachine: async () => Promise.reject(new Error("boom")) }), /boom/);
});

async function show(cwd: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(["show", ...args], { cwd, stdout, stderr, interactive: false });
  return { code, out, err };
}

test("through the CLI: a missing board, an unknown card, no card named, and a stopped card", async () => {
  const empty = makeProject("transit-show");
  const missing = await show(empty, "1");
  assert.equal(missing.code, 1);
  assert.equal(missing.err.trim(), `nexus transit: no board in ${empty}: ${path.join(empty, ".nexus", "transit", "board", "content.doltlite")} does not exist`);
  assert.deepEqual(fs.readdirSync(empty), [], "show creates nothing");

  const usage = await show(empty);
  assert.equal(usage.code, 2);
  assert.match(usage.err, /^nexus transit show: name one card/);

  const project = makeRunProject({ stages: [{ name: "Build" }, { name: "Check" }] });
  const board = await openBoard({ projectDir: project.dir, clock: fakeClock(1_790_065_600_000) });
  const preset = await loadTestPreset(project.presetFile);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1) });
  try {
    await seedCards(board, [{ title: "Teach the dog to sit", stage: "Build" }]);
    await engine.tick();
    launcher.end(0, { exitCode: 1, firstError: "error[E-RUN-040]: the task failed" });
    await engine.tick();
  } finally {
    await board.close();
  }
  const sessionId = launcher.launches[0].runId.sessionId!;

  const unknown = await show(project.dir, "99");
  assert.equal(unknown.code, 1);
  assert.equal(unknown.err.trim(), "nexus transit show: no card 99 on the board");

  // fcbde9e4 extends show around this header and run block (its stage line adds the visit,
  // its id and needs-a-person lines come between, and its sections follow).
  const shown = await show(path.dirname(project.dir), "1", "--project", path.basename(project.dir));
  assert.equal(shown.code, 0, shown.err);
  assert.equal(shown.err, "");
  const lines = shown.out.split("\n");
  assert.equal(lines[0], "card 1  Teach the dog to sit");
  assert.equal(lines[1], "stage    Build · stalled · visit 1");
  // The fake launcher is ready the moment it starts; its run ends at once on the wall clock.
  assert.ok(lines.some((l) => new RegExp(`^run      Build · session ${sessionId} · stopped · launch 0\\.00s · ran \\d+s$`).test(l)), shown.out);
  assert.ok(!shown.out.includes("nexus transit resume"), "a stateless capsule's run is not offered for resume");
});

test("S6: through the CLI, a threaded capsule's stopped run names nexus transit resume", async () => {
  const project = makeRunProject({ stages: [{ name: "Build" }, { name: "Check" }], manifest: THREADED_AGENT_MANIFEST });
  const board = await openBoard({ projectDir: project.dir, clock: fakeClock(1_790_065_600_000) });
  const preset = await loadTestPreset(project.presetFile);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1) });
  try {
    await seedCards(board, [{ title: "Teach the dog to sit", stage: "Build" }]);
    await engine.tick();
    launcher.end(0, { exitCode: 1, firstError: "error[E-RUN-040]: the task failed" });
    await engine.tick();
  } finally {
    await board.close();
  }
  const sessionId = launcher.launches[0].runId.sessionId!;
  const shown = await show(project.dir, "1");
  assert.equal(shown.code, 0, shown.err);
  const resumable = new RegExp(`^run      Build · session ${sessionId} · stopped \\(nexus transit resume 1\\) · launch 0\\.00s · ran \\d+s$`);
  assert.ok(shown.out.split("\n").some((l) => resumable.test(l)), shown.out);
});

test("S7: offersResume holds for a stopped session checkCardResume would resume, unless a success report concluded it", async () => {
  const threaded = makeRunProject({ stages: [{ name: "Build" }], manifest: THREADED_AGENT_MANIFEST });
  const preset = await loadTestPreset(threaded.presetFile);
  const stalled = card({ running: false, status: "stalled" });
  const run = sesRun({ live: false });
  const report = (outcome: Report["outcome"], sessionId = "ses_one"): Report => ({
    reportId: "rpt_1",
    cardId: stalled.cardId,
    stage: "Build",
    sessionId,
    formationId: null,
    scriptId: null,
    outcome,
    summary: null,
    extra: null,
    track: null,
    visit: 1,
    at: 1,
  });
  const args = { preset, boardId: "brd_x", card: stalled, runs: [run], run, projectDir: threaded.dir, reports: [] as Report[] };
  assert.equal(offersResume(args), true);
  assert.equal(offersResume({ ...args, reports: [report("success")] }), false, "a run that concluded success");
  assert.equal(offersResume({ ...args, reports: [report("success", "ses_other"), report("failed")] }), true, "a failed report, and another run's success");
  assert.equal(offersResume({ ...args, preset: null }), false, "no preset");
  // A move back leaves the stage's old run behind a card that is idle there.
  assert.equal(offersResume({ ...args, card: card({ running: false, status: "idle" }) }), false, "an idle card after a move back");
  assert.equal(offersResume({ ...args, run: sesRun(), runs: [sesRun()] }), false, "a live run");
  const stateless = makeRunProject({ stages: [{ name: "Build" }] });
  assert.equal(offersResume({ ...args, preset: await loadTestPreset(stateless.presetFile), projectDir: stateless.dir }), false, "a stateless capsule");
});

test("S12: a script run's lines: running, its group gone under a live lease, and ended; none reads the machine", async () => {
  const c = card({ running: true });
  const scriptRun = (over: Partial<CardRun> = {}): CardRun =>
    sesRun({ id: { kind: "script", scriptId: "scr_77_0123abcd" }, output: "/p/.nexus/transit/scripts/crd_1/abcd1234-1.log", ...over });
  const statuses = await readCardRunStatus([scriptRun(), scriptRun({ address: "Build.x" }), scriptRun({ address: "Build.y", live: false })], {
    readMachine: async () => assert.fail("the machine was read"),
    scriptRunning: async () => true,
  });
  assert.deepEqual(statuses.map((st) => (st.kind === "script" ? st.running : st.kind)), [true, true, false]);
  const gone = await readCardRunStatus([scriptRun()], { readMachine: async () => assert.fail("read"), scriptRunning: async () => false });
  assert.deepEqual(formatCardRun(c, [...statuses, ...gone], noHint, NOW).slice(2), [
    "run      Build · script scr_77_0123abcd · running · output /p/.nexus/transit/scripts/crd_1/abcd1234-1.log",
    "run      Build.x · script scr_77_0123abcd · running · output /p/.nexus/transit/scripts/crd_1/abcd1234-1.log",
    "run      Build.y · script scr_77_0123abcd · ended · output /p/.nexus/transit/scripts/crd_1/abcd1234-1.log",
    "run      Build · script scr_77_0123abcd · not running: its process group has ended",
  ]);
});

test("S12: show through the CLI names a live script's output, then its last report", async () => {
  const s = await dispatchedScript("sleep 60");
  try {
    const live = await cli(s.project.dir, ["show", "1"]);
    assert.equal(live.code, 0, live.err);
    const running = `run      Build · script ${s.scriptId} · running · output ${s.output} · running `;
    assert.ok(live.out.split("\n").some((l) => l.startsWith(running) && /· running \d+s$/.test(l)), live.out);
  } finally {
    await stopScriptGroup(s.scriptId);
    await s.engine.drain();
    await s.board.close();
  }

  const failed = await dispatchedScript("echo nope >&2; exit 3");
  try {
    await failed.engine.drain();
    const shown = await cli(failed.project.dir, ["show", "1"]);
    assert.equal(shown.code, 0, shown.err);
    const lines = shown.out.split("\n");
    const ended = `run      Build · script ${failed.scriptId} · ended · output ${failed.output} · ran `;
    assert.ok(lines.some((l) => l.startsWith(ended) && /· ran \d+s$/.test(l)), shown.out);
    const at = lines.indexOf("last report");
    assert.ok(at > 0, shown.out);
    assert.match(lines[at + 1], new RegExp(`^  Build · visit 1 · failed · .* · ${failed.scriptId}$`));
    assert.equal(lines[at + 2], `  a script files no task report; its output is in ${failed.output}`);
  } finally {
    await failed.board.close();
  }

  const passed = await dispatchedScript("true");
  try {
    await passed.engine.drain();
    const shown = await cli(passed.project.dir, ["show", "1"]);
    const lines = shown.out.split("\n");
    assert.equal(lines[1], "stage    Done · idle · visit 1");
    const at = lines.indexOf("last report");
    assert.match(lines[at + 1], new RegExp(`^  Build · visit 1 · success · .* · ${passed.scriptId}$`));
    assert.equal(lines[at + 2], `  a script files no task report; its output is in ${passed.output}`);
  } finally {
    await passed.board.close();
  }
});
