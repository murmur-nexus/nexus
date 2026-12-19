// Every transcript entry is wrapped to the terminal width before it is
// committed, so the TUI's edge clamp — a last guard — never cuts a row.
import { test } from "node:test";
import assert from "node:assert/strict";

import { SessionScreen, renderCapsuleHeader } from "../src/screens/SessionScreen.js";
import { TUI, RESIZE_SETTLE_MS, visibleWidth } from "../src/tui/index.js";
import type { Terminal } from "../src/tui/terminal.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import type { Message } from "../src/state.js";

const WIDTH = 30;

class StubTerminal {
  width = WIDTH;
  height = 24;
  onResize?: () => void;
  write(): void {}
  start(onResize: () => void): void { this.onResize = onResize; }
  stop(): void {}
  addInputHandler(): void {}
}

const LONG = "a sentence far wider than thirty columns, with a /long/path/to/some-file_name.ts in it";

const ANSWER = [
  "A long paragraph of the answer that goes on well past the thirty columns this terminal has.",
  "",
  "```ts",
  "const aVeryLongIdentifierName = someFunction(argumentNumberOne, argumentNumberTwo);",
  "```",
  "",
  "| column one | column two |",
  "| --- | --- |",
  "| a cell wider than the terminal | another cell that is also too wide |",
].join("\n");

function history(tui: TUI): string[] {
  return (tui as unknown as { history: string[] }).history;
}

/** Commits one entry of every kind, each far wider than the terminal. */
function commitEverything(screen: SessionScreen): void {
  screen.setCapsule({ name: "a-capsule-with-a-name-longer-than-the-box", version: "1.0.0", sessionId: "s", pid: 1 } as never);
  screen.showSystemMessage(LONG);
  screen.showRefusal(`Capsule would not accept the message: ${LONG}`);
  screen.showResidue([
    { kind: "detached_shell", workId: "w1", binary: "npm", command: `npm run dev -- ${LONG}`, startedAtMs: 0 },
    {
      kind: "delegation",
      capsule: "an-extremely-long-delegated-capsule-name-that-overflows",
      version: "1.2.3",
      childSessionId: "ses_0123456789abcdef0123456789abcdef",
    },
  ] as never);
  screen.showResidueUnsupported();
  screen.showWarning("A warning title wider than the terminal", LONG);

  const user: Message = { id: "u1", role: "user", text: LONG };
  screen.addSettledMessage(user);
  const failed: Message = {
    id: "a1",
    role: "agent",
    taskId: "t1",
    finalState: "failed",
    reason: `error[E-RUN-033]: the harness turn failed: ${LONG}`,
    items: [],
  };
  screen.addSettledMessage(failed);
  const completed: Message = {
    id: "a2",
    role: "agent",
    taskId: "t2",
    finalState: "completed",
    items: [
      { kind: "thinking", content: LONG, complete: true },
      { kind: "tool", source: "shell", summary: "$ ls", fenceSource: undefined, outcome: undefined },
      { kind: "text", content: ANSWER, complete: true },
    ],
  };
  screen.addSettledMessage(completed);
}

function assertWithin(tui: TUI, width: number): void {
  const rows = history(tui);
  assert.ok(rows.length > 20);
  for (const row of rows) assert.ok(visibleWidth(row) <= width, JSON.stringify(row));
  assert.equal(tui.clampedRows, 0);
}

for (const thinkingLayout of ["linear", "wrap"] as const) {
  test(`no committed row is wider than the terminal (${thinkingLayout} layout)`, () => {
    const tui = new TUI(new StubTerminal() as unknown as Terminal);
    tui.start();
    try {
      const screen = new SessionScreen(tui, "/p/a/longer/working/directory/than/fits", { kind: "remote" });
      screen.setConfig({ ...DEFAULT_CONFIG, thinkingLayout });
      commitEverything(screen);
      assertWithin(tui, WIDTH);
    } finally {
      tui.stop();
    }
  });
}

test("laid out again at a narrower width, every entry wraps to it and none is cut", async () => {
  const stub = new StubTerminal();
  stub.width = 80;
  const tui = new TUI(stub as unknown as Terminal);
  tui.start();
  try {
    const screen = new SessionScreen(tui, "/p/a/longer/working/directory/than/fits", { kind: "remote" });
    tui.addChild(screen);
    tui.onWidthChange = () => screen.reflow();
    commitEverything(screen);
    assertWithin(tui, 80);
    stub.width = WIDTH;
    stub.onResize!();
    await new Promise((resolve) => setTimeout(resolve, RESIZE_SETTLE_MS + 50));
    assertWithin(tui, WIDTH);
  } finally {
    tui.stop();
  }
});

test("a long name and working directory wrap inside the capsule header's box", () => {
  const capsule = {
    name: "an-extremely-long-capsule-name-for-the-header",
    version: "10.20.30",
    inferenceDriverArtifact: "murmur/driver-openai",
    inferenceModel: "a-model-with-a-long-name",
    inferenceEffort: undefined,
    inferenceThinking: undefined,
  };
  const rows = renderCapsuleHeader(
    capsule as never,
    "/a/very/long/working/directory/path/that/goes/on",
    { kind: "remote" } as never,
    WIDTH,
  );
  for (const row of rows) assert.ok(visibleWidth(row) <= WIDTH, JSON.stringify(row));
  const top = rows.findIndex((r) => r.startsWith("╭"));
  const bottom = rows.findIndex((r) => r.startsWith("╰"));
  assert.ok(top >= 0 && bottom > top + 1);
  const width = visibleWidth(rows[top]);
  for (const row of rows.slice(top + 1, bottom)) {
    assert.ok(row.startsWith("│") && row.endsWith("│"), JSON.stringify(row));
    assert.equal(visibleWidth(row), width, "the box stays rectangular");
  }
});

test("the header keeps its row count on every frame of the mark", () => {
  const capsule = { name: "a-capsule-name-long-enough-to-wrap-here", version: "1.0.0" };
  const counts = new Set(
    ["θ", "∞", "◐", "◓"].map(
      (mark) => renderCapsuleHeader(capsule as never, "/p/a/longer/workdir", { kind: "remote" } as never, WIDTH, undefined, mark).length,
    ),
  );
  assert.equal(counts.size, 1);
});
