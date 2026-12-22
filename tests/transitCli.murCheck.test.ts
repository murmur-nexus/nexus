// `nexus transit tick|run|daemon` check the mur they would run before they open the board:
// a mur the SDK refuses for a command the preset's capsule stages need exits 1 with one
// message and dispatches nothing. A daemon that takes up an edited preset its mur cannot
// run pauses, and resumes once it can. Per-capsule readiness is tests/transitCli.readiness.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse, stringify } from "yaml";

import { openBoard } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import { DOCUMENTED_COMMANDS, installMurStub, servedWithout, type InstalledMurStub } from "./support/murStub.js";
import { loadTestPreset, makeRunProject, seedCards, type RunProject, type StageSpec } from "./support/transitRun.js";
import { checkPresetMur, MUR_REFUSAL_HEADLINE } from "../src/transit/run/index.js";
import { MUR_RELEASES, ROSTER_LEAD_FOLDER_MUR, rosterFlagsOf, runHelpEntry } from "../src/transit/run/murCheck.js";

const EXPLAIN = "mur run --explain-scope --json";
const NEEDED = DOCUMENTED_COMMANDS["run --explain-scope --json"];

let stub: InstalledMurStub | null = null;
test.afterEach(() => {
  stub?.restore();
  stub = null;
});

async function project(stages: StageSpec[], cards = [{ title: "Card", stage: stages[0].name }]): Promise<RunProject> {
  const p = makeRunProject({ stages, workspace: "none" });
  const board = await openBoard({ projectDir: p.dir });
  await seedCards(board, cards);
  await board.close();
  return p;
}

async function nexus(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(args, { cwd: os.tmpdir(), stdout, stderr, interactive: false });
  return { code, out, err };
}

/** The board after a refused start: no lease, no report row, card idle, and no commit since `commits`. */
async function untouched(p: RunProject, commits: number): Promise<void> {
  const board = await openBoard({ projectDir: p.dir });
  try {
    assert.deepEqual(await board.listLeases(), []);
    const [card] = await board.listCards();
    assert.equal(card.status, "idle");
    assert.deepEqual(await board.listReports(card.cardId), []);
    const history = await board.history();
    assert.equal(history.commits.length, commits, "no commit was made");
    assert.equal(history.uncommitted, false);
  } finally {
    await board.close();
  }
}

async function commitCount(p: RunProject): Promise<number> {
  const board = await openBoard({ projectDir: p.dir });
  try {
    return (await board.history()).commits.length;
  } finally {
    await board.close();
  }
}

test("control: under the default stub, tick passes the check and launches once", async () => {
  stub = installMurStub();
  const p = await project([{ name: "Build" }, { name: "Done", roster: null }]);
  const run = await nexus("tick", "--project", p.dir);
  assert.equal(run.code, 0, run.err);
  assert.equal(stub.runCalls().length, 1, run.out + run.err);
  assert.ok(!run.err.includes("cannot run this preset"), run.err);
});

for (const command of ["daemon", "run", "tick"]) {
  test(`${command}: a mur serving explain-scope at schema 99 exits 1 with one refusal, and nothing is launched or written`, async () => {
    stub = installMurStub({ murVersion: "stub-99", servedCommands: { ...DOCUMENTED_COMMANDS, "run --explain-scope --json": 99 } });
    const p = await project([{ name: "Build" }, { name: "Done", roster: null }]);
    const before = await commitCount(p);
    const run = await nexus(command, "--project", p.dir);
    assert.equal(run.code, 1, run.out + run.err);
    assert.equal(run.out, "");
    assert.deepEqual(run.err.split("\n"), [
      `nexus transit ${command}: the mur it would run cannot run this preset's capsule stages; nothing was dispatched`,
      `The mur on $PATH, ${stub.bin} (mur_version stub-99), serves \`${EXPLAIN}\` at schema 99, and nexus reads schema ${NEEDED}.`,
      `Transit runs \`${EXPLAIN}\` to find each run's task report, for stage "Build".`,
      `Nexus needs a mur that serves \`${EXPLAIN}\` at schema ${NEEDED}.`,
      "To use one, put its directory first on $PATH:",
      `  PATH=<directory holding that mur>:$PATH nexus transit ${command} --project ${p.dir}`,
      "Or use a nexus built on a murmur-sdk-ts that reads schema 99.",
      "",
    ]);
    assert.deepEqual(stub.runCalls(), []);
    assert.deepEqual(stub.doctorRuns(), [], "doctor waits for the commands");
    assert.equal(fs.existsSync(path.join(p.dir, ".nexus", "transit", "board", "driver.lock")), false);
    await untouched(p, before);
  });
}

test("a mur without the roster launch refuses a team preset and a one member roster preset alike, and starts a script-only one", async () => {
  stub = installMurStub({ servedCommands: servedWithout("mur run --roster --json") });
  const team = await project([{ name: "Team", roster: { path: "../../rosters/panel" } }, { name: "Done", roster: null }]);
  const refused = await nexus("run", "--project", team.dir);
  assert.equal(refused.code, 1, refused.err);
  assert.match(refused.err, /does not serve `mur run --roster --json`: its `mur version --json` does not list it\./);
  assert.ok(refused.err.includes('Transit runs `mur run --roster --json` to launch a team, for stage "Team".'), refused.err);

  // Every model stage is a roster: a single capsule is a one member roster, launched the same way.
  const solo = await project([{ name: "Build" }, { name: "Done", roster: null }]);
  const soloRefused = await nexus("tick", "--project", solo.dir);
  assert.equal(soloRefused.code, 1, soloRefused.err);
  assert.ok(soloRefused.err.includes('Transit runs `mur run --roster --json` to launch a team, for stage "Build".'), soloRefused.err);
  assert.deepEqual(stub.runCalls(), []);

  const script = await project([{ name: "Build", script: true }, { name: "Done", roster: null }]);
  const started = await nexus("tick", "--project", script.dir);
  assert.equal(started.code, 0, started.err);
  assert.deepEqual(stub.runCalls(), []);
});

test("no mur on $PATH: a capsule preset refuses with There is no mur on $PATH., a script-only preset starts", async (t) => {
  const saved = process.env.PATH ?? "";
  process.env.PATH = saved
    .split(path.delimiter)
    .filter((dir) => !fs.existsSync(path.join(dir, "mur")))
    .join(path.delimiter);
  t.after(() => {
    process.env.PATH = saved;
  });
  const capsule = await project([{ name: "Build" }, { name: "Done", roster: null }]);
  const refused = await nexus("tick", "--project", capsule.dir);
  assert.equal(refused.code, 1, refused.err);
  const lines = refused.err.split("\n");
  assert.equal(lines[0], "nexus transit tick: the mur it would run cannot run this preset's capsule stages; nothing was dispatched");
  assert.equal(lines[1], "There is no mur on $PATH.");

  const script = await project([{ name: "Build", script: true }, { name: "Done", roster: null }]);
  const started = await nexus("tick", "--project", script.dir);
  assert.equal(started.code, 0, started.err);
  assert.match(started.out, /advanced +card 1 {2}Build {2}to Done/);
});

test("a daemon reload adding a roster stage its mur cannot launch pauses; rewriting it back resumes and dispatches", async (t) => {
  stub = installMurStub({ servedCommands: servedWithout("mur run --roster --json") });
  // Build is a script stage: with every model stage a roster, a preset this mur can run has none.
  const p = makeRunProject({ stages: [{ name: "Build", script: true }, { name: "Team", roster: { path: "../../rosters/panel" } }, { name: "Done", roster: null }], workspace: "none" });
  const withTeam = fs.readFileSync(p.presetFile, "utf8");
  const doc = parse(withTeam) as { stages: { name: string }[] };
  doc.stages = doc.stages.filter((s) => s.name !== "Team");
  const withoutTeam = stringify(doc);
  fs.writeFileSync(p.presetFile, withoutTeam);
  // Card 1's script run marks the first pass: no capsule stage, so no doctor runs.
  const seeding = await openBoard({ projectDir: p.dir });
  try {
    await seedCards(seeding, [{ title: "Runs at once", stage: "Build" }]);
  } finally {
    await seeding.close();
  }

  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const seen = { out: "", err: "", settled: false };
  stdout.on("data", (c) => (seen.out += c));
  stderr.on("data", (c) => (seen.err += c));
  const exit = runTransitCli(["daemon", "--project", p.dir, "--interval", "1"], { cwd: p.dir, stdout, stderr, interactive: false });
  void exit.finally(() => (seen.settled = true));
  let signalled = false;
  const stop = () => {
    if (!signalled && !seen.settled) process.emit("SIGINT");
    signalled = true;
  };
  t.after(stop);
  const until = async (what: string, ok: () => boolean) => {
    const by = Date.now() + 20_000;
    while (!ok()) {
      if (seen.settled) assert.fail(`the daemon exited waiting for ${what}\nstdout:\n${seen.out}\nstderr:\n${seen.err}`);
      if (Date.now() > by) assert.fail(`timed out waiting for ${what}\nstdout:\n${seen.out}\nstderr:\n${seen.err}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  // Started: the preset in force has no roster stage.
  await until("the first pass", () => /^advanced +card 1 {2}Build {2}to Done/m.test(seen.out));
  fs.writeFileSync(p.presetFile, withTeam);
  await until("the pause", () => seen.out.includes("paused     the mur check failed; nothing is dispatched until it passes"));
  assert.ok(seen.err.includes('Transit runs `mur run --roster --json` to launch a team, for stage "Team".'), seen.err);
  // A preset load no longer depends on mur: the edit is taken up, then its check pauses the board.
  assert.equal(seen.out.split(`preset     reloaded from ${p.presetFile}`).length, 2, seen.out);

  const board = await openBoard({ projectDir: p.dir });
  try {
    await seedCards(board, [{ title: "Wait for the mur", stage: "Build" }]);
  } finally {
    await board.close();
  }
  await new Promise((r) => setTimeout(r, 2500));
  assert.ok(!seen.out.split("\n").some((l) => /^(dispatched|advanced) +card 2 /.test(l)), seen.out);
  assert.deepEqual(stub.runCalls(), [], "nothing is launched while paused");

  fs.writeFileSync(p.presetFile, withoutTeam);
  await until("the resume", () => seen.out.includes("resumed    the mur check passed"));
  assert.equal(seen.out.split(`preset     reloaded from ${p.presetFile}`).length, 3, seen.out);
  await until("the dispatch", () => /^advanced +card 2 {2}Build {2}to Done/m.test(seen.out));
  stop();
  await until("the exit", () => seen.settled);
  assert.equal(await exit, 0, seen.err);
  // The refusal was printed once.
  assert.equal(seen.err.split("Transit runs `mur run --roster --json`").length, 2, seen.err);
});

// b0563b32: a roster stage's lead takes the card's work folder and conversation from
// `mur run --roster --workdir/--context`, which a mur before 0.18.0 does not take.
const TEAM: StageSpec[] = [{ name: "Team", roster: { path: "../../rosters/panel" } }, { name: "Done", roster: null }];
const RERUN = "nexus transit run --project /p";
const helpRuns = (s: InstalledMurStub) => s.calls().filter((a) => a[0] === "run" && a.includes("--help"));

test("roster-flags: a roster preset whose mur lacks --workdir with --roster is refused by name; with both it passes", async () => {
  stub = installMurStub();
  const preset = await loadTestPreset((await project(TEAM)).presetFile);
  const refused = await checkPresetMur(preset, { rerun: RERUN, deps: { rosterFlags: () => ({ workdir: false, context: true }) } });
  assert.deepEqual(refused, {
    ok: false,
    kind: "roster-flags",
    lines: [
      MUR_REFUSAL_HEADLINE.replace("<command>", "run"),
      `${stub.bin} runs \`mur run --roster\` without --workdir, which a roster stage's lead needs for the card's work folder and conversation, for stage "Team".`,
      `Install mur ${ROSTER_LEAD_FOLDER_MUR} or later from ${MUR_RELEASES} and put it first on $PATH.`,
    ],
  });
  const both = await checkPresetMur(preset, { rerun: RERUN, deps: { rosterFlags: () => ({ workdir: false, context: false }) } });
  assert.ok(!both.ok && both.lines[1].includes("without --workdir and --context,"), JSON.stringify(both));
  const ok = await checkPresetMur(preset, { rerun: RERUN, deps: { rosterFlags: () => ({ workdir: true, context: true }) } });
  assert.equal(ok.ok, true, JSON.stringify(ok));
});

test("roster-flags: a preset with no roster stage (scripts only) never asks, and runs no mur run --help", async () => {
  stub = installMurStub();
  const preset = await loadTestPreset((await project([{ name: "Build", script: true }, { name: "Done", roster: null }])).presetFile);
  let asked = 0;
  const checked = await checkPresetMur(preset, { rerun: RERUN, deps: { rosterFlags: () => (asked++, { workdir: false, context: false }) } });
  assert.equal(checked.ok, true);
  assert.equal(asked, 0);
  assert.equal((await checkPresetMur(preset, { rerun: RERUN })).ok, true);
  assert.deepEqual(helpRuns(stub), []);
});

test("roster-flags: tick refuses a roster preset under a mur whose run --help says nothing of --roster, and dispatches nothing", async () => {
  stub = installMurStub({ rosterFlags: false });
  const p = await project(TEAM);
  const before = await commitCount(p);
  const run = await nexus("tick", "--project", p.dir);
  assert.equal(run.code, 1, run.err);
  assert.ok(run.err.includes("without --workdir and --context, which a roster stage's lead needs"), run.err);
  assert.ok(run.err.includes(`Install mur ${ROSTER_LEAD_FOLDER_MUR} or later from ${MUR_RELEASES}`), run.err);
  assert.deepEqual(stub.runCalls(), []);
  await untouched(p, before);
});

test("rosterFlagsOf reads each flag's own run --help entry, case-sensitively, and permits both when help cannot be read", () => {
  stub = installMurStub({ rosterFlags: false });
  assert.deepEqual(rosterFlagsOf(stub.bin, {}), { workdir: false, context: false });
  assert.deepEqual(rosterFlagsOf(stub.bin, { MURMUR_ASSERT_CAPABILITIES: "roster-workdir" }), { workdir: true, context: false });
  assert.deepEqual(rosterFlagsOf(stub.bin, { MURMUR_ASSERT_CAPABILITIES: "all" }), { workdir: true, context: true });
  const taking = installMurStub({ rosterFlags: { workdir: true, context: false } });
  const current = installMurStub();
  try {
    assert.deepEqual(rosterFlagsOf(taking.bin, {}), { workdir: true, context: false });
    assert.deepEqual(rosterFlagsOf(current.bin, {}), { workdir: true, context: true });
  } finally {
    current.restore();
    taking.restore();
  }
  assert.deepEqual(rosterFlagsOf(path.join(os.tmpdir(), "no-such-mur-b0563b32"), {}), { workdir: true, context: true });

  const help = [
    "Usage: mur run [OPTIONS]",
    "",
    "Options:",
    "      --roster [<PATH>]",
    "          Launch the formation a roster declares.",
    "          --workdir and --context are passed to the entry member only. With --roster, all of it",
    "      --workdir <WORKDIR>",
    "          Mount a directory as the capsule's accessible workspace",
    "          Not with --roster",
    "      --context <CONTEXT>",
    "          The conversation's id.",
    "          With --roster, the entry member's",
    "",
  ].join("\n");
  assert.equal(runHelpEntry(help, "workdir"), "--workdir <WORKDIR> Mount a directory as the capsule's accessible workspace Not with --roster");
  assert.ok(!runHelpEntry(help, "workdir")!.includes("With --roster"));
  assert.ok(runHelpEntry(help, "context")!.includes("With --roster"));
  assert.equal(runHelpEntry(help, "resume"), undefined);
});
