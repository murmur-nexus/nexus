// 4c1dcc69: the needs list offers `restart <card> <stage>` for a stalled card
// at each earlier stage the board's own records say a restart drops no
// earlier stage's work, and the stage a script names in the stall's reason
// (`nexus transit restart <card> <stage>`) first, before `retry`; a named
// stage that does not qualify is listed as `not offered` with why. Pure: a
// loaded preset, synthetic events and transitions, a `present` set.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import type { BoardEvent, Card, NeedsHumanItem, Transition } from "../src/transit/board/index.js";
import { formatNeeds, needsFrom, needsJson, stalledOffer, FORWARD_MV_WHAT, type NeedsFacts } from "../src/transit/needs.js";
import type { Preset } from "../src/transit/preset/index.js";
import {
  namedRestart,
  restartAfterLine,
  restartCandidates,
  restartLine,
  restartRefusal,
  restartSameStageLine,
  stallReason,
  type RestartFacts,
} from "../src/transit/restartOffer.js";
import { wayEffect } from "../src/transit/wayEffects.js";
import { loadTestPreset, makeRunProject, type StageSpec } from "./support/transitRun.js";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const T0 = Date.UTC(2026, 11, 1, 9, 0, 0);
const A = "a".repeat(40);
const B = "b".repeat(40);
const WS = "/ws/5";

const STAGES: StageSpec[] = [
  { name: "Backlog", roster: null },
  { name: "Plan", script: true },
  { name: "Build", script: true },
  { name: "Verify", script: true },
  { name: "Done", roster: null },
];

async function presetOf(stages: StageSpec[] = STAGES): Promise<Preset> {
  const p = makeRunProject({ stages, workspace: "none" });
  dirs.push(p.dir, p.workspaceRoot);
  return loadTestPreset(p.presetFile);
}

function card(over: Partial<Card> = {}): Card {
  return {
    cardId: "crd_0005",
    boardId: "brd_x",
    number: 5,
    title: "Card 5",
    stage: "Verify",
    status: "stalled",
    position: 5,
    epic: null,
    legacyId: null,
    archivedAt: null,
    createdAt: T0,
    updatedAt: T0,
    dependsOn: [],
    touches: [],
    running: false,
    ...over,
  };
}

let seq = 0;
function event(kind: string, payload: Record<string, unknown>, reason: string | null = null): BoardEvent {
  seq++;
  return {
    eventId: `evt_${String(seq).padStart(6, "0")}`,
    boardId: "brd_x",
    cardId: "crd_0005",
    kind,
    name: null,
    payload,
    needsHuman: kind === "card-stalled",
    reason,
    at: T0 + seq * 1000,
  } as BoardEvent;
}

interface EntrySpec {
  stage: string;
  track?: string;
  commit?: string;
  dirty?: number | null;
  kind?: string;
  workspace?: string;
  source?: string;
}

function entry(e: EntrySpec): BoardEvent {
  return event("workspace-entered", {
    stage: e.stage,
    track: e.track ?? e.stage,
    visit: 1,
    workspace: e.workspace ?? WS,
    kind: e.kind ?? "git-clone",
    commit: e.commit ?? A,
    dirty: e.dirty === undefined ? 0 : e.dirty,
    dirtyPaths: [],
    ...(e.source === undefined ? {} : { source: e.source }),
  });
}

function stalled(reason: string): BoardEvent {
  return event("card-stalled", { reason }, reason);
}

function transition(to: string, toTrack: string | null = null): Transition {
  return { transitionId: `trn_${to}`, cardId: "crd_0005", fromStage: null, fromTrack: null, toStage: to, toTrack, outcome: "manual" } as Transition;
}

function facts(events: BoardEvent[], over: Partial<RestartFacts> = {}): RestartFacts {
  return {
    events,
    transitions: [transition("Plan"), transition("Build"), transition("Verify")],
    running: false,
    present: new Set([WS]),
    ...over,
  };
}

/** Plan, Build and Verify each entered `/ws/5` clean at A, Plan first; then a stall with `reason`. */
function world(reason: string, over: { plan?: Partial<EntrySpec>; build?: Partial<EntrySpec> } = {}): BoardEvent[] {
  return [entry({ stage: "Plan", ...over.plan }), entry({ stage: "Build", ...over.build }), entry({ stage: "Verify" }), stalled(reason)];
}

const NAMES_PLAN = 'the apply script of "Verify" failed (exit 1): Verify refused: re-plan it: nexus transit restart 5 Plan; its output is in /o';
const PLAIN = 'the apply script of "Verify" failed (exit 1): it broke; its output is in /o';

const WAY = { stalled: { postConditionsFailed: false } };
const RESTART_PLAN_EFFECT = "drops the commits the start point's tip lacks and the deliverables of Plan and every stage after it; Plan starts over from that tip";
const RESTART_BUILD_EFFECT = "drops the commits the start point's tip lacks and the deliverables of Build and every stage after it; Build starts over from that tip";

// ── the named line ──────────────────────────────────────────────────────────

test("namedRestart: the address after this card's number or id, quotes and trailing punctuation stripped", () => {
  const c = card();
  assert.equal(namedRestart(NAMES_PLAN, c), "Plan");
  assert.equal(namedRestart("then: nexus transit restart 5 Plan.", c), "Plan");
  assert.equal(namedRestart('run "nexus transit restart 5 Plan".', c), "Plan");
  assert.equal(namedRestart("run `nexus transit restart 5 Plan`!", c), "Plan");
  assert.equal(namedRestart("nexus transit restart 5 'Plan'),", c), "Plan");
  assert.equal(namedRestart('nexus transit restart 5 "Plan"', c), "Plan");
  assert.equal(namedRestart("nexus transit restart 5 Pick.b; then retry", c), "Pick.b");
  assert.equal(namedRestart("nexus transit restart 5 Plan --yes --project x", c), "Plan");
  assert.equal(namedRestart("nexus  transit\trestart  crd_0005  Build", c), "Build", "a card id names the card too");
  assert.equal(namedRestart("nexus transit restart 6 Plan, or nexus transit restart 5 Build", c), "Build", "a line naming another card is skipped");
  assert.equal(namedRestart("nexus transit restart 6 nexus transit restart 5 Build", c), "Build");
  assert.equal(namedRestart("nexus transit restart 6 Plan", c), null);
  assert.equal(namedRestart("nexus transit restart 5 ;", c), null, "an address that comes out empty");
  assert.equal(namedRestart("nexus transit retry 5", c), null);
  assert.equal(namedRestart("", c), null);
  assert.equal(restartLine(c, "Plan"), "nexus transit restart 5 Plan");
  assert.equal(restartLine(c, "it's"), "nexus transit restart 5 'it'\\''s'");
});

test("stallReason: the latest card-stalled event's payload reason", () => {
  assert.equal(stallReason(facts([stalled("first"), entry({ stage: "Plan" }), stalled("second")])), "second");
  assert.equal(stallReason(facts([entry({ stage: "Plan" })])), null);
});

// ── S1 ──────────────────────────────────────────────────────────────────────

test("S1: the named Plan leads, retry, the forward mv, Build, park", async () => {
  const preset = await presetOf();
  const c = card();
  const offer = stalledOffer(preset, c, { reason: NAMES_PLAN, restart: facts(world(NAMES_PLAN)) });
  assert.deepEqual(
    offer.ways.map((w) => w.command),
    [
      "nexus transit restart 5 Plan",
      "nexus transit retry 5",
      "nexus transit mv 5 Done",
      "nexus transit restart 5 Build",
      "nexus transit park 5",
    ],
  );
  assert.equal(offer.ways[0].effect, RESTART_PLAN_EFFECT);
  assert.equal(offer.ways[3].effect, RESTART_BUILD_EFFECT);
  for (const w of offer.ways) assert.equal(w.effect, wayEffect(preset, c, w.command, WAY));
  assert.deepEqual(offer.notOffered, []);
});

// ── S2 ──────────────────────────────────────────────────────────────────────

test("S2: with no named line, each qualifying earlier stage between mv and park, nearest first", async () => {
  const preset = await presetOf();
  const c = card();
  const commands = (events: BoardEvent[], over: Partial<RestartFacts> = {}) => {
    const offer = stalledOffer(preset, c, { reason: PLAIN, restart: facts(events, over) });
    assert.deepEqual(offer.notOffered, []);
    for (const w of offer.ways) {
      for (const never of ["Backlog", "Verify", "Done"]) assert.notEqual(w.command, `nexus transit restart 5 ${never}`);
    }
    return offer.ways.map((w) => w.command);
  };
  const head = ["nexus transit retry 5", "nexus transit mv 5 Done"];
  const tail = ["nexus transit park 5"];
  // (a) everything at the base, clean.
  assert.deepEqual(commands(world(PLAIN)), [...head, "nexus transit restart 5 Build", "nexus transit restart 5 Plan", ...tail]);
  // (b) Build entered past the base: only Plan.
  assert.deepEqual(commands(world(PLAIN, { build: { commit: B } })), [...head, "nexus transit restart 5 Plan", ...tail]);
  // (c) Plan entered with uncommitted paths: only Build.
  assert.deepEqual(commands(world(PLAIN, { plan: { dirty: 2 } })), [...head, "nexus transit restart 5 Build", ...tail]);
  // (d) Plan worked in a tmpdir: only Build.
  assert.deepEqual(commands(world(PLAIN, { plan: { kind: "tmpdir", workspace: "/tmp/ws-5" } })), [...head, "nexus transit restart 5 Build", ...tail]);
  // (e) a run holds the card: none.
  assert.deepEqual(commands(world(PLAIN), { running: true, runningTrack: "Verify" }), [...head, ...tail]);
});

test("S2: a later every-run or rerun-from-main entry, or a restart, moves the base", async () => {
  const preset = await presetOf();
  const c = card();
  const ways = (events: BoardEvent[]) => stalledOffer(preset, c, { reason: PLAIN, restart: facts(events) }).ways.map((w) => w.command).filter((x) => x.includes("restart"));
  // Build re-entered at a fresh clone's base B: B is now the base, so Build qualifies and Plan (at A) does not.
  const fresh = [entry({ stage: "Plan" }), entry({ stage: "Build", commit: B, source: "every-run" }), entry({ stage: "Verify", commit: B }), stalled(PLAIN)];
  assert.deepEqual(ways(fresh), ["nexus transit restart 5 Build"]);
  // A restart at Plan reset the workspace to B, and Plan re-entered there.
  const restarted = [
    entry({ stage: "Plan" }),
    entry({ stage: "Build", commit: B }),
    event("card-restarted", { to: "Plan", workspace: { path: WS, kind: "git-clone", state: "present" }, base: { commit: B } }),
    entry({ stage: "Plan", commit: B }),
    entry({ stage: "Build", commit: "c".repeat(40) }),
    entry({ stage: "Verify", commit: "c".repeat(40) }),
    stalled(PLAIN),
  ];
  assert.deepEqual(ways(restarted), ["nexus transit restart 5 Plan"]);
});

test("S2: an absent workspace qualifies only when no earlier stage worked in it", async () => {
  const preset = await presetOf();
  const c = card();
  const f = facts(world(PLAIN, { build: { dirty: 3 } }), { present: new Set() });
  assert.deepEqual(restartCandidates(preset, c, f), ["Plan"], "Plan is first in it; Build follows Plan there");
  assert.equal(
    restartRefusal(preset, c, "Build", f),
    "card 5's workspace /ws/5 is not on this host, and Plan worked in it before Build, so restart cannot tell whether its start point holds that work. " +
      "nexus transit restart 5 Plan starts the card over at Plan, the first stage that worked in this workspace",
  );
});

test("S2: a branch-tracks earlier stage is offered as Stage.track", async () => {
  const preset = await presetOf([
    { name: "Backlog", roster: null },
    { name: "Pick", tracks: true },
    { name: "Build", script: true },
    { name: "Verify", script: true },
    { name: "Done", roster: null },
  ]);
  const c = card();
  const events = [entry({ stage: "Pick", track: "Pick.b" }), entry({ stage: "Build" }), entry({ stage: "Verify" }), stalled(PLAIN)];
  const f = facts(events);
  assert.deepEqual(restartCandidates(preset, c, f), ["Build", "Pick.b"]);
  const offer = stalledOffer(preset, c, { reason: PLAIN, restart: f });
  assert.ok(offer.ways.some((w) => w.command === "nexus transit restart 5 Pick.b"));
  assert.equal(
    offer.ways.find((w) => w.command === "nexus transit restart 5 Pick.b")!.effect,
    "drops the commits the start point's tip lacks and the deliverables of Pick and every stage after it; Pick.b starts over from that tip",
  );
  // `Pick` alone resolves to its default track `a`, which has no entry: Pick's latest entry stands in.
  assert.equal(restartRefusal(preset, c, "Pick", f), null);
});

// ── S3 ──────────────────────────────────────────────────────────────────────

test("S3: a named stage that does not qualify is not offered, with why", async () => {
  const preset = await presetOf();
  const c = card();
  const notOffered = (reason: string, over: { build?: Partial<EntrySpec> } = {}) => stalledOffer(preset, c, { reason, restart: facts(world(reason, over)) });
  const named = (address: string) => `Verify refused: nexus transit restart 5 ${address}`;

  const build = notOffered(named("Build"), { build: { commit: B } });
  assert.deepEqual(build.notOffered, [
    {
      what: "nexus transit restart 5 Build",
      why:
        "card 5 entered Build at bbbbbbbbbbbb, which is not its workspace /ws/5's base aaaaaaaaaaaa: the work from before it entered Build is kept only if its start point holds it, which restart itself checks. " +
        "nexus transit restart 5 Plan starts the card over at Plan, the first stage that worked in this workspace",
    },
  ]);
  assert.deepEqual(
    build.ways.map((w) => w.command),
    ["nexus transit retry 5", "nexus transit mv 5 Done", "nexus transit restart 5 Plan", "nexus transit park 5"],
  );

  const done = notOffered(named("Done"));
  const doneWhy = "card 5 is in Verify, and Done comes after it; restart sends a card back to an earlier stage. nexus transit mv 5 Done moves it forward";
  assert.deepEqual(done.notOffered, [{ what: "nexus transit restart 5 Done", why: doneWhy }]);
  assert.equal(doneWhy, restartAfterLine({ number: 5, stage: "Verify", named: "Done" }));

  const verify = notOffered(named("Verify"));
  const verifyWhy = "card 5 is already in Verify; restart sends a card back to an earlier stage. nexus transit rerun 5 --from-main starts Verify over from the current main";
  assert.deepEqual(verify.notOffered, [{ what: "nexus transit restart 5 Verify", why: verifyWhy }]);
  assert.equal(verifyWhy, restartSameStageLine({ number: 5, stage: "Verify" }));

  assert.deepEqual(notOffered(named("Plann")).notOffered, [
    {
      what: "nexus transit restart 5 Plann",
      why: '"Plann" is not a stage or track in this preset (stages: "Backlog", "Plan", "Build", "Verify", "Done")',
    },
  ]);

  assert.deepEqual(notOffered(named("Backlog")).notOffered, [
    {
      what: "nexus transit restart 5 Backlog",
      why: "nexus has no record of a workspace Backlog worked in for card 5; nexus transit mv 5 Backlog moves the card back without a restart",
    },
  ]);

  const dirtyPlan = stalledOffer(preset, c, { restart: facts(world(named("Plan"), { plan: { dirty: null } })) });
  assert.deepEqual(dirtyPlan.notOffered, [
    {
      what: "nexus transit restart 5 Plan",
      why:
        "card 5 entered Plan with uncommitted paths nexus could not read; restarting at Plan would start Plan without them. " +
        "nexus transit restart 5 Backlog starts the card over from Backlog",
    },
  ]);
  const tmp = stalledOffer(preset, c, { restart: facts(world(named("Plan"), { plan: { kind: "tmpdir", workspace: "/tmp/t5" } })) });
  assert.deepEqual(tmp.notOffered, [
    {
      what: "nexus transit restart 5 Plan",
      why: "card 5's workspace /tmp/t5 is a tmpdir, which keeps no commits, so there is no main to start Plan from; nexus transit mv 5 Plan moves the card back without it",
    },
  ]);
  const running = stalledOffer(preset, c, { restart: facts(world(named("Plan")), { running: true, runningTrack: "Verify" }) });
  assert.deepEqual(running.notOffered, [
    {
      what: "nexus transit restart 5 Plan",
      why: "card 5 is running at Verify; restart reads and resets the workspace only once nothing runs in it. nexus transit stop 5 ends the run; then nexus transit restart 5 Plan",
    },
  ]);
});

test("S3: a line naming another card is ignored; punctuation and quotes still name the stage, offered first", async () => {
  const preset = await presetOf();
  const c = card();
  const other = stalledOffer(preset, c, { restart: facts(world("Verify refused: nexus transit restart 6 Plan")) });
  assert.deepEqual(other.notOffered, []);
  assert.equal(other.ways[0].command, "nexus transit retry 5");
  for (const reason of ["re-plan: nexus transit restart 5 Plan.", 're-plan: "nexus transit restart 5 Plan"', "re-plan: nexus transit restart 5 \"Plan\"."]) {
    const offer = stalledOffer(preset, c, { restart: facts(world(reason)) });
    assert.deepEqual(
      offer.ways.map((w) => w.command),
      [
        "nexus transit restart 5 Plan",
        "nexus transit retry 5",
        "nexus transit mv 5 Done",
        "nexus transit restart 5 Build",
        "nexus transit park 5",
      ],
      reason,
    );
    assert.deepEqual(offer.notOffered, []);
  }
});

test("S3: a capped stall's reason still names the stage", async () => {
  const preset = await presetOf();
  const capped = "max_visits: Verify was entered 3 times, its max_visits. The run's result: Verify refused: nexus transit restart 5 Plan to re-plan; nexus transit retry 5 runs it again";
  const offer = stalledOffer(preset, card(), { restart: facts(world(capped)) });
  assert.equal(offer.ways[0].command, "nexus transit restart 5 Plan");
});

test("S3: the facts' stall reason wins over the context's", async () => {
  const preset = await presetOf();
  const offer = stalledOffer(preset, card(), { reason: "nexus transit restart 5 Build", restart: facts(world(NAMES_PLAN)) });
  assert.equal(offer.ways[0].command, "nexus transit restart 5 Plan");
  // With no card-stalled event, the context's reason is read.
  const noStall = facts([entry({ stage: "Plan" }), entry({ stage: "Build" }), entry({ stage: "Verify" })]);
  assert.equal(stalledOffer(preset, card(), { reason: "nexus transit restart 5 Build", restart: noStall }).ways[0].command, "nexus transit restart 5 Build");
});

// ── S4 ──────────────────────────────────────────────────────────────────────

test("S4: the preset's own restart command is listed once, first", async () => {
  // `hide: [event]` is refused on an executor_success stage, so only mv is hidden here.
  const stages = STAGES.map((s) => (s.name === "Verify" ? { ...s, unblock: { commands: ["nexus transit restart {{ card.number }} Plan"], hide: ["mv"] } } : s));
  const preset = await presetOf(stages);
  const offer = stalledOffer(preset, card(), { restart: facts(world(NAMES_PLAN)) });
  assert.deepEqual(
    offer.ways.map((w) => w.command),
    ["nexus transit restart 5 Plan", "nexus transit retry 5", "nexus transit restart 5 Build", "nexus transit park 5"],
  );
});

test("S4: unblock.hide: [restart] hides every restart line and its not-offered entry", async () => {
  // A hide needs a command beside it (a needs list is never empty).
  const stages = STAGES.map((s) => (s.name === "Verify" ? { ...s, unblock: { commands: ["nexus transit show {{ card.number }}"], hide: ["restart"] } } : s));
  const preset = await presetOf(stages);
  const plain = ["nexus transit show 5", "nexus transit retry 5", "nexus transit mv 5 Done", "nexus transit park 5"];
  const offer = stalledOffer(preset, card(), { restart: facts(world(NAMES_PLAN)) });
  assert.deepEqual(offer.ways.map((w) => w.command), plain);
  assert.deepEqual(offer.notOffered, []);
  const refused = stalledOffer(preset, card(), { restart: facts(world("nexus transit restart 5 Done")) });
  assert.deepEqual(refused.ways.map((w) => w.command), plain);
  assert.deepEqual(refused.notOffered, []);
});

test("S4: with no preset, the named line is not offered, after the forward-mv entry", () => {
  const offer = stalledOffer(null, card(), { presetWhy: "preset.yaml: bad", restart: facts(world(NAMES_PLAN)) });
  assert.deepEqual(offer.notOffered, [
    { what: FORWARD_MV_WHAT, why: "preset.yaml: bad" },
    { what: "nexus transit restart 5 Plan", why: "preset.yaml: bad" },
  ]);
  assert.ok(offer.ways.every((w) => !w.command.includes("restart")));
});

test("S4: a stage the preset lacks says so for the named line", async () => {
  const preset = await presetOf();
  const offer = stalledOffer(preset, card({ stage: "Gone" }), { restart: facts(world(NAMES_PLAN)) });
  assert.deepEqual(
    offer.notOffered.map((e) => e.what),
    [FORWARD_MV_WHAT, "nexus transit restart 5 Plan"],
  );
  assert.match(offer.notOffered[1].why, /^stage "Gone" is not in the preset /);
});

test("without restart facts the offer is what it was", async () => {
  const preset = await presetOf();
  const offer = stalledOffer(preset, card(), { reason: NAMES_PLAN });
  assert.deepEqual(
    offer.ways.map((w) => w.command),
    ["nexus transit retry 5", "nexus transit mv 5 Done", "nexus transit park 5"],
  );
  assert.deepEqual(offer.notOffered, []);
  assert.deepEqual(stalledOffer(null, card(), { reason: NAMES_PLAN }).notOffered, [{ what: FORWARD_MV_WHAT, why: "the preset was not read" }]);
});

// ── through needsFrom and formatNeeds ───────────────────────────────────────

function item(c: Card, reason: string): NeedsHumanItem {
  return {
    cardId: c.cardId,
    eventId: "evt_stall",
    sinceEventId: "evt_stall",
    kind: "card-stalled",
    name: null,
    reason,
    raisedAt: T0,
    since: T0,
    card: c,
  } as NeedsHumanItem;
}

function needsFacts(preset: Preset, over: Partial<NeedsFacts>): NeedsFacts {
  return { now: T0, items: [], resolved: [], waiting: [], created: [], preset: { ok: true, preset }, protect: new Map(), ...over } as NeedsFacts;
}

test("needsFrom and formatNeeds print the restart lines, their effects and not-offered lines", async () => {
  const preset = await presetOf();
  const c = card();
  const reason = 'the apply script of "Verify" failed (exit 1): Verify refused: nexus transit restart 5 Done; its output is in /o';
  const view = needsFrom(needsFacts(preset, { items: [item(c, reason)], restart: new Map([[c.cardId, facts(world(reason))]]) }));
  const text = formatNeeds(view);
  assert.ok(text.includes("    $ nexus transit restart 5 Build\n      " + RESTART_BUILD_EFFECT + "\n"), text);
  assert.ok(text.includes("    $ nexus transit restart 5 Plan\n      " + RESTART_PLAN_EFFECT + "\n"), text);
  assert.ok(
    text.includes(
      "    not offered: nexus transit restart 5 Done: card 5 is in Verify, and Done comes after it; restart sends a card back to an earlier stage. nexus transit mv 5 Done moves it forward\n",
    ),
    text,
  );
  const json = needsJson(view).needs[0];
  assert.deepEqual(Object.keys(json).sort(), ["card", "commands", "effects", "eventId", "kind", "notOffered", "since", "why"]);
  assert.deepEqual(json.commands.slice(2, 4), ["nexus transit restart 5 Build", "nexus transit restart 5 Plan"]);

  const named = needsFrom(needsFacts(preset, { items: [item(c, NAMES_PLAN)], restart: new Map([[c.cardId, facts(world(NAMES_PLAN))]]) }));
  const lines = formatNeeds(named).split("\n");
  const at = lines.indexOf("    $ nexus transit restart 5 Plan");
  assert.equal(lines[at - 1].startsWith("    the apply script"), true, "the named line is the first command");
  assert.equal(lines[at + 1], `      ${RESTART_PLAN_EFFECT}`);
});

test("a resolved stalled card reads its stall reason from its latest card-stalled event", async () => {
  const preset = await presetOf();
  const c = card();
  const view = needsFrom(needsFacts(preset, { resolved: [{ card: c, since: T0 }], restart: new Map([[c.cardId, facts(world(NAMES_PLAN))]]) }));
  assert.equal(view.items.length, 1);
  assert.equal(view.items[0].commands[0], "nexus transit restart 5 Plan");
  // A card with no facts in the map offers no restart.
  const none = needsFrom(needsFacts(preset, { resolved: [{ card: c, since: T0 }], restart: new Map() }));
  assert.ok(none.items[0].commands.every((x) => !x.includes("restart")));
});
