// `logs --output`: the card's latest script output, an `apply` run's or a
// reverse's, and `-f` following a running `apply`. A reverse script writes its
// output file too, which the plan and a failed reverse's stall name. Real /bin/sh.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { openBoard, type BoardEvent } from "../src/transit/board/index.js";
import { defaultRunScript } from "../src/transit/intervene/context.js";
import { latestScriptOutput } from "../src/transit/intervene/read.js";
import { createTickEngine, parseScriptId } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { cli } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dispatchedScript, dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";

test("S7: logs --output prints the card's latest apply output, cleaned, under its header", async () => {
  const d = await dispatchedScript("echo out-line; echo err-line >&2");
  try {
    await d.engine.drain();
    const run = await cli(d.project.dir, ["logs", "1", "--output"]);
    assert.equal(run.code, 0, run.err);
    assert.equal(run.out, "out-line\nerr-line\n");
    assert.equal(run.err, `card 1  Build  script ${d.scriptId}  ended  output ${d.output}\n`);

    const last = await cli(d.project.dir, ["logs", "1", "--limit", "1", "--output"]);
    assert.equal(last.code, 0, last.err);
    assert.equal(last.out, "err-line\n");

    // logs without --output is still the event log.
    const events = await cli(d.project.dir, ["logs", "1"]);
    assert.match(events.out, /script-started/);

    const [none] = await seedCards(d.board, [{ title: "Never ran", stage: "Done" }]);
    const empty = await cli(d.project.dir, ["logs", String(none.number), "--output"]);
    assert.equal(empty.code, 1);
    assert.equal(empty.err, `nexus transit logs: card ${none.number} has no script output: no script has run for it\n`);

    fs.rmSync(d.output);
    const gone = await cli(d.project.dir, ["logs", "1", "--output"]);
    assert.equal(gone.code, 1);
    assert.equal(gone.err, `nexus transit logs: card 1's script output ${d.output} is gone\n`);
  } finally {
    await d.board.close();
  }

  const red = await dispatchedScript("printf '\\033[31mred\\033[0m\\n'; printf 'no newline'");
  try {
    await red.engine.drain();
    const run = await cli(red.project.dir, ["logs", "1", "--output"]);
    assert.equal(run.code, 0, run.err);
    assert.equal(run.out, "red\nno newline\n");
  } finally {
    await red.board.close();
  }
});

function event(kind: string, payload: unknown, at: number): BoardEvent {
  return { eventId: `evt_${at}`, boardId: "brd", cardId: "crd", kind, name: null, payload, needsHuman: false, reason: null, at, actor: null, actorReason: null };
}

test("S7: latestScriptOutput picks the newest script run, a reverse included", () => {
  const started = event("script-started", { track: "Build", scriptId: "scr_1_a", output: "/a.log", fence: 1 }, 1);
  assert.equal(latestScriptOutput([]), null);
  assert.equal(latestScriptOutput([event("card-reversed", { reversed: ["Work"], outputs: [] }, 1)]), null);
  assert.deepEqual(latestScriptOutput([started]), { kind: "apply", scriptId: "scr_1_a", address: "Build", output: "/a.log", at: 1 });
  const reversed = event("card-reversed", { outputs: [{ stage: "Ship", output: "/s.log" }, { stage: "Build", output: "/r.log" }] }, 2);
  assert.deepEqual(latestScriptOutput([started, reversed]), { kind: "reverse", stage: "Build", output: "/r.log", at: 2 });
  const restarted = event("card-restarted", { outputs: [{ stage: "Build", output: "/c.log" }] }, 3);
  assert.deepEqual(latestScriptOutput([started, reversed, restarted]), { kind: "reverse", stage: "Build", output: "/c.log", at: 3 });
  const stalled = event("card-stalled", { reason: "x", output: "/f.log", stage: "Build" }, 4);
  assert.deepEqual(latestScriptOutput([started, stalled]), { kind: "reverse", stage: "Build", output: "/f.log", at: 4 });
  // A stall that names no reverse is not a script run, and a later apply wins over an older reverse.
  assert.deepEqual(latestScriptOutput([started, event("card-stalled", { reason: "x" }, 5)])?.kind, "apply");
  const again = event("script-started", { track: "Build", scriptId: "scr_2_b", output: "/b.log", fence: 2 }, 6);
  assert.deepEqual(latestScriptOutput([started, reversed, again])?.output, "/b.log");
});

test("S8: logs --output -f follows a running apply until it is reaped, and SIGINT ends it", async () => {
  const d = await dispatchedScript("echo one; sleep 1; echo two");
  try {
    let resolved = false;
    const following = cli(d.project.dir, ["logs", "1", "--output", "-f"]).then((r) => {
      resolved = true;
      return r;
    });
    await d.engine.whenAnyRunEnds();
    // The run has ended but is not reaped: its lease still holds it.
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(resolved, false, "the follow ended before the run was reaped");
    await d.engine.tick();
    const run = await following;
    assert.equal(run.code, 0, run.err);
    assert.equal(run.out, "one\ntwo\n");
    assert.ok(run.err.startsWith(`card 1  Build  script ${d.scriptId}  running  output ${d.output}\n`), run.err);
    assert.ok(run.err.endsWith(`script ${d.scriptId} has ended\n`), run.err);

    // On an ended run, -f prints once.
    const once = await cli(d.project.dir, ["logs", "1", "--output", "-f"]);
    assert.equal(once.code, 0, once.err);
    assert.equal(once.out, "one\ntwo\n");
    assert.ok(!once.err.includes("has ended"), once.err);
  } finally {
    await d.board.close();
  }

  const s = await dispatchedScript("echo started; sleep 30");
  try {
    let polls = 0;
    const sleep = async () => {
      polls++;
      await new Promise((r) => setTimeout(r, 50));
      if (polls === 2) process.emit("SIGINT");
    };
    const run = await cli(s.project.dir, ["logs", "1", "--output", "-f"], { interventions: { sleep } });
    assert.equal(run.code, 0, run.err);
    assert.match(run.err, /running/);
    assert.ok(!run.err.includes("has ended"), run.err);
    assert.ok(polls >= 2);
  } finally {
    process.kill(-parseScriptId(s.scriptId)!.pgid, "SIGKILL");
    await s.engine.drain();
    await s.board.close();
  }
});

async function reverseProject(reverse: string) {
  const project = makeRunProject({
    stages: [
      { name: "Plan", roster: null },
      { name: "Build", script: { apply: "true", reverse }, reverseUnattended: true },
      { name: "Ship", roster: null },
    ],
  });
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const [card] = await seedCards(board, [{ title: "Reverse me", stage: "Build" }]);
  const engine = await createTickEngine({
    board,
    preset,
    projectDir: project.dir,
    launcher: fakeLauncher(),
    reports: NO_REPORT_STORE,
    daemonId: dmn(1),
    preflight: PASSING_PREFLIGHT,
  });
  await engine.tick();
  await engine.drain();
  assert.equal((await board.getCard(card.cardId)).stage, "Ship");
  return { project, board, card };
}

test("S9: a reverse script writes its output file, which the plan, card-reversed, logs --output and a failed reverse name", async () => {
  const ok = await reverseProject("echo reversing; echo why >&2");
  try {
    const mv = await cli(ok.project.dir, ["mv", "1", "Plan", "--yes"], { interventions: { runScript: defaultRunScript } });
    assert.equal(mv.code, 0, mv.err);
    const planLine = mv.out.split("\n").find((l) => l.includes('run the reverse script of "Build"'))!;
    const match = /; its output goes to (\S+-reverse-\d+\.log)$/.exec(planLine);
    assert.ok(match, planLine);
    const output = match[1];
    assert.ok(output.startsWith(`${ok.project.dir}/.nexus/transit/scripts/${ok.card.cardId}/`), output);
    assert.equal(fs.readFileSync(output, "utf8"), "reversing\nwhy\n");
    assert.equal(fs.statSync(output).mode & 0o777, 0o600);

    const events = await ok.board.listEvents({ cardId: ok.card.cardId });
    const reversed = events.find((e) => e.kind === "card-reversed")!.payload as Record<string, unknown>;
    assert.deepEqual(reversed.outputs, [{ stage: "Build", address: "Build", output }]);

    const logs = await cli(ok.project.dir, ["logs", "1", "--output"]);
    assert.equal(logs.code, 0, logs.err);
    assert.equal(logs.err, `card 1  reverse script of "Build"  ended  output ${output}\n`);
    assert.equal(logs.out, "reversing\nwhy\n");
  } finally {
    await ok.board.close();
  }

  const bad = await reverseProject("echo 'cannot undo' >&2; exit 4");
  try {
    const mv = await cli(bad.project.dir, ["mv", "1", "Plan", "--yes"], { interventions: { runScript: defaultRunScript } });
    assert.equal(mv.code, 1);
    const events = await bad.board.listEvents({ cardId: bad.card.cardId });
    const stalled = events.filter((e) => e.kind === "card-stalled").at(-1)!.payload as Record<string, unknown>;
    const output = stalled.output as string;
    assert.match(output, /-reverse-\d+\.log$/);
    assert.equal(stalled.stage, "Build");
    assert.equal(stalled.reason, `the reverse script of "Build" failed (exit 4): cannot undo; its output is in ${output}; card 1 was not moved`);
    assert.ok(mv.err.includes(stalled.reason as string), mv.err);
    assert.equal(fs.readFileSync(output, "utf8"), "cannot undo\n");
    const logs = await cli(bad.project.dir, ["logs", "1", "--output"]);
    assert.equal(logs.err, `card 1  reverse script of "Build"  ended  output ${output}\n`);
    assert.equal(logs.out, "cannot undo\n");
  } finally {
    await bad.board.close();
  }
});
