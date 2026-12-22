// `nexus transit resume`'s resolution: each step's exact line, why and retry, and a stalled
// card's last session resolved through (a fake of) nexus's own resolveResume. The board and
// preset are real; the card is stalled by the tick engine over a fake launcher. Cases past the
// manifest step run on a threaded manifest; the default test manifest keeps no conversation.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import type { CapsuleRecord } from "../src/capsuleRegistry.js";
import type { ResolveResumeArgs, ResumeOutcome } from "../src/resumeResolution.js";
import type { ResumableSession } from "../src/sessionCatalog.js";
import { openBoard, type Card } from "../src/transit/board/index.js";
import { createTickEngine, transitContextId } from "../src/transit/run/index.js";
import { manifestConversation, manifestInferenceSettings } from "../src/transit/preset/manifest.js";
import { CHAT_HOLDS_DIR } from "../src/transit/run/chatHold.js";
import { cardRuns, type CardRun } from "../src/transit/session/cardRun.js";
import { checkCardResume, presetOverrideOf, resolveCardResume, type CardResumeOutcome } from "../src/transit/session/resume.js";
import type { InferenceOverride } from "../src/manifestOverlay.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { fakeClock } from "./support/transitBoard.js";
import { dispatchedScript, dmn, loadTestPreset, makeRunProject, seedCards, THREADED_AGENT_MANIFEST } from "./support/transitRun.js";
import { cli } from "./support/intervene.js";

const T0 = 1_790_065_600_000;
const BOARD = "brd_x";

const STAGES = [{ name: "Build" }, { name: "Ship", roster: { capsule: "local/shipper", version: "0.1.0" } }, { name: "Done", roster: null }];
const project = makeRunProject({ stages: STAGES, manifest: THREADED_AGENT_MANIFEST });
const presetP = loadTestPreset(project.presetFile);
/** The default test manifest: no `lifecycle`, so stateless. */
const stateless = makeRunProject({ stages: STAGES });
const statelessPresetP = loadTestPreset(stateless.presetFile);

function card(over: Partial<Card> = {}): Card {
  return {
    cardId: "crd_x",
    boardId: "brd_x",
    number: 7,
    title: "t",
    stage: "Build",
    status: "stalled",
    position: 0,
    epic: null,
    legacyId: null,
    archivedAt: null,
    createdAt: 0,
    updatedAt: 0,
    dependsOn: [],
    touches: [],
    running: false,
    ...over,
  };
}
const stoppedRun = (over: Partial<CardRun> = {}): CardRun => ({
  address: "Build",
  live: false,
  id: { kind: "session", sessionId: "ses_seven" },
  acquiredAt: 1,
  workspace: null,
  output: null,
  contextId: null,
  timing: { startedAt: null, readyAt: null, endedAt: null },
  model: null,
  modelFrom: null,
  effort: null,
  effortFrom: null,
  thinking: null,
  thinkingFrom: null,
  entrySessionId: null,
  ...over,
});

const neverResolve = async (): Promise<ResumeOutcome> => assert.fail("resolveResume was called");

async function resume(c: Card, runs: CardRun[], deps: Parameters<typeof resolveCardResume>[1] = { resolveResume: neverResolve }, track?: string) {
  return resolveCardResume({ preset: await presetP, boardId: BOARD, card: c, runs, projectDir: project.dir, ...(track ? { track } : {}) }, deps);
}

const refusedLine = (o: CardResumeOutcome) => {
  assert.equal(o.kind, "refused", JSON.stringify(o));
  return (o as { line: string }).line;
};

/** The refusal's `why` and `retry`, with its line. */
const refusal = (o: CardResumeOutcome) => {
  assert.equal(o.kind, "refused", JSON.stringify(o));
  const { line, why, retry } = o as { line: string; why: string; retry: boolean };
  return { line, why, retry };
};

const notFoundLine = (n: number, sessionId: string, workdir: string) =>
  `card ${n} cannot be resumed at Build: nexus finds no conversation for session ${sessionId} under ${workdir}; nexus transit retry ${n} runs the stage again`;

test("running, idle and no run are refused before anything is resolved", async () => {
  assert.deepEqual(refusal(await resume(card({ running: true }), [stoppedRun({ live: true })])), {
    line: "card 7 is still running; nexus transit attach 7 watches it",
    why: "its run is still going",
    retry: false,
  });
  assert.deepEqual(refusal(await resume(card({ status: "idle" }), [stoppedRun()])), {
    line: "card 7 is idle in Build, and the next tick may run it; resume a card once its run has stopped",
    why: "it is idle, and the next tick may run it",
    retry: false,
  });
  assert.deepEqual(refusal(await resume(card(), [])), {
    line: "card 7 has no session to resume at Build: no run of it there has started",
    why: "no run of it at Build has started",
    retry: false,
  });
});

test("a team names --resume; an executor that is not a manifest names the preset", async () => {
  const frm = formationId("d");
  assert.deepEqual(refusal(await resume(card(), [stoppedRun({ id: { kind: "formation", formationId: frm } })])), {
    line: `card 7 ran as team ${frm} at Build; mur run --roster takes no --resume, so there is no session to reopen. nexus transit retry 7 continues the lead's conversation`,
    why: "it ran as a team, and mur run --roster takes no --resume",
    retry: true,
  });
  assert.deepEqual(refusal(await resume(card({ stage: "Ship" }), [stoppedRun({ address: "Ship" })])), {
    line: `Ship is not run by a single manifest in ${project.presetFile}, so there is nothing for nexus to relaunch`,
    why: "Ship is not run by a single manifest",
    retry: false,
  });
});

test("S5: a gone workspace on the threaded manifest; a stateless manifest with a gone workspace gets the stateless line", async () => {
  assert.deepEqual(refusal(await resume(card(), [stoppedRun({ workspace: "/nowhere/ws-gone" })])), {
    line: "card 7's workspace /nowhere/ws-gone is gone",
    why: "its workspace /nowhere/ws-gone is gone",
    retry: false,
  });
  const preset = await statelessPresetP;
  const checked = checkCardResume({ preset, boardId: BOARD, card: card(), runs: [stoppedRun({ workspace: "/nowhere/ws-gone" })], projectDir: stateless.dir });
  assert.deepEqual(checked, {
    kind: "refused",
    line: `card 7 cannot be resumed at Build: its capsule keeps no conversation (${stateless.manifest} does not set lifecycle.conversation: threaded); nexus transit retry 7 runs the stage again`,
    why: "this stage's capsule keeps no conversation",
    retry: true,
  });
  // The stateless check decides before mur is asked.
  const resolved = await resolveCardResume(
    { preset, boardId: BOARD, card: card(), runs: [stoppedRun()], projectDir: stateless.dir },
    { resolveResume: neverResolve },
  );
  assert.deepEqual(resolved, checked);
});

test("S4: not found and none give the card's not-found line; any other error passes through verbatim", async () => {
  const message = 'No session "ses_seven" of this project has a conversation to continue. Run "nexus --resume" with no id to pick from the ones that do.';
  const expected = { line: notFoundLine(7, "ses_seven", project.dir), why: "nexus finds no conversation for its session", retry: true };
  assert.deepEqual(
    refusal(await resume(card(), [stoppedRun()], { resolveResume: async () => ({ kind: "error", message, notFound: true }) })),
    expected,
  );
  assert.deepEqual(refusal(await resume(card(), [stoppedRun()], { resolveResume: async () => ({ kind: "none" }) })), expected);
  const other = "mur cannot list this project's sessions";
  assert.deepEqual(refusal(await resume(card(), [stoppedRun()], { resolveResume: async () => ({ kind: "error", message: other }) })), {
    line: other,
    why: other,
    retry: false,
  });
});

test("S3: manifestConversation reads lifecycle.conversation in block and flow style", () => {
  const head = "name: local/x\nversion: 0.1.0\n";
  const cases: [string, ReturnType<typeof manifestConversation>][] = [
    [`${head}lifecycle:\n  conversation: threaded\n`, "threaded"],
    [`${head}lifecycle: { conversation: threaded }\n`, "threaded"],
    [`${head}lifecycle:\n  conversation: "threaded"\n`, "threaded"],
    [`${head}lifecycle:\n  conversation: 'threaded'\n`, "threaded"],
    [`${head}lifecycle:\n  conversation: stateless\n`, "stateless"],
    [`${head}lifecycle: { conversation: "stateless" }\n`, "stateless"],
    [head, "stateless"],
    [`${head}lifecycle:\n`, "stateless"],
    [`${head}lifecycle:\n  conversation:\n`, "stateless"],
    [`${head}lifecycle:\n  - conversation: threaded\n`, "unknown"],
    [`${head}lifecycle: threaded\n`, "unknown"],
    ["name: [unclosed\n  : : :", "unknown"],
    ["- name: local/x\n- lifecycle: {}\n", "unknown"],
    [`${head}lifecycle:\n  conversation: banana\n`, "unknown"],
  ];
  for (const [text, want] of cases) assert.equal(manifestConversation(text), want, JSON.stringify(text));
});

test("S3: a manifest checkCardResume cannot read is unknown: it goes on to the workspace check, then to the lookup", async () => {
  const preset = await statelessPresetP;
  const unreadable = () => {
    throw new Error("EACCES");
  };
  const input = { preset, boardId: BOARD, card: card(), projectDir: stateless.dir };
  assert.deepEqual(checkCardResume({ ...input, runs: [stoppedRun({ workspace: "/nowhere/ws-gone" })] }, { readManifest: unreadable }), {
    kind: "refused",
    line: "card 7's workspace /nowhere/ws-gone is gone",
    why: "its workspace /nowhere/ws-gone is gone",
    retry: false,
  });
  const run = stoppedRun();
  assert.deepEqual(checkCardResume({ ...input, runs: [run] }, { readManifest: unreadable }), {
    kind: "resumable",
    run,
    sessionId: "ses_seven",
    manifestPath: stateless.manifest,
    workdir: stateless.dir,
  });
  // A manifest that does not say is unknown too.
  assert.equal(checkCardResume({ ...input, runs: [run] }, { readManifest: () => "lifecycle: [x]\n" }).kind, "resumable");
});

test("S1: nexus transit resume on a stateless capsule's stalled card exits 1 with the card's line, holds nothing and moves nothing", async () => {
  const p = makeRunProject({ stages: [{ name: "Build" }] });
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: p.dir, clock });
  const preset = await loadTestPreset(p.presetFile);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: p.dir, launcher, daemonId: dmn(1) });
  const holds = path.join(board.paths.dir, CHAT_HOLDS_DIR);
  try {
    await seedCards(board, [{ title: "Teach the dog to sit", stage: "Build" }]);
    await engine.tick();
    launcher.end(0, { exitCode: 1, firstError: "error[E-RUN-040]: the task failed" });
    await engine.tick();
    const [stored] = await board.listCards();
    assert.equal(stored.status, "stalled");

    const resumed = await cli(p.dir, ["resume", "1"]);
    assert.equal(resumed.code, 1);
    assert.equal(
      resumed.err,
      `card 1 cannot be resumed at Build: its capsule keeps no conversation (${p.manifest} does not set lifecycle.conversation: threaded); nexus transit retry 1 runs the stage again\n`,
    );
    assert.equal(resumed.out, "");
    assert.deepEqual(fs.existsSync(holds) ? fs.readdirSync(holds) : [], [], "no chat hold is left");
    assert.equal((await board.getCard(stored.cardId)).status, "stalled");
  } finally {
    await board.close();
  }
});

test("a session that ran under the conversation every card at its stage shared is refused before resolveResume", async () => {
  const c = card();
  const own = transitContextId(BOARD, c.cardId, "Build");
  const shared = "ctx_0123456789abcdef0123456789abcdef";
  assert.deepEqual(refusal(await resume(c, [stoppedRun({ contextId: shared })])), {
    line: `card 7's session ses_seven ran under conversation ${shared}, which every card at Build shared, not under card 7's own conversation ${own}; nexus transit retry 7 reruns the stage instead`,
    why: "its session ran under the conversation every card at Build shared",
    retry: true,
  });

  // The card's own conversation, or none recorded, goes on to resolveResume.
  for (const contextId of [own, null]) {
    const calls: ResolveResumeArgs[] = [];
    const outcome = await resume(c, [stoppedRun({ contextId })], {
      resolveResume: async (args) => {
        calls.push(args);
        return { kind: "none" };
      },
    });
    assert.equal(refusedLine(outcome), notFoundLine(7, "ses_seven", project.dir));
    assert.equal(calls.length, 1);
  }
});

test("several stopped runs are refused without --track, and --track picks one", async () => {
  const runs = [stoppedRun({ address: "Build.a" }), stoppedRun({ address: "Build.b", id: { kind: "session", sessionId: "ses_b" } })];
  const several = refusal(await resume(card(), runs));
  assert.match(several.line, /^card 7 has 2 runs at Build; name one with --track:/);
  assert.equal(several.why, "it has no single stopped run at Build to resume");
  assert.equal(several.retry, false);
  // Build.b names no track of the preset's Build, so the manifest check refuses it: the pick itself was made.
  assert.equal(
    refusedLine(await resume(card(), runs, { resolveResume: neverResolve }, "b")),
    `Build.b is not run by a single manifest in ${project.presetFile}, so there is nothing for nexus to relaunch`,
  );
});

test("S2: a threaded capsule's stalled card's released session resolves to the preset's manifest, the claim's workspace, and nexus's resume", async () => {
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: project.dir, clock });
  const preset = await presetP;
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1) });
  try {
    await seedCards(board, [{ title: "Teach the dog to sit", stage: "Build" }]);
    await engine.tick();
    launcher.end(0, { exitCode: 1, firstError: "error[E-RUN-040]: the task failed" });
    await engine.tick();
    const sessionId = launcher.launches[0].runId.sessionId!;
    const [stored] = await board.listCards();
    const c = await board.getCard(stored.cardId);
    assert.equal(c.status, "stalled");
    const runs = await cardRuns(board, c);
    const { boardId } = await board.info();
    // The run went under the card's own conversation, so resume goes on.
    assert.equal(runs[0].contextId, transitContextId(boardId, c.cardId, "Build"));
    const workspace = runs[0].workspace!;
    assert.ok(workspace !== null && fs.existsSync(workspace), "the run had a workspace");

    const calls: ResolveResumeArgs[] = [];
    const reachable: CapsuleRecord[] = [];
    const running = capsuleRecord({ sessionId });
    const conversation = { contextId: "ctx_1", messages: [] } as unknown as NonNullable<Extract<ResumeOutcome, { kind: "resume" }>["conversation"]>;
    const session = (withRunning: boolean): ResumableSession =>
      ({ sessionId, contextId: "ctx_1", ...(withRunning ? { running } : {}) }) as unknown as ResumableSession;

    const fake = (withRunning: boolean, answers: boolean) => ({
      resolveResume: async (args: ResolveResumeArgs): Promise<ResumeOutcome> => {
        calls.push(args);
        return { kind: "resume", session: session(withRunning), conversation };
      },
      capsuleReachable: async (record: CapsuleRecord) => {
        reachable.push(record);
        return answers;
      },
    });

    const ready = await resolveCardResume({ preset, boardId, card: c, runs, projectDir: project.dir }, fake(false, true));
    assert.deepEqual(ready, {
      kind: "ready",
      target: { manifestPath: project.manifest, workdir: workspace, resume: { sessionId, contextId: "ctx_1", conversation }, conversationOnly: true },
    });
    assert.deepEqual(calls, [{ continueFlag: false, resumeId: sessionId, workdir: workspace }]);
    assert.deepEqual(reachable, [], "nothing to ask when no capsule serves the session");

    const unreachable = await resolveCardResume({ preset, boardId, card: c, runs, projectDir: project.dir }, fake(true, false));
    assert.equal(unreachable.kind === "ready" && unreachable.target.attach, undefined);
    assert.equal(reachable[0], running, "the record itself is asked");

    const reattach = await resolveCardResume({ preset, boardId, card: c, runs, projectDir: project.dir }, fake(true, true));
    assert.equal(reattach.kind, "ready");
    const attach = (reattach as { target: { attach?: { sessionId: string } } }).target.attach;
    assert.equal(attach?.sessionId, sessionId);
    assert.equal(reattach.kind === "ready" && reattach.target.conversationOnly, true, "a reattached chat stops its capsule too");

    // A run whose workspace was null resumes under the project directory.
    calls.length = 0;
    await resolveCardResume({ preset, boardId, card: c, runs: [{ ...runs[0], workspace: null }], projectDir: project.dir }, fake(false, true));
    assert.equal(calls[0].workdir, project.dir);
    assert.equal((await board.getCard(c.cardId)).status, "stalled", "resolving moves nothing");
  } finally {
    await board.close();
  }
});

test("S12: a script run is not resumed; retry runs it again", async () => {
  assert.deepEqual(refusal(await resume(card(), [stoppedRun({ id: { kind: "script", scriptId: "scr_77_0123abcd" }, output: "/p/x.log" })])), {
    line: "card 7's run at Build was a script (scr_77_0123abcd): a script is not resumed; nexus transit retry 7 runs it again",
    why: "its run was a script, which is not resumed",
    retry: true,
  });

  const failed = await dispatchedScript("exit 3");
  try {
    await failed.engine.drain();
    assert.equal((await failed.board.getCard(failed.card.cardId)).status, "stalled");
    const resumed = await cli(failed.project.dir, ["resume", "1"]);
    assert.equal(resumed.code, 1);
    assert.equal(resumed.err.trim(), `card 1's run at Build was a script (${failed.scriptId}): a script is not resumed; nexus transit retry 1 runs it again`);
  } finally {
    await failed.board.close();
  }
});

// ── S7: a run whose preset set its model resumes on that model (d3497c63) ───

const resumable = (sessionId: string) => ({
  resolveResume: async (): Promise<ResumeOutcome> => ({
    kind: "resume",
    session: { sessionId, contextId: "ctx_1" } as unknown as ResumableSession,
    conversation: { contextId: "ctx_1", messages: [] } as unknown as NonNullable<Extract<ResumeOutcome, { kind: "resume" }>["conversation"]>,
  }),
});

test("S7: a run with the preset's model relaunches from the copy with that model; a run with the manifest's model from the original", async () => {
  const preset = await presetP;
  const fromPreset = await resolveCardResume(
    { preset, boardId: BOARD, card: card(), runs: [stoppedRun({ model: "haiku", modelFrom: "preset" })], projectDir: project.dir },
    resumable("ses_seven"),
  );
  assert.equal(fromPreset.kind, "ready");
  const copy = fromPreset.kind === "ready" ? fromPreset.target.manifestPath : "";
  assert.equal(path.dirname(copy), path.dirname(project.manifest));
  assert.match(path.basename(copy), /^murmur\.nexus-model-[0-9a-f]{12}\.yaml$/);
  assert.equal(fs.readFileSync(copy, "utf8"), THREADED_AGENT_MANIFEST.replace("model: stub", "model: haiku"));
  assert.equal(fs.readFileSync(project.manifest, "utf8"), THREADED_AGENT_MANIFEST, "the original is never written");

  for (const run of [stoppedRun({ model: "stub", modelFrom: "manifest" }), stoppedRun()]) {
    const plain = await resolveCardResume({ preset, boardId: BOARD, card: card(), runs: [run], projectDir: project.dir }, resumable("ses_seven"));
    assert.equal(plain.kind === "ready" && plain.target.manifestPath, project.manifest);
  }
});

test("S7: a copy that cannot be prepared refuses the resume, naming the settings", async () => {
  const preset = await presetP;
  const cases: [Partial<CardRun>, InferenceOverride, string][] = [
    [{ model: "opus", modelFrom: "preset" }, { model: "opus", effort: null, thinking: null }, "model opus"],
    [
      { model: "haiku", modelFrom: "preset", effort: "low", effortFrom: "preset", thinking: "enabled", thinkingFrom: "manifest" },
      { model: "haiku", effort: "low", thinking: null },
      "model haiku, effort low",
    ],
    [
      { model: "stub", modelFrom: "manifest", effort: "high", effortFrom: "preset", thinking: "disabled", thinkingFrom: "preset" },
      { model: null, effort: "high", thinking: "disabled" },
      "effort high, thinking disabled",
    ],
  ];
  for (const [over, override, settings] of cases) {
    const asked: [string, InferenceOverride][] = [];
    const refusedResume = await resolveCardResume(
      { preset, boardId: BOARD, card: card(), runs: [stoppedRun(over)], projectDir: project.dir },
      {
        ...resumable("ses_seven"),
        prepareInferenceManifest: (manifestPath, o) => {
          asked.push([manifestPath, o]);
          return { ok: false, reason: "manifest has no inference: block, so it runs no model" };
        },
      },
    );
    assert.deepEqual(asked, [[project.manifest, override]]);
    assert.deepEqual(refusal(refusedResume), {
      line: `card 7 cannot be resumed at Build: the manifest with the inference settings its run used (${settings}) could not be prepared: manifest has no inference: block, so it runs no model`,
      why: `the manifest with the inference settings its run used (${settings}) could not be prepared`,
      retry: false,
    });
  }
});

// ── S7 (6a489f68): effort and thinking resume as the model does ─────────────

test("presetOverrideOf: each value whose source is the preset; a thinking other than enabled or disabled is null", () => {
  assert.deepEqual(presetOverrideOf(stoppedRun()), { model: null, effort: null, thinking: null });
  assert.deepEqual(
    presetOverrideOf(stoppedRun({ model: "sonnet", modelFrom: "manifest", effort: "low", effortFrom: "preset", thinking: "enabled", thinkingFrom: "manifest" })),
    { model: null, effort: "low", thinking: null },
  );
  assert.deepEqual(
    presetOverrideOf(stoppedRun({ model: "haiku", modelFrom: "preset", effort: null, effortFrom: null, thinking: "enabled", thinkingFrom: "preset" })),
    { model: "haiku", effort: null, thinking: "enabled" },
  );
  assert.deepEqual(presetOverrideOf(stoppedRun({ thinking: "maybe", thinkingFrom: "preset" })), { model: null, effort: null, thinking: null });
});

test("S7: a run with the preset's effort relaunches from a copy with that effort and the manifest's model; the manifest's effort alone launches the original", async () => {
  const preset = await presetP;
  const fromPreset = await resolveCardResume(
    {
      preset,
      boardId: BOARD,
      card: card(),
      runs: [stoppedRun({ model: "stub", modelFrom: "manifest", effort: "low", effortFrom: "preset", thinking: "enabled", thinkingFrom: "preset" })],
      projectDir: project.dir,
    },
    resumable("ses_seven"),
  );
  assert.equal(fromPreset.kind, "ready");
  const copy = fromPreset.kind === "ready" ? fromPreset.target.manifestPath : "";
  assert.match(path.basename(copy), /^murmur\.nexus-model-[0-9a-f]{12}\.yaml$/);
  assert.deepEqual(manifestInferenceSettings(fs.readFileSync(copy, "utf8")), { model: "stub", effort: "low", thinking: "enabled" });
  assert.equal(fs.readFileSync(project.manifest, "utf8"), THREADED_AGENT_MANIFEST, "the original is never written");

  // Recorded before this slice (no effort keys), or with the manifest's own effort: the original.
  for (const run of [stoppedRun({ model: "stub", modelFrom: "manifest" }), stoppedRun({ model: "stub", modelFrom: "manifest", effort: "medium", effortFrom: "manifest" })]) {
    const plain = await resolveCardResume({ preset, boardId: BOARD, card: card(), runs: [run], projectDir: project.dir }, resumable("ses_seven"));
    assert.equal(plain.kind === "ready" && plain.target.manifestPath, project.manifest);
  }
});

test("S7: through the engine, resume relaunches the very copy the run launched with", async () => {
  const { makeTracksProject, rosterExec } = await import("./support/transitRun.js");
  const p = makeTracksProject({
    manifests: ["agent"],
    manifestText: { agent: THREADED_AGENT_MANIFEST },
    stages: [
      { name: "Build", executor: rosterExec("agent", { model: "haiku", effort: "high" }), advance_on: "executor_success" },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  });
  const board = await openBoard({ projectDir: p.dir });
  const preset = await loadTestPreset(p.presetFile);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: p.dir, launcher, daemonId: dmn(1) });
  try {
    await seedCards(board, [{ title: "Sit", stage: "Build" }]);
    await engine.tick();
    launcher.end(0, { exitCode: 1, firstError: "error[E-RUN-040]: the task failed" });
    await engine.tick();
    const launched = launcher.launches[0];
    const launchedManifest = launched.kind === "single" ? launched.request.manifestPath : undefined;
    assert.notEqual(launchedManifest, p.manifests.agent);
    const [stored] = await board.listCards();
    const c = await board.getCard(stored.cardId);
    assert.equal(c.status, "stalled");
    const runs = await cardRuns(board, c);
    assert.deepEqual([runs[0].model, runs[0].modelFrom, runs[0].effort, runs[0].effortFrom], ["haiku", "preset", "high", "preset"]);
    const { boardId } = await board.info();
    const ready = await resolveCardResume({ preset, boardId, card: c, runs, projectDir: p.dir }, resumable(launched.runId.sessionId!));
    assert.equal(ready.kind === "ready" && ready.target.manifestPath, launchedManifest);
  } finally {
    await board.close();
    fs.rmSync(p.dir, { recursive: true, force: true });
    fs.rmSync(p.workspaceRoot, { recursive: true, force: true });
  }
});
