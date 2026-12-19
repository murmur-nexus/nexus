// A stage's deliverable chooses where its card goes next: a `to_chosen` exit
// reads one `Track:` line from the run's one deliverable of kind `by`, and
// `return_to: <branch stage>, keep_track: true` returns to the track the card
// last ran there. Through the tick engine on a real board, with the fake
// launcher standing in for mur and the test writing each run's files.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { parse, stringify } from "yaml";

import { openBoard, type BoardEvent, type BoardService } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import {
  createTickEngine,
  formatEntry,
  promotionOf,
  type TickEngine,
  type TickEntry,
  type TickReport,
} from "../src/transit/run/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { makeReportStore, PASSING_PREFLIGHT, type ReportStoreFixture } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeTracksProject, rosterExec, seedCards, type SeedCard, type TracksProjectSpec } from "./support/transitRun.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const ALLOWED = ["Design", "Build.standard", "Build.frontier"];
const ALLOWED_TEXT = ALLOWED.join(", ");
const TRIAGED = "Triaged the card.";

interface BoardOpts {
  /** Review's `rejected` exit. */
  rejected?: Record<string, unknown>;
  /** Build's default_track; null for none (Design then routes its success to Build.standard). */
  buildDefault?: string | null;
  /** Build's tracks; default standard and frontier. */
  buildTracks?: string[];
  buildSlots?: number;
  allowed?: string[];
}

/** The chosen board: Triage chooses among Design, Build.standard and Build.frontier; Review returns to Build. */
function chosenBoard(opts: BoardOpts = {}): TracksProjectSpec {
  const buildDefault = opts.buildDefault === undefined ? "frontier" : opts.buildDefault;
  const tracks = opts.buildTracks ?? ["standard", "frontier"];
  return {
    manifests: ["triage", "design", "standard", "frontier", "review"],
    top: { deliverable_kinds: [{ name: "plan" }, { name: "build" }] },
    stages: [
      {
        name: "Triage",
        executor: rosterExec("triage"),
        produces: ["plan"],
        advance_on: "executor_success",
        on_outcome: { success: { to_chosen: { by: "plan", allowed: opts.allowed ?? ALLOWED } } },
      },
      {
        name: "Design",
        executor: rosterExec("design"),
        advance_on: "executor_success",
        ...(buildDefault === null ? { on_outcome: { success: { to: "Build.standard" } } } : {}),
      },
      {
        name: "Build",
        mode: "branch",
        ...(buildDefault === null ? {} : { default_track: buildDefault }),
        tracks: tracks.map((name) => ({ name, executor: rosterExec(name) })),
        produces: ["build"],
        advance_on: "executor_success",
        ...(opts.buildSlots === undefined ? {} : { stage_slots: opts.buildSlots }),
      },
      {
        name: "Review",
        executor: rosterExec("review"),
        advance_on: "executor_success",
        ...(opts.rejected === undefined ? {} : { on_outcome: { rejected: opts.rejected } }),
      },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  };
}

interface Setup {
  dir: string;
  presetFile: string;
  board: BoardService;
  preset: Preset;
  launcher: FakeLauncher;
  store: ReportStoreFixture;
  engine: TickEngine;
  manifests: Record<string, string>;
  ids: string[];
}

async function setup(opts: BoardOpts = {}, cards: SeedCard[] = [{ title: "The card", stage: "Triage" }]): Promise<Setup> {
  const project = makeTracksProject(chosenBoard(opts));
  made.push(project.dir, project.workspaceRoot);
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const ids = (await seedCards(board, cards)).map((c) => c.cardId);
  const launcher = fakeLauncher();
  const store = makeReportStore();
  made.push(store.stateDir);
  const engine = await createTickEngine({
    board,
    preset,
    projectDir: project.dir,
    launcher,
    daemonId: dmn(1),
    reports: store.reader,
    preflight: PASSING_PREFLIGHT,
  });
  return { dir: project.dir, presetFile: project.presetFile, board, preset, launcher, store, engine, manifests: project.manifests, ids };
}

function workdir(s: Setup, i: number): string {
  const launch = s.launcher.launches[i];
  assert.equal(launch.kind, "single");
  return launch.kind === "single" ? launch.request.workdir! : "";
}

function manifestOf(s: Setup, i: number): string | null {
  const launch = s.launcher.launches[i];
  return launch.kind === "single" ? (launch.request.manifestPath ?? null) : null;
}

type Deliv = { name: string; kind: string; uri: string };
const PLAN: Deliv = { name: "plan", kind: "plan", uri: "plan.md" };

/** Ends launch `i` with a concluded report of `outcome` attaching `deliverables`, after `files` are written in its workdir; ticks. */
async function finish(
  s: Setup,
  i: number,
  opts: { outcome?: "success" | "rejected" | "failed"; summary?: string; deliverables?: Deliv[]; files?: Record<string, string> } = {},
): Promise<TickReport> {
  const ws = workdir(s, i);
  for (const [name, text] of Object.entries(opts.files ?? {})) fs.writeFileSync(path.join(ws, name), text);
  s.store.write(s.launcher.launches[i].reportSessionId, {
    outcome: opts.outcome ?? "success",
    summary: opts.summary ?? TRIAGED,
    deliverables: opts.deliverables ?? [],
  });
  s.launcher.end(i);
  return await s.engine.tick();
}

/** Triage's run (launch `i`) attaching plan.md holding `plan`. */
function triage(s: Setup, i: number, plan: string): Promise<TickReport> {
  return finish(s, i, { deliverables: [PLAN], files: { "plan.md": plan } });
}

function find<K extends TickEntry["kind"]>(report: TickReport, kind: K, number = 1): Extract<TickEntry, { kind: K }> {
  const entry = report.entries.find((e) => e.kind === kind && "number" in e && e.number === number);
  assert.ok(entry, `no ${kind} entry for card ${number} in ${report.entries.map(formatEntry).join("\n")}`);
  return entry as Extract<TickEntry, { kind: K }>;
}

async function eventsOf(s: Setup, cardId: string, kind: string): Promise<BoardEvent[]> {
  return (await s.board.listEvents({ cardId })).filter((e) => e.kind === kind);
}

// ── S1: the happy path ──────────────────────────────────────────────────────

test("S1: a plan saying Track: Build.standard routes the card there, recorded as to + chosenBy, and standard runs next", async () => {
  const s = await setup();
  try {
    const [cardId] = s.ids;
    await s.engine.tick();
    const t2 = await triage(s, 0, "# Plan\n\nA common change.\n\nTrack: Build.standard\n");
    const routed = find(t2, "routed");
    assert.deepEqual(
      { ...routed },
      {
        kind: "routed",
        cardId,
        number: 1,
        stage: "Triage",
        to: "Build.standard",
        exit: "to_chosen",
        direction: "forward",
        chosenBy: { kind: "plan", name: "plan" },
      },
    );
    assert.equal(formatEntry(routed).endsWith('to Build.standard (to_chosen, forward) · chosen by plan "plan"'), true, formatEntry(routed));

    const [plan] = await s.board.listDeliverables(cardId, { kind: "plan" });
    const [transition] = await s.board.listTransitions(cardId);
    assert.deepEqual(
      [transition.outcome, transition.fromStage, transition.toStage, transition.toTrack, transition.exit, transition.chosenBy],
      ["routed", "Triage", "Build", "standard", "to", plan.deliverableId],
    );
    const [event] = await eventsOf(s, cardId, "card-routed");
    const payload = event.payload as Record<string, unknown>;
    assert.deepEqual([payload.from, payload.to, payload.exit, payload.direction], ["Triage", "Build.standard", "to_chosen", "forward"]);
    assert.deepEqual(payload.chosenBy, { deliverableId: plan.deliverableId, name: "plan", kind: "plan", uri: "plan.md" });

    // The routed tick dispatched Build.standard at once.
    assert.equal(s.launcher.launches.length, 2);
    assert.equal(manifestOf(s, 1), s.manifests.standard);
    assert.deepEqual(await eventsOf(s, cardId, "card-stalled"), []);
  } finally {
    await s.board.close();
  }
});

test("S1: Track: Design lands in Design with no track, and Track: Build.frontier on frontier", async () => {
  for (const [line, stage, track, manifest] of [
    ["Design", "Design", null, "design"],
    ["Build.frontier", "Build", "frontier", "frontier"],
  ] as const) {
    const s = await setup();
    try {
      const [cardId] = s.ids;
      await s.engine.tick();
      const t2 = await triage(s, 0, `Track: ${line}\n`);
      assert.equal(find(t2, "routed").to, line);
      const [transition] = await s.board.listTransitions(cardId);
      assert.deepEqual([transition.toStage, transition.toTrack, transition.exit], [stage, track, "to"]);
      assert.equal(manifestOf(s, 1), s.manifests[manifest]);
      assert.deepEqual(await eventsOf(s, cardId, "card-stalled"), []);
    } finally {
      await s.board.close();
    }
  }
});

// ── S2: bad choices stall in place ──────────────────────────────────────────

const reason = (middle: string) =>
  `to_chosen: the success exit of "Triage" reads its address from ${middle}; allowed: ${ALLOWED_TEXT}. The run's result: ${TRIAGED}`;

interface BadCase {
  name: string;
  deliverables?: Deliv[];
  files?: Record<string, string>;
  /** Prepares the workdir itself (a symbolic link). */
  prepare?: (ws: string) => void;
  reason: (ws: string) => string;
}

const BAD: BadCase[] = [
  {
    name: "(a) Track: Build, a place allowed under another spelling",
    files: { "plan.md": "Track: Build\n" },
    reason: () => reason(`plan deliverable "plan" (plan.md), which chose "Build", not an allowed address`),
  },
  { name: "(b) no Track: line", files: { "plan.md": "# Plan\n\nNo choice here.\n" }, reason: () => reason(`plan deliverable "plan" (plan.md), which has no "Track:" line`) },
  { name: "(c) no plan deliverable", deliverables: [], reason: () => reason("a plan deliverable, and this run attached none") },
  {
    name: "(d) two plan deliverables",
    deliverables: [PLAN, { name: "plan-2", kind: "plan", uri: "plan-2.md" }],
    files: { "plan.md": "Track: Build.standard\n", "plan-2.md": "Track: Design\n" },
    reason: () => reason(`a plan deliverable, and this run attached 2 ("plan", "plan-2"); it reads exactly one`),
  },
  {
    name: "(e) two Track: lines",
    files: { "plan.md": "Track: Build.standard\ntrack: Design\n" },
    reason: () => reason(`plan deliverable "plan" (plan.md), which has 2 "Track:" lines; it must have exactly one`),
  },
  { name: "(f) an empty value", files: { "plan.md": "Track:   \n" }, reason: () => reason(`plan deliverable "plan" (plan.md), whose "Track:" line names no address`) },
  {
    name: "(g) a symbolic link",
    prepare: (ws) => {
      fs.writeFileSync(path.join(ws, "real.md"), "Track: Build.standard\n");
      fs.symlinkSync(path.join(ws, "real.md"), path.join(ws, "plan.md"));
    },
    reason: (ws) => reason(`plan deliverable "plan" (plan.md), which could not be read: ${path.join(ws, "plan.md")} is a symbolic link; nexus does not follow it`),
  },
  {
    name: "(h) the line only inside a fence",
    files: { "plan.md": "# Plan\n\n```yaml\nTrack: Build.standard\n```\n" },
    reason: () => reason(`plan deliverable "plan" (plan.md), which has no "Track:" line`),
  },
  {
    name: "(i) Track: build.standard, the wrong case",
    files: { "plan.md": "Track: build.standard\n" },
    reason: () => reason(`plan deliverable "plan" (plan.md), which chose "build.standard", not an allowed address`),
  },
];

for (const bad of BAD) {
  test(`S2${bad.name}: the card stalls in Triage with the to_chosen reason, holds no lease, and keeps its plan`, async () => {
    const s = await setup();
    try {
      const [cardId] = s.ids;
      await s.engine.tick();
      const ws = workdir(s, 0);
      bad.prepare?.(ws);
      const deliverables = bad.deliverables ?? [PLAN];
      const t2 = await finish(s, 0, { deliverables, files: bad.files });
      const expected = bad.reason(ws);
      assert.equal(find(t2, "stalled").reason, expected);

      const card = await s.board.getCard(cardId);
      assert.deepEqual([card.stage, card.status], ["Triage", "stalled"]);
      const transitions = await s.board.listTransitions(cardId);
      assert.deepEqual(
        transitions.map((t) => [t.outcome, t.fromStage, t.toStage, t.chosenBy]),
        [["stalled", "Triage", "Triage", null]],
      );
      const stalled = await eventsOf(s, cardId, "card-stalled");
      assert.equal(stalled.length, 1);
      assert.equal(stalled[0].needsHuman, true);
      assert.equal(stalled[0].reason, expected);
      assert.deepEqual(await eventsOf(s, cardId, "card-routed"), []);
      assert.deepEqual((await s.board.needsHuman({ cardId })).length, 1);

      const launched = s.launcher.launches.length;
      await s.engine.tick();
      assert.equal(s.launcher.launches.length, launched, "nothing launches for a stalled card");
      assert.deepEqual((await s.board.liveLeases()).filter((l) => l.cardId === cardId), []);
      const plans = await s.board.listDeliverables(cardId, { kind: "plan" });
      assert.deepEqual(
        plans.map((d) => d.name),
        deliverables.map((d) => d.name),
      );
    } finally {
      await s.board.close();
    }
  });
}

test("S2 control: Track: Build.standard outside a fence routes, even with another inside one", async () => {
  const s = await setup();
  try {
    await s.engine.tick();
    const t2 = await triage(s, 0, "```\nTrack: Design\n```\n\nTrack: `Build.standard`\n");
    assert.equal(find(t2, "routed").to, "Build.standard");
  } finally {
    await s.board.close();
  }
});

// ── S3: keep_track ──────────────────────────────────────────────────────────

/** Triage chooses Build.standard, standard attaches build.md and succeeds, then Review (launch 2) ends `rejected`. */
async function throughStandardToRejection(s: Setup, beforeReview?: () => void): Promise<TickReport> {
  await s.engine.tick();
  await triage(s, 0, "Track: Build.standard\n");
  assert.equal(manifestOf(s, 1), s.manifests.standard);
  const t3 = await finish(s, 1, { summary: "Built.", deliverables: [{ name: "build", kind: "build", uri: "build.md" }], files: { "build.md": "built\n" } });
  assert.equal(find(t3, "advanced").to, "Review");
  beforeReview?.();
  return await finish(s, 2, { outcome: "rejected", summary: "Not yet." });
}

test("S3a: return_to: Build, keep_track: true after a standard run lands on standard, superseding as a plain return does", async () => {
  const s = await setup({ rejected: { return_to: "Build", keep_track: true } });
  try {
    const [cardId] = s.ids;
    const t4 = await throughStandardToRejection(s);
    const routed = find(t4, "routed");
    assert.deepEqual([routed.to, routed.exit, routed.direction, routed.chosenBy], ["Build.standard", "return_to", "back", null]);
    const back = (await s.board.listTransitions(cardId)).at(-1)!;
    assert.deepEqual([back.toStage, back.toTrack, back.exit, back.chosenBy], ["Build", "standard", "return_to", null]);
    assert.equal(manifestOf(s, 3), s.manifests.standard);
    const event = (await eventsOf(s, cardId, "card-routed")).at(-1)!;
    assert.deepEqual((event.payload as Record<string, unknown>).superseded, 1);
    const build = (await s.board.listDeliverables(cardId, { kind: "build", includeSuperseded: true }))[0];
    assert.notEqual(build.supersededAt, null);
    assert.equal((await s.board.listDeliverables(cardId, { kind: "plan" })).length, 1, "Triage's plan is not superseded");
  } finally {
    await s.board.close();
  }
});

test("S3b: a plain return_to: Build lands on default_track frontier, superseding the same", async () => {
  const s = await setup({ rejected: { return_to: "Build" } });
  try {
    const [cardId] = s.ids;
    const t4 = await throughStandardToRejection(s);
    assert.deepEqual([find(t4, "routed").to, find(t4, "routed").exit], ["Build.frontier", "return_to"]);
    assert.equal(manifestOf(s, 3), s.manifests.frontier);
    const event = (await eventsOf(s, cardId, "card-routed")).at(-1)!;
    assert.deepEqual((event.payload as Record<string, unknown>).superseded, 1);
  } finally {
    await s.board.close();
  }
});

test("S3c: a card that never ran Build takes default_track; with none it stalls in Review with the keep_track reason", async () => {
  const s = await setup({ rejected: { return_to: "Build", keep_track: true } }, [{ title: "Seeded", stage: "Review" }]);
  try {
    await s.engine.tick();
    const t2 = await finish(s, 0, { outcome: "rejected", summary: "Not yet." });
    assert.equal(find(t2, "routed").to, "Build.frontier");
  } finally {
    await s.board.close();
  }

  const n = await setup({ rejected: { return_to: "Build", keep_track: true }, buildDefault: null }, [{ title: "Seeded", stage: "Review" }]);
  try {
    const [cardId] = n.ids;
    await n.engine.tick();
    const t2 = await finish(n, 0, { outcome: "rejected", summary: "Not yet." });
    const expected =
      'keep_track: the rejected exit of "Review" returns the card to "Build" on the track it last ran there; ' +
      'it never ran a track there and "Build" has no default_track. The run\'s result: Not yet.';
    assert.equal(find(t2, "stalled").reason, expected);
    const card = await n.board.getCard(cardId);
    assert.deepEqual([card.stage, card.status], ["Review", "stalled"]);
    const [stalled] = await eventsOf(n, cardId, "card-stalled");
    assert.equal(stalled.reason, expected);
    assert.deepEqual((await n.board.listTransitions(cardId)).map((t) => [t.outcome, t.toStage]), [["stalled", "Review"]]);
    assert.deepEqual((await n.board.liveLeases()).filter((l) => l.cardId === cardId), []);
  } finally {
    await n.board.close();
  }
});

test("S3d: a preset reloaded without standard returns the card to frontier", async () => {
  const s = await setup({ rejected: { return_to: "Build", keep_track: true } });
  try {
    const [cardId] = s.ids;
    // The same preset with Build's standard track gone, and Triage no longer offering it.
    const raw = parse(fs.readFileSync(s.presetFile, "utf8")) as { stages: Record<string, any>[] };
    const [triageStage, , build] = raw.stages;
    triageStage.on_outcome.success.to_chosen.allowed = ["Design", "Build.frontier"];
    // A branch stage keeps two tracks or more: standard becomes careful.
    build.tracks = build.tracks.map((t: { name: string }) => (t.name === "standard" ? { ...t, name: "careful" } : t));
    const reloaded = path.join(path.dirname(s.presetFile), "reloaded.yaml");
    fs.writeFileSync(reloaded, stringify(raw));
    const next = await loadTestPreset(reloaded);
    const t4 = await throughStandardToRejection(s, () => s.engine.usePreset(next));
    assert.equal(find(t4, "routed").to, "Build.frontier");
    const back = (await s.board.listTransitions(cardId)).at(-1)!;
    assert.deepEqual([back.toStage, back.toTrack, back.exit], ["Build", "frontier", "return_to"]);
    assert.equal(manifestOf(s, 3), s.manifests.frontier);
  } finally {
    await s.board.close();
  }
});

// ── S4: admission ───────────────────────────────────────────────────────────

/** A stalled resident holds Build's one slot; the Triage card chooses Build.standard. */
async function waitingForBuild(): Promise<{ s: Setup; resident: string; cardId: string; plan: string }> {
  const s = await setup({ buildSlots: 1 }, [
    { title: "Resident", stage: "Build" },
    { title: "Chooser", stage: "Triage" },
  ]);
  const [resident, cardId] = s.ids;
  await s.board.write((tx) => {
    tx.setCardStatus(resident, "stalled");
    tx.appendEvent({ cardId: resident, kind: "card-stalled", payload: {}, needsHuman: true, reason: "held for the test" });
  });
  await s.engine.tick();
  assert.equal(s.launcher.launches.length, 1, "only Triage runs");
  const t2 = await triage(s, 0, "Track: Build.standard\n");
  const w = find(t2, "waiting", 2);
  assert.deepEqual([w.rule, w.to], ["stage-slots", "Build.standard"]);
  const card = await s.board.getCard(cardId);
  assert.deepEqual([card.stage, card.status], ["Triage", "complete"]);
  assert.deepEqual(await s.board.listTransitions(cardId), []);
  const [plan] = await s.board.listDeliverables(cardId, { kind: "plan" });
  const [waiting] = await eventsOf(s, cardId, "card-waiting");
  const payload = waiting.payload as Record<string, unknown>;
  assert.deepEqual([payload.from, payload.to, payload.exit, payload.direction], ["Triage", "Build.standard", "to_chosen", "forward"]);
  assert.deepEqual(payload.chosenBy, { deliverableId: plan.deliverableId, name: "plan", kind: "plan", uri: "plan.md" });
  // The choice is kept, not re-read: the file now says something else.
  fs.writeFileSync(path.join(workdir(s, 0), "plan.md"), "Track: Design\n");
  return { s, resident, cardId, plan: plan.deliverableId };
}

test("S4: a chosen Build.standard admission refuses waits complete, then is promoted there with the same chosenBy", async () => {
  const { s, resident, cardId, plan } = await waitingForBuild();
  try {
    await s.board.write((tx) => tx.archiveCard(resident));
    const t3 = await s.engine.tick();
    const routed = find(t3, "routed", 2);
    assert.deepEqual([routed.to, routed.exit, routed.direction, routed.chosenBy], ["Build.standard", "to_chosen", "forward", { kind: "plan", name: "plan" }]);
    const card = await s.board.getCard(cardId);
    assert.equal(card.stage, "Build");
    const [transition] = await s.board.listTransitions(cardId);
    assert.deepEqual([transition.toStage, transition.toTrack, transition.exit, transition.chosenBy], ["Build", "standard", "to", plan]);
    const [event] = await eventsOf(s, cardId, "card-routed");
    const payload = event.payload as Record<string, unknown>;
    assert.deepEqual([payload.exit, payload.afterWaiting, payload.to], ["to_chosen", true, "Build.standard"]);
    assert.deepEqual(payload.chosenBy, { deliverableId: plan, name: "plan", kind: "plan", uri: "plan.md" });
    assert.equal(manifestOf(s, 1), s.manifests.standard);
  } finally {
    await s.board.close();
  }
});

test("S4: with the plan row removed before promote, the card still moves, its transition chosenBy null", async () => {
  const { s, resident, cardId, plan } = await waitingForBuild();
  try {
    await s.board.write((tx) => tx.removeDeliverables(cardId, [plan]));
    await s.board.write((tx) => tx.archiveCard(resident));
    const t3 = await s.engine.tick();
    assert.equal(find(t3, "routed", 2).to, "Build.standard");
    const [transition] = await s.board.listTransitions(cardId);
    assert.deepEqual([transition.toTrack, transition.exit, transition.chosenBy], ["standard", "to", null]);
  } finally {
    await s.board.close();
  }
});

test("S4: promotionOf keeps a to_chosen waiting move's chosenBy, and none for to", async () => {
  const s = await setup();
  try {
    const card = { ...(await s.board.getCard(s.ids[0])), status: "complete" as const };
    const chosenBy = { deliverableId: "dlv_1", name: "plan", kind: "plan", uri: "plan.md" };
    const waiting = (payload: Record<string, unknown>): BoardEvent => ({
      eventId: "evt_1",
      boardId: "brd_1",
      cardId: card.cardId,
      kind: "card-waiting",
      name: null,
      payload,
      needsHuman: false,
      reason: null,
      at: 1,
    }) as BoardEvent;
    const chosen = promotionOf(s.preset, card, [waiting({ from: "Triage", to: "Build.standard", exit: "to_chosen", direction: "forward", chosenBy })]);
    assert.deepEqual([chosen?.to.name, chosen?.toTrack], ["Build", "standard"]);
    assert.deepEqual(chosen?.route, { exit: "to_chosen", direction: "forward", chosenBy });
    const plain = promotionOf(s.preset, card, [waiting({ from: "Triage", to: "Build.standard", exit: "to", direction: "forward", chosenBy })]);
    assert.deepEqual(plain?.route, { exit: "to", direction: "forward", chosenBy: null });
    const malformed = promotionOf(s.preset, card, [waiting({ from: "Triage", to: "Design", exit: "to_chosen", direction: "forward", chosenBy: { name: 1 } })]);
    assert.deepEqual(malformed?.route, { exit: "to_chosen", direction: "forward", chosenBy: null });
  } finally {
    await s.board.close();
  }
});
