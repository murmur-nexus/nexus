// 2afa6e32 S6: every usage error of the board forms and the transit-event action, and
// every refusal an add with a board part meets when it opens the board and loads its
// preset, in the window and in the shell. None writes a trigger file, moves the id
// counter, or makes `.nexus/triggers` when it was absent.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { boardPaths, openBoard } from "../src/transit/board/index.js";
import { runTriggerCli } from "../src/triggers/cli.js";
import { TRIGGER_DIR } from "../src/triggers/words.js";
import { makeRunProject, seedCards, type StageSpec } from "./support/transitRun.js";
import { FakeClock, folderWindow, tempFolder } from "./support/triggers.js";

const STAGES: StageSpec[] = [
  { name: "Build" },
  { name: "Test", advanceOn: "external_confirmation", confirmedBy: "pr-merged", confirmationTimeout: "7d" },
  { name: "Done", roster: null },
];

async function project(): Promise<{ dir: string; presetFile: string }> {
  const p = makeRunProject({ stages: STAGES });
  const board = await openBoard({ projectDir: p.dir });
  await seedCards(board, [{ title: "Ship it", stage: "Test" }]);
  await board.close();
  return { dir: p.dir, presetFile: p.presetFile };
}

/** Runs `text` in a window and as the shell's argv; both must give `exit` and the line, and write nothing. */
async function both(dir: string, text: string, argv: string[], exit: number, line: string | RegExp): Promise<void> {
  const triggers = path.join(dir, TRIGGER_DIR);
  const existed = fs.existsSync(triggers);
  const w = folderWindow(dir, { clock: new FakeClock(Date.now()) });
  const answer = await w.console.run({ text }, "person");
  w.stop();
  assert.equal(answer.exit, exit, `${text}: ${answer.err.join("\n")}`);
  const first = answer.err[0] ?? "";
  if (typeof line === "string") assert.equal(first, line, text);
  else assert.match(first, line, text);

  let out = "";
  let err = "";
  const code = await runTriggerCli([...argv, "-w", dir], { cwd: dir, stdout: { write: (t: string) => (out += t) }, stderr: { write: (t: string) => (err += t) }, interactive: false });
  assert.equal(code, exit, `${argv.join(" ")}: ${err}`);
  assert.equal(out, "");
  const shellFirst = err.split("\n")[0];
  if (typeof line === "string") assert.equal(shellFirst, line, argv.join(" "));
  else assert.match(shellFirst, line, argv.join(" "));

  assert.equal(fs.existsSync(triggers), existed, `${text}: .nexus/triggers ${existed ? "kept" : "not made"}`);
  if (existed) assert.deepEqual(fs.readdirSync(triggers).filter((f) => f.endsWith(".toml")), [], `${text}: no trigger file`);
}

/** Splits window text into the shell's argv (no quoting is needed by these cases). */
function argvOf(text: string): string[] {
  return text.split(" ");
}

describe("S6: usage errors (exit 2)", () => {
  const cases: [string, string | RegExp][] = [
    ["add --reaches Review", "--reaches needs --card <card>: the card whose stage it waits for"],
    ["add --card 1 --reaches Review --on-event pr-merged", /^give one source, not both --reaches and --on-event: /],
    ["add --card 1 --reaches Review --until true", /^give one source, not both --reaches and --until: /],
    ["add --on-event pr-merged --at +1h", /^give one source, not both --on-event and --at: /],
    ["add --card 1 --reaches Review --wake go --transit-event pr-merged", "give one action: --wake <prompt> or --transit-event <name>"],
    ["add --until true --transit-event pr-merged", "--transit-event needs a card: --event-card <card>, or --card <card>"],
    ["add --until true --event-card 1", "--event-card names the card of --transit-event"],
    ["add --until true --card 1", "--card names the card of --reaches, --on-event or --transit-event"],
    ["add --until true --project .", "--project names the board of --reaches, --on-event or --transit-event"],
    ["add --until true --transit-event Pr_Merged --card 1", `an event name is lowercase letters, digits and -, starting with a letter (got "Pr_Merged")`],
    ["add --on-event 9lives", `an event name is lowercase letters, digits and -, starting with a letter (got "9lives")`],
    ["add --card 1 --reaches Review --every 2s", `--every of a board source takes a duration from 5s to 1h (got "2s")`],
    ["add --card 1 --reaches Review --every 2h", `--every of a board source takes a duration from 5s to 1h (got "2h")`],
    ["add --on-event pr-merged --for 30s", `--for of a board source takes a duration from 1m to 24h, 8h by default (got "30s")`],
    ["add --on-event pr-merged --for 25h", `--for of a board source takes a duration from 1m to 24h, 8h by default (got "25h")`],
  ];
  for (const [text, line] of cases) {
    test(text, async () => {
      const { dir } = await project();
      await both(dir, text, argvOf(text), 2, line);
    });
  }
});

describe("S6: refusals at add (exit 1), and the id counter does not move", () => {
  test("no board, no preset, a broken preset, no such card, an unknown stage, a bad card ref", async () => {
    // No board: a plain folder.
    const bare = tempFolder();
    const noBoard = `no board in ${bare}: ${boardPaths(bare).contentFile} does not exist`;
    await both(bare, "add --until true --transit-event pr-merged --card 1", argvOf("add --until true --transit-event pr-merged --card 1"), 1, noBoard);
    await both(bare, "add --card 1 --reaches Test", argvOf("add --card 1 --reaches Test"), 1, noBoard);

    // No preset, then a broken one.
    const p = await project();
    const presetText = fs.readFileSync(p.presetFile, "utf8");
    fs.rmSync(p.presetFile);
    await both(p.dir, "add --card 1 --reaches Test", argvOf("add --card 1 --reaches Test"), 1, `no preset at ${p.presetFile}; write one there, or name another file with --preset`);
    fs.writeFileSync(p.presetFile, "stages: 7\n");
    const broken = folderWindow(p.dir, { clock: new FakeClock(Date.now()) });
    const answer = await broken.console.run({ text: "add --card 1 --reaches Test" }, "person");
    broken.stop();
    assert.equal(answer.exit, 1);
    assert.equal(answer.err.at(-1), `the preset ${p.presetFile} did not load`);
    assert.ok(answer.err.length > 1, "the issue lines first");
    fs.writeFileSync(p.presetFile, presetText);

    // No such card; an unknown stage; a bad card ref; an unknown event card.
    await both(p.dir, "add --card 9 --reaches Test", argvOf("add --card 9 --reaches Test"), 1, `no card 9 on the board at ${p.dir}`);
    await both(p.dir, "add --card 1 --reaches Nope", argvOf("add --card 1 --reaches Nope"), 1, `"Nope" is not a stage of the preset ${p.presetFile}; its stages are Build, Test, Done`);
    await both(p.dir, "add --card x1 --reaches Test", argvOf("add --card x1 --reaches Test"), 1, `"x1" is not a crd_ id, a card number or a legacy id`);
    await both(p.dir, "add --until true --transit-event pr-merged --event-card 4 --card 1", argvOf("add --until true --transit-event pr-merged --event-card 4 --card 1"), 1, `no card 4 on the board at ${p.dir}`);
    assert.equal(fs.existsSync(path.join(p.dir, TRIGGER_DIR)), false, ".nexus/triggers was never made");

    // The counter did not move: the first add that lands is t1.
    const w = folderWindow(p.dir, { clock: new FakeClock(Date.now()) });
    const ok = await w.console.run({ text: "add --card 1 --reaches Done" }, "person");
    w.stop();
    assert.equal(ok.exit, 0, ok.err.join("\n"));
    assert.match(ok.out[0], /^added trigger t1 · card 1 reaches Done · /);
  });

  test("a relative --project resolves against the window's work folder, and the shell's current directory", async () => {
    const p = await project();
    // A sibling of the project: --project ../<project> from there.
    const work = tempFolder();
    const rel = path.relative(work, p.dir);
    assert.ok(rel.startsWith(".."), rel);
    const w = folderWindow(work, { clock: new FakeClock(Date.now()) });
    const answer = await w.console.run({ text: `add --project ${rel} --card 1 --reaches Done` }, "person");
    w.stop();
    assert.equal(answer.exit, 0, answer.err.join("\n"));
    let out = "";
    let err = "";
    const shellWork = tempFolder();
    const code = await runTriggerCli(["add", "--project", rel, "--on-event", "pr-merged", "--card", "1", "-w", shellWork], {
      cwd: work,
      stdout: { write: (t: string) => (out += t) },
      stderr: { write: (t: string) => (err += t) },
      interactive: false,
    });
    assert.equal(code, 0, err);
    assert.ok(out.startsWith(`trigger t1 awaits approval`), out);
  });
});
