// S13: one parser for the window's text and the shell's arguments, with its defaults
// and limits.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { formatDuration, parseTriggerCommand } from "../src/triggers/parse.js";
import { parseDuration } from "../src/triggers/clock.js";
import { TRIGGER_LIMITS } from "../src/triggers/record.js";

const usage = (r: unknown): string => {
  assert.ok(r && typeof r === "object" && "usage" in r, `expected a usage error, got ${JSON.stringify(r)}`);
  return (r as { usage: string }).usage;
};

describe("durations", () => {
  test("parse <n>s, <n>m, <n>h and nothing else", () => {
    assert.equal(parseDuration("5s"), 5_000);
    assert.equal(parseDuration("30m"), 1_800_000);
    assert.equal(parseDuration("2h"), 7_200_000);
    for (const bad of ["5x", "5", "s", "1.5m", "-1s", " 5s", "5S", ""]) assert.equal(parseDuration(bad), null, bad);
  });

  test("format in the largest whole unit", () => {
    assert.equal(formatDuration(5_000), "5s");
    assert.equal(formatDuration(90_000), "90s");
    assert.equal(formatDuration(1_800_000), "30m");
    assert.equal(formatDuration(7_200_000), "2h");
  });
});

describe("add", () => {
  test("defaults: every 30s, for 30m, the label is the command cut to 40 characters", () => {
    const command = "test -f /a/very/long/path/that/goes/on/and/on/done";
    const r = parseTriggerCommand({ text: `add -- ${command}` });
    assert.deepEqual(r, { kind: "add", label: command.slice(0, 40), command, everyMs: 30_000, forMs: 1_800_000 });
  });

  test("options, quoted values, and the text after the first standalone -- kept verbatim", () => {
    const r = parseTriggerCommand({ text: `add --every 5s --for 10m --label 'done -- file' -- test -f "/tmp/my file" -- x  ` });
    assert.deepEqual(r, { kind: "add", label: "done -- file", command: `test -f "/tmp/my file" -- x  `, everyMs: 5_000, forMs: 600_000 });
    const eq = parseTriggerCommand({ text: `add --every=1h --label="a b" -- true` });
    assert.deepEqual(eq, { kind: "add", label: "a b", command: "true", everyMs: 3_600_000, forMs: 1_800_000 });
  });

  test("the window and shell forms of one command parse equal; argv after -- joins with spaces", () => {
    const text = parseTriggerCommand({ text: `add --every 5s --label "done file" -- test -f /tmp/x` });
    const argv = parseTriggerCommand({ argv: ["add", "--every", "5s", "--label", "done file", "--", "test", "-f", "/tmp/x"] });
    assert.deepEqual(text, argv);
    const quoted = parseTriggerCommand({ argv: ["add", "--", `test -f "/tmp/my file"`] });
    assert.equal((quoted as { command: string }).command, `test -f "/tmp/my file"`);
  });

  test("every bad duration and limit names the option and its limits", () => {
    for (const [option, value, limits] of [
      ["--every", "5x", "1s to 1h"],
      ["--every", "0s", "1s to 1h"],
      ["--every", "2h", "1s to 1h"],
      ["--for", "0s", "1s to 24h"],
      ["--for", "25h", "1s to 24h"],
      ["--for", "5", "1s to 24h"],
    ] as const) {
      const u = usage(parseTriggerCommand({ text: `add ${option} ${value} -- true` }));
      assert.ok(u.includes(option) && u.includes(limits) && u.includes(value), u);
    }
    assert.match(usage(parseTriggerCommand({ text: `add --label ${"x".repeat(81)} -- true` })), /--label is at most 80 characters/);
    assert.ok(!("usage" in parseTriggerCommand({ text: `add --label ${"x".repeat(80)} -- true` })));
    assert.match(usage(parseTriggerCommand({ text: "add --every -- true" })), /--every needs a value/);
    assert.match(usage(parseTriggerCommand({ text: "add --bogus 1 -- true" })), /unknown option --bogus/);
  });

  test("a missing --, an empty command, a NUL and a command over 4000 bytes are usage errors", () => {
    assert.match(usage(parseTriggerCommand({ text: "add test -f x" })), /after --until or " -- "/);
    assert.match(usage(parseTriggerCommand({ argv: ["add", "test"] })), /after --until or " -- "/);
    assert.match(usage(parseTriggerCommand({ text: "add --" })), /empty/);
    assert.match(usage(parseTriggerCommand({ text: "add --   " })), /empty/);
    assert.match(usage(parseTriggerCommand({ argv: ["add", "--", "a\0b"] })), /NUL/);
    const max = TRIGGER_LIMITS.commandMaxBytes;
    assert.match(usage(parseTriggerCommand({ argv: ["add", "--", "x".repeat(max + 1)] })), /4000 bytes/);
    assert.ok(!("usage" in parseTriggerCommand({ argv: ["add", "--", "x".repeat(max)] })));
    assert.match(usage(parseTriggerCommand({ argv: ["add", "--", "é".repeat(2001)] })), /4000 bytes/, "bytes, not characters");
    assert.match(usage(parseTriggerCommand({ text: `add --label "open -- true` })), /quote/);
  });
});

describe("the other subcommands", () => {
  test("list, bare, show, cancel, approve, refuse", () => {
    assert.deepEqual(parseTriggerCommand({ text: "" }), { kind: "list" });
    assert.deepEqual(parseTriggerCommand({ argv: [] }), { kind: "list" });
    assert.deepEqual(parseTriggerCommand({ text: "list" }), { kind: "list" });
    for (const kind of ["show", "cancel", "approve", "refuse"] as const) {
      const expected = kind === "cancel" ? { kind, id: "t3", yes: false } : { kind, id: "t3" };
      assert.deepEqual(parseTriggerCommand({ text: `${kind} t3` }), expected);
      assert.deepEqual(parseTriggerCommand({ argv: [kind, "t3"] }), expected);
      assert.match(usage(parseTriggerCommand({ text: kind })), /needs an id/);
      assert.match(usage(parseTriggerCommand({ text: `${kind} t1 t2` })), /takes nothing more/);
    }
    assert.match(usage(parseTriggerCommand({ text: "list extra" })), /takes nothing more/);
    assert.match(usage(parseTriggerCommand({ text: "frob" })), /unknown .* subcommand "frob"/);
  });

  test("cancel takes --yes once, before or after the id; show, approve and refuse do not", () => {
    assert.deepEqual(parseTriggerCommand({ text: "cancel t1" }), { kind: "cancel", id: "t1", yes: false });
    assert.deepEqual(parseTriggerCommand({ text: "cancel t1 --yes" }), { kind: "cancel", id: "t1", yes: true });
    assert.deepEqual(parseTriggerCommand({ text: "cancel --yes t1" }), { kind: "cancel", id: "t1", yes: true });
    assert.deepEqual(parseTriggerCommand({ argv: ["cancel", "t1", "--yes"] }), { kind: "cancel", id: "t1", yes: true });
    for (const text of ["cancel t1 --yes x", "cancel t1 --yes --yes", "show t1 --yes", "approve t1 --yes", "refuse --yes t1"]) {
      const r = parseTriggerCommand({ text }) as { usage: string; showUsage: boolean };
      assert.match(r.usage, /takes nothing more/, text);
      assert.equal(r.showUsage, true, text);
    }
    assert.match(usage(parseTriggerCommand({ text: "cancel --yes" })), /needs an id/);
  });
});

describe("S13: --until gives the command, equal to -- <command>", () => {
  const expected = { kind: "add", label: "deploy finished", command: "test -f /tmp/deployed", everyMs: 30_000, forMs: 1_800_000 };

  test("the card's own line, in the window and in a shell, parses equal to the -- form", () => {
    assert.deepEqual(
      parseTriggerCommand({ text: `add --label "deploy finished" --every 30s --until "test -f /tmp/deployed" --for 30m` }),
      expected,
    );
    assert.deepEqual(
      parseTriggerCommand({ argv: ["add", "--label", "deploy finished", "--every", "30s", "--until", "test -f /tmp/deployed", "--for", "30m"] }),
      expected,
    );
    assert.deepEqual(parseTriggerCommand({ text: `add --label "deploy finished" --every 30s --for 30m -- test -f /tmp/deployed` }), expected);
  });

  test("--until=<command> works in both forms", () => {
    assert.equal((parseTriggerCommand({ argv: ["add", "--until=test -f x"] }) as { command: string }).command, "test -f x");
    assert.equal((parseTriggerCommand({ text: `add --until="test -f x"` }) as { command: string }).command, "test -f x");
  });

  test("the command given twice, or empty, is refused", () => {
    for (const text of ["add --until a -- b", "add --until a --until b"]) {
      const r = parseTriggerCommand({ text }) as { usage: string; showUsage: boolean };
      assert.equal(r.usage, "give the command once: --until <command> or -- <command>", text);
      assert.equal(r.showUsage, false);
    }
    assert.equal(usage(parseTriggerCommand({ argv: ["add", "--until", "a", "--", "b"] })), "give the command once: --until <command> or -- <command>");
    assert.match(usage(parseTriggerCommand({ text: `add --until ""` })), /the command is empty/);
    assert.match(usage(parseTriggerCommand({ text: "add --until" })), /--until needs a value/);
    assert.match(usage(parseTriggerCommand({ argv: ["add", "--until", "a\0b"] })), /NUL/);
    // With no command, --every is a clock (c42b9327), and 5s is under a clock's 1m minimum.
    assert.match(usage(parseTriggerCommand({ text: "add --every 5s" })), /--every without a command is a clock .* 1m to 24h/);
  });

  test("the default label comes from the --until command", () => {
    const r = parseTriggerCommand({ argv: ["add", "--until", "test   -f\t/tmp/x"] }) as { label: string };
    assert.equal(r.label, "test -f /tmp/x");
  });
});

describe("usage errors", () => {
  test("only the four kinds carry a usage block, and no message holds one", () => {
    const cases: [string, boolean][] = [
      ["frob", true],
      ["add --bogus -- true", true],
      ["add --every", true],
      ["list extra", true],
      ["show t1 t2", true],
      ["add --every 5x -- true", false],
      ["add --for 0s -- true", false],
      ["add --label '' -- true", false],
      ["add true", false],
      ["add --", false],
      ["show", false],
      [`add --label "open -- true`, false],
    ];
    for (const [text, showUsage] of cases) {
      const r = parseTriggerCommand({ text }) as { usage: string; showUsage: boolean };
      assert.equal(typeof r.usage, "string", text);
      assert.equal(r.showUsage, showUsage, text);
      assert.ok(!r.usage.includes("usage:"), `${text}: ${r.usage}`);
    }
  });
});

describe("S15: the add grammar with clock sources and --wake (c42b9327)", () => {
  const NOW = new Date(2026, 10, 22, 13, 0, 0).getTime();
  const parse = (text: string) => parseTriggerCommand({ text }, { now: NOW });

  test("each usage error names the option and its limits", () => {
    const cases: [string, RegExp][] = [
      [`add --at 14:00 --cron "* * * * *"`, /not both --at and --cron/],
      [`add --at 14:00 -- true`, /--at is a clock and takes no command/],
      [`add --cron "* * * * *" --until true`, /--cron is a clock and takes no command/],
      [`add --at 14:00 --for 1h`, /--at takes no --for/],
      [`add --every 30s`, /--every without a command is a clock .*1m to 24h.*1s to 1h.*"30s"/],
      [`add --every 2h -- true`, /--every with a command .*1s to 1h.*1m to 24h.*"2h"/],
      [`add --every 25h`, /1m to 24h/],
      [`add --cron "* * *"`, /--cron takes five fields/],
      [`add --cron "@daily"`, /no macro like @daily/],
      [`add --cron "61 * * * *"`, /--cron minute takes 0-59/],
      [`add --at 25:00`, /--at takes HH:MM.*"25:00"/],
      [`add --at +25h`, /--at must fall after now and at most 24h from now.*"\+25h"/],
      [`add --wake "" --every 5m`, /--wake needs a prompt/],
      [`add --every 5m --for 30s`, /--for of a repeating clock .*1m to 24h/],
      [`add --every 5m --for 25h`, /1m to 24h/],
      [`add --every 2h --for 1h`, /--every 2h is not due before its deadline/],
      [`add`, /say when it fires, in one of six forms: .*--every <d> -- <command>.*--every <d>.*--at <time>.*--cron.*--card <card> --reaches <stage>.*--on-event <name>/],
      [`add --label x`, /say when it fires/],
    ];
    for (const [text, expected] of cases) {
      const r = parse(text);
      assert.ok("usage" in r, `${text} is refused, got ${JSON.stringify(r)}`);
      assert.match((r as { usage: string }).usage, expected, text);
    }
    assert.match(usage(parseTriggerCommand({ argv: ["add", "--every", "5m", "--wake", "a\0b"] }, { now: NOW })), /NUL/);
    assert.match(usage(parseTriggerCommand({ argv: ["add", "--every", "5m", "--wake", "x".repeat(4001)] }, { now: NOW })), /--wake is at most 4000 bytes/);
    assert.ok(!("usage" in parseTriggerCommand({ argv: ["add", "--every", "5m", "--wake", "x".repeat(4000)] }, { now: NOW })));
  });

  test("the four forms parse; a clock's defaults are 8h and a label naming its source", () => {
    assert.deepEqual(parse(`add --every 5m`), { kind: "add", label: "every 5m", clock: { kind: "every", everyMs: 300_000 }, forMs: 28_800_000 });
    assert.deepEqual(parse(`add --every 5m --for 2h --label deploy --wake 'check the deploy'`), {
      kind: "add", label: "deploy", clock: { kind: "every", everyMs: 300_000 }, forMs: 7_200_000, wake: "check the deploy",
    });
    assert.deepEqual(parse(`add --wake "say done" --every 30s -- true`), { kind: "add", label: "true", command: "true", everyMs: 30_000, forMs: 1_800_000, wake: "say done" });
    const at = parse(`add --at +90m --wake hi`) as { clock: { kind: string; at: number }; label: string; forMs: number; wake: string };
    assert.equal(at.clock.at, NOW + 90 * 60_000);
    assert.equal(at.label, "at 14:30");
    assert.equal(at.forMs, 90 * 60_000);
    const cron = parse(`add --cron "*/5 * * * *"`) as { clock: { kind: string; expr: string }; label: string; forMs: number };
    assert.equal(cron.clock.expr, "*/5 * * * *");
    assert.equal(cron.label, "cron */5 * * * *");
    assert.equal(cron.forMs, 28_800_000);
  });

  test("the window and the shell parse a clock-and-wake request equal", () => {
    const text = parse(`add --every 5m --wake "summarise the log"`);
    const argv = parseTriggerCommand({ argv: ["add", "--every", "5m", "--wake", "summarise the log"] }, { now: NOW });
    assert.deepEqual(text, argv);
  });
});

describe("2afa6e32 S10: the board forms and the transit-event action", () => {
  // Local time: the cron and --at forms below are read on the local clock, so a UTC instant passes in some zones only.
  const NOW = new Date(2026, 10, 22, 7, 0, 0).getTime();
  const parse = (text: string) => parseTriggerCommand({ text }, { now: NOW });

  test("--card --reaches: defaults 30s and 8h, the label left for the add to make", () => {
    assert.deepEqual(parse("add --card 4 --reaches Review"), {
      kind: "add",
      label: null,
      watch: { kind: "reaches-stage", stage: "Review" },
      everyMs: 30_000,
      forMs: 28_800_000,
      board: { project: null, card: "4", event: null },
    });
  });

  test("--on-event, with and without --card; --every and --for within 5s–1h and 1m–24h; --project and --label kept", () => {
    assert.deepEqual(parse("add --every 5s --for 1m --label 'merged!' --project ../app --on-event pr-merged"), {
      kind: "add",
      label: "merged!",
      watch: { kind: "event-recorded", name: "pr-merged" },
      everyMs: 5_000,
      forMs: 60_000,
      board: { project: "../app", card: null, event: null },
    });
    const withCard = parse("add --card crd_x --on-event pr-merged --every=1h --for=24h");
    assert.ok(!("usage" in withCard) && withCard.kind === "add" && withCard.watch !== undefined);
    assert.equal(withCard.everyMs, 3_600_000);
    assert.equal(withCard.forMs, 86_400_000);
    assert.deepEqual(withCard.board, { project: null, card: "crd_x", event: null });
  });

  test("a board source with an action: --wake, or --transit-event with its card from --event-card, else --card", () => {
    const wake = parse("add --card 4 --reaches Review --wake 'look at card 4'");
    assert.ok(!("usage" in wake) && wake.kind === "add");
    assert.equal(wake.wake, "look at card 4");
    const event = parse("add --card 4 --reaches Review --transit-event deploy-done");
    assert.ok(!("usage" in event) && event.kind === "add");
    assert.deepEqual(event.board, { project: null, card: "4", event: { name: "deploy-done", card: "4" } });
    const other = parse("add --on-event pr-merged --transit-event release-cut --event-card 9");
    assert.ok(!("usage" in other) && other.kind === "add");
    assert.deepEqual(other.board, { project: null, card: null, event: { name: "release-cut", card: "9" } });
  });

  test("--transit-event on every existing form: a command, --until, --every alone, --cron and --at", () => {
    const forms = [
      "add --transit-event pr-merged --card 3 -- gh pr view 7 --json state",
      "add --until true --transit-event pr-merged --card 3",
      "add --every 5m --transit-event pr-merged --card 3",
      `add --cron "0 9 * * *" --transit-event pr-merged --card 3`,
      "add --at 13:00 --transit-event pr-merged --card 3 --project /srv/board",
    ];
    for (const text of forms) {
      const r = parse(text);
      assert.ok(!("usage" in r) && r.kind === "add", `${text}: ${JSON.stringify(r)}`);
      assert.equal(r.watch, undefined, text);
      assert.deepEqual(r.board?.event, { name: "pr-merged", card: "3" }, text);
    }
    const until = parse("add --until true --transit-event pr-merged --card 3");
    assert.ok(!("usage" in until) && until.kind === "add");
    assert.equal(until.command, "true");
    assert.equal(until.forMs, TRIGGER_LIMITS.forMs.default, "a command keeps its own defaults");
  });

  test("the shell's argv gives the same", () => {
    const r = parseTriggerCommand({ argv: ["add", "--card", "4", "--reaches", "In Review", "--transit-event", "pr-merged"] }, { now: NOW });
    assert.ok(!("usage" in r) && r.kind === "add");
    assert.deepEqual(r.watch, { kind: "reaches-stage", stage: "In Review" });
  });
});
