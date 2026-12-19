// Prompt history through a real App: a send in a launched session and a steered send
// in a watch window are saved, under the project the window was opened from and never
// under the member's folder; watching saves nothing; an App with no history writes
// nothing. Keys go to the TUI's focused component, as a terminal's would.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  launchApp,
  resetFakeCapsuleScripts,
  getStreamedPayloads,
} from "./support/streamHarness.js";
import { PromptHistory, promptHistoryPath } from "../src/promptHistory.js";
import { parseKey } from "../src/tui/keys.js";
import { attachTarget } from "../src/capsuleRegistry.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";

const FRM = formationId("a");
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let apps: any[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) {
    if (app.opts.watch) app.detach({ kind: "detached" });
    else {
      app.sessionScreen?.clearLiveTask();
      if (app.aliveTimer) clearInterval(app.aliveTimer);
    }
  }
});

function store(): { file: string; project: string; history: PromptHistory } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-apphist-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-apphist-project-"));
  const file = path.join(dir, ".murmur", "nexus-prompt-history.json");
  return { file, project, history: new PromptHistory(project, file) };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function typeAndSend(tui: any, text: string): void {
  for (const ch of text) tui.focusedComponent.handleInput(parseKey(ch));
  tui.focusedComponent.handleInput(parseKey("\r"));
}

function watchOptions(memberWorkdir: string) {
  return {
    watch: {
      target: attachTarget(capsuleRecord({ sessionId: "ses_worker", url: "127.0.0.1:40999", formationId: FRM, formationMember: "worker" })),
      member: "worker",
      formationId: FRM,
      workdir: memberWorkdir,
      onDetach: () => {},
    },
  };
}

describe("a launched session", () => {
  test("a prompt sent from the input is recorded", async () => {
    resetFakeCapsuleScripts();
    const { file, history } = store();
    const { app, tui } = await launchApp({ promptHistory: history });
    apps.push(app);
    typeAndSend(tui, "hello there");
    await wait(50);
    assert.deepEqual(getStreamedPayloads().length, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).projects[history.project], ["hello there"]);
    assert.deepEqual(history.entries(), ["hello there"]);
  });

  test("an App with no promptHistory writes no file, not even under its home", async () => {
    resetFakeCapsuleScripts();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-apphist-home-"));
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const { app, tui } = await launchApp();
      apps.push(app);
      typeAndSend(tui, "hello there");
      await wait(50);
      assert.equal(getStreamedPayloads().length, 1);
      assert.equal(fs.existsSync(promptHistoryPath(home)), false);
    } finally {
      process.env.HOME = savedHome;
    }
  });
});

describe("a watch window", () => {
  test("a steered message is recorded under the project folder, and the member's workdir is not in the file", async () => {
    resetFakeCapsuleScripts();
    const { file, history } = store();
    const memberWorkdir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-apphist-member-"));
    const { app, tui } = await launchApp({ ...watchOptions(memberWorkdir), promptHistory: history });
    apps.push(app);
    await wait(100);

    app.sessionScreen.onSteerRequested();
    app.sessionScreen.onSteerConfirmed();
    typeAndSend(tui, "please stop after this step");
    await wait(100);

    assert.equal(getStreamedPayloads().length, 1);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(Object.keys(saved.projects), [history.project]);
    assert.deepEqual(saved.projects[history.project], ["please stop after this step"]);
    assert.ok(!fs.readFileSync(file, "utf8").includes(memberWorkdir));
    assert.ok(!fs.readFileSync(file, "utf8").includes(fs.realpathSync(memberWorkdir)));
    assert.deepEqual(fs.readdirSync(memberWorkdir), []);
  });

  test("watching without steering records nothing", async () => {
    resetFakeCapsuleScripts();
    const { file, history } = store();
    const memberWorkdir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-apphist-member-"));
    const { app, tui } = await launchApp({ ...watchOptions(memberWorkdir), promptHistory: history });
    apps.push(app);
    await wait(100);

    // `a` is not the steer key, so the watch line keeps watching; Enter sends nothing.
    typeAndSend(tui, "a");
    await wait(100);

    assert.deepEqual(getStreamedPayloads(), []);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(history.entries(), []);
  });
});
