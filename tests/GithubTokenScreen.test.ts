import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { TUI } from "../src/tui/tui.js";
import type { Terminal, InputHandler } from "../src/tui/terminal.js";
import type { KeyEvent } from "../src/tui/keys.js";
import { GithubTokenScreen } from "../src/screens/GithubTokenScreen.js";
import type { GithubTokenScreenPaths } from "../src/screens/GithubTokenScreen.js";
import type { PreflightResult, GithubTokenCheckOptions } from "../src/preflight.js";
import { reconcileGithubTool } from "../src/manifestGithubTool.js";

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

const PATHS: GithubTokenScreenPaths = {
  manifestPath: "/work/project/murmur.yaml",
  instructionsPath: "/work/project/instructions.md",
  lockPath: "/work/project/murmur.lock",
};

function setup(opts: {
  checkGithubToken?: (opts: GithubTokenCheckOptions) => PreflightResult;
  applyRemoval?: (paths: GithubTokenScreenPaths) => void;
} = {}) {
  const term = new StubTerminal();
  const tui = new TUI(term as unknown as Terminal);

  let handler: InputHandler | undefined;
  const originalAdd = tui.addInputListener.bind(tui);
  tui.addInputListener = (h: InputHandler) => {
    handler = h;
    originalAdd(h);
  };

  const resolvedCalls: void[] = [];
  const removedCalls: void[] = [];
  const screen = new GithubTokenScreen(tui, {
    paths: PATHS,
    reason: "GITHUB_TOKEN is not set; this capsule's tool-github needs it to launch.",
    hint: "some hint",
    onResolved: () => { resolvedCalls.push(undefined); },
    onRemoved: () => { removedCalls.push(undefined); },
    checkGithubToken: opts.checkGithubToken,
    applyRemoval: opts.applyRemoval,
  });

  return {
    tui,
    screen,
    press: (k: string) => handler!(key(k)),
    resolvedCalls,
    removedCalls,
  };
}

test("renders the reason and hint, with Check again as the default selection", () => {
  const { screen } = setup();
  const joined = screen.render(80).join("\n");
  assert.ok(joined.includes("GITHUB_TOKEN is not set"));
  assert.ok(joined.includes("some hint"));
  assert.ok(/›\s*Check again/.test(joined));
  assert.ok(!/›\s*Remove the GitHub tool/.test(joined));
});

test("bare Enter re-checks by default; success invokes the resolved callback", () => {
  const { press, resolvedCalls } = setup({
    checkGithubToken: () => ({ ok: true }),
  });
  press("enter");
  assert.equal(resolvedCalls.length, 1);
});

test("a failing re-check re-renders the same choice screen without resolving", () => {
  const { screen, press, resolvedCalls } = setup({
    checkGithubToken: () => ({ ok: false, reason: "still not set", hint: "try again" }),
  });
  press("enter");
  assert.equal(resolvedCalls.length, 0);
  const joined = screen.render(80).join("\n");
  assert.ok(joined.includes("still not set"));
  assert.ok(joined.includes("try again"));
});

test("selecting Remove enters confirmation, defaulting to No, and No goes back to the choice screen", () => {
  const { screen, press, removedCalls } = setup();
  press("down"); // move to "Remove the GitHub tool"
  press("enter"); // enter confirm phase

  let joined = screen.render(80).join("\n");
  assert.ok(joined.includes("Remove the GitHub tool from this capsule?"));
  assert.ok(/›\s*No/.test(joined));

  press("enter"); // confirm "No"
  assert.equal(removedCalls.length, 0);
  joined = screen.render(80).join("\n");
  assert.ok(!joined.includes("Remove the GitHub tool from this capsule?"), "should be back at the two-choice screen");
  assert.ok(joined.includes("Check again") && joined.includes("Remove the GitHub tool"));
});

test("Yes removes the entry via applyRemoval and invokes the removed callback", () => {
  const removalCalls: GithubTokenScreenPaths[] = [];
  const { press, removedCalls } = setup({
    applyRemoval: (paths) => { removalCalls.push(paths); },
  });

  press("down"); // select Remove
  press("enter"); // confirm phase, default No
  press("down"); // move to Yes
  press("enter"); // confirm Yes

  assert.equal(removalCalls.length, 1);
  assert.deepEqual(removalCalls[0], PATHS);
  assert.equal(removedCalls.length, 1);
});

test("quitting with escape from the choice screen leaves everything untouched", (t) => {
  const exitCalls: (number | undefined)[] = [];
  t.mock.method(process, "exit", ((code?: number) => { exitCalls.push(code); }) as never);

  const removalCalls: GithubTokenScreenPaths[] = [];
  const { press, resolvedCalls, removedCalls } = setup({
    applyRemoval: (paths) => { removalCalls.push(paths); },
  });

  press("escape");

  assert.deepEqual(exitCalls, [1]);
  assert.equal(resolvedCalls.length, 0);
  assert.equal(removedCalls.length, 0);
  assert.equal(removalCalls.length, 0);
});

test("quitting with escape from the confirm screen also leaves everything untouched", (t) => {
  const exitCalls: (number | undefined)[] = [];
  t.mock.method(process, "exit", ((code?: number) => { exitCalls.push(code); }) as never);

  const removalCalls: GithubTokenScreenPaths[] = [];
  const { press, removedCalls } = setup({
    applyRemoval: (paths) => { removalCalls.push(paths); },
  });

  press("down"); // select Remove
  press("enter"); // confirm phase
  press("escape");

  assert.deepEqual(exitCalls, [1]);
  assert.equal(removedCalls.length, 0);
  assert.equal(removalCalls.length, 0);
});

test("the default removal takes the murmur/tool-github entry, section and lock entry out of the files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-gh-remove-"));
  const paths: GithubTokenScreenPaths = {
    manifestPath: path.join(dir, "murmur.yaml"),
    instructionsPath: path.join(dir, "instructions.md"),
    lockPath: path.join(dir, "murmur.lock"),
  };
  const manifestBefore = `name: t\nartifacts:\n  - name: murmur/tool-editor\n    version: "0.6.0"\n\ncapabilities:\n  fs: {}\n`;
  const instructionsBefore = "# Instructions\n\n## Model\n\nBe brief.\n";
  const lockBefore = "lock_version: 3\nartifacts:\n- name: murmur/tool-editor\n  resolved_version: 0.6.0\n";
  const added = reconcileGithubTool({
    manifestText: manifestBefore,
    instructionsText: instructionsBefore,
    repo: { owner: "acme", name: "widgets" },
    tokenResolves: true,
    version: "0.2.0",
  });
  assert.ok(added.manifestText.includes("  - name: murmur/tool-github\n"));
  assert.ok(added.instructionsText.includes("## Pushing and opening pull requests\n"));
  fs.writeFileSync(paths.manifestPath, added.manifestText);
  fs.writeFileSync(paths.instructionsPath, added.instructionsText);
  fs.writeFileSync(paths.lockPath, `${lockBefore}- name: murmur/tool-github\n  resolved_version: 0.2.0\n  sha256:\n    any: abc\n`);

  const term = new StubTerminal();
  const tui = new TUI(term as unknown as Terminal);
  let handler: InputHandler | undefined;
  const originalAdd = tui.addInputListener.bind(tui);
  tui.addInputListener = (h: InputHandler) => { handler = h; originalAdd(h); };
  let removed = 0;
  new GithubTokenScreen(tui, {
    paths,
    reason: "GITHUB_TOKEN is not set; this capsule's tool-github needs it to launch.",
    hint: "some hint",
    onResolved: () => {},
    onRemoved: () => { removed++; },
  });

  for (const k of ["down", "enter", "down", "enter"]) handler!(key(k)); // Remove, then Yes

  assert.equal(removed, 1);
  assert.equal(fs.readFileSync(paths.manifestPath, "utf8"), manifestBefore);
  assert.equal(fs.readFileSync(paths.instructionsPath, "utf8"), instructionsBefore);
  assert.equal(fs.readFileSync(paths.lockPath, "utf8"), lockBefore);
});
