// The trigger file: every record round-trips through TOML; decoding is strict, with a reason.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { decodeTriggerFile, encodeTriggerFile } from "../src/triggers/file.js";
import type { TriggerRecord } from "../src/triggers/record.js";
import { canonicalJson } from "../src/triggers/seal.js";
import { FILE_COMMENT } from "../src/triggers/words.js";

const NOW = 1_795_350_000_000;

function base(over: Partial<TriggerRecord> = {}): TriggerRecord {
  return {
    v: 1, id: "t3", label: "deploy finished", origin: "person", scope: "project", owner: null, state: "waiting",
    source: { kind: "command", command: `curl -sf "https://example.test/health"\n`, cwd: "/home/me/proj", everyMs: 30_000 },
    condition: { kind: "exit-zero" }, action: { kind: "tell-person" },
    lifetime: { forMs: 1_800_000, deadlineAt: NOW + 1_800_000 },
    createdAt: NOW, startedAt: NOW, endedAt: null, checks: 7, lastExit: 1, lastOutput: "503 Service Unavailable",
    lastCheckAt: NOW + 210_000, fires: 0, nextDueAt: null, pendingWake: null, shownAt: NOW + 210_000, boardCursor: null,
    history: [
      { at: NOW, event: "added", detail: null, by: "win_0f" },
      { at: NOW, event: "claimed", detail: "nexus window pid 41233", by: "win_0f" },
    ],
    ...over,
  };
}

const RECORDS: TriggerRecord[] = [
  base(),
  base({ id: "t1", state: "awaiting-approval", origin: "capsule", startedAt: null, lastExit: null, lastOutput: null, lastCheckAt: null, checks: 0, shownAt: null, history: [{ at: NOW, event: "requested", detail: null, by: "cli" }] }),
  base({
    id: "t12", scope: "session", owner: "win_ab",
    source: { kind: "clock", clock: { kind: "cron", expr: "0 9 * * 1-5", tz: "Europe/Amsterdam" } }, condition: { kind: "due" },
    action: { kind: "wake", prompt: "summarise\n\"the\" log", conversation: "ctx_1" }, nextDueAt: NOW + 60_000, fires: 2,
    pendingWake: { text: "[trigger: x] go\n\nt12 fired", dueAt: NOW, ranAt: NOW + 5, fire: 2 },
    history: [{ at: NOW + 5, event: "fired", detail: "fire 2", dueAt: NOW, ranAt: NOW + 5, by: "dmn_1", missed: 4, firstDueAt: NOW - 900_000 }],
  }),
  base({ id: "t4", source: { kind: "clock", clock: { kind: "at", at: NOW + 3_600_000 } }, condition: { kind: "due" }, state: "fired", endedAt: NOW + 5 }),
  base({ id: "t5", source: { kind: "clock", clock: { kind: "every", everyMs: 300_000 } }, condition: { kind: "due" }, action: { kind: "wake", prompt: "p", conversation: null } }),
];

describe("the trigger file", () => {
  test("round trip: decode(encode(r)) deep-equals r, sealed or not; the comment comes first", () => {
    for (const r of RECORDS) {
      for (const approval of [null, { at: NOW, mac: "a".repeat(64) }]) {
        const text = encodeTriggerFile(r, approval);
        assert.equal(text.split("\n")[0], FILE_COMMENT);
        const back = decodeTriggerFile(text, `${r.id}.toml`);
        assert.ok(!("unreadable" in back), JSON.stringify(back));
        assert.deepEqual(back.record, r);
        assert.deepEqual(back.approval, approval);
      }
    }
  });

  test("a null is an absent key; times are integers; snake_case keys and tables", () => {
    const text = encodeTriggerFile(RECORDS[0]);
    assert.ok(!text.includes("ended_at"));
    assert.ok(text.includes("created_at = 1795350000000"));
    assert.ok(text.includes("[source]\nkind = \"command\""));
    assert.ok(text.includes("every_ms = 30000"));
    assert.ok(text.includes("[[history]]"));
  });

  test("strict decoding, with a reason", () => {
    const good = encodeTriggerFile(RECORDS[0]);
    const cases: [string, string, RegExp][] = [
      [good.replace("label = ", "lable = "), "t3.toml", /missing key label/],
      [good.replace("checks = 7", "checks = \"7\""), "t3.toml", /checks is not an integer/],
      [good.replace("checks = 7", "checks = 7.5"), "t3.toml", /checks is not an integer/],
      [good.replace(`state = "waiting"`, `state = "sleeping"`), "t3.toml", /unknown state "sleeping"/],
      [good.replace(`kind = "tell-person"`, `kind = "email"`), "t3.toml", /unknown action kind "email"/],
      [good, "t6.toml", /id t3 does not match the file t6.toml/],
      [good.replace("v = 1", "v = 2"), "t3.toml", /v is 2, not 1/],
      [good.replace("v = 1\n", "v = 1\nextra = 1\n"), "t3.toml", /unknown key extra/],
      [good + "\nextra = 1\n", "t3.toml", /unknown key history\[1\]\.extra/],
      ["not = [toml", "t3.toml", /not TOML/],
      [good + "#".repeat(256 * 1024), "t3.toml", /larger than 256 KiB/],
    ];
    for (const [text, name, reason] of cases) {
      const decoded = decodeTriggerFile(text, name);
      assert.ok("unreadable" in decoded, `refused: ${reason}`);
      assert.match(decoded.unreadable, reason);
    }
  });

  test("the seal's canonical JSON sorts keys and leaves nulls out", () => {
    const json = canonicalJson(RECORDS[0]);
    assert.ok(!json.includes("null"), json);
    assert.ok(json.startsWith(`{"action":{"kind":"tell-person"},"checks":7,`), json);
  });
});

describe("2afa6e32: the board parts round-trip", () => {
  const card = { cardId: "crd_0192f1d4c7a37b2e9f6a1d3c5b7e9f01", number: 3, title: `Ship "it"` };
  const records: TriggerRecord[] = [
    base({
      id: "t20",
      source: { kind: "board", project: "/srv/app", card, everyMs: 30_000 },
      condition: { kind: "reaches-stage", stage: "Review" },
      lastExit: null,
      lastOutput: "card 3 is in Work",
    }),
    base({
      id: "t21",
      source: { kind: "board", project: "/srv/app", card: null, everyMs: 5_000 },
      condition: { kind: "event-recorded", name: "pr-merged" },
      boardCursor: "evt_0192f1d4c7a37b2e9f6a1d3c5b7e9f99",
      action: { kind: "transit-event", project: "/srv/app", name: "deploy-done", card, confirms: { stage: "Test", to: "Done" }, raises: true },
      lastExit: null,
    }),
    base({
      id: "t22",
      action: { kind: "transit-event", project: "/srv/app", name: "zzz-unnamed", card, confirms: null, raises: false },
      state: "fired",
      endedAt: NOW + 9,
      history: [
        { at: NOW + 9, event: "fired", detail: "check 8 exited 0", dueAt: NOW, ranAt: NOW + 9, by: "win_0f" },
        { at: NOW + 12, event: "event-recorded", detail: "evt_01 on card 3", by: "win_0f" },
      ],
    }),
    base({
      id: "t23",
      action: { kind: "transit-event", project: "/srv/app", name: "pr-merged", card, confirms: { stage: "Ship", to: null }, raises: false },
      history: [{ at: NOW + 12, event: "event-not-recorded", detail: "no board in /srv/app", by: "dmn_1" }],
    }),
  ];

  test("decode(encode(r)) deep-equals r, with the board tables and keys", () => {
    for (const r of records) {
      const text = encodeTriggerFile(r, { at: NOW, mac: "b".repeat(64) });
      const back = decodeTriggerFile(text, `${r.id}.toml`);
      assert.ok(!("unreadable" in back), JSON.stringify(back));
      assert.deepEqual(back.record, r);
    }
    const t21 = encodeTriggerFile(records[1]);
    for (const part of ["board_cursor = ", "[source]\nkind = \"board\"", "[action.card]", "[action.confirms]", "card_id = ", "raises = true"]) {
      assert.ok(t21.includes(part), `${part} in\n${t21}`);
    }
    assert.ok(encodeTriggerFile(records[0]).includes("[source.card]"));
    assert.ok(!encodeTriggerFile(records[0]).includes("board_cursor"), "a null cursor is an absent key");
  });

  test("decoding stays strict: an unknown key in a card table, a bad raises, an unknown condition kind", () => {
    const text = encodeTriggerFile(records[1]);
    assert.match((decodeTriggerFile(text.replace("[action.card]\n", "[action.card]\ncolour = \"red\"\n"), "t21.toml") as { unreadable: string }).unreadable, /unknown key action\.card\.colour/);
    assert.match((decodeTriggerFile(text.replace("raises = true", "raises = 1"), "t21.toml") as { unreadable: string }).unreadable, /action\.raises is not true or false/);
    assert.match((decodeTriggerFile(text.replace(`kind = "event-recorded"`, `kind = "stage-left"`), "t21.toml") as { unreadable: string }).unreadable, /unknown condition kind "stage-left"/);
  });
});
