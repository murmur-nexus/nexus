// bc2a0b15: the pure parts of board subscriptions: which subscription events a
// stored board event is, the task text a door receives, the three inputs of
// `subscribe`, the delivery backoff, and the capacity-hold streak.
import { test } from "node:test";
import assert from "node:assert/strict";

import type { BoardEvent } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import {
  DELIVERY_BACKOFF_MAX_MS,
  REDELIVERY_NOTE,
  SUBSCRIPTION_EVENT_KINDS,
  deliveryBackoffMs,
  formatDeliveryTask,
  parseSubscriberDoor,
  parseSubscriberName,
  parseSubscriptionKinds,
  standingCapacityHold,
  subscriptionEventsOf,
  eventForSubscriber,
  type SubscriptionEvent,
} from "../src/transit/subscriptions/index.js";
import { loadTestPreset, makeRunProject } from "./support/transitRun.js";

const CARD = "crd_019a0000010170008000000000000101";
const AT = Date.UTC(2026, 10, 7, 12, 0, 0);
const BOARD = "/home/robin/board";

let seq = 0;
function ev(kind: string, payload: unknown, opts: { needsHuman?: boolean; reason?: string | null; cardId?: string | null } = {}): BoardEvent {
  seq++;
  return {
    eventId: `evt_019a2f6b-0000-7000-8000-${String(seq).padStart(12, "0")}`,
    boardId: "brd_1",
    cardId: opts.cardId === undefined ? CARD : opts.cardId,
    kind,
    name: null,
    payload,
    needsHuman: opts.needsHuman ?? false,
    reason: opts.reason ?? null,
    at: AT,
    actor: null,
    actorReason: null,
  };
}

/** Inbox (nothing runs, first), Build (script), Wait (nothing runs, not terminal), Deploy (script), Done (terminal). */
let presetPromise: Promise<Preset> | null = null;
function preset(): Promise<Preset> {
  presetPromise ??= loadTestPreset(
    makeRunProject({
      workspace: "none",
      stages: [
        { name: "Inbox", roster: null },
        { name: "Build", script: { apply: "true" } },
        { name: "Wait", roster: null },
        { name: "Deploy", script: { apply: "true" } },
        { name: "Done", roster: null },
      ],
    }).presetFile,
  );
  return presetPromise;
}

const CARD_INFO = { cardId: CARD, number: 7, title: "Fix the thing", stage: "Build" };

async function classify(event: BoardEvent, extra: { reportSummary?: string | null; card?: SubscriptionEvent["card"] } = {}) {
  return subscriptionEventsOf(event, { preset: await preset(), board: BOARD, card: extra.card === undefined ? CARD_INFO : extra.card, reportSummary: extra.reportSummary });
}

function brief(events: SubscriptionEvent[]): { kind: string; address: string | null; reason: string; outcome: string | null }[] {
  return events.map((e) => ({ kind: e.kind, address: e.address, reason: e.reason, outcome: e.outcome }));
}

// ── classification, row by row ──────────────────────────────────────────────

test("a card-stalled is stalled, needs_human, then escalation, at its track, with its reason; the id and log entry name the stored event", async () => {
  const event = ev("card-stalled", { reason: "boom", track: "Build", fence: 1 }, { needsHuman: true, reason: "boom" });
  const out = await classify(event);
  assert.deepEqual(brief(out), [
    { kind: "stalled", address: "Build", reason: "boom", outcome: null },
    { kind: "needs_human", address: "Build", reason: "boom", outcome: null },
    { kind: "escalation", address: "Build", reason: "boom", outcome: null },
  ]);
  assert.equal(out[0].id, `stalled:${event.eventId}`);
  assert.equal(out[1].id, `needs_human:${event.eventId}`);
  for (const e of out) {
    assert.equal(e.transitEvent, 1);
    assert.equal(e.board, BOARD);
    assert.deepEqual(e.card, CARD_INFO);
    assert.deepEqual(e.logEntry, { eventId: event.eventId, kind: "card-stalled", at: AT });
  }
});

test("a card-stalled with no track is at the card's stage", async () => {
  const out = await classify(ev("card-stalled", { reason: "no event" }, { needsHuman: true, reason: "no event" }));
  assert.deepEqual(brief(out).map((e) => e.address), ["Build", "Build", "Build"]);
});

test("any other raise is needs_human, then escalation, at its track, else its stage, else the card's stage", async () => {
  const held = await classify(ev("card-held", { stage: "Review" }, { needsHuman: true, reason: "a person decides" }));
  assert.deepEqual(brief(held), [
    { kind: "needs_human", address: "Review", reason: "a person decides", outcome: null },
    { kind: "escalation", address: "Review", reason: "a person decides", outcome: null },
  ]);
  const kept = await classify(ev("workspace-kept", { stage: "Done", track: "Done.a" }, { needsHuman: true, reason: "kept" }));
  assert.deepEqual(brief(kept), [
    { kind: "needs_human", address: "Done.a", reason: "kept", outcome: null },
    { kind: "escalation", address: "Done.a", reason: "kept", outcome: null },
  ]);
  const domain = await classify(ev("domain", { note: "x" }, { needsHuman: true, reason: "domain event" }));
  assert.deepEqual(brief(domain), [
    { kind: "needs_human", address: "Build", reason: "domain event", outcome: null },
    { kind: "escalation", address: "Build", reason: "domain event", outcome: null },
  ]);
});

test("a card-awaiting is waiting, with its event and its timeout when set", async () => {
  assert.deepEqual(brief(await classify(ev("card-awaiting", { confirmedBy: "pr-merged", confirmationTimeoutSecs: 3600, track: "Build" }))), [
    { kind: "waiting", address: "Build", reason: 'awaiting the "pr-merged" event (times out after 3600s)', outcome: null },
  ]);
  assert.deepEqual(brief(await classify(ev("card-awaiting", { confirmedBy: "pr-merged", confirmationTimeoutSecs: null }))), [
    { kind: "waiting", address: "Build", reason: 'awaiting the "pr-merged" event', outcome: null },
  ]);
});

test("a run's move into a later stage where nothing runs is waiting; into the first stage or a stage that runs, nothing", async () => {
  const reason = 'moved to "Wait", where nothing runs; a person moves it on';
  assert.deepEqual(brief(await classify(ev("card-advanced", { from: "Build", to: "Wait" }))), [{ kind: "waiting", address: "Wait", reason, outcome: null }]);
  assert.deepEqual(brief(await classify(ev("card-routed", { from: "Build", to: "Wait", exit: "to", direction: "forward" }))), [
    { kind: "waiting", address: "Wait", reason, outcome: null },
  ]);
  assert.deepEqual(await classify(ev("card-routed", { from: "Build", to: "Inbox", exit: "return_to", direction: "back" })), []);
  assert.deepEqual(await classify(ev("card-advanced", { from: "Wait", to: "Deploy" })), []);
  // A person's move into such a stage is no run's move.
  assert.deepEqual(await classify(ev("card-moved", { from: "Build", to: "Wait", track: null })), []);
  // A confirmation with no next stage moves nowhere.
  assert.deepEqual(await classify(ev("card-advanced", { from: "Build", to: null })), []);
});

test("completing, and any move into a terminal stage, is done", async () => {
  assert.deepEqual(brief(await classify(ev("card-completed", { stage: "Deploy" }))), [{ kind: "done", address: "Deploy", reason: 'reached "Deploy"', outcome: null }]);
  assert.deepEqual(brief(await classify(ev("card-advanced", { from: "Deploy", to: "Done" }))), [{ kind: "done", address: "Done", reason: 'reached "Done"', outcome: null }]);
  assert.deepEqual(brief(await classify(ev("card-routed", { from: "Deploy", to: "Done", exit: "to", direction: "forward" }))), [
    { kind: "done", address: "Done", reason: 'reached "Done"', outcome: null },
  ]);
  assert.deepEqual(brief(await classify(ev("card-moved", { from: "Build", to: "Done", track: null, actor: "a" }))), [
    { kind: "done", address: "Done", reason: 'reached "Done"', outcome: null },
  ]);
});

test("a card-reported is run_finished with its outcome, and the summary's first line when given", async () => {
  const event = ev("card-reported", { track: "Build", fence: 1, reportId: "rpt_1", outcome: "failed" });
  assert.deepEqual(brief(await classify(event)), [{ kind: "run_finished", address: "Build", reason: "the run at Build ended: failed", outcome: "failed" }]);
  assert.deepEqual(brief(await classify(event, { reportSummary: "tests fail\nsecond line" })), [
    { kind: "run_finished", address: "Build", reason: "the run at Build ended: failed: tests fail", outcome: "failed" },
  ]);
});

test("preset-reloaded is preset_reloaded with no card; card-capacity-held is capacity_held with its reason", async () => {
  const reload = await classify(ev("preset-reloaded", { file: "/p/preset.yaml", stages: ["Build"], warnings: 0, actor: "dmn_1" }, { cardId: null }), { card: null });
  assert.deepEqual(brief(reload), [{ kind: "preset_reloaded", address: null, reason: "the preset /p/preset.yaml was reloaded", outcome: null }]);
  assert.equal(reload[0].card, null);
  const held = await classify(ev("card-capacity-held", { address: "Build", rule: "capacity", ceiling: "memory", reason: "memory is short", actor: "dmn_1" }));
  assert.deepEqual(brief(held), [{ kind: "capacity_held", address: "Build", reason: "memory is short", outcome: null }]);
});

test("a raise is a needs_human and an escalation; only an operator is sent the escalation, and it carries no claim", async () => {
  const raised = await classify(ev("card-stalled", { reason: "the run failed" }, { needsHuman: true, reason: "the run failed\nexit 1" }));
  assert.deepEqual(
    brief(raised).map((e) => e.kind),
    ["stalled", "needs_human", "escalation"],
  );
  const esc = raised.find((e) => e.kind === "escalation")!;
  assert.equal(esc.reason, "the run failed\nexit 1");
  assert.equal("escalation" in esc, false, "no claim, hold or command fields");
  assert.equal(eventForSubscriber(esc, { name: "ops", operator: true }), esc);
  assert.equal(eventForSubscriber(esc, { name: "w", operator: false }), null, "not an operator");
  // Every other kind goes to every subscriber unchanged.
  const stalled = raised.find((e) => e.kind === "stalled")!;
  assert.equal(eventForSubscriber(stalled, { name: "w", operator: false }), stalled);
  // The claim window's kinds, written by an older Nexus, are no subscription event.
  for (const kind of ["escalation-offered", "escalation-claimed", "escalation-fell-back", "escalation-resolved"]) {
    assert.deepEqual(await classify(ev(kind, { item: "evt_9", holder: "ops" })), [], kind);
  }
});

test("everything else is no subscription event", async () => {
  for (const kind of [
    "card-notified",
    "subscriber-registered",
    "subscriber-removed",
    "subscriber-delivery-failed",
    "subscriber-delivery-recovered",
    "workspace-entered",
    "workspace-released",
    "lease-expired",
    "card-claimed",
    "log-entry",
  ]) {
    assert.deepEqual(await classify(ev(kind, { stage: "Build" })), [], kind);
  }
});

// ── the task text ───────────────────────────────────────────────────────────

function event(over: Partial<SubscriptionEvent> = {}): SubscriptionEvent {
  return {
    transitEvent: 1,
    id: "stalled:evt_1",
    kind: "stalled",
    board: BOARD,
    card: CARD_INFO,
    address: "Build",
    reason: "boom\nsecond line",
    outcome: null,
    logEntry: { eventId: "evt_1", kind: "card-stalled", at: AT },
    ...over,
  };
}

test("the task: headline, blank line, a json fence holding the event, blank line, the redelivery note, nothing else", () => {
  const e = event();
  assert.equal(
    formatDeliveryTask(e),
    `Transit stalled on card 7 at Build: boom\n\n\`\`\`json\n${JSON.stringify(e)}\n\`\`\`\n\n${REDELIVERY_NOTE}`,
  );
  assert.equal(REDELIVERY_NOTE, "Transit sends each event at least once: an id you have already handled is a redelivery and needs nothing more.");
});

test("the headline leaves out a null address, writes card ? for a null number, and has no card for preset_reloaded", () => {
  assert.equal(formatDeliveryTask(event({ address: null })).split("\n")[0], "Transit stalled on card 7: boom");
  assert.equal(formatDeliveryTask(event({ card: { ...CARD_INFO, number: null } })).split("\n")[0], "Transit stalled on card ? at Build: boom");
  assert.equal(
    formatDeliveryTask(event({ kind: "preset_reloaded", card: null, address: null, reason: "the preset /p.yaml was reloaded" })).split("\n")[0],
    "Transit preset_reloaded: the preset /p.yaml was reloaded",
  );
});

test("the fence is longer than the longest backtick run in the event", () => {
  const e = event({ reason: "it printed ````` five ticks" });
  const lines = formatDeliveryTask(e).split("\n");
  assert.equal(lines[2], "``````json");
  assert.equal(lines[3], JSON.stringify(e));
  assert.equal(lines[4], "``````");
  assert.deepEqual(JSON.parse(lines[3]), e);
});

// ── the three inputs ────────────────────────────────────────────────────────

test("a subscriber name is lowercase letters, digits, . _ -, starting with a letter or digit, at most 64", () => {
  for (const ok of ["ops", "a", "ops-1.b_c", "9", "x".repeat(64)]) assert.equal(parseSubscriberName(ok), ok);
  for (const bad of ["", "Ops", "-ops", ".x", "a b", "x".repeat(65), "op/s"]) assert.throws(() => parseSubscriberName(bad), /subscriber name/, bad);
});

test("a door is a loopback http(s) capsule address, given as a URL or as mur ps prints it, normalised to protocol//host", () => {
  assert.equal(parseSubscriberDoor("http://127.0.0.1:47123"), "http://127.0.0.1:47123");
  assert.equal(parseSubscriberDoor("http://127.0.0.1:47123/"), "http://127.0.0.1:47123");
  assert.equal(parseSubscriberDoor("127.0.0.1:41234"), "http://127.0.0.1:41234");
  assert.equal(parseSubscriberDoor("localhost:9"), "http://localhost:9");
  assert.equal(parseSubscriberDoor("https://[::1]:443"), "https://[::1]");
  assert.equal(parseSubscriberDoor("http://127.0.0.2:80"), "http://127.0.0.2");
  assert.throws(() => parseSubscriberDoor("https://example.com"), /must be a capsule on this host, at a loopback address/);
  assert.throws(() => parseSubscriberDoor("http://10.0.0.1:80"), /loopback/);
  assert.throws(() => parseSubscriberDoor("ftp://127.0.0.1:21"), /http or https/);
  assert.throws(() => parseSubscriberDoor("http://u:p@127.0.0.1:1"), /credentials/);
  assert.throws(() => parseSubscriberDoor("http://127.0.0.1:1/a"), /no path/);
  assert.throws(() => parseSubscriberDoor("http://127.0.0.1:1/?q=1"), /no path, query/);
  assert.throws(() => parseSubscriberDoor("http://"), /not an address/);
});

test("--events: a comma list, de-duplicated, in the kinds' order; empty or unknown entries name the seven", () => {
  assert.deepEqual(parseSubscriptionKinds("done,stalled,done"), ["stalled", "done"]);
  assert.deepEqual(parseSubscriptionKinds(" capacity_held , needs_human"), ["needs_human", "capacity_held"]);
  assert.deepEqual(parseSubscriptionKinds(SUBSCRIPTION_EVENT_KINDS.join(",")), [...SUBSCRIPTION_EVENT_KINDS]);
  const seven = /needs_human, waiting, stalled, run_finished, done, preset_reloaded, capacity_held/;
  assert.throws(() => parseSubscriptionKinds(""), seven);
  assert.throws(() => parseSubscriptionKinds("stalled,,done"), seven);
  assert.throws(() => parseSubscriptionKinds("stalled,finished"), /"finished" is not an event kind/);
  assert.throws(() => parseSubscriptionKinds("stalled,finished"), seven);
});

// ── backoff ─────────────────────────────────────────────────────────────────

test("backoff: 1 s, doubling, at most 60 s; a small base scales it", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 20].map((n) => deliveryBackoffMs(n)), [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000]);
  assert.equal(DELIVERY_BACKOFF_MAX_MS, 60_000);
  assert.deepEqual([1, 2, 3].map((n) => deliveryBackoffMs(n, 10)), [10, 20, 40]);
});

// ── capacity holds ──────────────────────────────────────────────────────────

test("a capacity hold stands until a move, run or intervention, or a hold at another address", () => {
  const held = ev("card-capacity-held", { address: "Build", rule: "capacity", ceiling: "memory", reason: "r" });
  assert.equal(standingCapacityHold([], "Build"), null);
  assert.equal(standingCapacityHold([held], "Build"), held);
  assert.equal(standingCapacityHold([held], "Deploy"), null);
  assert.equal(standingCapacityHold([held, ev("card-notified", {})], "Build"), held);
  assert.equal(standingCapacityHold([held, ev("card-claimed", {})], "Build"), null);
  assert.equal(standingCapacityHold([held, ev("card-moved", {})], "Build"), null);
  assert.equal(standingCapacityHold([held, ev("card-capacity-held", { address: "Deploy" })], "Build"), null);
});
