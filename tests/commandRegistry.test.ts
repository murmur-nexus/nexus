import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { runScenario, resetFakeCapsuleScripts, getStreamedPayloads } from "./support/streamHarness.js";
import { SlashRegistry, builtinSlashProvider, registerSlashProvider } from "../src/components/commandRegistry.js";
import type { CommandContext, SlashEntry, SlashProvider } from "../src/components/commandRegistry.js";
import { folderSkillsProvider } from "../src/folderSkills.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { visibleWidth } from "../src/tui/index.js";

const scan = { cwd: "/", home: "/", env: {}, config: DEFAULT_CONFIG };

function entry(name: string, source: string, rank: number, run: SlashEntry["run"]): SlashEntry {
  return { name, description: `test-only ${source} entry`, kind: "widget", source, scope: "user", rank, run };
}

function registryWith(...providers: SlashProvider[]): SlashRegistry {
  return new SlashRegistry(scan, [builtinSlashProvider, ...providers]);
}

function ctxRecording(said: string[], opened = { count: 0 }): CommandContext {
  return {
    showSystemMessage: (text) => { said.push(text); },
    openConfig: () => { opened.count++; },
    openTasks: () => assert.fail("nothing here opens the hand-offs"),
    listEntries: () => [],
    address: "",
    argumentText: "",
    line: "",
    send: () => assert.fail("nothing here sends"),
    placeForCapsule: () => assert.fail("nothing here places files"),
  };
}

describe("slash commands run locally, never touching the capsule", () => {
  test("/help lists the registered command without a capsule round-trip", async () => {
    resetFakeCapsuleScripts();
    const { commits, messages, app } = await runScenario([], "/help");

    assert.deepStrictEqual(getStreamedPayloads(), []);
    const flat = commits.flat().join("\n");
    assert.match(flat, /\/help — List available commands/);
    assert.match(flat, /\/config — Open settings/);
    assert.notEqual(app.taskState.status, "working");

    // The typed command line is echoed into the transcript as a user message,
    // before its output.
    const echoed = messages.find((m: { role: string; text?: string }) => m.role === "user" && m.text === "/help");
    assert.ok(echoed, "expected /help to be echoed as a user message");

    const echoIndex = commits.findIndex((lines) => lines.some((l) => l.includes("/help")) && !lines.some((l) => l.includes("List available commands")));
    const outputIndex = commits.findIndex((lines) => lines.some((l) => l.includes("List available commands")));
    assert.ok(echoIndex >= 0 && outputIndex >= 0);
    assert.ok(echoIndex < outputIndex, "echoed input must be committed before the command's output");
  });

  test("an unrecognized slash command is rejected locally", async () => {
    resetFakeCapsuleScripts();
    const { commits, messages } = await runScenario([], "/nope");

    assert.deepStrictEqual(getStreamedPayloads(), []);
    const flat = commits.flat().join("\n");
    assert.match(flat, /Unknown command: \/nope/);

    const echoed = messages.find((m: { role: string; text?: string }) => m.role === "user" && m.text === "/nope");
    assert.ok(echoed, "expected /nope to be echoed as a user message even though it's unrecognized");

    const echoIndex = commits.findIndex((lines) => lines.some((l) => l.includes("/nope")) && !lines.some((l) => l.includes("Unknown command")));
    const outputIndex = commits.findIndex((lines) => lines.some((l) => l.includes("Unknown command: /nope")));
    assert.ok(echoIndex >= 0 && outputIndex >= 0);
    assert.ok(echoIndex < outputIndex, "echoed input must be committed before the unknown-command error");
  });

  test("showSystemMessage wraps long output to the terminal width", async () => {
    resetFakeCapsuleScripts();
    const longText = "word ".repeat(60).trim();
    const slashRegistry = registryWith({
      id: "wraptest",
      list: () => [entry("wraptest", "test", 250, (_args, ctx) => ctx.showSystemMessage(longText))],
    });

    const { commits, app } = await runScenario([], "/wraptest", 300, { slashRegistry });

    const width = app.tui.width;
    for (const lines of commits) {
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= width, `line exceeds terminal width: ${line}`);
      }
    }

    const outputLines = commits.find((lines) => lines.some((l) => l.includes("word")));
    assert.ok(outputLines, "expected the wrapped output to be committed");
    assert.ok(outputLines!.length > 1, "expected long output to wrap across multiple lines");
  });

  test("/agents:dup x y runs that source's entry with its arguments", async () => {
    resetFakeCapsuleScripts();
    const calls: { source: string; args: string[] }[] = [];
    const record = (source: string): SlashEntry["run"] => (args) => { calls.push({ source, args }); };
    const slashRegistry = registryWith({
      id: "dups",
      list: () => [entry("dup", "claude", 200, record("claude")), entry("dup", "agents", 300, record("agents"))],
    });

    await runScenario([], "/agents:dup x y", 300, { slashRegistry });

    assert.deepEqual(calls, [{ source: "agents", args: ["x", "y"] }]);
    assert.deepStrictEqual(getStreamedPayloads(), []);
  });

  test("a folder skill is sent to the capsule, its typed line shown as one compact row", async () => {
    resetFakeCapsuleScripts();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-slash-home-"));
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-slash-work-"));
    const skill = path.join(home, ".claude", "skills", "hello", "SKILL.md");
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    fs.writeFileSync(skill, "---\ndescription: Say hello\n---\nSay hello.\n");
    const slashRegistry = new SlashRegistry(
      { cwd: home, home, env: {}, config: DEFAULT_CONFIG },
      [builtinSlashProvider, folderSkillsProvider],
    );

    const { messages } = await runScenario([], "/hello banana", 300, { slashRegistry, workdir });

    const payloads = getStreamedPayloads();
    assert.equal(payloads.length, 1);
    assert.match(payloads[0], /^\/hello banana · claude\n\n/);
    assert.match(payloads[0], /--- begin skill hello ---\nSay hello\.\n\nARGUMENTS: banana\n--- end skill hello ---/);
    const users = messages.filter((m) => m.role === "user");
    assert.equal(users.length, 1, "the compact row stands in for the echo");
    assert.deepEqual(users[0].role === "user" && users[0].invocation, { line: "/hello banana", source: "claude" });
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workdir, { recursive: true, force: true });
  });
});

describe("a new entry can be added by a registration call alone", () => {
  test("registerSlashProvider reaches a registry without editing App.ts or commandRegistry.ts", () => {
    const unregister = registerSlashProvider({
      id: "ping-test",
      list: () => [entry("ping", "test", 250, (_args, ctx) => ctx.showSystemMessage("pong"))],
    });
    try {
      const found = new SlashRegistry(scan).lookup("ping");
      assert.ok(found, "a newly registered provider's entry must be findable");
      const said: string[] = [];
      found!.run([], ctxRecording(said));
      assert.deepEqual(said, ["pong"]);
    } finally {
      unregister();
    }
    assert.equal(new SlashRegistry(scan).lookup("ping"), undefined, "and unregistering removes it");
  });
});

describe("an entry / cannot reach", () => {
  const gadget = (name: string, source: string, scope: SlashEntry["scope"]): SlashEntry => ({
    name, description: `test-only ${source} gadget`, kind: "gadget", source, scope, rank: 50,
    unreachable: { reason: "not wired up here", hint: "wire it up" },
    run: () => assert.fail("an unreachable entry never runs"),
  });

  test("resolves to no address, shadows nothing, joins no clash, and stays in entries()", () => {
    const reachable = entry("dup", "widgets", 250, () => {});
    const reg = registryWith({
      id: "gadgets",
      // Nearer scope and lower rank than the reachable dup, and a built-in's name: none of it counts.
      list: () => [gadget("dup", "gadgets", "project"), gadget("help", "gadgets", "project"), reachable],
    });
    const dup = reg.lookup("dup");
    assert.ok(dup);
    assert.equal(dup.source, "widgets");
    assert.deepEqual(dup.addresses, ["dup", "widgets:dup"]);
    assert.equal(reg.lookup("gadgets:dup"), undefined);
    assert.equal(reg.lookup("help")?.source, "nexus");
    const gadgets = reg.entries().filter((e) => e.source === "gadgets");
    assert.equal(gadgets.length, 2);
    for (const g of gadgets) {
      assert.deepEqual(g.addresses, []);
      assert.equal(g.shadowedBy, undefined);
    }
    assert.deepEqual(reg.clashes(), []);
    assert.equal(reg.unreachableAt("dup")?.source, "gadgets");
    assert.equal(reg.unreachableAt("gadgets:dup")?.source, "gadgets");
    assert.equal(reg.unreachableAt("widgets:dup"), undefined);
  });

  test("/help leaves it out", () => {
    const reg = registryWith({ id: "gadgets", list: () => [gadget("lonely", "gadgets", "user")] });
    const said: string[] = [];
    const ctx = { ...ctxRecording(said), listEntries: () => reg.entries() };
    reg.lookup("help")!.run([], ctx);
    assert.ok(!said.join("\n").includes("lonely"), said.join("\n"));
  });

  test("typed in a session it sends nothing and says why, with the hint", async () => {
    resetFakeCapsuleScripts();
    const slashRegistry = registryWith({ id: "gadgets", list: () => [gadget("lonely", "gadgets", "user")] });
    const { commits } = await runScenario([], "/gadgets:lonely now", 300, { slashRegistry });
    assert.deepStrictEqual(getStreamedPayloads(), []);
    const flat = commits.flat().join("\n");
    assert.match(flat, /\/gadgets:lonely is not reachable: not wired up here\./);
    assert.match(flat, /wire it up/);
    assert.doesNotMatch(flat, /Unknown command/);
  });
});

describe("/login", () => {
  test("is not a nexus command: a harness login cannot be done from inside the capsule", () => {
    assert.equal(SlashRegistry.builtinsOnly().lookup("login"), undefined);
  });
});

describe("/config", () => {
  test("opens the settings panel rather than printing anything", () => {
    const said: string[] = [];
    const opened = { count: 0 };
    SlashRegistry.builtinsOnly().lookup("config")!.run([], ctxRecording(said, opened));
    assert.equal(opened.count, 1);
    assert.deepEqual(said, [], "the panel is the output");
  });
});
