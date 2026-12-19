// A skill typed as `/name args` is sent to the capsule: copied into the work folder
// when this window launched the capsule, body-only otherwise, `!` lines never run,
// and one compact row in the transcript. The dispatch itself knows no kind.
import { test, describe, mock } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";

import {
  launchApp,
  resetFakeCapsuleScripts,
  scriptEvents,
  scriptWatchEvent,
  getStreamedPayloads,
  type FakeEvent,
} from "./support/streamHarness.js";
import { SlashRegistry, builtinSlashProvider } from "../src/components/commandRegistry.js";
import type { SlashProvider } from "../src/components/commandRegistry.js";
import { folderSkillsProvider } from "../src/folderSkills.js";
import { DEFAULT_CONFIG } from "../src/config.js";

const NOT_HERE_NOTE =
  "The skill's other files were not available to the capsule (nexus did not launch it on this machine), so only its instructions were sent.";
const BANG_NOTE = 'nexus does not run the skill\'s lines starting with "!"; they were sent as written.';
const HELLO_BODY = "Reply with the word $0 and list the files in ${CLAUDE_SKILL_DIR} and {baseDir}";

const plain = (lines: readonly string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const history = (tui: any): string[] => plain(tui.history as string[]);
// System lines wrap at the terminal's width, so the transcript is read as one text.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const transcript = (tui: any): string => history(tui).map((r) => r.trim()).join(" ").replace(/\s+/g, " ");

const status = (taskId: string, state: string, final = false): FakeEvent =>
  ({ type: "TaskStatusUpdateEvent", taskId, status: { state }, final });
const completes: FakeEvent[] = [
  { type: "TaskTextOutputEvent", taskId: "tsk_s", text: "done", final: true },
  status("tsk_s", "completed", true),
];

function temp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSkill(home: string, name: string, body: string, extra: Record<string, string> = {}): string {
  const dir = path.join(home, ".claude", "skills", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: test ${name}\n---\n${body}\n`);
  for (const [rel, content] of Object.entries(extra)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

/** hello (with notes.txt and .git/config), bang and solo (SKILL.md alone), and the greet command. */
function fixtureHome(): { home: string; helloDir: string } {
  const home = temp("nexus-skillsend-home-");
  const helloDir = writeSkill(home, "hello", HELLO_BODY, { "notes.txt": "notes\n", ".git/config": "[core]\n" });
  writeSkill(home, "bang", "!git status\nThen say $0.\nInline: !`date`");
  writeSkill(home, "solo", "Solo $ARGUMENTS from ${CLAUDE_SKILL_DIR}");
  fs.mkdirSync(path.join(home, ".claude", "commands"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", "commands", "greet.md"), "Greet $ARGUMENTS from ${CLAUDE_SKILL_DIR}\n");
  return { home, helloDir };
}

function registryFor(home: string): SlashRegistry {
  return new SlashRegistry({ cwd: home, home, env: {}, config: DEFAULT_CONFIG }, [builtinSlashProvider, folderSkillsProvider]);
}

async function payloadAt(n: number): Promise<string> {
  for (let i = 0; i < 100 && getStreamedPayloads().length <= n; i++) await wait(20);
  const payload = getStreamedPayloads()[n];
  assert.ok(payload !== undefined, `no payload #${n}`);
  return payload;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stop(app: any): void {
  if (app.aliveTimer) clearInterval(app.aliveTimer);
  app.sessionScreen?.clearLiveTask();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function localSession(slashRegistry: SlashRegistry, events: FakeEvent[] = completes): Promise<{ app: any; tui: any; term: any; work: string }> {
  resetFakeCapsuleScripts();
  scriptEvents(events);
  const work = temp("nexus-skillsend-work-");
  const { app, tui, term } = await launchApp({ workdir: work, slashRegistry });
  assert.ok(app.sessionScreen, "the session screen is up");
  return { app, tui, term, work };
}

describe("S3: a local launch copies the skill's folder and sends its instructions", () => {
  test("copied once, again on change, placeholders filled, one compact row", async () => {
    const { home } = fixtureHome();
    const { app, tui, work, } = await localSession(registryFor(home));
    const dest = path.join(work, ".nexus", "sent", "claude", "hello");

    app.sessionScreen.onSend("/hello banana");
    const payload = await payloadAt(0);
    await wait(150);

    assert.deepEqual(fs.readdirSync(dest).sort(), ["SKILL.md", "notes.txt"]);
    assert.equal(fs.readFileSync(path.join(work, ".nexus", "sent", ".gitignore"), "utf8"), "*\n");
    assert.ok(payload.startsWith("/hello banana · claude\n\n"), payload);
    assert.ok(payload.includes("\nArguments: banana\n"), payload);
    assert.ok(payload.includes(`\nSkill folder: ${dest}\n`), payload);
    assert.ok(
      payload.includes(`--- begin skill hello ---\nReply with the word banana and list the files in ${dest} and ${dest}\n--- end skill hello ---`),
      payload,
    );
    assert.ok(payload.endsWith("--- end skill hello ---"), payload);
    assert.ok(!payload.includes("Note from nexus"), payload);

    fs.writeFileSync(path.join(dest, "marker"), "kept\n");
    app.sessionScreen.onSend("/hello again");
    await payloadAt(1);
    await wait(150);
    assert.equal(fs.existsSync(path.join(dest, "marker")), true, "an unchanged folder is not copied again");

    const helloDir = path.join(home, ".claude", "skills", "hello");
    fs.writeFileSync(path.join(helloDir, "notes.txt"), "new notes\n");
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(path.join(helloDir, "notes.txt"), later, later);
    app.sessionScreen.onSend("/hello third");
    await payloadAt(2);
    await wait(150);
    assert.equal(fs.existsSync(path.join(dest, "marker")), false, "a changed folder is copied again");
    assert.equal(fs.readFileSync(path.join(dest, "notes.txt"), "utf8"), "new notes\n");

    const text = transcript(tui);
    assert.ok(!text.includes("other files were not available"), text);
    assert.ok(!text.includes("Reply with the word") && !text.includes("begin skill"), "no body line in the transcript");
    for (const row of ["› /hello banana · claude", "› /hello again · claude", "› /hello third · claude"]) {
      assert.equal(history(tui).filter((r) => r.includes(row)).length, 1, row);
    }
    stop(app);
  });
});

describe("S6: the transcript and the record", () => {
  test("one user row, no body line, and the saved history holds the text as sent", async () => {
    const { home } = fixtureHome();
    const { app, tui, term, work } = await localSession(registryFor(home));

    app.sessionScreen.onSend("/hello banana");
    const payload = await payloadAt(0);
    await wait(200);

    const rows = plain(app.sessionScreen.render(term.width)).concat(history(tui));
    assert.equal(history(tui).filter((r) => r.trim().startsWith("›")).length, 1, history(tui).join("\n"));
    assert.ok(history(tui).some((r) => r.trim() === "› /hello banana · claude"), history(tui).join("\n"));
    assert.ok(!rows.some((r) => r.includes("Reply with the word")));

    const user = app.messages.find((m: { role: string }) => m.role === "user");
    assert.equal(user.text, payload);
    assert.deepEqual(user.invocation, { line: "/hello banana", source: "claude" });

    const dir = path.join(work, ".murmur", "nexus-history");
    const [file] = fs.readdirSync(dir);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    assert.equal(saved.turns[0].userText, payload);
    stop(app);
  });
});

describe("S4: a --url capsule gets the instructions alone", () => {
  test("placeholders kept, the folder named unavailable, the note under the row, nothing written", async () => {
    resetFakeCapsuleScripts();
    scriptEvents(completes);
    const { home } = fixtureHome();
    const { app, tui } = await launchApp({ url: "http://127.0.0.1:1", slashRegistry: registryFor(home) });

    app.sessionScreen.onSend("/hello banana");
    const payload = await payloadAt(0);
    await wait(150);

    assert.ok(payload.includes("list the files in ${CLAUDE_SKILL_DIR} and {baseDir}"), payload);
    assert.ok(payload.includes("\nSkill folder: not available to you; paths in the instructions that point into it cannot be read.\n"));
    assert.ok(transcript(tui).includes(`/hello banana · claude ${NOT_HERE_NOTE}`), transcript(tui));
    assert.equal(fs.existsSync(path.join(process.cwd(), ".nexus", "sent")), false);
    assert.equal(fs.existsSync(path.join(home, ".nexus")), false);
    assert.equal(fs.existsSync(path.join(home, ".claude", "skills", "hello", ".nexus")), false);

    app.sessionScreen.onSend("/solo x");
    const solo = await payloadAt(1);
    await wait(150);
    assert.ok(!solo.includes("Skill folder:"), solo);
    assert.ok(solo.includes("Solo x from ${CLAUDE_SKILL_DIR}"), solo);
    assert.equal(transcript(tui).split(NOT_HERE_NOTE).length, 2, "the control gets no note");
    stop(app);
  });
});

describe("S5: lines starting with ! are never run", () => {
  test("sent as written, said so, and no child process is started", async () => {
    const { home } = fixtureHome();
    const { app, tui } = await localSession(registryFor(home));

    const names = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"] as const;
    const spies = names.map((name) => mock.method(cp, name, mock.fn()));
    syncBuiltinESMExports();
    let payload: string;
    try {
      app.sessionScreen.onSend("/bang x");
      payload = await payloadAt(0);
      await wait(100);
    } finally {
      for (const spy of spies) spy.mock.restore();
      syncBuiltinESMExports();
    }

    assert.ok(payload.includes("--- begin skill bang ---\n!git status\nThen say x.\nInline: !`date`\n--- end skill bang ---"), payload);
    assert.ok(payload.includes('\nLines starting with "!" were not run.\n'), payload);
    assert.ok(transcript(tui).includes(`/bang x · claude ${BANG_NOTE}`), transcript(tui));
    for (const [i, spy] of spies.entries()) assert.equal(spy.mock.callCount(), 0, names[i]);
    for (const file of ["skillInvocation.ts", "capsuleFiles.ts", "folderSkills.ts"]) {
      const source = fs.readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
      assert.ok(!source.includes("child_process"), file);
    }
    stop(app);
  });
});

describe("S8: a single-file command", () => {
  test("nothing copied, the folder placeholder kept, no folder line and no note", async () => {
    const { home } = fixtureHome();
    const { app, tui, work } = await localSession(registryFor(home));

    app.sessionScreen.onSend("/greet Ann");
    const payload = await payloadAt(0);
    await wait(150);

    assert.ok(payload.includes("--- begin skill greet ---\nGreet Ann from ${CLAUDE_SKILL_DIR}\n--- end skill greet ---"), payload);
    assert.ok(!payload.includes("Skill folder:"), payload);
    assert.equal(fs.existsSync(path.join(work, ".nexus", "sent", "claude", "greet")), false);
    const text = transcript(tui);
    assert.ok(text.includes("› /greet Ann · claude"), text);
    assert.ok(!text.includes("other files") && !text.includes("nexus does not run"), text);
    stop(app);
  });
});

describe("S10: the dispatch knows no kind", () => {
  const widgets: SlashProvider = {
    id: "widgets",
    list: () => [{
      name: "widget",
      description: "test-only widget",
      kind: "widget",
      source: "fake",
      scope: "user",
      rank: 250,
      run: (_args, ctx) => ctx.send({ text: "widget says " + ctx.argumentText }),
    }],
  };

  test("an entry of any kind sends through ctx.send, shown as its compact row", async () => {
    const registry = new SlashRegistry({ cwd: "/", home: "/", env: {}, config: DEFAULT_CONFIG }, [builtinSlashProvider, widgets]);
    const { app, tui } = await localSession(registry);

    app.sessionScreen.onSend("/widget   hi  ");
    assert.equal(await payloadAt(0), "widget says hi");
    await wait(150);
    assert.ok(history(tui).some((r) => r.trim() === "› /widget hi · fake"), history(tui).join("\n"));
    assert.equal(app.messages.find((m: { role: string }) => m.role === "user").text, "widget says hi");
    stop(app);
  });

  test("/help, /config and /nope: echo first, then their output, and nothing sent", async () => {
    const registry = new SlashRegistry({ cwd: "/", home: "/", env: {}, config: DEFAULT_CONFIG }, [builtinSlashProvider, widgets]);
    const { app, tui } = await localSession(registry);

    app.sessionScreen.onSend("/help");
    app.sessionScreen.onSend("/nope");
    await wait(50);
    const rows = history(tui).map((r) => r.trim());
    const helpEcho = rows.indexOf("› /help");
    const helpOut = rows.findIndex((r) => r.includes("/help — List available commands"));
    const nopeEcho = rows.indexOf("› /nope");
    const nopeOut = rows.indexOf("Unknown command: /nope");
    assert.ok(helpEcho >= 0 && helpEcho < helpOut && helpOut < nopeEcho && nopeEcho < nopeOut, rows.join("\n"));
    assert.ok(rows.some((r) => r.includes("/widget — test-only widget · fake")));

    app.sessionScreen.onSend("/config");
    await wait(50);
    assert.ok(history(tui).map((r) => r.trim()).includes("› /config"));
    assert.deepEqual(getStreamedPayloads(), []);
    stop(app);
  });

  test("the slash dispatch in App.ts names no kind and no harness", () => {
    const source = fs.readFileSync(new URL("../src/App.ts", import.meta.url), "utf8");
    const start = source.indexOf("private runSlashCommand(");
    const end = source.indexOf("private showSlashWarnings(");
    assert.ok(start > 0 && end > start);
    const region = source.slice(source.lastIndexOf("\n\n", start), end);
    for (const word of [/skill/i, /claude/i, /codex/i, /agents/i, /"pi"/]) assert.doesNotMatch(region, word);
  });
});

describe("S11: a queued skill send", () => {
  test("the strip shows its compact row; the row and its note are committed when it starts", async () => {
    const { home } = fixtureHome();
    const { app, tui } = await localSession(registryFor(home), [status("tsk_hold", "working")]);

    app.handleSend("first");
    await payloadAt(0);
    await wait(50);
    app.sessionScreen.onSend("/bang x");
    await payloadAt(1);
    await wait(50);

    assert.deepEqual(app.sessionScreen.queuedSends, ["/bang x · claude"]);
    assert.ok(!transcript(tui).includes(BANG_NOTE), "not yet in the transcript");
    assert.ok(!transcript(tui).includes("/bang x"), transcript(tui));

    // The capsule finishes the first task and starts the queued one.
    scriptWatchEvent(status("tsk_hold", "completed", true));
    scriptWatchEvent(status("tsk_hold-2", "working"));
    await wait(200);
    assert.deepEqual(app.sessionScreen.queuedSends, []);
    assert.ok(transcript(tui).includes(`› /bang x · claude ${BANG_NOTE}`), transcript(tui));
    scriptWatchEvent(status("tsk_hold-2", "completed", true));
    await wait(50);
    stop(app);
  });
});
