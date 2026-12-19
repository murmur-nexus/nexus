// How the registry resolves a name held by more than one entry, and when it
// lists its providers again. Pure: the providers here are fakes, apart from the
// folder-skills tests, which read a temp HOME built here.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  SlashRegistry,
  builtinSlashProvider,
  resolveSlashEntries,
} from "../src/components/commandRegistry.js";
import type { SlashEntry, SlashProvider, SlashScope } from "../src/components/commandRegistry.js";
import { folderSkillsProvider } from "../src/folderSkills.js";
import { DEFAULT_CONFIG } from "../src/config.js";

const RANK: Record<string, number> = { "built-in": 0, nexus: 100, claude: 200, agents: 300, codex: 400, pi: 500 };

function e(name: string, source: string, scope: SlashScope, description = `${source} ${scope} ${name}`): SlashEntry {
  return {
    name,
    description,
    kind: scope === "built-in" ? "built-in" : "skill",
    source,
    scope,
    rank: scope === "built-in" ? 0 : RANK[source],
    ...(scope === "built-in" ? {} : { path: `/${scope}/${source}/${name}` }),
    run: () => {},
  };
}

const roots: string[] = [];
after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

describe("resolveSlashEntries", () => {
  test("a clash across sources: the lower rank holds the bare name, each keeps <source>:<name>", () => {
    const { byAddress, clashes, entries } = resolveSlashEntries([e("dup", "agents", "user"), e("dup", "claude", "user")]);
    assert.equal(byAddress.get("dup")!.source, "claude");
    assert.equal(byAddress.get("claude:dup")!.source, "claude");
    assert.equal(byAddress.get("agents:dup")!.source, "agents");
    assert.deepEqual(entries.map((x) => x.addresses), [["dup", "claude:dup"], ["agents:dup"]]);
    assert.equal(clashes.length, 1);
    assert.equal(clashes[0].resolvesTo, "/claude:dup");
    assert.deepEqual(clashes[0].others.map((o) => o.source), ["agents"]);
  });

  test("project over user: the same source is shadowed, and reachable at no address", () => {
    const { entries, byAddress } = resolveSlashEntries([e("review", "claude", "user"), e("review", "claude", "project")]);
    assert.equal(byAddress.get("review")!.scope, "project");
    const user = entries.find((x) => x.scope === "user")!;
    assert.deepEqual(user.addresses, []);
    assert.equal(user.shadowedBy, "/claude:review");
  });

  test("project .agents beats user Claude for the bare name, whatever the rank", () => {
    const { byAddress } = resolveSlashEntries([e("dup", "claude", "user"), e("dup", "agents", "project")]);
    assert.equal(byAddress.get("dup")!.source, "agents");
    assert.equal(byAddress.get("claude:dup")!.scope, "user");
  });

  test("built-ins always win the bare name, and take nothing else", () => {
    const { byAddress, clashes, entries } = resolveSlashEntries([e("help", "claude", "project"), e("help", "nexus", "built-in")]);
    assert.equal(byAddress.get("help")!.scope, "built-in");
    assert.equal(byAddress.get("claude:help")!.scope, "project");
    assert.equal(byAddress.get("nexus:help"), undefined);
    assert.deepEqual(entries[0].addresses, ["help"]);
    assert.deepEqual(clashes.map((c) => c.resolvesTo), ["/help"]);
  });

  test("equal scope and rank: discovery order decides", () => {
    const { byAddress, entries } = resolveSlashEntries([e("x", "claude", "user", "first"), e("x", "claude", "user", "second")]);
    assert.equal(byAddress.get("x")!.description, "first");
    assert.equal(entries[1].shadowedBy, "/claude:x");
  });
});

describe("SlashRegistry", () => {
  function counting(entries: () => SlashEntry[], fingerprint: () => string): SlashProvider & { calls: number } {
    const provider = {
      id: "counted",
      calls: 0,
      list: () => { provider.calls++; return entries(); },
      fingerprint,
    };
    return provider;
  }

  test("refresh with nothing changed lists nothing; a change lists again", () => {
    let stamp = "a";
    let items = [e("one", "claude", "user")];
    const provider = counting(() => items, () => stamp);
    const registry = new SlashRegistry({ cwd: "/", home: "/", env: {}, config: DEFAULT_CONFIG }, [builtinSlashProvider, provider]);
    assert.equal(provider.calls, 1, "scanned once on construction");

    assert.equal(registry.refresh(), false);
    assert.equal(provider.calls, 1);

    stamp = "b";
    items = [...items, e("two", "claude", "user")];
    assert.equal(registry.refresh(), true);
    assert.ok(registry.lookup("two"));
    assert.equal(registry.refresh(true), true, "force lists regardless");
  });

  test("on folder skills: nothing changed lists nothing, an added skill is found", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-registry-"));
    roots.push(home);
    const write = (rel: string): void => {
      const file = path.join(home, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "---\ndescription: d\n---\nbody\n");
    };
    write(".claude/skills/first/SKILL.md");
    let calls = 0;
    const wrapped: SlashProvider = {
      id: folderSkillsProvider.id,
      list: (ctx) => { calls++; return folderSkillsProvider.list(ctx); },
      fingerprint: (ctx) => folderSkillsProvider.fingerprint!(ctx),
    };
    const registry = new SlashRegistry({ cwd: home, home, env: {}, config: DEFAULT_CONFIG }, [builtinSlashProvider, wrapped]);
    assert.equal(calls, 1);
    assert.equal(registry.refresh(), false);
    assert.equal(calls, 1, "an unchanged fingerprint skips list()");

    write(".claude/skills/second/SKILL.md");
    assert.equal(registry.refresh(), true);
    assert.equal(calls, 2);
    assert.ok(registry.lookup("second"));
  });

  test("a warning is handed out once", () => {
    const provider: SlashProvider = {
      id: "warns",
      list: (ctx) => { ctx.warn("/x/SKILL.md", "front block is not closed"); return []; },
    };
    const registry = new SlashRegistry({ cwd: "/", home: "/", env: {}, config: DEFAULT_CONFIG }, [provider]);
    assert.deepEqual(registry.takeNewWarnings(), [{ path: "/x/SKILL.md", message: "front block is not closed" }]);
    registry.refresh(true);
    assert.deepEqual(registry.takeNewWarnings(), [], "the same file failing again is not news");
  });

  test("a provider that throws is a warning, not a failure", () => {
    const provider: SlashProvider = { id: "boom", list: () => { throw new Error("bad disk"); } };
    const registry = new SlashRegistry({ cwd: "/", home: "/", env: {}, config: DEFAULT_CONFIG }, [builtinSlashProvider, provider]);
    assert.ok(registry.lookup("help"));
    assert.deepEqual(registry.takeNewWarnings(), [{ path: "provider boom", message: "bad disk" }]);
  });

  test("setConfig turning on .agents adds its entries", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-registry-"));
    roots.push(home);
    const file = path.join(home, ".agents/skills/agented/SKILL.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "Agents skill\n");
    const registry = new SlashRegistry({ cwd: home, home, env: {}, config: DEFAULT_CONFIG }, [builtinSlashProvider, folderSkillsProvider]);
    assert.equal(registry.lookup("agented"), undefined);
    registry.setConfig({ ...DEFAULT_CONFIG, agentsSkills: "on" });
    assert.equal(registry.lookup("agents:agented")?.source, "agents");
  });

  test("builtinsOnly offers /help, /config, /tasks, /trigger and /loop and nothing else", () => {
    const registry = SlashRegistry.builtinsOnly();
    assert.deepEqual(registry.entries().map((x) => x.addresses[0]), ["help", "config", "tasks", "trigger", "loop"]);
  });

  test("/help prints each reachable entry once, with its source for non-built-ins", () => {
    const provider: SlashProvider = { id: "fake", list: () => [e("dup", "claude", "user"), e("dup", "agents", "user"), e("dup", "claude", "user")] };
    const registry = new SlashRegistry({ cwd: "/", home: "/", env: {}, config: DEFAULT_CONFIG }, [builtinSlashProvider, provider]);
    const said: string[] = [];
    registry.lookup("help")!.run([], {
      showSystemMessage: (t) => said.push(t),
      openConfig: () => {},
      openTasks: () => assert.fail("/help opens nothing"),
      listEntries: () => registry.entries(),
      address: "help",
      argumentText: "",
      line: "/help · nexus",
      send: () => assert.fail("/help sends nothing"),
      placeForCapsule: () => assert.fail("/help places nothing"),
    });
    assert.deepEqual(said[0].split("\n"), [
      "/help — List available commands",
      "/config — Open settings",
      "/tasks — Show the work this session handed on",
      "/trigger — Wait for a command to succeed; one line above the prompt shows the wait",
      "/loop — Wake the capsule on a clock, or once a command succeeds (each clock wake costs a model turn)",
      "/dup — claude user dup · claude",
      "/agents:dup — agents user dup · agents",
    ]);
  });
});

describe("App and the registry", () => {
  test("App never builds a registry that reads the disk, nor asks for a home directory for one", () => {
    const source = fs.readFileSync(new URL("../src/App.ts", import.meta.url), "utf8");
    assert.ok(!source.includes("new SlashRegistry("), "App takes its registry from the entry point");
    assert.ok(!source.includes("folderSkills"), "App knows no provider");
  });
});
