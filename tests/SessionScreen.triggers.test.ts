// S9 in the live frame: the trigger strip sits after the quota line and before the
// input, draws nothing with no live trigger, and a check commits nothing.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { SessionScreen } from "../src/screens/SessionScreen.js";
import { TUI, stripAnsi, visibleWidth } from "../src/tui/index.js";
import type { KeyEvent } from "../src/tui/index.js";
import type { Terminal } from "../src/tui/terminal.js";
import { TriggerSet } from "../src/triggers/runner.js";
import { TriggerConsole } from "../src/triggers/console.js";
import { FakeClock, fakeDeps, scriptedRunner } from "./support/triggers.js";

class StubTerminal {
  width = 80;
  height = 24;
  write(): void {}
  start(): void {}
  stop(): void {}
  addInputHandler(): void {}
}

const CAPSULE = { name: "local/stub", version: "1.0.0", sessionId: "0123456789abcdef", pid: 4242 };

function setup() {
  const tui = new TUI(new StubTerminal() as unknown as Terminal);
  tui.start();
  const screen = new SessionScreen(tui, "/tmp", { kind: "remote" });
  tui.addChild(screen);
  screen.setCapsule(CAPSULE as never);
  const clock = new FakeClock(Date.now());
  const runner = scriptedRunner(clock, () => ({ exit: 1, output: "missing" }));
  const set = new TriggerSet(fakeDeps(clock, runner.runCheck));
  const console = new TriggerConsole(
    set,
    {
      setTriggers: (r) => screen.setTriggers(r),
      showLines: (render) => screen.showLines(render),
      showSystemMessage: (text) => screen.showSystemMessage(text),
      showWarning: (title, detail) => screen.showWarning(title, detail),
      requestRender: () => tui.requestRender(),
    },
    { cwd: "/tmp", now: clock.now },
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const history = (): string[] => (tui as any).history as string[];
  return { tui, screen, clock, console, history };
}

describe("the trigger strip in the session frame", () => {
  test("no live trigger: the frame has no strip row", () => {
    const { tui, screen } = setup();
    try {
      assert.ok(!screen.render(80).map(stripAnsi).some((r) => r.includes("⧖")));
    } finally {
      tui.stop();
    }
  });

  test("the strip sits after the quota line and before the input rows; checks commit nothing", async () => {
    const { tui, screen, clock, console, history } = setup();
    try {
      screen.applyQuotaReport([{ name: "five-hour", used: 0.28, windowMinutes: 300 }]);
      console.run({ text: "add --every 5s --label 'wait for /tmp/done' -- test -f /tmp/done" }, "person");
      const before = history().length;
      await clock.advance(10_000);
      assert.equal(history().length, before, "three checks, no transcript row");

      const frame = screen.render(80).map(stripAnsi);
      const quota = frame.findIndex((r) => /5h 28%/.test(r));
      const strip = frame.findIndex((r) => r.includes("⧖ t1 wait for /tmp/done"));
      const input = frame.findIndex((r) => r.startsWith("  › "));
      assert.ok(quota >= 0 && strip > quota && input > strip, frame.join("\n"));
      assert.match(frame[strip], /every 5s · ends \S+ · 3 checks · last exit 1/);
      for (const row of screen.render(80)) assert.ok(visibleWidth(row) <= 80);

      console.run({ text: "cancel t1 --yes" }, "person");
      assert.ok(!screen.render(80).map(stripAnsi).some((r) => r.includes("⧖")), "a cancelled trigger leaves the strip");
    } finally {
      console.stop();
      tui.stop();
    }
  });

  test("showLines commits rows drawn at the current width", () => {
    const { tui, screen, history } = setup();
    try {
      const before = history().length;
      screen.showLines((w) => [`width ${w}`]);
      assert.deepEqual(history().slice(before), ["width 80"]);
    } finally {
      tui.stop();
    }
  });
});

const key = (k: string, mods: Partial<KeyEvent> = {}): KeyEvent => ({ raw: k, key: k, ctrl: false, shift: false, alt: false, ...mods });
const QUESTION = "Cancel X? y to cancel · any other key to keep it waiting";

describe("S17: a one-key question in the input's place", () => {
  function asking() {
    const s = setup();
    const answers: boolean[] = [];
    s.screen.askKey(QUESTION, (yes) => answers.push(yes));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const press = (event: KeyEvent) => (s.tui.focus as any).handleInput(event) as { consume: boolean } | void;
    return { ...s, answers, press };
  }

  test("(a) drawn after the strip in the input's place, within the width; y answers yes and gives the input back", async () => {
    const { tui, screen, console, answers, press } = asking();
    try {
      console.run({ text: "add --every 5s --label waiting -- false" }, "person");
      const frame = screen.render(60).map(stripAnsi);
      const strip = frame.findIndex((r) => r.includes("⧖ t1 waiting"));
      const question = frame.findIndex((r) => r.includes("Cancel X?"));
      assert.ok(strip >= 0 && question > strip, frame.join("\n"));
      assert.ok(frame.join(" ").replace(/\s+/g, " ").includes(QUESTION), frame.join("\n"));
      assert.ok(!frame.some((r) => r.startsWith("  › ")), "the input's rows are not drawn");
      for (const row of screen.render(60)) assert.ok(visibleWidth(row) <= 60, row);

      assert.deepEqual(press(key("y")), { consume: true });
      assert.deepEqual(answers, [true]);
      assert.equal(screen.promptTakesQuit(), true, "the input has the focus again, in its mode");
      const after = screen.render(60).map(stripAnsi);
      assert.ok(after.some((r) => r.startsWith("  › ")), after.join("\n"));
      assert.ok(!after.some((r) => r.includes("Cancel X?")));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      assert.equal((screen as any).inputArea.value, "");
    } finally {
      console.stop();
      tui.stop();
    }
  });

  test("(b) n answers no; (c) Ctrl+Y answers no", () => {
    for (const event of [key("n"), key("y", { ctrl: true }), key("y", { alt: true }), key("y", { super: true }), key("enter")]) {
      const { tui, answers, press, screen } = asking();
      try {
        assert.deepEqual(press(event), { consume: true });
        assert.deepEqual(answers, [false], JSON.stringify(event));
        assert.ok(!screen.render(60).map(stripAnsi).some((r) => r.includes("Cancel X?")));
      } finally {
        tui.stop();
      }
    }
  });

  test("(d) an input-required panel opening takes the slot and answers no", () => {
    const { tui, screen, answers } = asking();
    try {
      screen.showInputRequired("name?");
      assert.deepEqual(answers, [false]);
      const frame = screen.render(60).map(stripAnsi);
      assert.ok(frame.some((r) => r.includes("agent is waiting for your input")), frame.join("\n"));
      assert.ok(!frame.some((r) => r.includes("Cancel X?")));
    } finally {
      tui.stop();
    }
  });

  test("(e) a second question answers the first no, and is drawn", () => {
    const { tui, screen, answers, press } = asking();
    const second: boolean[] = [];
    try {
      screen.askKey("Second? y to cancel · any other key to keep it waiting", (yes) => second.push(yes));
      assert.deepEqual(answers, [false]);
      const frame = screen.render(60).map(stripAnsi);
      assert.ok(frame.some((r) => r.includes("Second?")) && !frame.some((r) => r.includes("Cancel X?")), frame.join("\n"));
      press(key("y"));
      assert.deepEqual(second, [true]);
      assert.deepEqual(answers, [false], "the first is answered once");
      assert.equal(screen.promptTakesQuit(), true, "the focus is the input's again, not the first question's");
    } finally {
      tui.stop();
    }
  });

  test("(f) a mouse event is no answer: it passes on unconsumed", () => {
    const { tui, screen, answers, press } = asking();
    try {
      const result = press(key("mouse", { mouse: { kind: "press", button: 0, x: 3, y: 4 } }));
      assert.deepEqual(result, { consume: false });
      assert.deepEqual(answers, []);
      assert.ok(screen.render(60).map(stripAnsi).some((r) => r.includes("Cancel X?")));
    } finally {
      tui.stop();
    }
  });

  test("the input's mode comes back as it was, or as it was set while the question was open", () => {
    const { tui, screen, press } = asking();
    try {
      screen.setInputMode("working");
      press(key("x"));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      assert.equal((screen as any).inputArea.getMode(), "working");
    } finally {
      tui.stop();
    }
  });
});
