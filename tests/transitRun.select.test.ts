// selectCandidates: which keys a tick may claim, furthest along first, and stage concurrency.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { checkRule } from "../src/transit/admission/index.js";
import type { Card, Lease, Report, VisitCounts } from "../src/transit/board/index.js";
import * as run from "../src/transit/run/index.js";
import { runningAtStage, selectCandidates } from "../src/transit/run/index.js";
import { loadTestPreset, makeRunProject, makeTracksProject, rosterExec } from "./support/transitRun.js";

let n = 0;
function card(stage: string, position: number, overrides: Partial<Card> = {}): Card {
  n++;
  return {
    cardId: `crd_${n}`,
    boardId: "brd_x",
    number: n,
    title: `card ${n}`,
    stage,
    status: "idle",
    position,
    epic: null,
    legacyId: null,
    archivedAt: null,
    createdAt: 0,
    updatedAt: 0,
    dependsOn: [],
    touches: [],
    running: false,
    ...overrides,
  };
}

function lease(cardId: string, track: string): Lease {
  return { cardId, track, daemonId: "dmn_x", fence: 1, acquiredAt: 0, expiresAt: 1e15, sessionId: null, formationId: null, scriptId: null, capsules: 1, seized: false, memoryExpectedBytes: null, coresExpectedMilli: null, memoryCurrentBytes: null };
}

test("orders by stage index descending, then position, then number; skips what cannot run; a branch card runs its default track; a card that needs a person is passed over silently", async () => {
  const project = makeRunProject({
    stages: [
      { name: "Backlog", roster: null },
      { name: "Build" },
      { name: "Panel", roster: { path: "../../rosters/panel" }, workspace: "none" },
      { name: "Script", script: true },
      { name: "Installed", roster: { capsule: "local/x", version: "0.1.0" } },
      { name: "Tracks", tracks: true },
    ],
  });
  const preset = await loadTestPreset(project.presetFile);
  const b1 = card("Build", 2048);
  const b2 = card("Build", 1024);
  const b3 = card("Build", 1024);
  const panel = card("Panel", 5000);
  const backlog = card("Backlog", 0);
  const script = card("Script", 0);
  const installed = card("Installed", 0);
  const tracks = card("Tracks", 0);
  const gone = card("Gone", 0);
  const stalled = card("Build", 0, { status: "stalled" });
  const archived = card("Build", 0, { archivedAt: 5 });
  const busy = card("Build", 0);
  const flagged = card("Build", 0);
  const { candidates, skipped } = selectCandidates({
    preset,
    cards: [b1, b2, b3, panel, backlog, script, installed, tracks, gone, stalled, archived, busy, flagged],
    live: [lease(busy.cardId, "Build")],
    needsHuman: new Set([flagged.cardId]),
  });
  assert.deepEqual(
    candidates.map((c) => [c.card.cardId, c.address]),
    [
      [tracks.cardId, "Tracks.a"],
      [installed.cardId, "Installed"],
      [script.cardId, "Script"],
      [panel.cardId, "Panel"],
      [b2.cardId, "Build"],
      [b3.cardId, "Build"],
      [b1.cardId, "Build"],
    ],
  );
  assert.deepEqual(
    skipped.map((s) => [s.card.cardId, s.reason]),
    [[gone.cardId, 'stage "Gone" is not in the preset']],
  );
  const inst = candidates.find((c) => c.card.cardId === installed.cardId)!;
  assert.equal(inst.executor.type === "roster" && path.basename(inst.executor.roster.dir), "installed-local-x-0-1-0");
});

test("runningAtStage counts cards by their stage and its tracks", () => {
  const live = [lease("a", "Build"), lease("b", "Build.x"), lease("b", "Build.y"), lease("c", "Builder"), lease("d", "Check")];
  assert.equal(runningAtStage(live, "Build"), 2);
  assert.equal(runningAtStage(live, "Check"), 1);
});

function visitsAt(stage: string, track: string | null, visit = 1): VisitCounts {
  return { byStage: { [stage]: visit }, current: { stage, track, visit } };
}

function report(cardId: string, track: string, visit: number): Report {
  return {
    reportId: `rpt_${cardId}_${track}_${visit}`, cardId, stage: "Panel", sessionId: "ses_x", formationId: null, scriptId: null,
    outcome: "success", summary: null, extra: null, track, visit, at: 0,
  };
}

/** The one member roster `<dir>/rosters/judge`, whose entry is the installed capsule local/judge 0.1.0. */
function writeJudgeRoster(dir: string): void {
  const rosterDir = path.join(dir, "rosters", "judge");
  fs.mkdirSync(rosterDir, { recursive: true });
  fs.writeFileSync(path.join(rosterDir, "roster.yaml"), "roster_version: 1\nmembers:\n  - name: lead\n    capsule: local/judge\n    version: 0.1.0\n    entry: true\n");
}

async function tracksPreset() {
  const project = makeTracksProject({
    manifests: ["m"],
    stages: [
      {
        name: "Fan",
        mode: "fan_out",
        tracks: [
          { name: "ok", executor: rosterExec("m") },
          { name: "sh", executor: { type: "script", apply: "true", reverse: "true" } },
        ],
        advance_on: "executor_success",
      },
      { name: "FanJoin", join: "all", executor: null, advance_on: "manual" },
      {
        name: "Pick",
        mode: "branch",
        default_track: "inst",
        tracks: [
          { name: "inst", executor: rosterExec("judge") },
          { name: "m", executor: rosterExec("m") },
        ],
        advance_on: "executor_success",
      },
      {
        name: "Panel",
        mode: "fan_out",
        concurrency: 1,
        tracks: [
          { name: "a", executor: rosterExec("m") },
          { name: "b", executor: rosterExec("m") },
          { name: "c", executor: rosterExec("m") },
        ],
        advance_on: "executor_success",
      },
      { name: "Merge", join: "all", executor: null, advance_on: "manual" },
    ],
  });
  writeJudgeRoster(project.dir);
  return loadTestPreset(project.presetFile);
}

test("S11: what cannot run is skipped, naming the track or visit, and yields no candidate", async () => {
  const preset = await tracksPreset();
  const fan = card("Fan", 0);
  const inst = card("Pick", 0);
  const lost = card("Pick", 1);
  const ended = card("Panel", 0);
  const fresh = card("Panel", 1);
  const { candidates, skipped } = selectCandidates({
    preset,
    cards: [fan, inst, lost, ended, fresh],
    live: [],
    needsHuman: new Set(),
    visits: new Map([
      [lost.cardId, visitsAt("Pick", "z", 2)],
      [ended.cardId, visitsAt("Panel", null, 2)],
    ]),
    reports: new Map([
      // Visit 1's results do not count for visit 2; visit 2 has a result for every track.
      [ended.cardId, [report(ended.cardId, "a", 1), report(ended.cardId, "a", 2), report(ended.cardId, "b", 2), report(ended.cardId, "c", 2)]],
      [fresh.cardId, [report(fresh.cardId, "b", 1)]],
    ]),
  });
  assert.deepEqual(
    skipped.map((s) => [s.card.cardId, s.reason]),
    [
      [lost.cardId, 'card is on track "z", which stage "Pick" does not have'],
      [ended.cardId, "every track of visit 2 has ended"],
    ],
  );
  // The fresh fan-out card yields each track without a result, in declaration order, as visit 1.
  // The Fan card's script track is a candidate like its roster track, after the later stages.
  assert.deepEqual(
    candidates.map((c) => [c.card.cardId, c.address, c.mode, c.visit, c.track?.name]),
    [
      [fresh.cardId, "Panel.a", "fan_out", 1, "a"],
      [fresh.cardId, "Panel.c", "fan_out", 1, "c"],
      [inst.cardId, "Pick.inst", "branch", 1, "inst"],
      [fan.cardId, "Fan.ok", "fan_out", 1, "ok"],
      [fan.cardId, "Fan.sh", "fan_out", 1, "sh"],
    ],
  );
  const picked = candidates.find((c) => c.card.cardId === inst.cardId)!;
  assert.equal(picked.executor.type === "roster" && path.basename(picked.executor.roster.dir), "judge");
});

test("a fan-out stage with an installed track yields every track as a candidate", async () => {
  const project = makeTracksProject({
    manifests: ["m"],
    stages: [
      {
        name: "Fan",
        mode: "fan_out",
        tracks: [
          { name: "m", executor: rosterExec("m") },
          { name: "inst", executor: rosterExec("judge") },
        ],
        advance_on: "executor_success",
      },
      { name: "FanJoin", join: "all", executor: null, advance_on: "manual" },
    ],
  });
  writeJudgeRoster(project.dir);
  const preset = await loadTestPreset(project.presetFile);
  const fan = card("Fan", 0);
  const { candidates, skipped } = selectCandidates({ preset, cards: [fan], live: [], needsHuman: new Set() });
  assert.deepEqual(skipped, []);
  assert.deepEqual(
    candidates.map((c) => [c.address, c.mode, c.executor.type === "roster" ? path.basename(c.executor.roster.dir) : c.executor.type]),
    [
      ["Fan.m", "fan_out", "m"],
      ["Fan.inst", "fan_out", "judge"],
    ],
  );
});

test("S11: concurrency counts cards, not tracks; a card already running at the stage never counts against itself", async () => {
  const preset = await tracksPreset();
  const panel = preset.stages[3];
  const running = card("Panel", 0, { running: true });
  const waiting = card("Panel", 1);
  const live = [lease(running.cardId, "Panel.a")];
  const { candidates } = selectCandidates({ preset, cards: [running, waiting], live, needsHuman: new Set() });
  assert.deepEqual(
    candidates.map((c) => [c.card.cardId, c.address]),
    [
      [running.cardId, "Panel.b"],
      [running.cardId, "Panel.c"],
      [waiting.cardId, "Panel.a"],
      [waiting.cardId, "Panel.b"],
      [waiting.cardId, "Panel.c"],
    ],
  );
  // Stage concurrency is admission's capacity rule (spec §7C), checked per key.
  const ceiling = (cardOf: Card, liveNow: Lease[]) =>
    checkRule(
      "capacity",
      { card: cardOf, destination: panel, point: "dispatch", capsules: 1 },
      { preset, cards: [running, waiting], live: liveNow, machine: null, workspaces: new Map(), holdings: new Map(), host: null },
    )?.summary ?? null;
  assert.deepEqual(
    candidates.map((c) => [c.address, ceiling(c.card, live)]),
    [
      ["Panel.b", null],
      ["Panel.c", null],
      ["Panel.a", "Panel is running 1 of 1 cards (concurrency)"],
      ["Panel.b", "Panel is running 1 of 1 cards (concurrency)"],
      ["Panel.c", "Panel is running 1 of 1 cards (concurrency)"],
    ],
  );
  // Once the waiting card holds one key, its other keys still fit and the other card does not.
  const claimedOne = [lease(waiting.cardId, "Panel.a")];
  assert.equal(ceiling(waiting, claimedOne), null);
  assert.equal(ceiling(running, claimedOne), "Panel is running 1 of 1 cards (concurrency)");
});

test("S9: a script is a candidate on a single stage, a branch track and a fan-out track", async () => {
  const project = makeTracksProject({
    manifests: ["m"],
    stages: [
      { name: "Publish", executor: { type: "script", apply: "true", reverse: "true" }, advance_on: "executor_success" },
      {
        name: "Choose",
        mode: "branch",
        default_track: "sh",
        tracks: [
          { name: "sh", executor: { type: "script", apply: "true", reverse: "true" } },
          { name: "m", executor: rosterExec("m") },
        ],
        advance_on: "executor_success",
      },
      {
        name: "Fan",
        mode: "fan_out",
        tracks: [
          { name: "ok", executor: rosterExec("m") },
          { name: "sh", executor: { type: "script", apply: "true", reverse: "true" } },
        ],
        advance_on: "executor_success",
      },
      { name: "FanJoin", join: "all", executor: null, advance_on: "manual" },
    ],
  });
  const preset = await loadTestPreset(project.presetFile);
  const single = card("Publish", 0);
  const branch = card("Choose", 0);
  const fan = card("Fan", 0);
  const { candidates, skipped } = selectCandidates({ preset, cards: [single, branch, fan], live: [], needsHuman: new Set() });
  // Furthest stage first, as the sort orders every candidate.
  assert.deepEqual(
    candidates.map((c) => [c.card.cardId, c.address, c.mode, c.executor.type]),
    [
      [fan.cardId, "Fan.ok", "fan_out", "roster"],
      [fan.cardId, "Fan.sh", "fan_out", "script"],
      [branch.cardId, "Choose.sh", "branch", "script"],
      [single.cardId, "Publish", "single", "script"],
    ],
  );
  assert.deepEqual(skipped, []);
  assert.deepEqual(Object.keys(run).filter((k) => k.startsWith("SKIP_")).sort(), []);
});

test("an idle card held by a chat is skipped with the holder's pid; the rest are not, and a held card that is not idle yields nothing", async () => {
  const project = makeRunProject({ stages: [{ name: "Build" }] });
  const preset = await loadTestPreset(project.presetFile);
  const held = card("Build", 0);
  const free = card("Build", 1);
  const heldStalled = card("Build", 2, { status: "stalled" });
  const holder = (cardId: string) => ({ pid: 4242, startToken: "t", cardId, startedAt: 0 });
  const chatHeld = new Map([
    [held.cardId, holder(held.cardId)],
    [heldStalled.cardId, holder(heldStalled.cardId)],
  ]);
  const { candidates, skipped } = selectCandidates({ preset, cards: [held, free, heldStalled], live: [], needsHuman: new Set(), chatHeld });
  assert.deepEqual(candidates.map((c) => c.card.cardId), [free.cardId]);
  assert.deepEqual(
    skipped.map((s) => [s.card.cardId, s.stage, s.reason]),
    [[held.cardId, "Build", "in a chat (nexus pid 4242); the tick runs it once that chat is left"]],
  );
});
