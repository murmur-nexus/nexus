import { test } from "node:test";
import assert from "node:assert/strict";

import { TUI } from "../src/tui/tui.js";
import type { Terminal, InputHandler } from "../src/tui/terminal.js";
import type { KeyEvent } from "../src/tui/keys.js";
import { visibleWidth } from "../src/tui/utils.js";
import { InstallPromptScreen } from "../src/screens/InstallPromptScreen.js";
import type { InstallRunOptions, InstallRunResult } from "../src/installRunner.js";

const UNREACHABLE_LINE = "The artifact registry could not be reached. Check the network connection, then run nexus again.";

class StubTerminal {
  width = 80;
  height = 24;
  writes: string[] = [];
  write(data: string): void { this.writes.push(data); }
  start(_onResize: () => void): void {}
  stop(): void {}
  addInputHandler(_handler?: InputHandler): void {}
}

function key(k: string): KeyEvent {
  return { raw: k, key: k, ctrl: false, shift: false, alt: false };
}

function setup(runInstall?: (options: InstallRunOptions) => Promise<InstallRunResult>) {
  const term = new StubTerminal();
  const tui = new TUI(term as unknown as Terminal);

  let handler: InputHandler | undefined;
  const originalAdd = tui.addInputListener.bind(tui);
  tui.addInputListener = (h: InputHandler) => {
    handler = h;
    originalAdd(h);
  };

  const onInstalledCalls: void[] = [];
  const screen = new InstallPromptScreen(tui, {
    artifacts: ["murmur/tool-editor@0.2.0", "murmur/driver-anthropic@0.4.0"],
    instruction: "mur install",
    cwd: "/work/project",
    onInstalled: () => { onInstalledCalls.push(undefined); },
    runInstall,
  });

  return {
    tui,
    screen,
    press: (k: string) => handler!(key(k)),
    onInstalledCalls,
  };
}

test("prompt screen shows both choices with Quit as the current selection", () => {
  const { screen } = setup();
  const joined = screen.render(80).join("\n");
  assert.ok(joined.includes("Install now"));
  assert.ok(/›\s*Quit/.test(joined));
  assert.ok(!/›\s*Install now/.test(joined));
  assert.ok(joined.includes("mur install"));
});

test("bare Enter on the default Quit selection exits without running install", (t) => {
  const exitCalls: (number | undefined)[] = [];
  t.mock.method(process, "exit", ((code?: number) => { exitCalls.push(code); }) as never);

  let runInstallCalled = false;
  const { press } = setup(async () => {
    runInstallCalled = true;
    return { code: 0, signal: null };
  });

  press("enter");

  assert.deepEqual(exitCalls, [1]);
  assert.equal(runInstallCalled, false);
});

test("the instruction line stays in the rendered output right up until Quit exits", (t) => {
  t.mock.method(process, "exit", (() => {}) as never);
  const { screen, press } = setup();

  assert.ok(screen.render(80).join("\n").includes("mur install"));
  press("enter");
  // process.exit is mocked (a no-op here), so render() still reflects pre-exit state.
  assert.ok(screen.render(80).join("\n").includes("mur install"));
});

test("selecting Install now runs mur install, streams output live, and continues on success", async (t) => {
  t.mock.method(process, "exit", (() => { throw new Error("should not exit on success"); }) as never);

  let resolveRun!: (result: InstallRunResult) => void;
  const runOptionsCalls: InstallRunOptions[] = [];
  const { screen, press, onInstalledCalls } = setup((options) => {
    runOptionsCalls.push(options);
    options.onOutput("fetching murmur/tool-editor@0.2.0\n");
    return new Promise((resolve) => { resolveRun = resolve; });
  });

  // Move selection from the default (Quit) to Install now, then confirm.
  press("up");
  press("enter");

  assert.equal(runOptionsCalls.length, 1);
  assert.equal(runOptionsCalls[0].cwd, "/work/project");
  let joined = screen.render(80).join("\n");
  assert.ok(joined.includes("fetching murmur/tool-editor@0.2.0"));
  assert.equal(onInstalledCalls.length, 0);

  resolveRun({ code: 0, signal: null });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(onInstalledCalls.length, 1);
});

test("a failed install keeps its streamed output visible, never continues, and a later key exits", async (t) => {
  const exitCalls: (number | undefined)[] = [];
  t.mock.method(process, "exit", ((code?: number) => { exitCalls.push(code); }) as never);

  const { screen, press, onInstalledCalls } = setup(async (options) => {
    options.onOutput("resolving dependencies\n");
    options.onOutput("error: registry unreachable\n");
    return { code: 1, signal: null };
  });

  press("up"); // select Install now
  press("enter"); // confirm

  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  const joined = screen.render(80).join("\n");
  assert.ok(joined.includes("resolving dependencies"));
  assert.ok(joined.includes("error: registry unreachable"));
  assert.ok(joined.toLowerCase().includes("failed"));
  assert.equal(onInstalledCalls.length, 0);
  assert.deepEqual(exitCalls, []);

  press("enter");
  assert.deepEqual(exitCalls, [1]);
});

test("a rate-limited install answers the 403 with the token to export", async (t) => {
  t.mock.method(process, "exit", (() => {}) as never);

  const term = new StubTerminal();
  const tui = new TUI(term as unknown as Terminal);
  let handler: InputHandler | undefined;
  const originalAdd = tui.addInputListener.bind(tui);
  tui.addInputListener = (h: InputHandler) => { handler = h; originalAdd(h); };

  const screen = new InstallPromptScreen(tui, {
    artifacts: ["murmur/hook-diff-summary@0.7.0"],
    instruction: "mur install",
    cwd: "/work/project",
    onInstalled: () => { throw new Error("should not continue after a failed install"); },
    env: {},
    runInstall: async (options) => {
      options.onOutput(" murmur/hook-diff-summary@0.7.0\n");
      options.onOutput(
        '    error[E-REG-001]: could not resolve \'murmur/hook-diff-summary\'\n' +
        '      github:murmur-nexus/murmur-artifacts — HTTP 403: {"message":"API rate limit exceeded for 181.63.26.88."}\n',
      );
      return { code: 1, signal: null };
    },
  });

  handler!(key("up"));   // select Install now
  handler!(key("enter"));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  const joined = screen.render(80).join("\n");
  // The raw `mur` diagnostic stays visible above the diagnosis.
  assert.ok(joined.includes("E-REG-001"));
  assert.ok(joined.includes("GitHub rate limit reached"));
  assert.ok(joined.includes("export GITHUB_TOKEN="));
  assert.ok(!joined.includes(UNREACHABLE_LINE));
});

test("a failure that is not a rate limit gets no GitHub guidance", async (t) => {
  t.mock.method(process, "exit", (() => {}) as never);

  const { screen, press } = setup(async (options) => {
    options.onOutput("error: registry unreachable\n");
    return { code: 1, signal: null };
  });

  press("up");
  press("enter");
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  const joined = screen.render(80).join("\n");
  assert.ok(joined.includes("Install failed."));
  assert.ok(!joined.includes("GitHub rate limit reached"));
  assert.ok(!joined.includes(UNREACHABLE_LINE));
});

test("an install whose registry did not answer says so right after Install failed.", async (t) => {
  t.mock.method(process, "exit", (() => {}) as never);

  const { screen, press } = setup(async (options) => {
    options.onOutput(
      "error[E-REG-006]: could not look up murmur/tool-github: github:murmur-nexus/murmur-artifacts did not answer — request failed: io: Connection refused\n" +
        "  hint: the source's answer is shown above; fix the source or its credentials and retry\n",
    );
    return { code: 1, signal: null };
  });

  press("up");
  press("enter");
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  const rows = screen.render(200);
  const failedAt = rows.indexOf("\x1b[31mInstall failed.\x1b[0m");
  assert.ok(failedAt >= 0);
  assert.equal(rows[failedAt + 1], UNREACHABLE_LINE);
  assert.ok(!rows.join("\n").includes("GitHub rate limit reached"));

  // Narrower than the line, it wraps rather than overflowing.
  const narrow = screen.render(40);
  const narrowAt = narrow.indexOf("\x1b[31mInstall failed.\x1b[0m");
  const wrapped = narrow.slice(narrowAt + 1, narrow.indexOf("", narrowAt));
  for (const row of wrapped) assert.ok(visibleWidth(row) <= 40, JSON.stringify(row));
  assert.equal(wrapped.map((row) => row.trim()).join(" "), UNREACHABLE_LINE);
});

test("launch warnings render in the prompt, running and failed phases, within width", async (t) => {
  t.mock.method(process, "exit", (() => {}) as never);
  let resolveRun!: (result: InstallRunResult) => void;
  const term = new StubTerminal();
  const tui = new TUI(term as unknown as Terminal);
  let handler!: InputHandler;
  const originalAdd = tui.addInputListener.bind(tui);
  tui.addInputListener = (h: InputHandler) => { handler = h; originalAdd(h); };
  const screen = new InstallPromptScreen(tui, {
    artifacts: ["murmur/tool-editor@0.2.0"],
    instruction: "mur install",
    cwd: "/work/project",
    onInstalled: () => {},
    warnings: [{ title: "Heads up", detail: "detail ".repeat(20) }],
    runInstall: () => new Promise((resolve) => { resolveRun = resolve; }),
  });

  const check = (): void => {
    const rows = screen.render(40);
    for (const row of rows) assert.ok(visibleWidth(row) <= 40, JSON.stringify(row));
    assert.ok(rows.join("\n").includes("Heads up"));
  };

  check();
  handler(key("up"));
  handler(key("enter"));
  check();
  resolveRun({ code: 1, signal: null });
  await new Promise((r) => setImmediate(r));
  check();
});
