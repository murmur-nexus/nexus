// `stop` (S9): every model stage runs a team, ended with `mur stop <frm_…>`; the
// card is left stalled with a reason, and the run is fenced out. A session run
// an older board recorded is still stopped with its session stop (S8).
// A team `mur stop` finds not running (E-RUN-022) had already ended.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { stopFormation, type FormationStopReport } from "../src/formationStop.js";
import { stopRun, type RunStopDeps, type RunStopResult } from "../src/transit/intervene/stop.js";
import { createTickEngine } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { assertAgrees, cli, machineWith, stopCapsuleReporting } from "./support/intervene.js";
import { installMurStub } from "./support/murStub.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";
import { READY } from "./fixtures/murDoctorJson.js";

const stub = installMurStub({ commands: { stop: { exit: 0, stdout: "stopped:  the team\nlauncher: pid 41, SIGTERM\n" } } });
after(() => stub.restore());

test("S9: stop ends each card's team with mur stop, leaving each card stalled and its run fenced out", async () => {
  const p = makeRunProject({
    stages: [{ name: "Team", roster: { path: "../../rosters/panel" }, workspace: "none" }, { name: "Work" }, { name: "Done", roster: null }],
  });
  stub.setDoctor(path.join(p.dir, "rosters", "panel"), { exit: 0, stdout: READY });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const preset = await loadTestPreset(p.presetFile);
    const cards = await seedCards(board, [
      { title: "Team work", stage: "Team" },
      { title: "One-member team work", stage: "Work" },
      { title: "Stubborn team", stage: "Work" },
      { title: "Resting", stage: "Done" },
    ]);
    const launcher = fakeLauncher();
    const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: p.dir, launcher, daemonId: dmn(1) });
    await engine.tick();
    assert.equal(launcher.launches.length, 3);
    const idOf = (n: number) => {
      const launch = launcher.launches.find((l) => engine.inFlight().find((f) => f.number === n)?.runId === l.runId)!;
      return launch.runId.formationId!;
    };
    const frm = idOf(1);
    const frm2 = idOf(2);
    const frm3 = idOf(3);
    for (const id of [frm, frm2, frm3]) assert.match(id, /^frm_/);
    const interventions = {
      stopFormation: async (id: string): Promise<FormationStopReport> =>
        id === frm3 ? { stopped: false, lines: [`could not stop ${id}: mur stop exited 1`] } : stopFormation(id),
    };

    const one = await cli(p.dir, ["stop", "1", "--yes"], { interventions });
    assert.equal(one.code, 0, one.err);
    assert.match(one.out, new RegExp(`stop run ${frm} at Team`));
    assert.match(one.out, /stopped: {2}the team\n/);
    assert.match(one.out, /card 1 is stalled in Team\n$/);
    assert.deepEqual(stub.calls().filter((c) => c[0] === "stop"), [["stop", frm]]);

    // A one-member roster is a team too: mur stop ends it.
    const two = await cli(p.dir, ["stop", "2", "--yes"], { interventions });
    assert.equal(two.code, 0, two.err);
    assert.match(two.out, new RegExp(`stop run ${frm2} at Work`));
    assert.match(two.out, /stopped: {2}the team\n[\s\S]*card 2 is stalled in Work\n$/);
    assert.deepEqual(stub.calls().filter((c) => c[0] === "stop"), [["stop", frm], ["stop", frm2]]);

    const three = await cli(p.dir, ["stop", "3", "--yes"], { interventions });
    assert.equal(three.code, 1);
    assert.match(three.err, new RegExp(`nexus transit stop could not confirm that run ${frm3} at Work ended: could not stop ${frm3}`));

    const before = await board.listEvents({ cardId: cards[3].cardId });
    assert.deepEqual(await cli(p.dir, ["stop", "4"], { interventions }), { code: 0, out: "card 4 is not running; nothing to stop\n", err: "" });
    assert.deepEqual(await board.listEvents({ cardId: cards[3].cardId }), before);

    const [r1, r2] = [cards[0], cards[1]].map((c) => c.cardId);
    for (const cardId of [r1, r2]) {
      const [item] = await board.needsHuman({ cardId });
      assert.equal(item.kind, "card-stopped");
      assert.match(item.reason, /^stopped by .*nexus transit stop: run \S+ at \S+ was ended\. nexus transit retry \d continues it; nexus transit rerun \d starts the stage again\.$/);
    }
    for (const card of cards.slice(0, 3)) assert.equal((await board.getCard(card.cardId)).status, "stalled");

    launcher.endAll();
    const drained = await engine.drain();
    for (const n of [1, 2, 3]) assert.ok(drained.entries.some((e) => e.kind === "fenced-out" && e.number === n), `card ${n} not fenced out`);
    for (const card of cards) assert.deepEqual(await board.listReports(card.cardId), []);

    const status = await cli(p.dir, ["status"]);
    for (const n of [1, 2, 3]) assert.match(status.out, new RegExp(`card ${n}  `));
    assert.match(status.out, /could not confirm that run/);
    assert.doesNotMatch((await cli(p.dir, ["ls"])).out, /running/);
    await assertAgrees(board);
  } finally {
    await board.close();
  }
});

test("S8: stopRun says whether it stopped the run, found it already ended, or could not stop it", async () => {
  const ses = `ses_${"a".repeat(32)}`;
  const frm = `frm_${"b".repeat(32)}`;
  const scr = "scr_4242_0123abcd";
  const forbid = (name: string) => () => assert.fail(`${name} was called`);
  const none: RunStopDeps = {
    readMachine: forbid("readMachine"),
    stopCapsule: forbid("stopCapsule"),
    stopFormation: forbid("stopFormation"),
    stopScript: forbid("stopScript"),
  };
  const run = (runId: string, deps: Partial<RunStopDeps>) => stopRun({ address: "Work", runId }, { ...none, ...deps });
  const team = (report: FormationStopReport) => run(frm, { stopFormation: async () => report });
  const capsule = (deps: Partial<RunStopDeps>) => run(ses, { readMachine: async () => machineWith(ses), ...deps });
  const script = (ended: boolean, line: string) => run(scr, { stopScript: async () => ({ ended, line }) });
  const said = (r: RunStopResult) => ({ state: r.state, ended: r.ended, lines: r.lines });

  assert.deepEqual(said(await team({ stopped: true, lines: ["mur stop ended team. It said:", "  stopped"] })), {
    state: "stopped",
    ended: true,
    lines: ["mur stop ended team. It said:", "  stopped"],
  });
  assert.deepEqual(said(await team({ stopped: false, notRunning: true, lines: ["mur stop could not end team (exit 1). It said:", "  E-RUN-022: gone"] })), {
    state: "already-ended",
    ended: true,
    lines: [`team ${frm} had already ended: mur stop found none of its members running`],
  });
  assert.deepEqual(said(await team({ stopped: false, lines: ["mur stop could not end team (exit 1). It said:", "  E-RUN-024: stuck"] })), {
    state: "not-stopped",
    ended: false,
    lines: ["mur stop could not end team (exit 1). It said:", "  E-RUN-024: stuck"],
  });

  const cannotList = await run(ses, {
    readMachine: async () => {
      throw new Error("mur ps failed");
    },
  });
  assert.deepEqual(said(cannotList), { state: "not-stopped", ended: false, lines: ["mur ps failed"] });
  assert.deepEqual(said(await run(ses, { readMachine: async () => machineWith() })), {
    state: "already-ended",
    ended: true,
    lines: [`run ${ses} was not listed by mur: it had already ended`],
  });
  assert.deepEqual(said(await capsule({ stopCapsule: stopCapsuleReporting("ended") })), { state: "stopped", ended: true, lines: [`stopped ${ses}`] });
  assert.deepEqual(said(await capsule({ stopCapsule: stopCapsuleReporting("already-gone") })), { state: "already-ended", ended: true, lines: [`stopped ${ses}`] });
  assert.deepEqual(said(await capsule({ stopCapsule: stopCapsuleReporting("refused") })), {
    state: "not-stopped",
    ended: false,
    lines: [`could not stop ${ses}: its pid names another process`],
  });
  const threw = await capsule({
    stopCapsule: async () => {
      throw new Error("door exploded");
    },
  });
  assert.deepEqual(said(threw), { state: "not-stopped", ended: false, lines: ["door exploded"] });

  assert.equal((await script(true, `script ${scr} had already ended`)).state, "already-ended");
  assert.equal((await script(true, `script ${scr} had already ended: process 4242 is now another process`)).state, "already-ended");
  assert.equal((await script(true, `transit ended script ${scr} and every process in its group with SIGTERM`)).state, "stopped");
  const survived = await script(false, `script ${scr}'s process group 4242 survived SIGKILL`);
  assert.deepEqual(said(survived), { state: "not-stopped", ended: false, lines: [`script ${scr}'s process group 4242 survived SIGKILL`] });
});

test("S8: stop treats a team mur stop finds not running (E-RUN-022) as already ended, and stalls the card", async () => {
  const gone = installMurStub();
  try {
    const p = makeRunProject({ stages: [{ name: "Team", roster: { path: "../../rosters/panel" }, workspace: "none" }, { name: "Done", roster: null }] });
    gone.setDoctor(path.join(p.dir, "rosters", "panel"), { exit: 0, stdout: READY });
    const board = await openBoard({ projectDir: p.dir });
    try {
      const preset = await loadTestPreset(p.presetFile);
      const [card] = await seedCards(board, [{ title: "Team work", stage: "Team" }]);
      const launcher = fakeLauncher();
      const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: p.dir, launcher, daemonId: dmn(1) });
      await engine.tick();
      const frm = launcher.launches[0].runId.formationId!;
      assert.match(frm, /^frm_/);

      const interventions = { stopFormation: (id: string) => stopFormation(id) };
      const r = await cli(p.dir, ["stop", "1", "--yes"], { interventions });
      assert.equal(r.code, 0, r.err);
      assert.ok(r.out.includes(`team ${frm} had already ended: mur stop found none of its members running`), r.out);
      assert.match(r.out, /card 1 is stalled in Team\n$/);
      assert.deepEqual(gone.calls().filter((c) => c[0] === "stop"), [["stop", frm]]);
      const [item] = await board.needsHuman({ cardId: card.cardId });
      assert.equal(item.kind, "card-stopped");
      launcher.endAll();
      await engine.drain();
    } finally {
      await board.close();
    }
  } finally {
    gone.restore();
  }
});
