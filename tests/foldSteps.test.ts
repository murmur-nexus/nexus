// A finished task's working steps fold away a moment after its answer lands,
// leaving one grey line that unfolds again on a click.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { launchApp, resetFakeCapsuleScripts, scriptEvents } from "./support/streamHarness.js";
import { stripAnsi } from "../src/tui/utils.js";
import { AgentTask, PULSE_TICKS_PER_FRAME } from "../src/components/AgentTask.js";
import type { DisplayItem } from "../src/state.js";
import type { ToolOutcome } from "../src/components/toolRegistry.js";

function flush(ticks = 1): Promise<void> {
  return (async () => {
    for (let i = 0; i < ticks; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  })();
}

async function runTurn(events: unknown[], layout: "wrap" | "linear" = "linear") {
  resetFakeCapsuleScripts();
  scriptEvents(events as never);
  const { app, tui } = await launchApp();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const appAny = app as any;
  appAny.sessionScreen.setConfig({ thinkingLayout: layout, helperRemarks: "on" });
  appAny.handleSend("look at it");
  await flush(6);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const history = () => ((tui as any).history as string[]).map(stripAnsi);
  return { appAny, tui, history };
}

// The working line by its shape: the capsule's mark, the phrase, then the turn's
// seconds and, once anything has come back, its token count.
const WORKING_LINE = /^  [∞ʚϑθ] .+ \(\d+s(?: · [^)]+)?\)$/;

function teardown(appAny: Record<string, unknown>): void {
  (appAny.sessionScreen as { clearLiveTask(): void }).clearLiveTask();
  if (appAny.aliveTimer) clearInterval(appAny.aliveTimer as NodeJS.Timeout);
}

const INTERLEAVED = [
  { type: "TaskThinkingOutputEvent", taskId: "t1", text: "**Checking the footer**", final: true },
  { type: "TaskArtifactUpdateEvent", taskId: "t1", artifact: { tool_name: "shell", content: "$ ls -la\nout" }, final: false },
  { type: "TaskTextOutputEvent", taskId: "t1", text: "The footer is intact.", final: true },
  { type: "TaskArtifactUpdateEvent", taskId: "t1", artifact: { tool_name: "shell", content: "$ grep -n footer src\nhit" }, final: false },
  { type: "TaskArtifactUpdateEvent", taskId: "t1", artifact: { tool_name: "shell", content: "$ wc -l src/x.ts\n12" }, final: false },
  { type: "TaskTextOutputEvent", taskId: "t1", text: "Shed order is backwards.", final: true },
  { type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "completed" }, final: true },
];

describe("folding each run of steps", () => {
  test("narration stays and each run of commands folds in its place", async () => {
    const { appAny, history } = await runTurn(INTERLEAVED);
    const rows = history().map((l) => l.trim()).filter((l) => l !== "");
    const from = rows.indexOf("› look at it");

    assert.deepEqual(rows.slice(from + 1), [
      "● Checking the footer",
      "+ Ran 1 shell command  [Thinking layout ➜ /config]",
      // Narration of the work carries no bullet — only the answer does, so it
      // is clear which block is the conclusion.
      "The footer is intact.",
      "+ Ran 2 shell commands  [Thinking layout ➜ /config]",
      "◉ Shed order is backwards.",
    ]);

    teardown(appAny);
  });

  test("each run opens on its own, leaving the others folded", async () => {
    const { appAny, history } = await runTurn(INTERLEAVED);

    const second = history().findIndex((l) => l.includes("Ran 2 shell commands"));
    assert.equal(appAny.sessionScreen.toggleFoldAt(second), true);

    const rows = history();
    assert.ok(rows.some((l) => l.includes("$ grep -n footer src")), "the run that was clicked is open");
    assert.ok(rows.some((l) => l.includes("$ wc -l src/x.ts")), "all of it, not just the first");
    assert.ok(!rows.some((l) => l.includes("$ ls -la")), "the other run stays folded");
    assert.ok(rows.some((l) => l.includes("Ran 1 shell command")), "and keeps its own fold line");

    teardown(appAny);
  });

  test("a run reopened after another was opened still lands on the right steps", async () => {
    // Opening one run moves every row below it, so the recorded fold rows have
    // to be rebuilt — a stale map would toggle the wrong run.
    const { appAny, history } = await runTurn(INTERLEAVED);

    appAny.sessionScreen.toggleFoldAt(history().findIndex((l) => l.includes("Ran 2 shell commands")));
    const firstRow = history().findIndex((l) => l.includes("Ran 1 shell command"));
    assert.equal(appAny.sessionScreen.toggleFoldAt(firstRow), true);

    const rows = history();
    assert.ok(rows.some((l) => l.includes("$ ls -la")), "the first run opened too");
    assert.ok(rows.some((l) => l.includes("$ grep -n footer src")), "and the second stayed open");

    teardown(appAny);
  });

  test("a click anywhere else does nothing", async () => {
    const { appAny, history } = await runTurn(INTERLEAVED);
    const answerRow = history().findIndex((l) => l.includes("Shed order is backwards."));
    assert.equal(appAny.sessionScreen.toggleFoldAt(answerRow), false, "only a fold line toggles");
    teardown(appAny);
  });

  test("a turn that ran nothing has no fold line at all", async () => {
    const { appAny, history } = await runTurn([
      { type: "TaskTextOutputEvent", taskId: "t1", text: "Yes — git is available.", final: true },
      { type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "completed" }, final: true },
    ]);
    const rows = history();
    assert.ok(!rows.some((l) => /Ran \d/.test(l)), "nothing ran, so nothing is folded");
    assert.ok(rows.some((l) => l.includes("Yes — git is available.")));
    teardown(appAny);
  });

  test("a run is summarised as what it ran, not as a count of unnamed steps", async () => {
    const { runSummary } = await import("../src/screens/SessionScreen.js");
    const shell = (cmd: string) => ({ kind: "tool" as const, source: "shell", summary: `$ ${cmd}`, fenceSource: undefined, outcome: undefined });
    const other = { kind: "tool" as const, source: "tool-read", summary: '{"content":"x","total_lines":1}', fenceSource: undefined, outcome: undefined };

    assert.equal(runSummary([shell("ls")]), "Ran 1 shell command");
    assert.equal(runSummary([shell("ls"), shell("pwd")]), "Ran 2 shell commands");
    assert.equal(runSummary([other]), "Ran 1 tool call");
    assert.equal(runSummary([shell("ls"), other]), "Ran 1 shell command and 1 tool call");
  });
});

describe("the live frame shows the step in progress", () => {
  const steps: DisplayItem[] = [
    { kind: "tool", source: "shell", summary: "$ ls -la", fenceSource: undefined, outcome: undefined },
    { kind: "tool", source: "shell", summary: "$ grep -r fib .", fenceSource: undefined, outcome: undefined },
    { kind: "tool", source: "shell", summary: "$ wc -l fib.py", fenceSource: undefined, outcome: undefined },
  ];

  test("a step that has begun replaces the one that finished", () => {
    // The command belongs to the step just finished. Once the next step is
    // announced it is no longer what is happening, and leaving it on screen put
    // it above the heading for the step just begun.
    const interleaved: DisplayItem[] = [
      { kind: "tool", source: "shell", summary: "$ git status --short", fenceSource: undefined, outcome: undefined },
      { kind: "thinking", content: "Creating a script", complete: true },
    ];
    const rendered = new AgentTask("working", interleaved).render(60).map(stripAnsi).filter((l) => l.trim());
    assert.deepEqual(rendered.map((l) => l.trim()), ["● Creating a script"]);
  });

  test("commands run since the last thing said appear under it, in order", () => {
    const step: DisplayItem[] = [
      { kind: "thinking", content: "Looking into the local folder", complete: true },
      { kind: "tool", source: "shell", summary: "$ ls .", fenceSource: undefined, outcome: undefined },
      { kind: "tool", source: "shell", summary: "$ cat task.md", fenceSource: undefined, outcome: undefined },
    ];
    const rendered = new AgentTask("working", step).render(60).map(stripAnsi).filter((l) => l.trim());
    assert.deepEqual(rendered.map((l) => l.trim()), [
      "● Looking into the local folder",
      "· $ ls .",
      "· $ cat task.md",
    ]);
  });

  test("the reasoning that led to the current step is shown with it", () => {
    // The pairing is the point: a line saying what it is about to do, then the
    // command it ran to do it.
    const paired: DisplayItem[] = [
      { kind: "thinking", content: "Checking the tests first", complete: true },
      { kind: "tool", source: "shell", summary: "$ npm test", fenceSource: undefined, outcome: undefined },
      { kind: "thinking", content: "Looking into the local folder", complete: true },
      { kind: "tool", source: "shell", summary: "$ ls .", fenceSource: undefined, outcome: undefined },
    ];
    const rendered = new AgentTask("working", paired).render(60).map(stripAnsi).join("\n");

    assert.ok(rendered.includes("Looking into the local folder"), "the current reasoning is shown");
    assert.ok(rendered.includes("$ ls ."), "next to the command it led to");
    assert.ok(!rendered.includes("Checking the tests first"), "earlier reasoning has folded away");
    assert.ok(!rendered.includes("$ npm test"), "so has the command it led to");
  });

  test("earlier tool calls fold away as the next begins", () => {
    const rendered = new AgentTask("working", steps).render(60).map(stripAnsi).join("\n");
    assert.ok(rendered.includes("$ wc -l fib.py"), "the step it is on is shown");
    assert.ok(!rendered.includes("$ ls -la"), "the ones it has finished are not");
    assert.ok(!rendered.includes("$ grep -r fib ."));
  });

  test("once the answer starts streaming, it is what is happening", () => {
    const withText: DisplayItem[] = [...steps, { kind: "text", content: "Nearly done", complete: false }];
    const rendered = new AgentTask("working", withText).render(60).map(stripAnsi).join("\n");
    assert.ok(rendered.includes("Nearly done"));
    assert.ok(!rendered.includes("$ wc -l fib.py"), "the commands behind it were the step before");
  });

  test("a settled task renders every item it was given", () => {
    const rendered = new AgentTask("completed", steps).render(60).map(stripAnsi).join("\n");
    for (const step of ["$ ls -la", "$ grep -r fib .", "$ wc -l fib.py"]) {
      assert.ok(rendered.includes(step), `${step} survives into the transcript`);
    }
  });
});

describe("reasoning is shown as one line", () => {
  test("the model's own heading stands for the whole block", async () => {
    const { thinkingHeading } = await import("../src/components/AgentTask.js");
    const block = [
      "**Creating a Fibonacci script**",
      "",
      "  I'm thinking about creating a script to generate Fibonacci numbers,",
      "  possibly writing it directly into a file called \"fibonacci.py\".",
    ].join("\n");
    assert.equal(thinkingHeading(block), "Creating a Fibonacci script");
  });

  test("emphasis markers are stripped, not left as literal asterisks", async () => {
    const { thinkingHeading } = await import("../src/components/AgentTask.js");
    assert.equal(thinkingHeading("**Bold heading**"), "Bold heading");
    assert.equal(thinkingHeading("## Heading"), "Heading");
    assert.equal(thinkingHeading("*Checking the tests*"), "Checking the tests");
  });

  test("a block that opens into prose falls back to its first sentence", async () => {
    const { thinkingHeading } = await import("../src/components/AgentTask.js");
    const prose =
      "I should look at the folder first. Then I will decide what to do about the tests, " +
      "which are probably missing entirely.";
    assert.equal(thinkingHeading(prose), "I should look at the folder first.");
  });

  test("only that one line reaches the transcript, not the paragraphs", () => {
    const long: DisplayItem[] = [
      {
        kind: "thinking",
        content: "**Creating a Fibonacci script**\n\nI'm thinking about creating a script to generate\nFibonacci numbers, possibly writing it into a file.",
        complete: true,
      },
    ];
    const rendered = new AgentTask("completed", long).render(60).map(stripAnsi);
    const body = rendered.filter((l) => l.trim() !== "");
    assert.deepEqual(body, ["  ● Creating a Fibonacci script"]);
  });
});

describe("the end-of-turn diff does not flash", () => {
  const withDiff: DisplayItem[] = [
    { kind: "tool", source: "shell", summary: "$ python3 fibonacci.py", fenceSource: undefined, outcome: undefined },
    { kind: "tool", source: "hook-diff-summary", summary: "fibonacci.py\n@@ -0,0 +1,40 @@\n+code", fenceSource: undefined, outcome: undefined },
  ];

  test("a diff summary is not treated as the step in progress", () => {
    const rendered = new AgentTask("working", withDiff).render(60).map(stripAnsi).join("\n");
    assert.ok(rendered.includes("$ python3 fibonacci.py"), "the real last step is still shown");
    assert.ok(!rendered.includes("@@ -0,0 +1,40 @@"), "the whole-turn diff is not put on screen mid-turn");
  });

  test("it is still there once the task settles", () => {
    const rendered = new AgentTask("completed", withDiff).render(60).map(stripAnsi).join("\n");
    assert.ok(rendered.includes("fibonacci.py"), "the diff belongs to the transcript, behind the fold");
  });
});

describe("the wrapped layout", () => {
  test("folds the whole turn into one line above the answer", async () => {
    const { appAny, history } = await runTurn(INTERLEAVED, "wrap");
    const rows = history().map((l) => l.trim()).filter((l) => l !== "");
    const from = rows.indexOf("› look at it");

    // One fold for the turn, then what it concluded — the narration between
    // steps is behind the fold with the steps it belongs to.
    assert.equal(rows[from + 1].startsWith("+ Worked for"), true, `got ${rows[from + 1]}`);
    // Narration of the work folds away with the work: wrap leaves only the
    // answer outside the fold.
    assert.deepEqual(rows.slice(from + 2), ["◉ Shed order is backwards."]);

    teardown(appAny);
  });

  test("opening it reveals the reasoning and the commands together", async () => {
    const { appAny, history } = await runTurn(INTERLEAVED, "wrap");
    appAny.sessionScreen.toggleFoldAt(history().findIndex((l) => /Worked for/.test(l)));

    const rows = history();
    assert.ok(rows.some((l) => l.includes("Checking the footer")), "the reasoning is in there");
    assert.ok(rows.some((l) => l.includes("$ ls -la")), "so is every command");
    assert.ok(rows.some((l) => l.includes("$ wc -l src/x.ts")));

    teardown(appAny);
  });

  test("switching layout redraws a transcript that is already on screen", async () => {
    const { appAny, history } = await runTurn(INTERLEAVED, "wrap");
    assert.ok(history().some((l) => /Worked for/.test(l)));

    appAny.sessionScreen.setConfig({ thinkingLayout: "linear", helperRemarks: "on" });
    const rows = history();
    assert.ok(!rows.some((l) => /Worked for/.test(l)), "the old shape is gone");
    assert.ok(rows.some((l) => l.includes("Ran 1 shell command")), "and the new one is drawn");
    assert.ok(rows.some((l) => l.includes("Ran 2 shell commands")));

    appAny.sessionScreen.setConfig({ thinkingLayout: "wrap", helperRemarks: "on" });
    assert.ok(history().some((l) => /Worked for/.test(l)), "and back again");

    teardown(appAny);
  });
});

describe("what the answer bullet claims", () => {
  const said: DisplayItem[] = [
    { kind: "thinking", content: "Looking around", complete: true },
    { kind: "tool", source: "shell", summary: "$ ls .", fenceSource: undefined, outcome: undefined },
    { kind: "text", content: "Nothing here yet.", complete: true },
  ];

  test("nothing is the answer while the task still has turns to take", () => {
    // The newest block of text is only the latest thing said. Bulleting it would
    // claim the turn had finished every time it paused to speak.
    const rendered = new AgentTask("working", said, { layout: "linear" }).render(60).map(stripAnsi).join("\n");
    assert.ok(rendered.includes("Nothing here yet."));
    assert.ok(!rendered.includes("◉"), "no conclusion is claimed mid-turn");
  });

  test("once settled, the block named as the answer carries it, in green", () => {
    const answer = said[2];
    const rendered = new AgentTask("completed", said, { answerItem: answer, layout: "linear" }).render(60);
    const line = rendered.find((l) => l.includes("Nothing here yet."));
    assert.ok(line?.includes("\x1b[32m◉\x1b[0m"), "the answer bullet is green");
  });

  test("a settled block that is not the named answer is unmarked", () => {
    const withLater: DisplayItem[] = [...said, { kind: "text", content: "Done.", complete: true }];
    const rendered = new AgentTask("completed", withLater, {
      answerItem: withLater[3],
      layout: "linear",
    }).render(60).map(stripAnsi);
    assert.ok(rendered.some((l) => l.trim() === "◉ Done."));
    assert.ok(rendered.some((l) => l.includes("Nothing here yet.") && !l.includes("◉")));
  });
});

describe("the live frame follows the layout", () => {
  const running: DisplayItem[] = [
    { kind: "thinking", content: "First step", complete: true },
    { kind: "tool", source: "shell", summary: "$ one", fenceSource: undefined, outcome: undefined },
    { kind: "thinking", content: "Second step", complete: true },
    { kind: "tool", source: "shell", summary: "$ two", fenceSource: undefined, outcome: undefined },
  ];

  test("linear appends, so the running view is already the record", () => {
    const rendered = new AgentTask("working", running, { layout: "linear" }).render(60).map(stripAnsi).join("\n");
    for (const seen of ["First step", "$ one", "Second step", "$ two"]) {
      assert.ok(rendered.includes(seen), `${seen} stays on screen`);
    }
  });

  test("wrap replaces, showing the step in progress and nothing else", () => {
    const rendered = new AgentTask("working", running, { layout: "wrap" }).render(60).map(stripAnsi).join("\n");
    assert.ok(rendered.includes("Second step") && rendered.includes("$ two"));
    assert.ok(!rendered.includes("First step") && !rendered.includes("$ one"));
  });

  test("wrap keeps the step in progress when the next thing said has no text yet", () => {
    // A reasoning block can arrive empty — its first chunk, or a harness that
    // sends the block without its text. It is nothing to show, so it must not
    // become the anchor and leave the frame blank above the working line.
    for (const empty of ["", "   \n"]) {
      const items: DisplayItem[] = [...running, { kind: "thinking", content: empty, complete: false }];
      const rendered = new AgentTask("working", items, { layout: "wrap" }).render(60).map(stripAnsi).join("\n");
      assert.ok(rendered.includes("Second step") && rendered.includes("$ two"), `kept with ${JSON.stringify(empty)}`);
    }
  });
});

describe("the step in progress pulses", () => {
  const running: DisplayItem[] = [
    { kind: "thinking", content: "Checking the layout", complete: true },
    { kind: "tool", source: "shell", summary: "$ ls -la\nout", fenceSource: undefined, outcome: undefined },
  ];
  const markerOf = (lines: string[], text: string) =>
    (lines.find((l) => l.includes(text)) ?? "").trim().charAt(0);

  test("the marker swells and settles through the given sequence", async () => {
    const { PULSE_FRAMES } = await import("../src/components/AgentTask.js");
    const frames = [0, 1, 2, 3, 4].map((f) => {
      const task = new AgentTask("working", running, { layout: "linear" });
      task.setTick(f * 4);
      return markerOf(task.render(60).map(stripAnsi), "$ ls -la");
    });
    assert.deepEqual(frames, ["·", "•", "●", "•", "·"], "· • ● • · and round again");
    assert.deepEqual([...PULSE_FRAMES], ["·", "•", "●", "•"], "stored without the repeated endpoint");
  });

  test("only the step in progress pulses — the ones behind it are done", () => {
    const task = new AgentTask("working", running, { layout: "linear" });
    task.setTick(2 * 4);
    const lines = task.render(60).map(stripAnsi);
    assert.equal(markerOf(lines, "$ ls -la"), "●", "the running command is at full swell");
    assert.equal(markerOf(lines, "Checking the layout"), "●", "the heading keeps its own marker");
  });

  test("a heading does not pulse — it is what the running is for, not what is running", () => {
    // It rests on ● while the pulse rests on ·, so pulsing it would make the
    // marker jump the moment a command started underneath.
    const justSaid: DisplayItem[] = [{ kind: "thinking", content: "Thinking it over", complete: true }];
    const task = new AgentTask("working", justSaid, { layout: "linear" });
    task.setTick(0 * 4);
    assert.equal(markerOf(task.render(60).map(stripAnsi), "Thinking it over"), "●");
  });

  test("a settled step rests on the marker it will keep, so it does not jump", () => {
    const task = new AgentTask("completed", running, { layout: "linear" });
    task.setTick(2 * 4);
    assert.equal(markerOf(task.render(60).map(stripAnsi), "$ ls -la"), "·", "no pulse once it is over");
  });

  test("a marker inside a label is not mistaken for the gutter's", async () => {
    const { renderToolArtifact } = await import("../src/components/toolRegistry.js");
    // Only the bullet in the gutter is the marker; a `·` in the label — as in
    // "Changes · 1 file" — is text and stays put.
    const line = stripAnsi(renderToolArtifact("some-tool", "compared a · b", 60, { marker: "●" })[0]);
    assert.ok(line.trim().startsWith("● "), `gutter marker replaced, got ${line}`);
    assert.ok(line.includes("a · b"), "the one in the label is left alone");
  });
});

describe("the two animations run at their own rates", () => {
  test("the stream mark turns four times for each breath of the pulse", async () => {
    const { PULSE_TICKS_PER_FRAME, PULSE_FRAMES, STREAM_FRAMES } = await import(
      "../src/components/AgentTask.js"
    );
    assert.ok(PULSE_TICKS_PER_FRAME > 1, "the pulse is slower than the tick that drives the stream mark");
    assert.equal(PULSE_FRAMES.length, 4);
    assert.equal(STREAM_FRAMES.length, 4);
  });

  test("the clock free-runs, so no animation can be knocked out of phase by a wrap", async () => {
    // Every animation takes its own modulo of one counter. A shared wrap had to
    // be a multiple of all of them, which a third animation quietly broke.
    const src = await import("node:fs").then((fs) =>
      fs.readFileSync(new URL("../src/screens/SessionScreen.ts", import.meta.url), "utf8"),
    );
    assert.match(src, /this\.tick \+= 1;/);
    assert.ok(!/this\.tick = \(this\.tick \+ 1\) %/.test(src), "no shared wrap to fall out of step with");
  });
});

describe("the working line reports on the turn", () => {
  async function liveFrame(events: unknown[], waitMs = 120) {
    resetFakeCapsuleScripts();
    scriptEvents(events as never);
    const { app } = await launchApp();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    appAny.handleSend("look");
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    const line = (appAny.sessionScreen.render(72) as string[])
      .map(stripAnsi)
      .find((l: string) => WORKING_LINE.test(l));
    return { appAny, line: line ?? "" };
  }

  test("with nothing back yet it says it is thinking, rather than reporting a count of zero", async () => {
    const { appAny, line } = await liveFrame([]);
    assert.match(line, /Thinking \(\d+s\)$/);
    assert.ok(!line.includes("still thinking"), line);
    teardown(appAny);
  });

  test("once text is coming back it reports roughly how much", async () => {
    const { appAny, line } = await liveFrame([
      { type: "TaskTextOutputEvent", taskId: "t1", text: "word ".repeat(60), final: false },
    ]);
    assert.match(line, /Writing the answer \(\d+s · \d+ tokens\)/, `got ${line}`);
    teardown(appAny);
  });

  test("it carries the capsule's mark, in blue rather than the header's green", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([] as never);
    const { app } = await launchApp();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    appAny.handleSend("look");
    await new Promise((resolve) => setTimeout(resolve, 120));
    // The verb is no longer one substring — the glimmer splits it with escapes —
    // so find the line by its plain text and read the styling off the original.
    const rendered = appAny.sessionScreen.render(72) as string[];
    const at = rendered.map(stripAnsi).findIndex((l) => WORKING_LINE.test(l));
    const raw = at >= 0 ? rendered[at] : "";
    // 256-colour 21 is exactly #0000FF, so the colour holds without truecolor.
    assert.match(raw, /\x1b\[38;5;21m/);
    assert.ok(/[∞ʚϑθ]/.test(stripAnsi(raw)), "one frame of the capsule's own sequence");
    teardown(appAny);
  });
});

describe("answer text says whether it has finished arriving", () => {
  const streaming: DisplayItem[] = [
    { kind: "tool", source: "shell", summary: "$ ls", fenceSource: undefined, outcome: undefined },
    { kind: "text", content: "Here is what I found", complete: false },
  ];

  test("while it streams the mark turns", async () => {
    const { STREAM_FRAMES } = await import("../src/components/AgentTask.js");
    const marks = STREAM_FRAMES.map((_, t) => {
      const task = new AgentTask("working", streaming, { layout: "linear" });
      task.setTick(t);
      const line = task.render(60).map(stripAnsi).find((l) => l.includes("Here is what I found"));
      return (line ?? "").trim().charAt(0);
    });
    assert.deepEqual(marks, [...STREAM_FRAMES], "◐◓◑◒, the mark the working line used to carry");
  });

  test("when it stops, it settles on the green mark", () => {
    const task = new AgentTask("completed", streaming, {
      layout: "linear",
      answerItem: streaming[1],
    });
    const line = task.render(60).find((l) => l.includes("Here is what I found")) ?? "";
    assert.match(line, /\x1b\[32m◉\x1b\[0m/, "green, and no longer turning");
  });

  test("narration still carries no mark at all, streaming or not", () => {
    const withNarration: DisplayItem[] = [
      { kind: "text", content: "First I will look around", complete: true },
      ...streaming,
    ];
    const task = new AgentTask("working", withNarration, { layout: "linear" });
    task.setTick(0);
    const line = task.render(60).map(stripAnsi).find((l) => l.includes("First I will look around")) ?? "";
    assert.equal(line.trim().charAt(0), "F", `expected no bullet, got ${line}`);
  });
});

describe("output arriving is its own phase", () => {
  const arriving: DisplayItem[] = [
    { kind: "thinking", content: "Checking the layout", complete: true },
    { kind: "tool", source: "shell", summary: "$ ls -la", fenceSource: undefined, outcome: undefined },
    { kind: "text", content: "Here is what I found", complete: false },
  ];

  test("wrap shows the arriving answer in full, turning — not as a shorthand line", () => {
    // The shorthand is for narration of a step already taken. Applying it to
    // text still arriving meant the mark was never seen and the answer landed
    // in one go, already green.
    const task = new AgentTask("working", arriving, { layout: "wrap" });
    task.setTick(1);
    const lines = task.render(60).map(stripAnsi);
    const line = lines.find((l) => l.includes("Here is what I found")) ?? "";
    assert.equal(line.trim().charAt(0), "◓", `expected the turning mark, got ${line}`);
    assert.ok(line.includes("▋"), "and the streaming cursor, so it reads as still coming");
  });

  test("the mark leaves text the model has moved on from", () => {
    // It marks what is being written. A block with a command after it narrated
    // a step and will not be the one carrying the settled mark, so it should not
    // carry the turning one — the same placement rule, live.
    const movedOn: DisplayItem[] = [...arriving, { kind: "tool", source: "shell", summary: "$ cat x", fenceSource: undefined, outcome: undefined }];
    for (const layout of ["wrap", "linear"] as const) {
      const task = new AgentTask("working", movedOn, { layout });
      task.setTick(1);
      const line = task.render(60).map(stripAnsi).find((l) => l.includes("Here is what I found")) ?? "";
      assert.ok(!/[◐◓◑◒]/.test(line), `${layout}: expected no turning mark, got ${line}`);
    }
  });

  test("earlier narration is still shorthand under wrap, once the turn has settled", () => {
    const settled: DisplayItem[] = [
      { kind: "text", content: "First I looked around the repository at some length", complete: true },
      { kind: "text", content: "Done.", complete: true },
    ];
    const task = new AgentTask("completed", settled, { layout: "wrap", answerItem: settled[1] });
    const lines = task.render(60).map(stripAnsi);
    assert.ok(lines.some((l) => l.trim() === "◉ Done."), "the answer is bulleted");
    assert.ok(
      lines.some((l) => l.includes("First I looked around") && !l.includes("◉")),
      "the narration is not",
    );
  });

  test("the working line names the phase it is in", async () => {
    const { launchApp: launch, resetFakeCapsuleScripts: reset, scriptEvents: script } = await import(
      "./support/streamHarness.js"
    );
    const lineFor = async (events: unknown[]) => {
      reset();
      script(events as never);
      const { app } = await launch();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const appAny = app as any;
      appAny.handleSend("go");
      await new Promise((resolve) => setTimeout(resolve, 150));
      const line = (appAny.sessionScreen.render(72) as string[])
        .map(stripAnsi)
        .find((l: string) => WORKING_LINE.test(l)) ?? "";
      teardown(appAny);
      return line;
    };

    assert.match(await lineFor([]), /Thinking/, "deciding what to do is thinking");
    assert.match(
      await lineFor([{ type: "TaskArtifactUpdateEvent", taskId: "t1", artifact: { tool_name: "shell", content: "$ ls" }, final: false }]),
      /Thinking/,
      "a finished command leaves the model deciding what next",
    );
    assert.match(
      await lineFor([{ type: "TaskTextOutputEvent", taskId: "t1", text: "An answer", final: false }]),
      /Writing the answer/,
      "text coming back is the answer being written",
    );
  });
});

describe("the working line names the step in progress", () => {
  async function lineFor(events: unknown[]): Promise<string> {
    resetFakeCapsuleScripts();
    scriptEvents(events as never);
    const { app } = await launchApp();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    appAny.handleSend("go");
    await new Promise((resolve) => setTimeout(resolve, 150));
    const line = (appAny.sessionScreen.render(72) as string[])
      .map(stripAnsi)
      .find((l: string) => WORKING_LINE.test(l)) ?? "";
    teardown(appAny);
    assert.ok(!/working…|writing…/.test(line), `the old verbs are gone: ${line}`);
    return line;
  }

  test("S5 control: text alone only ever says it is writing the answer", async () => {
    for (const events of [
      [{ type: "TaskTextOutputEvent", taskId: "t1", text: "Here is ", final: false }],
      [
        { type: "TaskTextOutputEvent", taskId: "t1", text: "Here is ", final: false },
        { type: "TaskTextOutputEvent", taskId: "t1", text: "the answer.", final: true },
      ],
    ]) {
      const line = await lineFor(events);
      assert.match(line, /Writing the answer/, line);
      assert.doesNotMatch(line, /Reading|Running|Using|Searching|Editing|Waiting|Thinking/, line);
    }
  });

  test("S6: no events, then thinking, say Thinking with only the seconds before anything has come back", async () => {
    const quiet = await lineFor([]);
    assert.match(quiet, /Thinking \(\d+s\)$/, quiet);
    assert.ok(!quiet.includes("still thinking"), quiet);
    assert.match(await lineFor([{ type: "TaskThinkingOutputEvent", taskId: "t1", text: "hmm", final: false }]), /Thinking \(/);
  });

  test("S6: a call in flight shows its tool's bare phrase, and gives way to Thinking once answered", async () => {
    const started = [
      { type: "TaskToolCallStartedEvent", taskId: "t1", toolCallId: "c1", toolName: "tool-read" },
      { type: "TaskToolCallProgressEvent", taskId: "t1", toolCallId: "c1", inputBytes: 40 },
    ];
    assert.match(await lineFor(started), /Reading… \(\d+s\)$/);
    const answered = await lineFor([
      ...started,
      {
        type: "TaskArtifactUpdateEvent",
        taskId: "t1",
        artifact: { tool_name: "tool-read", content: '{"content":"x","total_lines":1}', tool_call_id: "c1" },
        final: false,
      },
    ]);
    assert.match(answered, /Thinking \(/, answered);
  });

  test("S6: a tool with no phrase reads Using <name>; text reports its tokens", async () => {
    assert.match(
      await lineFor([{ type: "TaskToolCallStartedEvent", taskId: "t1", toolCallId: "c1", toolName: "tool-x" }]),
      /Using tool-x \(/,
    );
    assert.match(
      await lineFor([{ type: "TaskTextOutputEvent", taskId: "t1", text: "An answer of some words", final: false }]),
      /Writing the answer \(\d+s · \d+ tokens\)$/,
    );
  });
});

describe("the glimmer on the working line", () => {
  const litIndex = (rendered: string): number => {
    const at = rendered.indexOf("\x1b[0m\x1b[38;5;250m");
    if (at === -1) return -1;
    return [...rendered.slice(0, at).replace(/\x1b\[[0-9;]*m/g, "")].length;
  };

  test("one character at a time, travelling right to left", async () => {
    const { glimmer } = await import("../src/screens/SessionScreen.js");
    const verb = "working…";
    const sweep = [...Array(verb.length)].map((_, t) => litIndex(glimmer(verb, t)));
    assert.deepEqual(sweep, [7, 6, 5, 4, 3, 2, 1, 0], "it starts at the end and walks back");
  });

  test("most of the cycle is the pause between passes", async () => {
    const { glimmer } = await import("../src/screens/SessionScreen.js");
    const verb = "working…";
    const period = verb.length + 16;
    const lit = [...Array(period)].filter((_, t) => litIndex(glimmer(verb, t)) >= 0).length;
    assert.equal(lit, verb.length);
    assert.ok(lit * 2 < period, "lit for less than half the cycle — a glimmer, not a crawl");
  });

  test("it changes nothing but the styling", async () => {
    const { glimmer } = await import("../src/screens/SessionScreen.js");
    for (const t of [0, 3, 7, 12]) {
      assert.equal(stripAnsi(glimmer("writing…", t)), "writing…");
    }
  });

  test("the dim the caller opened is restored after the lit character", async () => {
    const { glimmer } = await import("../src/screens/SessionScreen.js");
    // Without this the rest of the line would come back at full brightness.
    assert.match(glimmer("working…", 3), /\x1b\[38;5;250m.\x1b\[0m\x1b\[2m/);
  });
});

// ── A run of steps, as one line each and as one line for several ─────────────

type ToolItem = Extract<DisplayItem, { kind: "tool" }>;

function edit(count = 1): ToolItem {
  return { kind: "tool", source: "tool-edit", summary: `${count} edits`, fenceSource: undefined, outcome: undefined };
}

function ran(command: string): ToolItem {
  return { kind: "tool", source: "shell", summary: `$ ${command}`, fenceSource: undefined, outcome: undefined };
}

function outcome(over: Partial<ToolOutcome> = {}): ToolOutcome {
  return { isError: false, exitCode: null, durationMs: 2, truncated: false, toolCallId: "toolu_1", ...over };
}

/** Rendered rows with the blank ones kept — spacing is part of what is asserted. */
function rows(task: AgentTask, width = 60): string[] {
  return task.render(width).map(stripAnsi).map((l) => l.trimEnd());
}

describe("a run of identical steps", () => {
  test("the same call made several times over is one line saying how many", () => {
    const task = new AgentTask("completed", [edit(), edit(), edit(), edit()]);
    assert.deepEqual(rows(task), ["  \u00b7 Applied 1 edit \u00d74", ""]);
  });

  test("calls that differ keep their own lines, in the order they happened", () => {
    const task = new AgentTask("completed", [edit(), edit(), ran("cargo clean"), edit()]);
    assert.deepEqual(rows(task), [
      "  \u00b7 Applied 1 edit \u00d72",
      "  \u00b7 $ cargo clean",
      "  \u00b7 Applied 1 edit",
      "",
    ]);
  });

  test("a call with something to report is never folded into a count", () => {
    // The bracket is the point of that line; a count would swallow it.
    const failed: ToolItem = { ...edit(), outcome: outcome({ isError: true }) };
    const task = new AgentTask("completed", [edit(), failed, edit()]);
    assert.deepEqual(rows(task), [
      "  \u00b7 Applied 1 edit",
      "  \u00b7 Applied 1 edit [error, 2ms]",
      "  \u00b7 Applied 1 edit",
      "",
    ]);
  });

  test("the count survives a width too narrow for the label", () => {
    const long = "git status --short --untracked-files=all";
    const task = new AgentTask("completed", [ran(long), ran(long)]);
    const [line] = rows(task, 30);
    assert.ok(line.endsWith(" \u00d72"), `count kept: ${line}`);
    assert.ok(line.length <= 30, `within the width: ${line.length} columns`);
  });

  test("a run of one-line steps is not double-spaced", () => {
    const task = new AgentTask("completed", [edit(), ran("ls"), ran("pwd")]);
    assert.deepEqual(rows(task), ["  \u00b7 Applied 1 edit", "  \u00b7 $ ls", "  \u00b7 $ pwd", ""]);
  });

  test("a step taller than a line keeps the space around it", () => {
    const task = new AgentTask("completed", [ran("ls"), ran("cat x\nhello"), ran("pwd")]);
    assert.deepEqual(rows(task), [
      "  \u00b7 $ ls",
      "",
      "  \u00b7 $ cat x",
      "    hello",
      "",
      "  \u00b7 $ pwd",
      "",
    ]);
  });

  test("what the model said always keeps its own space", () => {
    const task = new AgentTask("completed", [
      { kind: "thinking", content: "Fixing the labels", complete: true },
      edit(),
      edit(),
    ]);
    assert.deepEqual(rows(task), ["  \u25cf Fixing the labels", "", "  \u00b7 Applied 1 edit \u00d72", ""]);
  });

  test("the run the model is still in is the one that pulses", () => {
    const task = new AgentTask("working", [edit(), edit()], { layout: "linear" });
    task.setTick(2 * PULSE_TICKS_PER_FRAME);
    assert.deepEqual(rows(task), ["  \u25cf Applied 1 edit \u00d72", ""]);
  });
});

describe("rendering the same items twice draws the same rows", () => {
  // SessionScreen renders a message once for its rows and once to find where its
  // fold lines landed. If the two disagreed on height, a click would open the
  // wrong run.
  const mixed: DisplayItem[] = [
    { kind: "thinking", content: "Working through it", complete: true },
    edit(), edit(), edit(),
    ran("git status"),
    { kind: "text", content: "Done.", complete: true },
  ];

  test("twice over, and at any tick", () => {
    const task = new AgentTask("completed", mixed);
    const first = task.render(60);
    assert.deepEqual(task.render(60), first);
    task.setTick(7);
    assert.equal(task.render(60).length, first.length, "the tick moves a marker, never a row");
  });
});

describe("chained shell commands fold and pack like single ones", () => {
  test("two identical chains fold into one step with the count on its first row", () => {
    const task = new AgentTask("completed", [ran("a && b"), ran("a && b")]);
    assert.deepEqual(rows(task), ["  \u00b7 $ a && \u00d72", "      b", ""]);
  });

  test("a chain between one-line steps has no blank rows around it", () => {
    const task = new AgentTask("completed", [ran("ls"), ran("a && b"), ran("pwd")]);
    assert.deepEqual(rows(task), ["  \u00b7 $ ls", "  \u00b7 $ a &&", "      b", "  \u00b7 $ pwd", ""]);
  });

  test("a chain with output keeps its space and never folds", () => {
    const task = new AgentTask("completed", [ran("ls"), ran("a && b\nhello"), ran("pwd")]);
    const out = rows(task);
    assert.deepEqual(out, ["  \u00b7 $ ls", "", "  \u00b7 $ a &&", "      b", "    hello", "", "  \u00b7 $ pwd", ""]);
    const twice = rows(new AgentTask("completed", [ran("a && b\nhello"), ran("a && b\nhello")]));
    assert.equal(twice.filter((l) => l.includes("\u00d7")).length, 0);
    assert.equal(twice.filter((l) => l.includes("hello")).length, 2);
  });

  test("different chains are two flush steps", () => {
    const task = new AgentTask("completed", [ran("a && b"), ran("a && c")]);
    assert.deepEqual(rows(task), ["  \u00b7 $ a &&", "      b", "  \u00b7 $ a &&", "      c", ""]);
  });

  test("a chain with an outcome bracket is not folded", () => {
    const failed = { ...ran("a && b"), outcome: outcome({ isError: true, exitCode: 1 }) };
    const task = new AgentTask("completed", [failed, failed]);
    assert.equal(rows(task).filter((l) => l.includes("\u00d72")).length, 0);
  });

  test("the same task renders the same lines twice, at any width", () => {
    const task = new AgentTask("completed", [ran("a && b"), ran("a && b"), ran("ls"), ran("c; d\nout")]);
    for (const width of [10, 30, 60]) {
      assert.deepEqual(task.render(width), task.render(width));
    }
  });
});
