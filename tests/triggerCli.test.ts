// `nexus trigger …` from a shell acts on the work folder with no window open: an add is
// a request awaiting a person's approval (S8), list and show read the folder and say who
// runs each (S9), cancel asks first, and approve, refuse and renew are refused (S10).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { runTriggerCli } from "../src/triggers/cli.js";
import { TRIGGER_DIR } from "../src/triggers/words.js";
import type { TriggerCommandSource } from "../src/triggers/record.js";
import { FakeClock, folderWindow, readTrigger, tempFolder, triggerFile } from "./support/triggers.js";

function io(cwd: string, extra: { interactive?: boolean; confirm?: (q: string) => Promise<boolean>; now?: () => number } = {}) {
  let out = "";
  let err = "";
  return {
    io: { cwd, stdout: { write: (t: string) => (out += t) }, stderr: { write: (t: string) => (err += t) }, interactive: false, ...extra },
    out: () => out,
    err: () => err,
  };
}

describe("S8: add from a shell is a request", () => {
  test("with no window: exit 0, the request line, an unsealed awaiting-approval file", async () => {
    const dir = tempFolder();
    const s = io("/");
    assert.equal(await runTriggerCli(["add", "--every", "5s", "--until", "true", "-w", dir], s.io), 0, s.err());
    assert.equal(s.out(), `trigger t1 awaits approval: a person types /trigger approve t1 in a nexus window open on ${dir}\n`);
    const text = fs.readFileSync(triggerFile(dir, "t1"), "utf8");
    assert.ok(text.startsWith("# nexus trigger file: state, not source."), text);
    assert.ok(text.includes(`state = "awaiting-approval"`));
    assert.ok(!text.includes("[approval]"));
    assert.equal(fs.readFileSync(path.join(dir, TRIGGER_DIR, ".gitignore"), "utf8"), "*\n");
    const t1 = readTrigger(dir, "t1").record;
    assert.equal(t1.origin, "capsule");
    assert.equal(t1.scope, "project");
    assert.equal(t1.history[0].by, "cli");
    assert.equal((t1.source as TriggerCommandSource).cwd, dir);
  });

  test("the card's own line, and --scope session", async () => {
    const dir = tempFolder();
    const s = io(dir);
    const argv = ["add", "--label", "deploy finished", "--every", "30s", "--until", "test -f /tmp/deployed", "--for", "30m", "--scope", "session", "-w", dir];
    assert.equal(await runTriggerCli(argv, s.io), 0, s.err());
    const t1 = readTrigger(dir, "t1").record;
    assert.equal(t1.state, "awaiting-approval");
    assert.equal((t1.source as TriggerCommandSource).command, "test -f /tmp/deployed");
    assert.equal(t1.label, "deploy finished");
    assert.equal((t1.source as TriggerCommandSource).everyMs, 30_000);
    assert.equal(t1.lifetime.forMs, 1_800_000);
    assert.equal(t1.scope, "session");
    assert.equal(t1.owner, null, "bound to a window only at approval");
  });

  test("a clock and a wake, and an option's value is never read as -w", async () => {
    const dir = tempFolder();
    const s = io(dir);
    assert.equal(await runTriggerCli(["add", "--every", "5m", "--wake", "summarise the log", "--label", "-w", "-w", dir], s.io), 0, s.err());
    const t1 = readTrigger(dir, "t1").record;
    assert.deepEqual(t1.source, { kind: "clock", clock: { kind: "every", everyMs: 300_000 } });
    assert.deepEqual(t1.action, { kind: "wake", prompt: "summarise the log", conversation: null });
    assert.equal(t1.label, "-w");

    const bad = io(dir);
    assert.equal(await runTriggerCli(["add", "--until", "-w", "--", "true"], bad.io), 2);
    assert.ok(bad.err().includes("give the command once: --until <command> or -- <command>"), bad.err());
    const label = io(dir);
    assert.equal(await runTriggerCli(["add", "--label", "--help", "--every", "5x", "--", "true"], label.io), 2);
    assert.match(label.err(), /--every/);
  });
});

describe("S10: approve, refuse and renew happen in a window", () => {
  test("exit 2 with the window's command, and nothing written", async () => {
    for (const [word, line] of [
      ["approve", "approve t1 in the nexus window: /trigger approve t1"],
      ["refuse", "refuse t1 in the nexus window: /trigger refuse t1"],
      ["renew", "renew t1 in a nexus window: /trigger renew t1"],
    ]) {
      const dir = tempFolder();
      const s = io(dir);
      assert.equal(await runTriggerCli([word, "t1"], s.io), 2);
      assert.equal(s.err(), `${line}\n`);
      assert.deepEqual(fs.readdirSync(dir), [], "nothing was written");
    }
  });

  test("renew from a shell leaves the file byte for byte", async () => {
    const dir = tempFolder();
    await runTriggerCli(["add", "--every", "5s", "-w", dir, "--", "true"], io(dir).io);
    const before = fs.readFileSync(triggerFile(dir, "t1"));
    const s = io(dir);
    assert.equal(await runTriggerCli(["renew", "t1", "--for", "2h", "-w", dir], s.io), 2);
    assert.equal(s.err(), "renew t1 in a nexus window: /trigger renew t1\n");
    assert.ok(fs.readFileSync(triggerFile(dir, "t1")).equals(before));
  });

  test("a usage error exits 2 before anything is written", async () => {
    const dir = tempFolder();
    const s = io(dir);
    assert.equal(await runTriggerCli(["add", "--every", "5x", "--", "true"], s.io), 2);
    assert.match(s.err(), /--every/);
    assert.ok(!s.err().includes("usage:"));
    const bogus = io(dir);
    assert.equal(await runTriggerCli(["add", "--bogus", "--", "true"], bogus.io), 2);
    assert.ok(bogus.err().includes("usage: nexus trigger"), bogus.err());
    const scope = io(dir);
    assert.equal(await runTriggerCli(["add", "--scope", "folder", "--", "true"], scope.io), 2);
    assert.match(scope.err(), /--scope takes project or session \(got "folder"\)/);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  test("acff45f7 S12: an unknown subcommand exits 2 with its line and the usage, and writes nothing", async () => {
    const { CLI_USAGE, usageUnknownSubcommand } = await import("../src/triggers/words.js");
    const dir = tempFolder();
    for (const argv of [["frob"], ["frob", "-w", dir]]) {
      const s = io(dir);
      assert.equal(await runTriggerCli(argv, s.io), 2, argv.join(" "));
      assert.equal(s.out(), "");
      assert.equal(s.err(), `${usageUnknownSubcommand("frob")}\n${CLI_USAGE}\n`);
    }
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  test("a folder that does not exist is said, and nothing is written", async () => {
    const missing = path.join(tempFolder(), "nope");
    const s = io("/");
    assert.equal(await runTriggerCli(["list", "--workdir", missing], s.io), 1);
    assert.match(s.err(), /is not a folder/);
    assert.ok(!fs.existsSync(missing));
  });

  test("-h names --scope, renew, and where a check runs", async () => {
    const h = io("/");
    assert.equal(await runTriggerCli(["-h"], h.io), 0);
    for (const part of ["--scope project|session", "/trigger renew <id>", "--at <time>", `--cron "<expr>"`, "--wake <prompt>", "environment and credentials of the nexus window or transit daemon that runs it"]) {
      assert.ok(h.out().includes(part), `${part}\n${h.out()}`);
    }
  });
});

describe("S9: list and show with no window", () => {
  test("scope on every line, paused and awaiting phrases, and an unreadable file left byte for byte", async () => {
    const dir = tempFolder();
    const clock = new FakeClock();
    const w = folderWindow(dir, { clock });
    w.console.run({ text: "add --every 5s --label deploy -- false" }, "person");
    w.stop();
    await runTriggerCli(["add", "--every", "5s", "--scope", "session", "-w", dir, "--", "true"], io(dir, { now: clock.now }).io);
    fs.writeFileSync(triggerFile(dir, "t9"), "v = 2\n");
    const t9 = fs.readFileSync(triggerFile(dir, "t9"));

    const s = io(dir, { now: clock.now });
    assert.equal(await runTriggerCli(["list", "-w", dir], s.io), 0, s.err());
    const lines = s.out().trimEnd().split("\n");
    assert.equal(lines.length, 3, s.out());
    assert.ok(lines[0].startsWith("t1  waiting  deploy"), lines[0]);
    assert.ok(lines[0].endsWith(" · project · paused: no nexus window is open on this folder and no transit daemon runs for it"), lines[0]);
    assert.ok(lines[1].startsWith("t2  awaiting-approval  true"), lines[1]);
    assert.ok(lines[1].endsWith(" · session · awaits approval in a nexus window: /trigger approve t2"), lines[1]);
    assert.ok(lines[2].startsWith("t9 · unreadable: ") && lines[2].endsWith(" · not run"), lines[2]);
    assert.ok(fs.readFileSync(triggerFile(dir, "t9")).equals(t9));

    const shown = io(dir, { now: clock.now });
    assert.equal(await runTriggerCli(["show", "t1", "-w", dir], shown.io), 0, shown.err());
    assert.ok(shown.out().startsWith("t1 · deploy\n"), shown.out());
    assert.ok(shown.out().includes("command:     false"));
    const missing = io(dir);
    assert.equal(await runTriggerCli(["show", "t7", "-w", dir], missing.io), 1);
    assert.equal(missing.err(), `no trigger t7 in ${dir}\n`);
  });

  test("a folder with no triggers says so and writes nothing", async () => {
    const dir = tempFolder();
    const s = io(dir);
    assert.equal(await runTriggerCli(["list"], s.io), 0);
    assert.equal(s.out(), `no triggers in ${dir}\n`);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

describe("cancel from a shell asks first", () => {
  test("no terminal, no, yes, --yes, and an unknown id", async () => {
    const dir = tempFolder();
    const clock = new FakeClock();
    const w = folderWindow(dir, { clock });
    try {
      assert.equal((await w.console.run({ text: `add --every 5s --label "deploy finished" -- false` }, "person")).exit, 0);

      const a = io(dir, { interactive: false });
      assert.equal(await runTriggerCli(["cancel", "t1", "-w", dir], a.io), 1);
      assert.equal(a.err(), "cancel trigger t1 · deploy finished? nothing was cancelled; pass --yes to cancel it without a terminal\n");
      assert.equal(readTrigger(dir, "t1").record.state, "waiting");

      const b = io(dir, { interactive: true, confirm: async () => false });
      assert.equal(await runTriggerCli(["cancel", "t1", "-w", dir], b.io), 1);
      assert.equal(b.out(), "nothing was cancelled; t1 keeps waiting\n");
      assert.equal(readTrigger(dir, "t1").record.state, "waiting");

      const questions: string[] = [];
      const c = io(dir, { interactive: true, confirm: async (q) => (questions.push(q), true) });
      assert.equal(await runTriggerCli(["cancel", "t1", "-w", dir], c.io), 0, c.err());
      assert.deepEqual(questions, ["Cancel trigger t1 · deploy finished? [y/N] "]);
      assert.equal(c.out(), "cancelled trigger t1 · deploy finished\n");
      assert.equal(readTrigger(dir, "t1").record.state, "cancelled");

      w.console.run({ text: "add --every 5s --label second -- false" }, "person");
      let asked = 0;
      const d = io(dir, { interactive: false, confirm: async () => (asked++, true) });
      assert.equal(await runTriggerCli(["cancel", "t2", "--yes", "-w", dir], d.io), 0, d.err());
      assert.equal(asked, 0);
      assert.equal(readTrigger(dir, "t2").record.state, "cancelled");

      const e = io(dir, { interactive: true, confirm: async () => (asked++, true) });
      assert.equal(await runTriggerCli(["cancel", "t9", "-w", dir], e.io), 1);
      assert.equal(e.err(), `no trigger t9 in ${dir}\n`);
      assert.equal(asked, 0);
    } finally {
      w.stop();
    }
  });
});

describe("2afa6e32: board parts from a shell", () => {
  test("S5: a transit-event request prints the request line and what the preset says the event can do; the file holds the card and its effect", async () => {
    const { makeRunProject, seedCards } = await import("./support/transitRun.js");
    const { openBoard } = await import("../src/transit/board/index.js");
    const p = makeRunProject({
      stages: [{ name: "Build" }, { name: "Test", advanceOn: "external_confirmation", confirmedBy: "pr-merged", confirmationTimeout: "7d" }, { name: "Done", roster: null }],
    });
    const board = await openBoard({ projectDir: p.dir });
    await seedCards(board, [{ title: "Ship it", stage: "Test" }]);
    await board.close();
    const s = io(p.dir);
    assert.equal(await runTriggerCli(["add", "--until", "true", "--transit-event", "pr-merged", "--card", "1", "-w", p.dir], s.io), 0, s.err());
    assert.deepEqual(s.out().split("\n"), [
      `trigger t1 awaits approval: a person types /trigger approve t1 in a nexus window open on ${p.dir}`,
      "it can confirm card 1's wait in Test and move it on to Done",
      "",
    ]);
    const t1 = readTrigger(p.dir, "t1");
    assert.equal(t1.record.state, "awaiting-approval");
    assert.equal(t1.approval, null);
    assert.equal(t1.record.action.kind, "transit-event");
    if (t1.record.action.kind !== "transit-event") return;
    assert.equal(t1.record.action.card.number, 1);
    assert.equal(t1.record.action.card.title, "Ship it");
    assert.deepEqual(t1.record.action.confirms, { stage: "Test", to: "Done" });
    assert.equal(t1.record.action.raises, false);
    assert.equal(t1.record.action.project, p.dir);
  });

  test("S10: no value of a board option is read as -w or --help", async () => {
    const dir = tempFolder();
    for (const option of ["--reaches", "--on-event", "--card", "--project", "--transit-event", "--event-card"]) {
      const s = io(dir);
      // Each value is -w: were it read as the shell's own option, the folder would change or the usage would print.
      const code = await runTriggerCli(["add", option, "-w", "--until", "true", "-w", dir], s.io);
      assert.equal(s.out(), "", option);
      assert.notEqual(code, 0, option);
      assert.ok(!s.err().includes("needs a folder"), `${option}: ${s.err()}`);
      assert.equal(fs.existsSync(path.join(dir, TRIGGER_DIR)), false, option);
    }
  });

  test("S10: -h, the window's usage and --help name the four flag families", async () => {
    const { CLI_USAGE, HELP_LINES, USAGE } = await import("../src/triggers/words.js");
    const s = io(tempFolder());
    assert.equal(await runTriggerCli(["add", "--help"], s.io), 0);
    assert.equal(s.out(), `${CLI_USAGE}\n`);
    for (const text of [CLI_USAGE, USAGE, HELP_LINES]) {
      for (const flag of ["--reaches", "--on-event", "--transit-event", "--event-card", "--card", "--project"]) assert.ok(text.includes(flag), `${flag} in\n${text}`);
    }
  });
});
