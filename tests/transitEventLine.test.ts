// 05d90b57 S2–S6: one line of words per board event. Every kind the board
// stores has a formatter and a fixture per write site here; a new kind in
// src/transit/board/events.ts fails this file until it has both.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DOMAIN_EVENT_KIND,
  EXECUTION_EVENT_KINDS,
  TRANSIT_EVENT_KINDS,
  type BoardEvent,
} from "../src/transit/board/index.js";
import { EVENT_FORMATTERS, formatEventJson, formatEventLine, formatPairs, type FormattedKind } from "../src/transit/intervene/eventLine.js";

const AT = Date.UTC(2026, 9, 29, 15, 39, 16);
const TS = "2026-10-29 15:39:16 UTC";
const DAEMON = "dmn_acb1da950a18ae9046fa72ddccc3cb20";
const SES = "ses_01a18850c2ef71c18de83e8f1efe1cab";
const FRM = "frm_01a18850c2ef71c18de83e8f1efe1cab";
const CARD = "crd_019a0000010170008000000000000101";
const MV = "robin via nexus transit mv";
const HOME = "/home/robin/transit-manual-test";

function ev(kind: string, payload: unknown, opts: { reason?: string; needsHuman?: boolean; name?: string; at?: number } = {}): BoardEvent {
  return {
    eventId: "evt_019a2f6b-0000-7000-8000-000000000001",
    boardId: "brd_1",
    cardId: CARD,
    kind,
    name: opts.name ?? null,
    payload,
    needsHuman: opts.needsHuman ?? false,
    reason: opts.reason ?? null,
    at: opts.at ?? AT,
    actor: null,
    actorReason: null,
  };
}

type Fixture = [event: BoardEvent, line: string];

const STOP_REASON = `stopped by robin via nexus transit stop: run ${SES} at Run was ended. nexus transit retry 1 continues it; nexus transit rerun 1 starts the stage again.`;
const KEPT_REASON =
  "card 1's git-worktree workspace /tmp/ws was kept when it entered Done: 2 changed paths. Once that is dealt with, run nexus transit resolve 1; the next pass tears it down again.";
const HELD_REASON = '"Review" finished and its advance_on is manual: a person decides where card 1 goes next';
const B5_WORKSPACE = `/tmp/nexus-transit-workspaces/01-hello-52de2d41b3ae/${CARD}`;

const EFFECT_PAYLOAD = {
  stage: "Observe",
  track: "Observe",
  fence: 3,
  visit: 1,
  reportId: "rpt_1",
  deliverableId: "dlv_1",
  claim: "launch is faster",
  expected: "below 900 ms",
  measure: "launch-p50",
  command: "scripts/measure-launch.sh",
  signal: null,
  timedOut: false,
  why: null,
  file: "/p/.nexus/transit/scripts/crd_1/abcd1234-3.effect.md",
  actor: DAEMON,
};
const EFFECT_MISSED_REASON =
  "card 1's effect was missed at Observe: expected below 900 ms, measured 912 ms (measure launch-p50, exit 1); the card went on as its stage decided, and a person decides what follows";
const EFFECT_NM_REASON =
  "card 1's effect could not be measured at Observe: exit 2: no timeline found (measure launch-p50); the card went on as its stage decided, and a person decides what follows";

/** One fixture per write site, with its exact line; manual test B.5's eight lines among them. */
const FIXTURES: Record<FormattedKind, Fixture[]> = {
  "formation-start": [
    [
      ev("formation-start", { track: "Build", fence: 1, formationId: "frm_1", roster: "/p/roster", members: 2 }),
      `${TS}  formation-start  Build · fence 1 · frm_1 · 2 members · roster /p/roster`,
    ],
    [
      ev("formation-start", {
        track: "Build",
        fence: 1,
        formationId: "frm_1",
        roster: "/p/roster",
        members: 2,
        startedAt: AT - 420,
        readyAt: AT,
        launchMs: 420,
      }),
      `${TS}  formation-start  Build · fence 1 · frm_1 · 2 members · roster /p/roster · launch 0.42s`,
    ],
    [
      // Each member's settings (b0563b32), the entry member first, whatever order they were recorded in. The lead
      // is S7's: roster.yaml sets model and effort, and its manifest's thinking stays.
      ev("formation-start", {
        track: "Build",
        fence: 1,
        formationId: "frm_1",
        roster: "/p/roster",
        members: 2,
        workspace: "/w/crd_1",
        contextId: "ctx_1",
        memberSettings: [
          { name: "reviewer", entry: false, model: null, modelFrom: null, effort: null, effortFrom: null, thinking: null, thinkingFrom: null },
          { name: "lead", entry: true, model: "m-roster", modelFrom: "roster", effort: "high", effortFrom: "roster", thinking: "enabled", thinkingFrom: "manifest" },
        ],
      }),
      `${TS}  formation-start  Build · fence 1 · frm_1 · 2 members · roster /p/roster · lead: model m-roster (roster), effort high (roster), thinking enabled (manifest) · reviewer: model set by its capsule`,
    ],
  ],
  "formation-stop": [
    [
      ev("formation-stop", { track: "Build", fence: 1, formationId: "frm_1", exitCode: null, signal: "SIGTERM", stoppedByTransit: "deadline" }),
      `${TS}  formation-stop  Build · fence 1 · frm_1 · signal SIGTERM · stopped by transit (deadline)`,
    ],
  ],
  "capsule-starting": [
    [
      ev("capsule-starting", {
        track: "Build",
        fence: 2,
        visit: 1,
        roster: "/p/roster",
        members: 1,
        memberSettings: [
          { name: "lead", entry: true, model: "m-manifest", modelFrom: "manifest", effort: null, effortFrom: null, thinking: "enabled", thinkingFrom: "manifest" },
        ],
      }),
      `${TS}  capsule-starting  Build · visit 1 · fence 2 · roster /p/roster · 1 member · lead: model m-manifest (manifest), thinking enabled (manifest)`,
    ],
    [
      ev("capsule-starting", { track: "Run", fence: 2, visit: 1, manifest: `${HOME}/capsules/tm-agent/murmur.yaml` }),
      `${TS}  capsule-starting  Run · visit 1 · fence 2 · manifest ${HOME}/capsules/tm-agent/murmur.yaml`,
    ],
    [
      ev("capsule-starting", { track: "Run", fence: 2, visit: 1, capsule: "murmur/tm-agent", version: "0.5.0" }),
      `${TS}  capsule-starting  Run · visit 1 · fence 2 · capsule murmur/tm-agent 0.5.0`,
    ],
    [
      ev("capsule-starting", {
        track: "Plan",
        fence: 3,
        visit: 1,
        manifest: `${HOME}/capsules/writer/murmur.yaml`,
        model: "haiku",
        modelFrom: "preset",
        modelManifest: `${HOME}/capsules/writer/murmur.nexus-model-0123456789ab.yaml`,
      }),
      `${TS}  capsule-starting  Plan · visit 1 · fence 3 · manifest ${HOME}/capsules/writer/murmur.yaml · model haiku (preset)`,
    ],
    [
      // Effort and thinking follow the model (6a489f68); a null one is left out.
      ev("capsule-starting", {
        track: "Check",
        fence: 5,
        visit: 1,
        manifest: `${HOME}/capsules/writer/murmur.yaml`,
        model: "haiku",
        modelFrom: "preset",
        effort: null,
        effortFrom: null,
        thinking: "enabled",
        thinkingFrom: "preset",
        modelManifest: `${HOME}/capsules/writer/murmur.nexus-model-0123456789ab.yaml`,
      }),
      `${TS}  capsule-starting  Check · visit 1 · fence 5 · manifest ${HOME}/capsules/writer/murmur.yaml · model haiku (preset) · thinking enabled (preset)`,
    ],
    [
      // An installed capsule records a null model: no model field.
      ev("capsule-starting", { track: "Run", fence: 2, visit: 1, capsule: "murmur/tm-agent", version: "0.5.0", model: null, modelFrom: null }),
      `${TS}  capsule-starting  Run · visit 1 · fence 2 · capsule murmur/tm-agent 0.5.0`,
    ],
    [
      ev("capsule-starting", { track: "Run", fence: 2, visit: 1, roster: "/p/roster", members: 2 }),
      `${TS}  capsule-starting  Run · visit 1 · fence 2 · roster /p/roster · 2 members`,
    ],
  ],
  "capsule-spawned": [
    [
      ev("capsule-spawned", { track: "Run", fence: 2, sessionId: SES, manifest: `${HOME}/capsules/tm-agent/murmur.yaml` }),
      `${TS}  capsule-spawned  Run · fence 2 · ${SES} · manifest ${HOME}/capsules/tm-agent/murmur.yaml`,
    ],
    [
      ev("capsule-spawned", { track: "Run", fence: 1, sessionId: "ses_2", capsule: "murmur/tm-agent", version: "0.5.0" }),
      `${TS}  capsule-spawned  Run · fence 1 · ses_2 · capsule murmur/tm-agent 0.5.0`,
    ],
    [
      ev("capsule-spawned", {
        track: "Run",
        fence: 2,
        sessionId: SES,
        manifest: `${HOME}/capsules/tm-agent/murmur.yaml`,
        startedAt: AT - 420,
        readyAt: AT,
        launchMs: 420,
      }),
      `${TS}  capsule-spawned  Run · fence 2 · ${SES} · manifest ${HOME}/capsules/tm-agent/murmur.yaml · launch 0.42s`,
    ],
    [
      ev("capsule-spawned", {
        track: "Check",
        fence: 4,
        sessionId: SES,
        manifest: `${HOME}/capsules/writer/murmur.yaml`,
        model: "sonnet",
        modelFrom: "manifest",
        startedAt: AT - 420,
        readyAt: AT,
        launchMs: 420,
      }),
      `${TS}  capsule-spawned  Check · fence 4 · ${SES} · manifest ${HOME}/capsules/writer/murmur.yaml · model sonnet (manifest) · launch 0.42s`,
    ],
    [
      ev("capsule-spawned", {
        track: "Draft",
        fence: 6,
        sessionId: SES,
        manifest: `${HOME}/capsules/writer/murmur.yaml`,
        model: "sonnet",
        modelFrom: "manifest",
        effort: "low",
        effortFrom: "preset",
        thinking: "disabled",
        thinkingFrom: "manifest",
        startedAt: AT - 420,
        readyAt: AT,
        launchMs: 420,
      }),
      `${TS}  capsule-spawned  Draft · fence 6 · ${SES} · manifest ${HOME}/capsules/writer/murmur.yaml · model sonnet (manifest) · effort low (preset) · thinking disabled (manifest) · launch 0.42s`,
    ],
  ],
  "capsule-done": [
    [
      ev(
        "capsule-done",
        { track: "Run", fence: 2, sessionId: SES, exitCode: 0, signal: null, stoppedByTransit: null },
        { at: Date.UTC(2026, 9, 29, 15, 39, 33) },
      ),
      `2026-10-29 15:39:33 UTC  capsule-done  Run · fence 2 · ${SES} · exit 0`,
    ],
    [
      ev(
        "capsule-done",
        { track: "Run", fence: 2, sessionId: SES, exitCode: 0, signal: null, stoppedByTransit: null, endedAt: Date.UTC(2026, 9, 29, 15, 39, 33) },
        { at: Date.UTC(2026, 9, 29, 15, 39, 33) },
      ),
      `2026-10-29 15:39:33 UTC  capsule-done  Run · fence 2 · ${SES} · exit 0`,
    ],
  ],
  "script-started": [
    [
      ev("script-started", { track: "Build", fence: 3, scriptId: "scr_1", pid: 4242, output: "/p/out.log", deliverables: "/p/d.jsonl", cwd: "/tmp/ws" }),
      `${TS}  script-started  Build · fence 3 · scr_1 · pid 4242 · output /p/out.log · deliverables /p/d.jsonl · cwd /tmp/ws`,
    ],
  ],
  "script-done": [
    [
      ev("script-done", { track: "Build", fence: 3, scriptId: "scr_1", exitCode: null, signal: null, stoppedByTransit: null }),
      `${TS}  script-done  Build · fence 3 · scr_1 · no exit status`,
    ],
  ],
  error: [
    [
      ev("error", { stage: "Build", track: "Build.lint", fence: 3, message: "the apply script did not start: ENOENT" }),
      `${TS}  error  Build.lint · fence 3 · the apply script did not start: ENOENT`,
    ],
    [
      ev(
        "error",
        {
          stage: "Review",
          confirmedBy: "pr-merged",
          check: { command: "gh pr view 12", failures: [{ at: 1, failure: "exit 1" }, { at: 2, failure: "exit 1" }, { at: 3, failure: "exit 1" }] },
        },
        { needsHuman: true, reason: "the check failed 3 times\nlast: exit 1" },
      ),
      `${TS}  error  Review · confirm_check for "pr-merged" · command gh pr view 12 · failed 3 times · the check failed 3 times ↵ last: exit 1  (needs a person)`,
    ],
  ],
  "card-created": [
    [
      ev(
        "card-created",
        { source: "card-file", path: `${HOME}/cards/01-hello/${CARD}.toml`, sha256: "ab12", declaredId: CARD },
        { at: Date.UTC(2026, 9, 29, 15, 30, 36) },
      ),
      `2026-10-29 15:30:36 UTC  card-created  from the card file ${HOME}/cards/01-hello/${CARD}.toml`,
    ],
    [
      ev("card-created", { source: "command", command: "add", actor: "robin via nexus transit add" }),
      `${TS}  card-created  by nexus transit add  by robin via nexus transit add`,
    ],
  ],
  "card-claimed": [
    [
      ev("card-claimed", {
        track: "Run",
        fence: 2,
        visit: 2,
        daemonId: DAEMON,
        sessionId: SES,
        taskId: "tsk_01a18850c3e3796187b1a4cd816f279c",
        contextId: "ctx_9e3e6628adbfae6a5b26d99c7c04ea44",
        deadlineSecs: 300,
        deadlineEnforcedBy: "mur",
        workspace: B5_WORKSPACE,
        report: { sessionId: SES, stateDir: "/home/robin/.murmur/state", problem: null },
      }),
      `${TS}  card-claimed  Run · visit 2 · fence 2 · ${SES} · context ctx_9e3e6628adbfae6a5b26d99c7c04ea44 · deadline 300s (mur) · workspace ${B5_WORKSPACE}`,
    ],
    [
      ev("card-claimed", {
        track: "Build",
        fence: 1,
        visit: 1,
        daemonId: DAEMON,
        formationId: "frm_1",
        taskId: "tsk_2",
        deadlineSecs: 300,
        deadlineEnforcedBy: "transit",
        workspace: "/tmp/ws",
        report: { sessionId: null, stateDir: null, problem: "the report store could not be found" },
      }),
      `${TS}  card-claimed  Build · visit 1 · fence 1 · frm_1 · deadline 300s (transit) · workspace /tmp/ws · report store the report store could not be found`,
    ],
    [
      ev("card-claimed", {
        track: "Build",
        fence: 3,
        visit: 1,
        daemonId: DAEMON,
        scriptId: "scr_1",
        taskId: null,
        deadlineSecs: 600,
        deadlineEnforcedBy: "transit",
        workspace: null,
        output: "/p/out.log",
      }),
      `${TS}  card-claimed  Build · visit 1 · fence 3 · scr_1 · deadline 600s (transit) · no workspace · output /p/out.log`,
    ],
  ],
  "card-reported": [
    [
      ev(
        "card-reported",
        {
          track: "Run",
          fence: 2,
          visit: 2,
          reportId: "rpt_1",
          outcome: "success",
          exitCode: 0,
          signal: null,
          firstError: null,
          source: "report",
          reportState: "concluded",
          revision: 1,
          deliverables: 1,
          notesFor: [],
        },
        { at: Date.UTC(2026, 9, 29, 15, 39, 33) },
      ),
      "2026-10-29 15:39:33 UTC  card-reported  Run · success · 1 deliverable · from the report",
    ],
    [
      ev("card-reported", {
        track: "Build",
        fence: 3,
        visit: 1,
        reportId: "rpt_2",
        outcome: "failed",
        exitCode: 2,
        signal: null,
        firstError: "boom: no such file",
        source: "exit-code",
        reportState: null,
        revision: null,
        deliverables: 0,
        notesFor: ["Design", "Work"],
      }),
      `${TS}  card-reported  Build · failed · 0 deliverables · from the exit code · exit 2 · first error boom: no such file · notes for Design, Work`,
    ],
    [
      ev("card-reported", {
        track: "Build",
        fence: 3,
        visit: 1,
        reportId: "rpt_3",
        outcome: "failed",
        exitCode: 0,
        signal: null,
        firstError: null,
        source: "mur-refused",
        reportState: null,
        revision: null,
        deliverables: 0,
        notesFor: [],
      }),
      `${TS}  card-reported  Build · failed · 0 deliverables · mur unreadable · exit 0`,
    ],
    [
      ev("card-reported", {
        track: "Verify",
        fence: 4,
        visit: 1,
        reportId: "rpt_4",
        outcome: "rejected",
        exitCode: 99,
        signal: null,
        firstError: "tests/old.rs: a lasting test was changed",
        source: "script",
        reportState: null,
        revision: null,
        deliverables: 0,
        notesFor: ["Build"],
        note: "checking\ntests/old.rs: a lasting test was changed",
      }),
      `${TS}  card-reported  Verify · rejected · 0 deliverables · from the script · exit 99 · first error tests/old.rs: a lasting test was changed · notes for Build · note checking ↵ tests/old.rs: a lasting test was changed`,
    ],
  ],
  "card-advanced": [
    [
      ev("card-advanced", { from: "Run", to: "Done", track: "Run", fence: 2, sessionId: SES }, { at: Date.UTC(2026, 9, 29, 15, 39, 33) }),
      "2026-10-29 15:39:33 UTC  card-advanced  Run → Done",
    ],
    [ev("card-advanced", { from: "Build", to: "Done", afterWaiting: true }), `${TS}  card-advanced  Build → Done · after waiting`],
    [
      ev("card-advanced", { from: "Review", to: null, confirmedBy: "pr-merged", confirmationEventId: "evt_9" }),
      `${TS}  card-advanced  Review → no next stage · confirmed by "pr-merged" (evt_9)`,
    ],
    [
      ev("card-advanced", {
        from: "Build",
        to: "Test",
        skipRule: 'change is "proofs"',
        skipIf: { fields: { change: ["proofs"] }, has: [], lacks: [] },
      }),
      `${TS}  card-advanced  Build → Test · skip_if change is "proofs"`,
    ],
  ],
  "card-awaiting": [
    [
      ev("card-awaiting", { confirmedBy: "pr-merged", confirmationTimeoutSecs: 3600, track: "Review", fence: 4, sessionId: "ses_3" }),
      `${TS}  card-awaiting  Review · waits for "pr-merged" · timeout 3600s · ses_3`,
    ],
    [
      ev("card-awaiting", { confirmedBy: "pr-merged", confirmationTimeoutSecs: null, track: "Review", fence: 4, scriptId: "scr_3" }),
      `${TS}  card-awaiting  Review · waits for "pr-merged" · no timeout · scr_3`,
    ],
  ],
  "card-stalled": [
    [
      ev(
        "card-stalled",
        { reason: "Work was entered 3 times", cap: { stage: "Work", visits: 3, maxVisits: 3, to: "Work" }, track: "Review", fence: 4, sessionId: "ses_3" },
        { needsHuman: true, reason: "Work was entered 3 times" },
      ),
      `${TS}  card-stalled  Review · fence 4 · ses_3 · visits 3 of 3 at Work, to Work · Work was entered 3 times  (needs a person)`,
    ],
    [
      ev(
        "card-stalled",
        { reason: "capped", cap: { stage: "Work", visits: 2, maxVisits: 2, to: "Work.lint" } },
        { needsHuman: true, reason: "capped" },
      ),
      `${TS}  card-stalled  visits 2 of 2 at Work, to Work.lint · capped  (needs a person)`,
    ],
    [
      ev(
        "card-stalled",
        {
          reason: "max_rounds: three times",
          cap: { exit: "Review", outcome: "rejected", rounds: 3, maxRounds: 3, to: "Build" },
          track: "Review",
          fence: 7,
          sessionId: "ses_7",
        },
        { needsHuman: true, reason: "max_rounds: three times" },
      ),
      `${TS}  card-stalled  Review · fence 7 · ses_7 · rounds 3 of 3 for Review rejected, to Build · max_rounds: three times  (needs a person)`,
    ],
    [
      ev(
        "card-stalled",
        { reason: "capped", cap: { exit: "Gate.deep", outcome: "failed", rounds: 2, maxRounds: 2, to: "Build" } },
        { needsHuman: true, reason: "capped" },
      ),
      `${TS}  card-stalled  rounds 2 of 2 for Gate.deep failed, to Build · capped  (needs a person)`,
    ],
    [
      ev("card-stalled", { reason: 'no "pr-merged" event in 3600s' }, { needsHuman: true, reason: 'no "pr-merged" event in 3600s' }),
      `${TS}  card-stalled  no "pr-merged" event in 3600s  (needs a person)`,
    ],
    [
      ev(
        "card-stalled",
        { reason: "the reverse script failed", actor: MV, command: "mv", stopped: ["ses_4"], output: "/p/rev.log", stage: "Build", address: "Build" },
        { needsHuman: true, reason: "the reverse script failed" },
      ),
      `${TS}  card-stalled  Build · stopped ses_4 · reverse output /p/rev.log · the reverse script failed  by ${MV}  (needs a person)`,
    ],
  ],
  "card-reversed": [
    [
      ev(
        "card-reversed",
        { from: "Run", to: "Inbox", track: null, actor: MV, resolves: null, stopped: [], reversed: [], addresses: [], outputs: [], removed: { deliverables: 0 } },
        { at: Date.UTC(2026, 9, 29, 15, 38, 32) },
      ),
      `2026-10-29 15:38:32 UTC  card-reversed  Run → Inbox · no reverse script ran · removed 0 deliverables  by ${MV}`,
    ],
    [
      ev("card-reversed", {
        from: "Review",
        to: "Work",
        track: "lint",
        actor: MV,
        resolves: "evt_5",
        stopped: ["ses_6"],
        reversed: ["Review"],
        addresses: ["Review"],
        outputs: [{ stage: "Review", address: "Review", output: "/p/rev.log" }],
        removed: { deliverables: 2 },
      }),
      `${TS}  card-reversed  Review → Work.lint · reversed Review · removed 2 deliverables · reverse output /p/rev.log · resolves evt_5 · stopped ses_6  by ${MV}`,
    ],
    [
      ev("card-reversed", {
        from: "Done",
        to: "Work",
        track: null,
        actor: MV,
        resolves: null,
        stopped: [],
        reversed: ["Review", "Publish"],
        addresses: ["Review", "Publish"],
        outputs: [],
        removed: { deliverables: 1, workspaces: [{ path: "/w/clone", discarded: [], droppedCommits: 1, resetTo: "f".repeat(40) }] },
      }),
      `${TS}  card-reversed  Done → Work · reversed Review, Publish · removed 1 deliverable, workspace /w/clone reset, 1 commit dropped  by ${MV}`,
    ],
    [
      ev("card-reversed", {
        from: "Review",
        to: "Work",
        track: null,
        actor: MV,
        resolves: null,
        stopped: [],
        reversed: ["Review"],
        addresses: ["Review"],
        outputs: [],
        removed: { deliverables: 0, workspaces: [] },
      }),
      `${TS}  card-reversed  Review → Work · reversed Review · removed 0 deliverables  by ${MV}`,
    ],
  ],
  "lease-expired": [
    [
      ev("lease-expired", {
        track: "Run",
        fence: 2,
        daemonId: DAEMON,
        sessionId: SES,
        formationId: null,
        scriptId: null,
        expiresAt: Date.UTC(2026, 9, 29, 15, 44, 16),
        expiredAt: Date.UTC(2026, 9, 29, 15, 45, 0),
      }),
      `${TS}  lease-expired  Run · fence 2 · ${SES} · daemon ${DAEMON} · expired at 2026-10-29 15:44:16 UTC`,
    ],
    [
      ev("lease-expired", {
        track: "Run",
        fence: 2,
        daemonId: DAEMON,
        sessionId: SES,
        formationId: null,
        scriptId: null,
        expiresAt: Date.UTC(2026, 9, 29, 15, 44, 16),
        expiredAt: Date.UTC(2026, 9, 29, 15, 45, 0),
        seized: false,
        effect: "stalled",
      }),
      `${TS}  lease-expired  Run · fence 2 · ${SES} · daemon ${DAEMON} · expired at 2026-10-29 15:44:16 UTC · the card stalled`,
    ],
    [
      ev("lease-expired", {
        track: "Run",
        fence: 3,
        daemonId: DAEMON,
        sessionId: SES,
        formationId: null,
        scriptId: null,
        expiresAt: Date.UTC(2026, 9, 29, 15, 44, 16),
        expiredAt: Date.UTC(2026, 9, 29, 15, 45, 0),
        seized: true,
        effect: "kept",
      }),
      `${TS}  lease-expired  Run · fence 3 · ${SES} · daemon ${DAEMON} · a person's lease · expired at 2026-10-29 15:44:16 UTC · the card kept its status`,
    ],
  ],
  "card-updated": [
    [
      ev("card-updated", { source: "card-file", path: "/p/c.toml", sha256: "ab", declaredId: CARD, changed: ["body", "title"] }),
      `${TS}  card-updated  from the card file /p/c.toml · changed body, title`,
    ],
    [ev("card-updated", { source: "card-file", path: "/p/c.toml", changed: [] }), `${TS}  card-updated  from the card file /p/c.toml · nothing changed`],
    [
      ev("card-updated", { source: "command", command: "edit", actor: "robin via nexus transit edit", changed: ["fields.x", "title"] }),
      `${TS}  card-updated  by nexus transit edit · changed fields.x, title  by robin via nexus transit edit`,
    ],
    [
      ev("card-updated", { source: "command", command: "dep rm", actor: "robin via nexus transit dep rm", changed: ["depends_on"] }),
      `${TS}  card-updated  by nexus transit dep rm · changed depends_on  by robin via nexus transit dep rm`,
    ],
  ],
  "card-archived": [
    [ev("card-archived", { source: "card-file", path: "/p/c.toml", reason: "file-removed" }), `${TS}  card-archived  the card file /p/c.toml was removed`],
    [
      ev("card-archived", { source: "command", actor: "robin via nexus transit archive", stopped: ["ses_1"] }),
      `${TS}  card-archived  stopped ses_1  by robin via nexus transit archive`,
    ],
    [ev("card-archived", { source: "command", actor: "robin via triage", stopped: [] }), `${TS}  card-archived  by robin via triage`],
  ],
  "card-completed": [
    [ev("card-completed", { stage: "Done", track: "Done", fence: 5, sessionId: "ses_7" }), `${TS}  card-completed  Done · fence 5 · ses_7`],
  ],
  "card-held": [
    [
      ev("card-held", { stage: "Review", track: "Review", fence: 4, sessionId: "ses_3" }, { needsHuman: true, reason: HELD_REASON }),
      `${TS}  card-held  Review · fence 4 · ses_3 · ${HELD_REASON}  (needs a person)`,
    ],
  ],
  "card-routed": [
    [
      ev("card-routed", { from: "Review", to: "Work", exit: "rejected", direction: "back", outcome: "rejected", reportId: "rpt_3", visit: 2, superseded: 3 }),
      `${TS}  card-routed  Review → Work · exit rejected (back) · rejected · visit 2 · superseded 3 deliverables`,
    ],
    [
      ev("card-routed", { from: "Build", to: "Deploy", exit: "ship", direction: "forward", visit: 1, afterWaiting: true }),
      `${TS}  card-routed  Build → Deploy · exit ship (forward) · visit 1 · after waiting`,
    ],
    [
      ev("card-routed", {
        from: "Triage",
        to: "Build.standard",
        exit: "to_chosen",
        direction: "forward",
        chosenBy: { deliverableId: "dlv_1", name: "plan", kind: "plan", uri: "plan.md" },
        outcome: "success",
        reportId: "rpt_1",
        visit: 1,
      }),
      `${TS}  card-routed  Triage → Build.standard · exit to_chosen (forward) · chosen by plan "plan" · success · visit 1`,
    ],
    [
      // A chosenBy without string kind and name renders nothing.
      ev("card-routed", { from: "Triage", to: "Design", exit: "to_chosen", direction: "forward", chosenBy: { name: "plan" }, visit: 1 }),
      `${TS}  card-routed  Triage → Design · exit to_chosen (forward) · visit 1`,
    ],
  ],
  "card-joined": [
    [
      ev("card-joined", {
        stage: "Test",
        join: "all",
        visit: 1,
        passed: false,
        outcome: "failed",
        tracks: [
          { track: "unit", outcome: "success", reportId: "r1" },
          { track: "e2e", outcome: "failed", reportId: "r2" },
        ],
      }),
      `${TS}  card-joined  Test · join all · not passed · failed · visit 1 · tracks unit success, e2e failed`,
    ],
  ],
  "card-waiting": [
    [
      ev("card-waiting", {
        from: "Build",
        to: "Deploy",
        rule: "capacity",
        reason: "Deploy holds 2 of 2 cards",
        exit: "ship",
        direction: "forward",
        track: "Build",
        fence: 3,
        scriptId: "scr_1",
      }),
      `${TS}  card-waiting  Build → Deploy · rule capacity · exit ship (forward) · Deploy holds 2 of 2 cards`,
    ],
    [
      ev("card-waiting", { from: "Review", to: "Deploy", confirmedBy: "pr-merged", confirmationEventId: "evt_9" }),
      `${TS}  card-waiting  Review → Deploy · confirmed by "pr-merged" (evt_9)`,
    ],
    [
      ev("card-waiting", {
        from: "Triage",
        to: "Build.standard",
        rule: "stage-slots",
        reason: "Build holds 1 of 1 cards (stage_slots)",
        exit: "to_chosen",
        direction: "forward",
        chosenBy: { deliverableId: "dlv_1", name: "the \u001b[31mplan", kind: "plan", uri: "plan.md" },
      }),
      `${TS}  card-waiting  Triage → Build.standard · rule stage-slots · exit to_chosen (forward) · chosen by plan "the plan" · Build holds 1 of 1 cards (stage_slots)`,
    ],
    [
      ev("card-waiting", {
        from: "Build",
        to: "Test",
        rule: "requires",
        reason: "Test requires a deliverable kind the card does not hold",
        skipRule: 'has "proof-plan"; lacks "code-plan"',
        skipIf: { fields: {}, has: ["proof-plan"], lacks: ["code-plan"] },
      }),
      `${TS}  card-waiting  Build → Test · rule requires · skip_if has "proof-plan"; lacks "code-plan" · Test requires a deliverable kind the card does not hold`,
    ],
  ],
  "needs-human-resolved": [
    [
      ev("needs-human-resolved", { resolves: "evt_5", actor: "robin via nexus transit resolve", note: "looked at it" }),
      `${TS}  needs-human-resolved  resolves evt_5 · note looked at it  by robin via nexus transit resolve`,
    ],
    [ev("needs-human-resolved", { resolves: "evt_5", actor: MV, note: "mv" }), `${TS}  needs-human-resolved  resolves evt_5 · note mv  by ${MV}`],
    [ev("needs-human-resolved", { resolves: "evt_5", actor: "robin via triage", note: null }), `${TS}  needs-human-resolved  resolves evt_5  by robin via triage`],
  ],
  "needs-human-cleared": [
    [
      ev("needs-human-cleared", { cause: "stage", from: "Review", to: "Work", raisedEventId: "evt_5" }),
      `${TS}  needs-human-cleared  card moved · Review → Work · clears evt_5`,
    ],
    [
      ev("needs-human-cleared", { cause: "deleted", from: "Review", to: null, raisedEventId: "evt_5" }),
      `${TS}  needs-human-cleared  card deleted · Review → none · clears evt_5`,
    ],
  ],
  "card-moved": [
    [
      ev("card-moved", { from: "Inbox", to: "Run", track: null, actor: MV, resolves: null, stopped: [] }, { at: Date.UTC(2026, 9, 29, 15, 38, 7) }),
      `2026-10-29 15:38:07 UTC  card-moved  Inbox → Run  by ${MV}`,
    ],
  ],
  "card-stopped": [
    [
      ev(
        "card-stopped",
        { stage: "Run", from: "idle", actor: "robin via nexus transit stop", resolves: null, stopped: [SES], reason: STOP_REASON },
        { needsHuman: true, reason: STOP_REASON },
      ),
      `${TS}  card-stopped  Run · was idle · stopped ${SES} · ${STOP_REASON}  by robin via nexus transit stop  (needs a person)`,
    ],
  ],
  "card-rerun": [
    [
      ev("card-rerun", {
        stage: "Work",
        from: "stalled",
        actor: "robin via nexus transit rerun",
        resolves: "evt_5",
        removed: { deliverables: 1, notes: 2, workspace: { path: "/tmp/ws", discarded: ["a.txt", "b.txt"], droppedCommits: 1 } },
        stopped: [],
        degradedFrom: "retry",
        reason: "no conversation to continue",
      }),
      `${TS}  card-rerun  Work · was stalled · removed 1 deliverable, 2 notes, workspace /tmp/ws reset: discarded a.txt, b.txt, 1 commit dropped · degraded from retry · no conversation to continue  by robin via nexus transit rerun`,
    ],
    [
      ev("card-rerun", {
        stage: "Work",
        from: "idle",
        actor: "robin via nexus transit rerun",
        resolves: null,
        removed: { deliverables: 0, notes: 0, workspace: null },
        stopped: ["ses_8"],
      }),
      `${TS}  card-rerun  Work · was idle · removed 0 deliverables, 0 notes · stopped ses_8  by robin via nexus transit rerun`,
    ],
  ],
  "card-restarted": [
    [
      ev("card-restarted", {
        from: "Ship",
        to: "Plan",
        track: null,
        actor: "robin via nexus transit restart",
        resolves: "evt_5",
        stopped: [],
        reversed: ["Ship"],
        addresses: ["Ship"],
        outputs: [{ stage: "Ship", address: "Ship", output: "/p/s.log" }],
        removed: { deliverables: 1, workspaces: [{ path: "/tmp/ws", discarded: ["a.txt"], droppedCommits: 1, resetTo: "c".repeat(40), restored: null }] },
        startPoint: "main",
        workspace: { path: "/tmp/ws", kind: "git-clone", state: "present" },
        base: { commit: "c".repeat(40), startPoint: "main", source: "origin", from: "/o.git", previousBase: "b".repeat(40) },
        discarded: { commits: [{ commit: "d".repeat(40), subject: "plan" }], count: 1 },
      }),
      `${TS}  card-restarted  Ship → Plan · from main main ${"c".repeat(12)} (was ${"b".repeat(12)}) · discarded 1 commit(s): ${"d".repeat(12)} plan · removed 1 deliverable(s), 1 path(s) · reversed Ship  by robin via nexus transit restart`,
    ],
  ],
  "card-deleted": [
    [
      ev("card-deleted", { actor: "robin via nexus transit delete", number: 1, title: "Watch me", legacyId: "T-12", dependents: ["crd_2"] }),
      `${TS}  card-deleted  card 1 "Watch me" · legacy T-12 · dependents crd_2  by robin via nexus transit delete`,
    ],
  ],
  "parent-pinned": [
    [
      ev("parent-pinned", { stage: "Build", track: "Build", visit: 2, fence: 4, parents: [{ cardId: "crd_2", passage: "trn_1", commit: "0123456789abcdef" }] }),
      `${TS}  parent-pinned  Build · visit 2 · 1 parent · at 0123456789ab`,
    ],
  ],
  "dependency-merged": [
    [
      ev("dependency-merged", { number: 2, commit: "0123456789abcdef", stage: "Build", actor: DAEMON }),
      `${TS}  dependency-merged  Build · card 2 · at 0123456789ab  by ${DAEMON}`,
    ],
  ],
  "dependency-conflict": [
    [
      ev("dependency-conflict", { number: 2, commit: "0123456789abcdef", paths: ["a.txt", "b.txt"], stage: "Build", actor: DAEMON }),
      `${TS}  dependency-conflict  Build · card 2 · at 0123456789ab · in a.txt, b.txt  by ${DAEMON}`,
    ],
    [
      ev("dependency-conflict", { number: null, commit: "0123456789abcdef", paths: ["a.txt"], stage: "Build", actor: DAEMON }),
      `${TS}  dependency-conflict  Build · start point · at 0123456789ab · in a.txt  by ${DAEMON}`,
    ],
  ],
  "dependency-released": [
    [
      ev("dependency-released", { commit: "0123456789abcdef", how: "landed", actor: DAEMON }),
      `${TS}  dependency-released  landed · commit 0123456789ab  by ${DAEMON}`,
    ],
  ],
  "dependency-rebuild": [
    [
      ev("dependency-rebuild", { from: "Ship", to: "Build", commits: ["0123456789abcdef"], rebuilds: 1, maxRebuilds: 3, actor: DAEMON }),
      `${TS}  dependency-rebuild  Ship → Build · without 0123456789ab · rebuild 1 of 3  by ${DAEMON}`,
    ],
  ],
  "touch-stacked": [
    [
      ev("touch-stacked", { cardId: "c", number: 4, stage: "Build", actor: DAEMON }),
      `${TS}  touch-stacked  Build · behind card 4  by ${DAEMON}`,
    ],
  ],
  "touch-waiting": [
    [
      ev("touch-waiting", { from: "Plan", to: "Build", reason: "touch-lock: held", actor: DAEMON }),
      `${TS}  touch-waiting  Plan → Build · touch-lock: held  by ${DAEMON}`,
    ],
    [
      ev("touch-waiting", { from: "Build", to: "Build", reason: "touch-lock: held", actor: DAEMON }),
      `${TS}  touch-waiting  to start in Build · touch-lock: held  by ${DAEMON}`,
    ],
  ],
  "dependency-rebuilt": [
    [
      ev("dependency-rebuilt", { stage: "Build", previous: "0123456789abcdef", base: "fedcba9876543210", actor: DAEMON }),
      `${TS}  dependency-rebuilt  Build · was 0123456789ab · now fedcba987654  by ${DAEMON}`,
    ],
  ],
  "card-parent-reset": [
    [
      ev("card-parent-reset", { from: "Ship", to: "Plan", parents: [{ cardId: "crd_2", number: 2 }], resets: 1, maxResets: 3, superseded: 2, actor: DAEMON }),
      `${TS}  card-parent-reset  Ship → Plan · card 2 moved back · reset 1 of 3 · superseded 2 deliverables  by ${DAEMON}`,
    ],
    [
      ev("card-parent-reset", { from: "Done", to: null, parents: [{ cardId: "crd_2", number: 2 }], resets: 0, maxResets: 3, actor: DAEMON }),
      `${TS}  card-parent-reset  finished in Done, not moved · card 2 moved back  by ${DAEMON}`,
    ],
  ],
  "card-retried": [
    [
      ev("card-retried", {
        stage: "Run",
        from: "stalled",
        actor: "robin via nexus transit retry",
        resolves: "evt_5",
        continues: { sessionId: SES, contextId: "ctx_1" },
      }),
      `${TS}  card-retried  Run · was stalled · continues ${SES} (context ctx_1) · resolves evt_5  by robin via nexus transit retry`,
    ],
  ],
  "card-parked": [
    [
      ev("card-parked", { stage: "Run", from: "stalled", actor: "robin via triage", resolves: "evt_5" }),
      `${TS}  card-parked  Run · was stalled · resolves evt_5  by robin via triage`,
    ],
  ],
  "card-notified": [
    [
      ev("card-notified", {
        state: "needs-human",
        key: "evt_5",
        reason: "card 1 needs a person",
        ok: false,
        exitCode: null,
        signal: "SIGKILL",
        timedOut: false,
        firstError: "killed",
      }),
      `${TS}  card-notified  needs-human · notify failed · signal SIGKILL · key evt_5 · card 1 needs a person · first error killed`,
    ],
    [
      ev("card-notified", { state: "done", key: "Done", reason: "card 1 reached Done", ok: true, exitCode: 0, signal: null, timedOut: false, firstError: null }),
      `${TS}  card-notified  done · notify ok · key Done · card 1 reached Done`,
    ],
  ],
  "workspace-released": [
    [
      ev("workspace-released", {
        stage: "Done",
        path: "/tmp/ws",
        kind: "git-worktree",
        provisionedBy: DAEMON,
        provisionedAt: Date.UTC(2026, 9, 29, 15, 39, 16),
        detail: { baseCommit: "abc123", branch: "transit/1" },
        kept: ["branch transit/1 kept: it existed before this workspace"],
        actor: DAEMON,
      }),
      `${TS}  workspace-released  Done · git-worktree /tmp/ws · provisioned by ${DAEMON} at 2026-10-29 15:39:16 UTC · kept branch transit/1 kept: it existed before this workspace · detail.baseCommit abc123 · detail.branch transit/1  by ${DAEMON}`,
    ],
    [
      ev("workspace-released", { stage: "Done", path: "/tmp/ws", kind: "tmpdir", provisionedBy: null, provisionedAt: null, detail: {}, kept: [], actor: DAEMON }),
      `${TS}  workspace-released  Done · tmpdir /tmp/ws  by ${DAEMON}`,
    ],
    [
      ev("workspace-released", {
        stage: "Done",
        path: "/tmp/ws",
        kind: "git-clone",
        provisionedBy: null,
        provisionedAt: null,
        detail: {},
        kept: [],
        merged: [{ ref: "transit/1", commits: 2, target: "0123456789abcdef0123456789abcdef01234567", source: "origin" }],
        ignoredUntracked: { count: 1, paths: ["default_1.profraw"] },
        actor: DAEMON,
      }),
      `${TS}  workspace-released  Done · git-clone /tmp/ws · merged transit/1 (2) in 0123456789ab · 1 ignored untracked path(s)  by ${DAEMON}`,
    ],
  ],
  "workspace-kept": [
    [
      ev(
        "workspace-kept",
        { stage: "Done", path: "/tmp/ws", kind: "git-worktree", refusal: "dirty", message: "2 changed paths", paths: ["a.txt", "b.txt"], actor: DAEMON },
        { needsHuman: true, reason: KEPT_REASON },
      ),
      `${TS}  workspace-kept  Done · git-worktree /tmp/ws · refused dirty: 2 changed paths · paths a.txt, b.txt · ${KEPT_REASON}  by ${DAEMON}  (needs a person)`,
    ],
  ],
  "workspace-shelved": [
    [
      ev("workspace-shelved", {
        stage: "Build",
        path: "/tmp/ws",
        kind: "git-clone",
        store: "/tmp/.nexus-transit/shelf.git",
        name: "refs/nexus-transit/shelf/crd_1/",
        head: "0123456789abcdef0123456789abcdef01234567",
        tip: "0123456789abcdef0123456789abcdef01234567",
        saved: 6,
        changed: 2,
        changedPaths: ["base.txt", "wip.txt"],
        detail: {},
        actor: DAEMON,
      }),
      `${TS}  workspace-shelved  Build · git-clone /tmp/ws · shelved in /tmp/.nexus-transit/shelf.git · HEAD 0123456789ab · 2 uncommitted path(s) kept · paths base.txt, wip.txt · 6 ref(s)  by ${DAEMON}`,
    ],
  ],
  "workspace-unshelved": [
    [
      ev("workspace-unshelved", {
        stage: "Build",
        path: "/tmp/ws",
        kind: "git-clone",
        store: "/tmp/.nexus-transit/shelf.git",
        name: "refs/nexus-transit/shelf/crd_1/",
        head: "0123456789abcdef0123456789abcdef01234567",
        actor: DAEMON,
        source: "dispatch",
      }),
      `${TS}  workspace-unshelved  Build · git-clone /tmp/ws · restored from /tmp/.nexus-transit/shelf.git · HEAD 0123456789ab · by dispatch  by ${DAEMON}`,
    ],
  ],
  "workspace-entered": [
    [
      ev("workspace-entered", {
        stage: "Work",
        track: "Work",
        visit: 2,
        workspace: "/tmp/clones/c",
        kind: "git-clone",
        commit: "0123456789abcdef0123456789abcdef01234567",
        dirty: 0,
        dirtyPaths: [],
        untrusted: null,
      }),
      `${TS}  workspace-entered  Work · visit 2 · 0123456789ab · git-clone /tmp/clones/c`,
    ],
  ],
  "workspace-fetch-failed": [
    [
      ev("workspace-fetch-failed", {
        stage: "Build",
        track: null,
        reason: 'start point "HEAD" could not be fetched from https://***@example.invalid/o/r.git: fatal: repository not found',
        actor: DAEMON,
      }),
      `${TS}  workspace-fetch-failed  Build · start point "HEAD" could not be fetched from https://***@example.invalid/o/r.git: fatal: repository not found  by ${DAEMON}`,
    ],
  ],
  "workspace-rebased": [
    [
      ev("workspace-rebased", {
        stage: "Build",
        track: "Build",
        path: "/c/crd_1",
        startPoint: "main",
        source: "origin",
        from: "https://***@example.invalid/o/r.git",
        ref: "refs/heads/main",
        outcome: "rebased",
        previousBase: "1111111111111111111111111111111111111111",
        base: "2222222222222222222222222222222222222222",
        previousHead: "3333333333333333333333333333333333333333",
        head: "4444444444444444444444444444444444444444",
        commits: 2,
        rewritten: [],
        skipped: 1,
        carried: ["notes.txt", "src/a.txt"],
        actor: DAEMON,
      }),
      `${TS}  workspace-rebased  Build · rebased onto main 222222222222 (was 111111111111) from https://***@example.invalid/o/r.git; 2 commit(s) replayed; 1 already on the start point dropped; 2 uncommitted path(s) carried  by ${DAEMON}`,
    ],
  ],
  "workspace-rebase-conflict": [
    [
      ev("workspace-rebase-conflict", {
        stage: "Build",
        track: "Build",
        path: "/c/crd_1",
        startPoint: "main",
        source: "origin",
        from: "https://***@example.invalid/o/r.git",
        ref: "refs/heads/main",
        previousBase: "1111111111111111111111111111111111111111",
        tip: "2222222222222222222222222222222222222222",
        at: { commit: "5555555555555555555555555555555555555555", subject: "c1" },
        paths: ["conflict.txt"],
        actor: DAEMON,
      }),
      `${TS}  workspace-rebase-conflict  Build · does not rebase onto main 222222222222: commit 555555555555 "c1" conflicts in conflict.txt  by ${DAEMON}`,
    ],
  ],
  "board-files-refreshed": [
    [
      ev("board-files-refreshed", {
        stage: "Prove",
        track: "Prove",
        path: "/c/crd_1",
        files: [
          { to: ".transit/stack.sh", from: "scripts/stack.sh", change: "updated" },
          { to: ".transit/lib.sh", from: "scripts/lib.sh", change: "created" },
        ],
        count: 2,
        actor: DAEMON,
      }),
      `${TS}  board-files-refreshed  Prove · refreshed 2 board file(s) in /c/crd_1: .transit/stack.sh (updated), .transit/lib.sh (created)  by ${DAEMON}`,
    ],
    [
      ev("board-files-refreshed", {
        stage: "Build",
        track: "Build.a",
        path: "/c/crd_2",
        files: [
          { to: ".transit/f1.sh", from: "scripts/f1.sh", change: "created" },
          { to: ".transit/f2.sh", from: "scripts/f2.sh", change: "updated" },
          { to: ".transit/f3.sh", from: "scripts/f3.sh", change: "created" },
          { to: ".transit/f4.sh", from: "scripts/f4.sh", change: "updated" },
          { to: ".transit/f5.sh", from: "scripts/f5.sh", change: "created" },
          { to: ".transit/f6.sh", from: "scripts/f6.sh", change: "updated" },
          { to: ".transit/f7.sh", from: "scripts/f7.sh", change: "created" },
          { to: ".transit/f8.sh", from: "scripts/f8.sh", change: "updated" },
          { to: ".transit/f9.sh", from: "scripts/f9.sh", change: "created" },
          { to: ".transit/f10.sh", from: "scripts/f10.sh", change: "updated" },
          { to: ".transit/f11.sh", from: "scripts/f11.sh", change: "created" },
          { to: ".transit/f12.sh", from: "scripts/f12.sh", change: "updated" },
          { to: ".transit/f13.sh", from: "scripts/f13.sh", change: "created" },
          { to: ".transit/f14.sh", from: "scripts/f14.sh", change: "updated" },
          { to: ".transit/f15.sh", from: "scripts/f15.sh", change: "created" },
          { to: ".transit/f16.sh", from: "scripts/f16.sh", change: "updated" },
          { to: ".transit/f17.sh", from: "scripts/f17.sh", change: "created" },
          { to: ".transit/f18.sh", from: "scripts/f18.sh", change: "updated" },
          { to: ".transit/f19.sh", from: "scripts/f19.sh", change: "created" },
          { to: ".transit/f20.sh", from: "scripts/f20.sh", change: "updated" },
        ],
        count: 22,
        actor: DAEMON,
      }),
      `${TS}  board-files-refreshed  Build.a · refreshed 22 board file(s) in /c/crd_2: .transit/f1.sh (created), .transit/f2.sh (updated), .transit/f3.sh (created), .transit/f4.sh (updated), .transit/f5.sh (created), .transit/f6.sh (updated), .transit/f7.sh (created), .transit/f8.sh (updated), .transit/f9.sh (created), .transit/f10.sh (updated), .transit/f11.sh (created), .transit/f12.sh (updated), .transit/f13.sh (created), .transit/f14.sh (updated), .transit/f15.sh (created), .transit/f16.sh (updated), .transit/f17.sh (created), .transit/f18.sh (updated), .transit/f19.sh (created), .transit/f20.sh (updated), and 2 more  by ${DAEMON}`,
    ],
  ],
  "workspace-pushed": [
    [
      ev("workspace-pushed", {
        stage: "Build",
        branch: "transit/crd_x",
        url: "https://u:secret@example.invalid/o/r.git",
        commit: "0123456789abcdef0123456789abcdef01234567",
        forced: false,
        unchanged: false,
        actor: DAEMON,
      }),
      `${TS}  workspace-pushed  Build · pushed transit/crd_x at 0123456789ab to https://***@example.invalid/o/r.git  by ${DAEMON}`,
    ],
    [
      ev("workspace-pushed", {
        stage: "Build",
        branch: "transit/crd_x",
        url: "https://***@example.invalid/o/r.git",
        commit: "0123456789abcdef0123456789abcdef01234567",
        forced: true,
        unchanged: false,
        actor: DAEMON,
      }),
      `${TS}  workspace-pushed  Build · pushed transit/crd_x at 0123456789ab to https://***@example.invalid/o/r.git (forced)  by ${DAEMON}`,
    ],
  ],
  "workspace-push-failed": [
    [
      ev("workspace-push-failed", {
        stage: "Build",
        branch: "transit/crd_x",
        url: "https://***@example.invalid/o/r.git",
        reason: 'card branch "transit/crd_x" could not be pushed to https://u:secret@example.invalid/o/r.git: fatal: unable to access',
        actor: DAEMON,
      }),
      `${TS}  workspace-push-failed  Build · card branch "transit/crd_x" could not be pushed to https://***@example.invalid/o/r.git: fatal: unable to access  by ${DAEMON}`,
    ],
  ],
  "commits-rewritten": [
    [
      ev("commits-rewritten", {
        stage: "Build",
        branch: "transit/crd_x",
        from: "0123456789abcdef0123456789abcdef01234567",
        to: "fedcba9876543210fedcba9876543210fedcba98",
        rewritten: 2,
        author: "Card Owner <owner@example.invalid>",
        trailer: "Co-authored-by: Nexus by Murmur <332479982+nexus-by-murmur@users.noreply.github.com>",
        actor: DAEMON,
      }),
      `${TS}  commits-rewritten  Build · rewrote 2 commits on transit/crd_x as Card Owner <owner@example.invalid> (0123456789ab → fedcba987654)  by ${DAEMON}`,
    ],
  ],
  "commits-not-rewritten": [
    [
      ev("commits-not-rewritten", {
        stage: "Build",
        branch: "transit/crd_x",
        pending: 1,
        reason: "the card branch on https://u:secret@example.invalid/o/r.git could not be read: fatal: unable to access",
        actor: DAEMON,
      }),
      `${TS}  commits-not-rewritten  Build · 1 commit on transit/crd_x left as made: the card branch on https://***@example.invalid/o/r.git could not be read: fatal: unable to access  by ${DAEMON}`,
    ],
    [
      ev("commits-not-rewritten", { stage: "Build", branch: "transit/crd_x", pending: 0, reason: "workspace /w has git config nexus will not run git under: core.pager", actor: DAEMON }),
      `${TS}  commits-not-rewritten  Build · commits on transit/crd_x left as made: workspace /w has git config nexus will not run git under: core.pager  by ${DAEMON}`,
    ],
  ],
  "steer-committed": [
    [
      ev("steer-committed", {
        stage: "Build",
        canary: "planted",
        outcome: "committed",
        commit: "0123456789abcdef0123456789abcdef01234567",
        paths: ["src/value.txt"],
        pathCount: 1,
        subject: "Change the value for 1",
        actor: DAEMON,
      }),
      `${TS}  steer-committed  Build · canary planted: committed 0123456789ab "Change the value for 1" (1 file: src/value.txt)  by ${DAEMON}`,
    ],
    [
      ev("steer-committed", {
        stage: "Build",
        canary: "planted",
        outcome: "unchanged",
        commit: null,
        paths: ["notes/card-1.md", "src/value.txt"],
        pathCount: 2,
        subject: "Change the value for 1",
        actor: DAEMON,
      }),
      `${TS}  steer-committed  Build · canary planted: nothing new to commit (2 files already as written)  by ${DAEMON}`,
    ],
    [
      ev("steer-committed", {
        stage: "Plan",
        canary: "planted",
        outcome: "unchanged",
        commit: null,
        paths: ["plan/1.txt"],
        pathCount: 1,
        leftOut: [".transit/plan.md"],
        leftOutCount: 1,
        subject: "Plan 1",
        actor: DAEMON,
      }),
      `${TS}  steer-committed  Plan · canary planted: nothing new to commit (1 file already as written); left out 1 file: .transit/plan.md  by ${DAEMON}`,
    ],
  ],
  "workspace-restored": [
    [
      ev("workspace-restored", {
        stage: "Work",
        path: "/tmp/clones/crd_x",
        url: "https://u:secret@example.invalid/o/r.git",
        ref: "refs/heads/transit/crd_x",
        commit: "0123456789abcdef0123456789abcdef01234567",
        actor: DAEMON,
      }),
      `${TS}  workspace-restored  Work · clone /tmp/clones/crd_x made from refs/heads/transit/crd_x at 0123456789ab on https://***@example.invalid/o/r.git  by ${DAEMON}`,
    ],
  ],
  "log-entry": [
    [ev("log-entry", { what: "reset the clone to origin/main", stage: "Review" }), `${TS}  log-entry  reset the clone to origin/main`],
    [ev("log-entry", { what: "installed jq\non the host" }), `${TS}  log-entry  installed jq ↵ on the host`],
  ],
  "board-restored": [
    [
      ev("board-restored", {
        from: { host: "host-a", user: "robin", dir: "/home/robin/proj" },
        backup: "/mnt/usb/board-backup",
        takenAt: AT,
        head: "0123456789abcdef0123456789abcdef01234567",
        commits: 42,
        moved: true,
        earlierRestores: [],
        actor: "robin via nexus transit board restore",
      }),
      `${TS}  board-restored  from host-a:/home/robin/proj · moved out · backup /mnt/usb/board-backup · taken ${TS} · head 01234567, 42 commits  by robin via nexus transit board restore`,
    ],
    [
      ev("board-restored", {
        from: { host: "host-a", user: null, dir: "/p" },
        backup: "/b",
        takenAt: AT,
        head: "89abcdef0123456789abcdef0123456789abcdef",
        commits: 1,
        moved: false,
        earlierRestores: [{ host: "host-b", user: null, dir: "/q", at: AT }],
        actor: "me",
      }),
      `${TS}  board-restored  from host-a:/p · copied · backup /b · taken ${TS} · head 89abcdef, 1 commit · restored 1 time before  by me`,
    ],
  ],
  "subscriber-registered": [
    [
      ev("subscriber-registered", { name: "ops", door: "http://127.0.0.1:47123", events: ["stalled", "done"], replaced: false, actor: "robin via nexus transit subscribe" }),
      `${TS}  subscriber-registered  ops · door http://127.0.0.1:47123 · events stalled, done  by robin via nexus transit subscribe`,
    ],
    [
      ev("subscriber-registered", { name: "ops", door: "http://127.0.0.1:47124", events: ["stalled"], replaced: true, actor: "robin via nexus transit subscribe" }),
      `${TS}  subscriber-registered  ops · replaced · door http://127.0.0.1:47124 · events stalled  by robin via nexus transit subscribe`,
    ],
    [
      ev("subscriber-registered", { name: "ops", door: "http://127.0.0.1:47124", events: ["stalled", "escalation"], replaced: false, operator: true, actor: "robin via nexus transit subscribe" }),
      `${TS}  subscriber-registered  ops · operator · door http://127.0.0.1:47124 · events stalled, escalation  by robin via nexus transit subscribe`,
    ],
  ],
  "subscriber-removed": [
    [
      ev("subscriber-removed", { name: "ops", door: "http://127.0.0.1:47123", dropped: 2, actor: "robin via nexus transit unsubscribe" }),
      `${TS}  subscriber-removed  ops · door http://127.0.0.1:47123 · dropped 2 pending deliveries  by robin via nexus transit unsubscribe`,
    ],
  ],
  "subscriber-delivery-failed": [
    [
      ev("subscriber-delivery-failed", {
        name: "ops",
        door: "http://127.0.0.1:47123",
        deliveryId: "stalled:evt_019a2f6b-0000-7000-8000-000000000001",
        error: "fetch failed: connect ECONNREFUSED 127.0.0.1:47123",
        attempts: 1,
        since: AT,
      }),
      `${TS}  subscriber-delivery-failed  ops · door http://127.0.0.1:47123 · delivery stalled:evt_019a2f6b-0000-7000-8000-000000000001 · 1 attempt · since ${TS} · fetch failed: connect ECONNREFUSED 127.0.0.1:47123`,
    ],
  ],
  "subscriber-delivery-recovered": [
    [
      ev("subscriber-delivery-recovered", { name: "ops", door: "http://127.0.0.1:47123", failedForMs: 12_400, attempts: 4 }),
      `${TS}  subscriber-delivery-recovered  ops · door http://127.0.0.1:47123 · failed for 12s · 4 attempts`,
    ],
  ],
  "preset-reloaded": [
    [
      ev("preset-reloaded", { file: `${HOME}/.nexus/transit/preset.yaml`, stages: ["Build", "Done"], warnings: 0, actor: DAEMON }),
      `${TS}  preset-reloaded  ${HOME}/.nexus/transit/preset.yaml · stages Build, Done · 0 warnings  by ${DAEMON}`,
    ],
  ],
  "stage-readiness": [
    [
      ev("stage-readiness", {
        address: "Review",
        stage: "Review",
        track: null,
        host: "host-a",
        verdict: "refused",
        capsule: "manifest review/murmur.yaml",
        errors: [
          { code: "E-RUN-008", block: "artifacts", subject: "murmur/tool-git@0.3.0", message: "murmur/tool-git@0.3.0 — missing", fix: "mur install murmur/tool-git@0.3.0" },
          { code: "E-RUN-008", block: "artifacts", subject: "murmur/tool-read@9.9.9", message: "murmur/tool-read@9.9.9 — missing", fix: "mur install murmur/tool-read@9.9.9" },
        ],
        warnings: 0,
        reason: null,
        actor: DAEMON,
      }),
      `${TS}  stage-readiness  Review · refused on host-a · capsule manifest review/murmur.yaml · E-RUN-008 murmur/tool-git@0.3.0 — missing · +1 more  by ${DAEMON}`,
    ],
    [
      ev("stage-readiness", {
        address: "Build.backend",
        stage: "Build",
        track: "backend",
        host: "host-a",
        verdict: "unchecked",
        capsule: "capsule local/judge@1.0.0",
        errors: [],
        warnings: 0,
        reason: "mur doctor --json did not finish in 60 s",
        actor: DAEMON,
      }),
      `${TS}  stage-readiness  Build.backend · unchecked on host-a · capsule capsule local/judge@1.0.0 · mur doctor --json did not finish in 60 s  by ${DAEMON}`,
    ],
    [
      ev("stage-readiness", { address: "Build", stage: "Build", track: null, host: "host-a", verdict: "ready", capsule: "manifest build/murmur.yaml", errors: [], warnings: 1, reason: null, actor: DAEMON }),
      `${TS}  stage-readiness  Build · ready on host-a · capsule manifest build/murmur.yaml  by ${DAEMON}`,
    ],
  ],
  "preset-content-recorded": [
    [
      ev("preset-content-recorded", {
        host: "host-a",
        digest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        files: [
          { path: ".nexus/transit/preset.yaml", sha256: "aa" },
          { path: "build/murmur.yaml", sha256: null },
        ],
        actor: DAEMON,
      }),
      `${TS}  preset-content-recorded  preset content 0123456789ab · on host-a · 2 files  by ${DAEMON}`,
    ],
  ],
  "card-capacity-held": [
    [
      ev("card-capacity-held", {
        address: "Build",
        rule: "capacity",
        ceiling: "memory",
        reason: "the host has 1.2 GB available after its reserve, and Build is expected to peak at 2.0 GB",
        actor: DAEMON,
      }),
      `${TS}  card-capacity-held  Build · ceiling memory · the host has 1.2 GB available after its reserve, and Build is expected to peak at 2.0 GB  by ${DAEMON}`,
    ],
  ],
  "card-capped": [
    [
      ev(
        "card-capped",
        { limit: "cards", max: 2, used: 2, stage: "Build", address: "Build", actor: DAEMON },
        { needsHuman: true, reason: "the board's cap of 2 cards is reached (2 used); resolve lets this card start, or raise the cap" },
      ),
      `${TS}  card-capped  Build · cap 2 cards · 2 used · the board's cap of 2 cards is reached (2 used); resolve lets this card start, or raise the cap  by ${DAEMON}  (needs a person)`,
    ],
  ],
  // e7ecae34: a card's effect, measured after its measure_effect stage succeeded.
  "effect-met": [
    [
      ev("effect-met", { ...EFFECT_PAYLOAD, result: "met", measured: "812 ms", exitCode: 0 }),
      `${TS}  effect-met  Observe · launch-p50 · expected below 900 ms · measured 812 ms  by ${DAEMON}`,
    ],
  ],
  // f3316fa8: a run killed at its auto memory limit; the board raised the limit and learned it.
  "memory-raised": [
    [
      ev("memory-raised", {
        track: "Build",
        stage: "Build",
        visit: 1,
        fence: 4,
        runId: SES,
        capsule: "rsdlc-builder",
        fromBytes: 2147483648,
        toBytes: 4294967296,
        peakBytes: 2147483648,
        by: "cgroup",
        oomKills: 1,
        outcome: "failed",
        rerun: true,
        raisesThisVisit: 1,
      }),
      `${TS}  memory-raised  Build · memory 2 GiB to 4 GiB, peak 2.1 GB, seen by cgroup; runs again; learned for next time`,
    ],
    [
      ev("memory-raised", {
        track: "Build.api",
        stage: "Build",
        visit: 2,
        fence: 7,
        runId: SES,
        capsule: "rsdlc-builder",
        fromBytes: 536870912,
        toBytes: 1073741824,
        peakBytes: null,
        by: "trace",
        oomKills: 1,
        outcome: "success",
        rerun: false,
        raisesThisVisit: null,
      }),
      `${TS}  memory-raised  Build.api · memory 512 MiB to 1 GiB, peak not measured, seen by trace; keeps its route; learned for next time`,
    ],
  ],
  // 4d43ab84: what a session reached of its limits could not be read from its trace.
  "merge-queue": [
    [
      ev("merge-queue", { state: "landed", stage: "Land", target: "main", commit: "0123456789abcdef" }),
      `${TS}  merge-queue  Land · landed · target main · commit 0123456789ab`,
    ],
    [
      ev("merge-queue", { state: "trunk-checked", stage: "Land", target: "main", trunk: "0123456789abcdef", check: "k", passed: false }),
      `${TS}  merge-queue  Land · trunk-checked · target main · trunk 0123456789ab · failed`,
    ],
  ],
  "limits-not-read": [
    [
      ev("limits-not-read", {
        track: "Build.api",
        stage: "Build",
        visit: 1,
        fence: 4,
        runId: FRM,
        member: "lead",
        sessionId: SES,
        path: "/records/trace.jsonl",
        why: "its last line is not valid JSON",
      }),
      `${TS}  limits-not-read  Build.api · ${FRM} · lead · its last line is not valid JSON`,
    ],
    [
      ev("limits-not-read", { track: "Build", stage: "Build", visit: 1, fence: 4, runId: SES, member: null, sessionId: SES, path: "/records/trace.jsonl", why: "resources_used is not an object" }),
      `${TS}  limits-not-read  Build · ${SES} · resources_used is not an object`,
    ],
  ],
  "effect-missed": [
    [
      ev("effect-missed", { ...EFFECT_PAYLOAD, result: "missed", measured: "912 ms", exitCode: 1 }, { needsHuman: true, reason: EFFECT_MISSED_REASON }),
      `${TS}  effect-missed  Observe · launch-p50 · expected below 900 ms · measured 912 ms · exit 1 · ${EFFECT_MISSED_REASON}  by ${DAEMON}  (needs a person)`,
    ],
  ],
  "effect-not-measurable": [
    [
      ev(
        "effect-not-measurable",
        { ...EFFECT_PAYLOAD, result: "not-measurable", measured: null, exitCode: 2, why: "exit 2: no timeline found" },
        { needsHuman: true, reason: EFFECT_NM_REASON },
      ),
      `${TS}  effect-not-measurable  Observe · launch-p50 · expected below 900 ms · measured nothing · why exit 2: no timeline found · exit 2 · ${EFFECT_NM_REASON}  by ${DAEMON}  (needs a person)`,
    ],
    [
      ev(
        "effect-not-measurable",
        { ...EFFECT_PAYLOAD, result: "not-measurable", measure: null, command: null, measured: null, exitCode: null, why: "the card's effect has no effect_measure" },
        { needsHuman: true, reason: EFFECT_NM_REASON },
      ),
      `${TS}  effect-not-measurable  Observe · no measure · expected below 900 ms · measured nothing · why the card's effect has no effect_measure · ${EFFECT_NM_REASON}  by ${DAEMON}  (needs a person)`,
    ],
  ],
  domain: [
    [
      ev("domain", { note: "merged #12", actor: "robin via nexus transit event", extra: { a: 1 } }, { name: "pr-merged" }),
      `${TS}  domain pr-merged  note merged #12 · extra.a 1  by robin via nexus transit event`,
    ],
    [
      ev("domain", { note: "PR merged", actor: DAEMON, source: "confirm_check", stage: "Review" }, { name: "pr-merged" }),
      `${TS}  domain pr-merged  note PR merged · from confirm_check at Review  by ${DAEMON}`,
    ],
    [
      ev(
        "domain",
        { note: "hi", actor: "robin via nexus transit event" },
        {
          name: "blocked",
          needsHuman: true,
          reason: 'domain event "blocked" arrived, and the preset lists it under domain_events.needs_human\nnote: hi',
        },
      ),
      `${TS}  domain blocked  note hi · domain event "blocked" arrived, and the preset lists it under domain_events.needs_human ↵ note: hi  by robin via nexus transit event  (needs a person)`,
    ],
    [ev("domain", { pr: 12, merged: true }, { name: "pr-merged" }), `${TS}  domain pr-merged  pr 12 · merged true`],
  ],
};

const EVERY_KIND: string[] = [...EXECUTION_EVENT_KINDS, ...TRANSIT_EVENT_KINDS, DOMAIN_EVENT_KIND];

test("S2: every kind the board knows has a formatter and a fixture, and no formatter is for a kind it does not know", () => {
  for (const kind of EVERY_KIND) {
    assert.ok(Object.hasOwn(EVENT_FORMATTERS, kind), `no formatter for "${kind}"`);
    assert.ok(Object.hasOwn(FIXTURES, kind) && FIXTURES[kind as FormattedKind].length > 0, `no fixture for "${kind}"`);
  }
  for (const kind of Object.keys(EVENT_FORMATTERS)) assert.ok(EVERY_KIND.includes(kind), `a formatter for "${kind}", which events.ts does not list`);
  for (const kind of Object.keys(FIXTURES)) assert.ok(EVERY_KIND.includes(kind), `a fixture for "${kind}", which events.ts does not list`);
});

// 93c7c5a5: a steer-committed event lists at most 20 left-out paths; `, …` says there were more.
// Outside FIXTURES, whose lines may not hold "…".
test("steer-committed: a left-out list shorter than leftOutCount ends in , …", () => {
  const event = ev("steer-committed", {
    stage: "Build",
    canary: "planted",
    outcome: "committed",
    commit: "0123456789abcdef0123456789abcdef01234567",
    paths: ["src/value.txt"],
    pathCount: 1,
    leftOut: ["a", "b"],
    leftOutCount: 3,
    subject: "Change the value for 1",
    actor: DAEMON,
  });
  assert.equal(
    formatEventLine(event),
    `${TS}  steer-committed  Build · canary planted: committed 0123456789ab "Change the value for 1" (1 file: src/value.txt); left out 3 files: a, b, …  by ${DAEMON}`,
  );
});

test("S3: each write site's event prints its exact line, in words, with nothing cut", () => {
  for (const [kind, fixtures] of Object.entries(FIXTURES)) {
    for (const [event, expected] of fixtures) {
      assert.equal(event.kind, kind);
      const line = formatEventLine(event);
      assert.equal(line, expected);
      for (const bad of ['{"', '":', "…"]) assert.ok(!line.includes(bad), `${kind} prints ${bad}: ${line}`);
      assert.ok(!/\s$/.test(line), `${kind} ends in whitespace: ${JSON.stringify(line)}`);
    }
  }
});

test("S3: manual test B.5's eight lines come out exactly", () => {
  const b5 = [
    FIXTURES["card-created"][0],
    FIXTURES["card-moved"][0],
    FIXTURES["card-reversed"][0],
    FIXTURES["capsule-spawned"][0],
    FIXTURES["card-claimed"][0],
    FIXTURES["capsule-done"][0],
    FIXTURES["card-reported"][0],
    FIXTURES["card-advanced"][0],
  ];
  assert.deepEqual(
    b5.map(([event]) => formatEventLine(event)),
    [
      `2026-10-29 15:30:36 UTC  card-created  from the card file ${HOME}/cards/01-hello/${CARD}.toml`,
      "2026-10-29 15:38:07 UTC  card-moved  Inbox → Run  by robin via nexus transit mv",
      "2026-10-29 15:38:32 UTC  card-reversed  Run → Inbox · no reverse script ran · removed 0 deliverables  by robin via nexus transit mv",
      `2026-10-29 15:39:16 UTC  capsule-spawned  Run · fence 2 · ${SES} · manifest ${HOME}/capsules/tm-agent/murmur.yaml`,
      `2026-10-29 15:39:16 UTC  card-claimed  Run · visit 2 · fence 2 · ${SES} · context ctx_9e3e6628adbfae6a5b26d99c7c04ea44 · deadline 300s (mur) · workspace /tmp/nexus-transit-workspaces/01-hello-52de2d41b3ae/${CARD}`,
      `2026-10-29 15:39:33 UTC  capsule-done  Run · fence 2 · ${SES} · exit 0`,
      "2026-10-29 15:39:33 UTC  card-reported  Run · success · 1 deliverable · from the report",
      "2026-10-29 15:39:33 UTC  card-advanced  Run → Done",
    ],
  );
});

test("S4: no formatter throws on an odd payload, and a wrongly typed field is left out", () => {
  const odd: unknown[] = [null, "text", [], {}, { track: 5, fence: "x", workspace: {}, stopped: "nope", outputs: 3 }];
  for (const kind of Object.keys(EVENT_FORMATTERS)) {
    for (const payload of odd) {
      const event = ev(kind, payload, { name: kind === "domain" ? "odd" : undefined });
      // Called directly too: formatEventLine's guard would hide a formatter that throws.
      const record = typeof payload === "object" && payload !== null && !Array.isArray(payload) ? (payload as Record<string, unknown>) : {};
      assert.doesNotThrow(() => EVENT_FORMATTERS[kind as FormattedKind](record, event), `${kind} throws on ${JSON.stringify(payload)}`);
      const line = formatEventLine(event);
      for (const bad of ['{"', "[object Object]", "undefined"]) assert.ok(!line.includes(bad), `${kind} on ${JSON.stringify(payload)} prints ${bad}: ${line}`);
      assert.ok(!/\s$/.test(line), `${kind} on ${JSON.stringify(payload)} ends in whitespace`);
    }
  }
  // The wrongly typed fields of the last payload are left out, not printed.
  assert.equal(formatEventLine(ev("card-claimed", odd[4])), `${TS}  card-claimed`);
  assert.equal(formatEventLine(ev("card-moved", odd[4])), `${TS}  card-moved`);
});

test("S5: a kind with no formatter prints its payload as key value pairs, never JSON", () => {
  const event = ev("future-kind", { a: "x", b: null, c: [1, 2], d: { e: "y", f: [] }, g: [{ h: 1 }] });
  assert.equal(formatEventLine(event), `${TS}  future-kind  a x · b none · c 1, 2 · d.e y · d.f none · g.0.h 1`);
  assert.equal(formatEventLine(ev("future-kind", null)), `${TS}  future-kind`);
  assert.equal(formatEventLine(ev("future-kind", "plain\nwords")), `${TS}  future-kind  plain ↵ words`);
  assert.equal(formatEventLine(ev("future-kind", ["p", { q: "" }])), `${TS}  future-kind  0 p · 1.q ""`);
  assert.deepEqual(formatPairs({ a: { b: [[1], []] } }, "x."), ["x.a.b.0 1", "x.a.b.1 none"]);
  assert.deepEqual(formatPairs({}), []);
});

test("70fdc6e9 S6: a stored row of a kind the board no longer writes prints in the generic form, with no by suffix", () => {
  // The payload of a card-cleared row on a round 7 proof board, as stored.
  const cleared = ev("card-cleared", {
    from: "Plan",
    to: "Intake",
    actor: "robin via nexus transit clear",
    resolves: "evt_01a24c82f5097b0a8e69bb48376b4f9d",
    reversed: ["Plan"],
    addresses: ["Plan"],
    outputs: [],
    removed: { deliverables: 2, notes: 0, workspaces: ["/w/crd_1"] },
    stopped: [],
  });
  assert.equal(
    formatEventLine(cleared),
    `${TS}  card-cleared  from Plan · to Intake · actor robin via nexus transit clear · resolves evt_01a24c82f5097b0a8e69bb48376b4f9d · ` +
      "reversed Plan · addresses Plan · outputs none · removed.deliverables 2 · removed.notes 0 · removed.workspaces /w/crd_1 · stopped none",
  );
  assert.equal(formatEventLine(ev("escalation-offered", { item: "evt_1", operator: "op" })), `${TS}  escalation-offered  item evt_1 · operator op`);
  assert.equal(formatEventLine(ev("execution_abandoned", { track: "Build" })), `${TS}  execution_abandoned  track Build`);
  assert.equal(formatEventLine(ev("board-moved-in", { from: { host: "h", dir: "/d" }, commits: 3 })), `${TS}  board-moved-in  from.host h · from.dir /d · commits 3`);
  for (const kind of ["card-cleared", "card-skipped", "escalation-offered", "execution_abandoned", "board-move-started"]) {
    assert.ok(!Object.hasOwn(EVENT_FORMATTERS, kind), kind);
  }
  // --json is the stored record, kind and payload unchanged.
  assert.deepEqual(JSON.parse(formatEventJson(cleared)).kind, "card-cleared");
  assert.deepEqual(JSON.parse(formatEventJson(cleared)).payload, cleared.payload);
});

test("S6: a reason prints whole on one line, cleaned, and once", () => {
  const stalled = { eventId: "e", boardId: "b", cardId: "c", kind: "card-stalled", name: null, payload: null, needsHuman: true, reason: "why\nmore", at: Date.UTC(2026, 9, 24, 8, 5, 3), actor: null, actorReason: null };
  assert.equal(formatEventLine(stalled), "2026-10-24 08:05:03 UTC  card-stalled  why ↵ more  (needs a person)");
  assert.equal(formatEventLine({ ...stalled, reason: "clear\x1b[2Jthe screen\r\nnext" }), "2026-10-24 08:05:03 UTC  card-stalled  clearthe screen ↵ next  (needs a person)");

  const once = formatEventLine(ev("card-stalled", { reason: "the run failed", track: "Run", fence: 1 }, { needsHuman: true, reason: "the run failed" }));
  assert.equal(once, `${TS}  card-stalled  Run · fence 1 · the run failed  (needs a person)`);
  assert.equal(once.split("the run failed").length, 2);

  assert.equal(
    formatEventLine(ev("card-held", { stage: "Review", track: "Review", fence: 4 }, { needsHuman: true, reason: "a person decides" })),
    `${TS}  card-held  Review · fence 4 · a person decides  (needs a person)`,
  );
  assert.equal(formatEventLine(ev("card-held", {}, { reason: "  " })), `${TS}  card-held`);
});

test("--json: the stored record whole, one line, nothing cut or cleaned", () => {
  const event = ev("card-stalled", { path: "/x".repeat(300), esc: "\x1b[2J" }, { reason: "a\nb", needsHuman: true });
  const json = formatEventJson(event);
  assert.ok(!json.includes("\n"));
  assert.deepEqual(JSON.parse(json), event);
});

test("b0e44943: a command-made card-created or card-updated names the command and the actor, never a card file", () => {
  const made = [
    ev("card-created", { source: "command", command: "add", actor: "op-capsule" }),
    ev("card-updated", { source: "command", command: "dep add", actor: "op-capsule", changed: ["depends_on"] }),
  ];
  for (const event of made) {
    const line = formatEventLine(event);
    assert.ok(line.includes(`by nexus transit ${(event.payload as { command: string }).command}`), line);
    assert.ok(line.endsWith("  by op-capsule"), line);
    assert.doesNotMatch(line, /card file/);
  }
});
