// A `skip_if` that names a track of the next stage (`skip_if.track`): when the
// rule holds and the stage is skipped, the card enters the next stage on that
// track instead of its `default_track`. Pinned here: the tick, transition,
// event payload and log line of a skip with a track and of one without; a card
// the rule does not hold for runs the stage and is routed as before; a refused
// entry waits with the track in `to` and promote enters the card on it; and the
// loader refuses a track the next stage cannot take, on the skipping stage at
// `skip_if.track`. Real /bin/sh scripts on a tmpdir board.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";

import { openBoard, type BoardEvent, type BoardService } from "../src/transit/board/index.js";
import { formatEventLine } from "../src/transit/intervene/eventLine.js";
import { formatIssue, loadPresetText, PresetLoadError, type PresetIssue } from "../src/transit/preset/index.js";
import { createTickEngine, formatEntry, type TickEntry } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { produce } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeTracksProject, seedCards } from "./support/transitRun.js";

type Obj = Record<string, unknown>;

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const DAEMON = dmn(1);
const TRACK_RULE = 'change is "proof-gap"; enters track "careful"';
const PLAIN_RULE = 'change is "proof-gap"';

interface World {
  board: BoardService;
  mark: string;
  /** One tick, then the runs it launched drained: the tick's entries and the drain's. */
  tick: () => Promise<TickEntry[]>;
  /** Seeds one card at Build with field `change` set. */
  seed: (change: string) => Promise<{ cardId: string; number: number }>;
}

/** `touch "<mark>/<name>-$number"`. */
function touch(mark: string, name: string): string {
  return `touch "${mark}/${name}-$number"`;
}

function scriptExec(apply: string): Obj {
  return { type: "script", apply, reverse: "true" };
}

/** Build (skip_if on `change: proof-gap`, plus `skipIf`), Prove (branch: standard, careful), Done. */
function stages(mark: string, opts: { skipIf?: Obj; build?: Obj; prove?: Obj } = {}): Obj[] {
  return [
    {
      name: "Build",
      executor: scriptExec(touch(mark, "build")),
      advance_on: "executor_success",
      skip_if: { fields: { change: "proof-gap" }, track: "careful", ...opts.skipIf },
      ...opts.build,
    },
    {
      name: "Prove",
      mode: "branch",
      default_track: "standard",
      tracks: [
        { name: "standard", executor: scriptExec(touch(mark, "standard")) },
        { name: "careful", executor: scriptExec(touch(mark, "careful")) },
      ],
      advance_on: "executor_success",
      ...opts.prove,
    },
    { name: "Done", executor: null, advance_on: "manual" },
  ];
}

async function world(build: (mark: string) => Obj[], top: Obj = {}): Promise<World> {
  const mark = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-skiptrack-mark-")));
  made.push(mark);
  const project = makeTracksProject({ manifests: [], stages: build(mark), top: { card_fields: [{ name: "change", type: "text" }], ...top } });
  made.push(project.dir, project.workspaceRoot);
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const engine = await createTickEngine({
    board,
    preset,
    projectDir: project.dir,
    launcher: fakeLauncher(),
    reports: NO_REPORT_STORE,
    daemonId: DAEMON,
    preflight: PASSING_PREFLIGHT,
  });
  const tick = async (): Promise<TickEntry[]> => {
    const entries = (await engine.tick()).entries;
    entries.push(...(await engine.drain()).entries);
    return entries;
  };
  const seed = async (change: string) => {
    const [card] = await seedCards(board, [{ title: "card 1", stage: "Build" }]);
    await board.write((tx) => tx.setField(card!.cardId, { name: "change", type: "text", value: change }));
    return { cardId: card!.cardId, number: card!.number };
  };
  return { board, mark, tick, seed };
}

function of<K extends TickEntry["kind"]>(entries: TickEntry[], kind: K): Extract<TickEntry, { kind: K }>[] {
  return entries.filter((e) => e.kind === kind) as Extract<TickEntry, { kind: K }>[];
}

async function events(board: BoardService, cardId: string, kind: string): Promise<BoardEvent[]> {
  return (await board.listEvents({ cardId })).filter((e) => e.kind === kind);
}

const show = (entries: TickEntry[]) => entries.map(formatEntry).join("\n");
const exists = (w: World, name: string, n: number) => fs.existsSync(path.join(w.mark, `${name}-${n}`));

// ── S1 ──────────────────────────────────────────────────────────────────────

test("S1: a skip with a track enters the next stage on that track, and the rule text names it everywhere", async () => {
  const w = await world((mark) => stages(mark));
  const a = await w.seed("proof-gap");
  const n = a.number;
  const first = await w.tick();

  const bypassed = of(first, "bypassed");
  assert.equal(bypassed.length, 1, show(first));
  assert.deepEqual(bypassed[0], { kind: "bypassed", cardId: a.cardId, number: n, stage: "Build", to: "Prove.careful", rule: TRACK_RULE, moved: true });
  assert.equal(formatEntry(bypassed[0]!), `bypassed   card ${n}  Build  skip_if: change is "proof-gap"; enters track "careful"; to Prove.careful`);
  assert.equal(of(first, "dispatched").length, 0, show(first));
  assert.equal(exists(w, "build", n), false);

  const transitions = await w.board.listTransitions(a.cardId);
  assert.equal(transitions.length, 1);
  const t = transitions[0]!;
  assert.deepEqual([t.fromStage, t.fromTrack, t.toStage, t.toTrack], ["Build", null, "Prove", "careful"]);
  assert.equal(t.outcome, "advanced");
  assert.equal(t.resultSummary, `skipped by skip_if: ${TRACK_RULE}`);

  const advanced = await events(w.board, a.cardId, "card-advanced");
  assert.equal(advanced.length, 1);
  assert.deepEqual(advanced[0]!.payload, {
    from: "Build",
    to: "Prove.careful",
    skipRule: TRACK_RULE,
    skipIf: { fields: { change: ["proof-gap"] }, has: [], lacks: [], track: "careful" },
  });
  const line = formatEventLine(advanced[0]!);
  assert.ok(line.includes("Build → Prove.careful"), line);
  assert.ok(line.includes(`skip_if ${TRACK_RULE}`), line);

  const second = await w.tick();
  assert.deepEqual(of(second, "dispatched").map((e) => e.address), ["Prove.careful"], show(second));
  assert.equal(exists(w, "careful", n), true);
  assert.equal(exists(w, "standard", n), false);
});

// ── S2 ──────────────────────────────────────────────────────────────────────

test("S2: a skip without a track enters the next stage's default track and writes what it wrote before", async () => {
  const w = await world((mark) => stages(mark, { skipIf: { track: undefined } }));
  const a = await w.seed("proof-gap");
  const n = a.number;
  const first = await w.tick();

  const bypassed = of(first, "bypassed");
  assert.equal(bypassed.length, 1, show(first));
  assert.equal(bypassed[0]!.to, "Prove.standard");
  assert.equal(bypassed[0]!.rule, PLAIN_RULE);
  assert.equal(formatEntry(bypassed[0]!), `bypassed   card ${n}  Build  skip_if: change is "proof-gap"; to Prove.standard`);
  assert.equal((await w.board.listTransitions(a.cardId))[0]!.toTrack, "standard");
  const advanced = await events(w.board, a.cardId, "card-advanced");
  assert.deepEqual(advanced[0]!.payload, {
    from: "Build",
    to: "Prove.standard",
    skipRule: PLAIN_RULE,
    skipIf: { fields: { change: ["proof-gap"] }, has: [], lacks: [] },
  });

  const second = await w.tick();
  assert.deepEqual(of(second, "dispatched").map((e) => e.address), ["Prove.standard"], show(second));
});

// ── S3 ──────────────────────────────────────────────────────────────────────

test("S3: a card the rule does not hold for runs Build and enters Prove on its default track", async () => {
  const w = await world((mark) => stages(mark));
  const a = await w.seed("code");
  const first = await w.tick();
  assert.equal(of(first, "bypassed").length, 0, show(first));
  assert.deepEqual(of(first, "dispatched").map((e) => e.address), ["Build"], show(first));
  assert.equal(exists(w, "build", a.number), true);
  const intoProve = (await w.board.listTransitions(a.cardId)).filter((t) => t.toStage === "Prove");
  assert.equal(intoProve.length, 1, show(first));
  assert.equal(intoProve.at(-1)!.toTrack, "standard");
});

// ── S4 ──────────────────────────────────────────────────────────────────────

test("S4: a refused entry waits with the track in its address, and promote enters the card on that track", async () => {
  const w = await world((mark) => stages(mark, { build: { produces: ["build-log"] }, prove: { requires: ["build-log"] } }), {
    deliverable_kinds: [{ name: "build-log" }],
  });
  const a = await w.seed("proof-gap");
  const first = await w.tick();
  const bypassed = of(first, "bypassed");
  assert.equal(bypassed.length, 1, show(first));
  assert.equal(bypassed[0]!.moved, false);
  assert.equal(bypassed[0]!.to, "Prove.careful");
  const waiting = of(first, "waiting");
  assert.equal(waiting.length, 1, show(first));
  assert.equal(waiting[0]!.rule, "requires");
  assert.ok(first.indexOf(bypassed[0]!) < first.indexOf(waiting[0]!));

  const card = await w.board.findCard({ cardId: a.cardId });
  assert.equal(card?.stage, "Build");
  assert.equal(card?.status, "complete");
  const waits = await events(w.board, a.cardId, "card-waiting");
  assert.equal(waits.length, 1);
  const payload = waits[0]!.payload as Record<string, unknown>;
  assert.equal(payload.to, "Prove.careful");
  assert.ok(String(payload.skipRule).includes('enters track "careful"'), String(payload.skipRule));
  assert.equal((payload.skipIf as Record<string, unknown>).track, "careful");

  await produce(w.board, a.cardId, "Build", [{ name: "log", kind: "build-log" }]);
  const later: TickEntry[] = [];
  for (let i = 0; i < 5; i++) {
    later.push(...(await w.tick()));
    if ((await w.board.listTransitions(a.cardId)).some((t) => t.toStage === "Prove")) break;
  }
  const intoProve = (await w.board.listTransitions(a.cardId)).filter((t) => t.toStage === "Prove");
  assert.equal(intoProve.length, 1, show(later));
  assert.equal(intoProve[0]!.toTrack, "careful");
  const proveDispatch = of(later, "dispatched").find((e) => e.address.startsWith("Prove"));
  assert.equal(proveDispatch?.address, "Prove.careful", show(later));
});

// ── S5: the loader ──────────────────────────────────────────────────────────

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-skiptrack-")));
made.push(DIR);
const FILE = path.join(DIR, "preset.yaml");
const script = (): Obj => ({ type: "script", apply: "true", reverse: "true" });

/** Build (`skip_if` on change, plus `skipIf`), Prove (branch: standard, rush), Done; `edit` rewrites the stage list. */
function preset(skipIf: Obj, edit?: (stages: Obj[]) => Obj[]): string {
  let list: Obj[] = [
    { name: "Build", executor: script(), advance_on: "executor_success", skip_if: { fields: { change: "proof-gap" }, ...skipIf } },
    {
      name: "Prove",
      mode: "branch",
      default_track: "standard",
      tracks: [
        { name: "standard", executor: script() },
        { name: "rush", executor: script() },
      ],
      advance_on: "executor_success",
    },
    { name: "Done", executor: null, advance_on: "manual" },
  ];
  if (edit !== undefined) list = edit(list);
  return stringify({ version: 2, name: "skip track", card_fields: [{ name: "change", type: "text" }], stages: list });
}

const load = (text: string) => loadPresetText(text, { file: FILE, baseDir: DIR });

async function issues(text: string): Promise<readonly PresetIssue[]> {
  try {
    await load(text);
  } catch (error) {
    assert.ok(error instanceof PresetLoadError, String(error));
    return error.issues;
  }
  assert.fail("the preset loaded");
}

/** Exactly one issue, on stage Build at `field`, with `message`; the issue. */
async function only(text: string, field: string, message: string): Promise<PresetIssue> {
  const all = await issues(text);
  assert.equal(all.length, 1, all.map(formatIssue).join("\n"));
  const issue = all[0]!;
  assert.equal(issue.stage, "Build", formatIssue(issue));
  assert.equal(issue.track, undefined, formatIssue(issue));
  assert.equal(issue.field, field, formatIssue(issue));
  assert.equal(issue.message, message);
  return issue;
}

test("S5a: a track the next stage does not have is refused on the skipping stage, naming the rule and the track", async () => {
  const issue = await only(
    preset({ track: "careful" }),
    "skip_if.track",
    'skip_if.track "careful" is not a track of the next stage "Prove" (tracks: "standard", "rush")',
  );
  const text = formatIssue(issue);
  assert.ok(text.includes('stage "Build"'), text);
  assert.ok(text.includes("skip_if.track"), text);
  assert.ok(text.includes('"careful"'), text);
});

test("S5b: a track is refused when the next stage has no tracks", async () => {
  await only(
    preset({ track: "careful" }, (s) => [s[0]!, { name: "Test", executor: script(), advance_on: "executor_success" }, s[2]!]),
    "skip_if.track",
    'skip_if.track "careful" names a track of the next stage, and the next stage "Test" has no tracks',
  );
});

test("S5c: a track is refused when the next stage is fan_out", async () => {
  await only(
    preset({ track: "careful" }, (s) => {
      const prove = { ...s[1]! };
      prove.mode = "fan_out";
      delete prove.default_track;
      return [s[0]!, prove, { name: "Join", join: "all", executor: script(), advance_on: "executor_success" }, s[2]!];
    }),
    "skip_if.track",
    'skip_if.track "careful" names one track to enter, and the next stage "Prove" is fan_out: a card there runs every track',
  );
});

test("S5d: a track that is not a non-blank string is refused", async () => {
  await only(preset({ track: 3 }), "skip_if.track", "skip_if.track names a track of the next stage; got 3");
  await only(preset({ track: "" }), "skip_if.track", 'skip_if.track names a track of the next stage; got ""');
  await only(preset({ track: ["careful"] }), "skip_if.track", "skip_if.track names a track of the next stage; got a list");
});

test("S5: a track is not a condition: a rule with only a track is the empty rule", async () => {
  await only(
    preset({}, (s) => [{ ...s[0]!, skip_if: { track: "standard" } }, s[1]!, s[2]!]),
    "skip_if",
    "skip_if needs at least one condition (fields, has or lacks); an empty rule would skip every card",
  );
});

test("S5: a valid track loads, trimmed; a rule without one loads with track null", async () => {
  assert.equal((await load(preset({ track: "rush" }))).preset.stages[0]!.skipIf?.track, "rush");
  assert.equal((await load(preset({ track: " rush " }))).preset.stages[0]!.skipIf?.track, "rush");
  assert.deepEqual((await load(preset({}))).preset.stages[0]!.skipIf, {
    fields: [{ name: "change", values: ["proof-gap"] }],
    has: [],
    lacks: [],
    track: null,
  });
});

test("S5: a next stage whose own mode is refused gets no skip_if.track issue on top of its own", async () => {
  const all = await issues(
    preset({ track: "careful" }, (s) => {
      const prove = { ...s[1]! };
      delete prove.mode;
      return [s[0]!, prove, s[2]!];
    }),
  );
  assert.equal(all.filter((i) => i.field === "skip_if.track").length, 0, all.map(formatIssue).join("\n"));
  assert.ok(all.some((i) => i.stage === "Prove" && i.field === "mode"), all.map(formatIssue).join("\n"));
});
