// The briefing (spec §7B.1): one pass over the template, no fallback prompt.
import { test } from "node:test";
import assert from "node:assert/strict";

import type { Deliverable, StageNote } from "../src/transit/board/index.js";
import { BriefingError, composeBriefing, type BriefingInput } from "../src/transit/run/index.js";
import type { BoardEvent } from "../src/transit/board/index.js";
import { BRIEFING_LOG_NOTES_SHOWN, briefingLogNotes, type BriefingLogNote } from "../src/transit/run/index.js";

function deliverable(name: string, kind: string, at: number): Deliverable {
  return {
    deliverableId: `d_${name}`,
    cardId: "crd_x",
    name,
    kind,
    uri: `file:///${name}`,
    producedBy: "Design",
    reportId: "r",
    at,
    supersededAt: null,
    supersededBy: null,
    content: { sha256: null, size: null, contentNote: null, gitBlob: null, gitCommit: null, commitNote: null },
  };
}

function note(stage: string, originStage: string, body: string): StageNote {
  return { cardId: "crd_x", stage, originStage, body, at: 1 };
}

function input(overrides: Partial<BriefingInput> = {}): BriefingInput {
  return {
    template: "{{card}}",
    stage: "Build",
    card: { number: 7, title: "Add the thing", epic: null },
    fields: [],
    dependencies: [],
    deliverables: [],
    notes: [],
    stageIntent: null,
    workspace: null,
    ...overrides,
  };
}

test("{{card}} renders number, title, epic, fields and dependencies", () => {
  const text = composeBriefing(
    input({
      card: { number: 7, title: "Add the thing", epic: "Search" },
      fields: [
        { name: "priority", type: "text", value: "high" },
        { name: "spec", type: "url", value: "https://example.test/spec" },
      ],
      dependencies: [{ number: 3, title: "Lay the ground", stage: "Check", status: "complete" }],
    }),
  );
  assert.equal(
    text,
    'Card 7: Add the thing\nEpic: Search\npriority: high\nspec: https://example.test/spec\nDepends on:\n- card 3 "Lay the ground" (Check, complete)',
  );
  assert.equal(composeBriefing(input()), "Card 7: Add the thing\nDepends on: nothing");
});

test("{{deliverables}} lists brief first, then oldest first; {{deliverables.brief}} is filtered", () => {
  const deliverables = [deliverable("plan", "doc", 1), deliverable("b1", "brief", 3), deliverable("diff", "patch", 2)];
  assert.equal(
    composeBriefing(input({ template: "{{deliverables}}", deliverables })),
    "- b1 (brief, from Design): file:///b1\n- plan (doc, from Design): file:///plan\n- diff (patch, from Design): file:///diff",
  );
  assert.equal(composeBriefing(input({ template: "{{ deliverables.brief }}", deliverables })), "- b1 (brief, from Design): file:///b1");
  assert.equal(composeBriefing(input({ template: "x {{deliverables}}" })), "x none yet");
  assert.equal(composeBriefing(input({ template: "x {{deliverables.brief}}", deliverableKinds: ["brief"] })), "x none yet");
});

test("a superseded deliverable renders in neither {{deliverables}} nor {{deliverables.<kind>}}", () => {
  const old = { ...deliverable("review-1", "assessment", 1), supersededAt: 5, supersededBy: "t_back" };
  const current = deliverable("review-2", "assessment", 6);
  for (const template of ["{{deliverables}}", "{{deliverables.assessment}}"]) {
    assert.equal(composeBriefing(input({ template, deliverables: [old, current] })), "- review-2 (assessment, from Design): file:///review-2");
    assert.equal(composeBriefing(input({ template: `x ${template}`, deliverables: [old] })), "x none yet");
  }
});

test("{{notes}}, {{stage_intent}} and {{workspace}}", () => {
  const notes = [note("Build", "Review", "tests are missing"), note("Design", "Review", "not for this stage")];
  assert.equal(composeBriefing(input({ template: "{{notes}}", notes })), "- from Review: tests are missing");
  assert.equal(composeBriefing(input({ template: "n: {{notes}}" })), "n: none");
  assert.equal(composeBriefing(input({ template: "[{{stage_intent}}]", stageIntent: "Build it." })), "[Build it.]");
  assert.equal(composeBriefing(input({ template: "i: [{{stage_intent}}]" })), "i: []");
  assert.equal(composeBriefing(input({ template: "{{workspace}}", workspace: "/tmp/ws/crd_x" })), "/tmp/ws/crd_x");
  assert.equal(composeBriefing(input({ template: "{{workspace}}" })), "none: this stage runs without a workspace");
});

test("one pass: a value that holds a placeholder is not expanded again", () => {
  const text = composeBriefing(
    input({
      template: "{{card}} / {{notes}}",
      card: { number: 1, title: "Mention {{notes}} here", epic: null },
      notes: [note("Build", "Review", "real note")],
    }),
  );
  assert.equal(text, "Card 1: Mention {{notes}} here\nDepends on: nothing / - from Review: real note");
});

test("no template, an unknown placeholder or an empty result is a BriefingError", () => {
  assert.throws(() => composeBriefing(input({ template: "  \n\t" })), (err: unknown) => {
    assert.ok(err instanceof BriefingError);
    assert.equal(err.message, 'stage "Build" has no briefing template; there is no fallback prompt');
    return true;
  });
  assert.throws(() => composeBriefing(input({ template: "{{secrets}}" })), (err: unknown) => err instanceof BriefingError && /\{\{secrets\}\}/.test(err.message));
  assert.throws(
    () => composeBriefing(input({ template: "{{deliverables.patch}}", deliverableKinds: ["brief"] })),
    (err: unknown) => err instanceof BriefingError && /deliverables\.patch/.test(err.message),
  );
  assert.throws(() => composeBriefing(input({ template: "{{stage_intent}}" })), (err: unknown) => err instanceof BriefingError && /empty briefing/.test(err.message));
});

const LOG_LABEL = "Log notes on this card (nexus transit log add), newest last:";

function logNote(what: string, at = Date.UTC(2026, 10, 15, 9, 0, 0), actor: string | null = "robin via nexus transit log add"): BriefingLogNote {
  return { at, actor, what };
}

function numberedLogNotes(n: number): BriefingLogNote[] {
  return Array.from({ length: n }, (_, i) => logNote(`note ${i + 1}`, Date.UTC(2026, 10, 15, 9, 0, i)));
}

function boardEvent(kind: string, payload: unknown, at: number): BoardEvent {
  return {
    eventId: `evt_${at}`,
    boardId: "brd_x",
    cardId: "crd_x",
    kind,
    name: kind,
    payload,
    needsHuman: false,
    reason: null,
    at,
    actor: "robin via nexus transit log add",
    actorReason: null,
  };
}

test("S1: {{notes}} renders the card's log notes after the stage notes, newest last, with actor and UTC time", () => {
  const logNotes = [
    { at: Date.UTC(2026, 10, 15, 9, 30, 0), actor: "robin via nexus transit log add", what: "Decision: keep the v1 schema" },
    {
      at: Date.UTC(2026, 10, 15, 10, 0, 5),
      actor: "capsule ops-1 session ses_abc via nexus transit log add",
      what: "Asked the person; answer is in the decision above",
    },
  ];
  assert.equal(
    composeBriefing(input({ template: "{{notes}}", logNotes })),
    "none\n\nLog notes on this card (nexus transit log add), newest last:\n" +
      "- 2026-11-15 09:30:00 UTC, robin via nexus transit log add: Decision: keep the v1 schema\n" +
      "- 2026-11-15 10:00:05 UTC, capsule ops-1 session ses_abc via nexus transit log add: Asked the person; answer is in the decision above",
  );
});

test("S3: {{notes}} shows the latest 20 log notes and says how many older ones it left out", () => {
  assert.equal(BRIEFING_LOG_NOTES_SHOWN, 20);
  const noteLines = (text: string) => text.split("\n").filter((line) => line.startsWith("- "));

  const t23 = composeBriefing(input({ template: "{{notes}}", logNotes: numberedLogNotes(23) }));
  const lines23 = t23.split("\n");
  const label = lines23.indexOf(LOG_LABEL);
  assert.ok(label > 0);
  assert.equal(lines23[label + 1], "(3 older log notes left out; nexus transit log --card 7 lists every one)");
  assert.equal(lines23.filter((line) => line.includes("left out")).length, 1);
  const shown23 = noteLines(t23);
  assert.equal(shown23.length, 20);
  assert.match(shown23[0]!, /: note 4$/);
  assert.match(shown23[19]!, /: note 23$/);
  assert.equal(lines23[label + 2], shown23[0]);

  const t21 = composeBriefing(input({ template: "{{notes}}", logNotes: numberedLogNotes(21) }));
  const lines21 = t21.split("\n");
  assert.equal(lines21[lines21.indexOf(LOG_LABEL) + 1], "(1 older log note left out; nexus transit log --card 7 lists every one)");
  assert.equal(noteLines(t21).length, 20);
  assert.match(noteLines(t21)[0]!, /: note 2$/);

  const t20 = composeBriefing(input({ template: "{{notes}}", logNotes: numberedLogNotes(20) }));
  assert.ok(!t20.includes("left out"));
  assert.equal(noteLines(t20).length, 20);
  assert.match(noteLines(t20)[0]!, /: note 1$/);
  assert.equal(t20.split("\n")[t20.split("\n").indexOf(LOG_LABEL) + 1], noteLines(t20)[0]);
});

test("S4: no log notes, given as [] or omitted, renders {{notes}} exactly as before", () => {
  const notes = [note("Build", "Review", "tests are missing"), note("Build", "Check", "lint fails"), note("Design", "Review", "not for this stage")];
  for (const logNotes of [[], undefined]) {
    const extra = logNotes === undefined ? {} : { logNotes };
    assert.equal(composeBriefing(input({ template: "n: {{notes}}", ...extra })), "n: none");
    assert.equal(
      composeBriefing(input({ template: "{{notes}}", notes, ...extra })),
      "- from Review: tests are missing\n- from Check: lint fails",
    );
  }
});

test("S6: the log block follows this stage's notes after one blank line; other stages' notes stay out", () => {
  const notes = [note("Build", "Review", "tests are missing"), note("Design", "Review", "not for this stage")];
  const text = composeBriefing(input({ template: "{{notes}}", notes, logNotes: [logNote("keep v1")] }));
  assert.ok(text.startsWith("- from Review: tests are missing\n\nLog notes on this card (nexus transit log add), newest last:\n- "), text);
  assert.ok(!text.includes("not for this stage"));
  assert.ok(text.endsWith(": keep v1"));
});

test("S7: multi-line text is indented, placeholders in a note stay literal, actors are one line or 'actor not recorded'", () => {
  const multi = composeBriefing(input({ template: "{{notes}}", logNotes: [logNote("line one\r\nline two\nline three")] }));
  assert.ok(multi.endsWith(": line one\n  line two\n  line three"), multi);
  const cr = composeBriefing(input({ template: "{{notes}}", logNotes: [logNote("a\rb")] }));
  assert.ok(cr.endsWith(": a\n  b"), cr);

  const literal = composeBriefing(input({ template: "{{notes}}", logNotes: [logNote("see {{card}}")] }));
  assert.ok(literal.endsWith(": see {{card}}"), literal);
  assert.ok(!literal.includes("Card 7"));

  const at = Date.UTC(2026, 10, 15, 9, 0, 0);
  assert.ok(composeBriefing(input({ template: "{{notes}}", logNotes: [logNote("x", at, "a\r\nb")] })).endsWith("- 2026-11-15 09:00:00 UTC, a b: x"));
  assert.ok(composeBriefing(input({ template: "{{notes}}", logNotes: [logNote("x", at, null)] })).endsWith("- 2026-11-15 09:00:00 UTC, actor not recorded: x"));

  const valid = boardEvent("log-entry", { what: "the real one", stage: "Build" }, 5);
  const events = [
    boardEvent("log-entry", { what: "  " }, 1),
    boardEvent("log-entry", { what: 5 }, 2),
    boardEvent("log-entry", null, 3),
    boardEvent("card-claimed", { what: "not a log entry" }, 4),
    valid,
  ];
  assert.deepEqual(briefingLogNotes(events), [{ at: 5, actor: "robin via nexus transit log add", what: "the real one" }]);
  assert.deepEqual(
    briefingLogNotes([boardEvent("log-entry", { what: "b" }, 9), boardEvent("log-entry", { what: "a" }, 1)]).map((n) => n.what),
    ["b", "a"],
    "input order is kept, never re-sorted by time",
  );
});

test("S8: a template without {{notes}} is unchanged by log notes", () => {
  const logNotes = [logNote("one"), logNote("two"), logNote("three")];
  assert.equal(composeBriefing(input({ template: "{{card}}", logNotes })), composeBriefing(input({ template: "{{card}}" })));
});
