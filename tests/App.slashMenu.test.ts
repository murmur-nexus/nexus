// The App feeds the session's `/` list from the registry it was given: one
// refresh per opening, its new warnings shown once, nothing sent to the capsule.
import { test } from "node:test";
import assert from "node:assert/strict";

import { SlashRegistry, builtinSlashProvider } from "../src/components/commandRegistry.js";
import type { SlashProvider } from "../src/components/commandRegistry.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { parseKey } from "../src/tui/keys.js";
import { stripAnsi } from "../src/tui/index.js";
import { launchApp, resetFakeCapsuleScripts, getStreamedPayloads } from "./support/streamHarness.js";

class CountingRegistry extends SlashRegistry {
  refreshes = 0;
  override refresh(_force?: boolean): boolean {
    this.refreshes++;
    return super.refresh(true);
  }
}

function fixtureProvider(): SlashProvider {
  let lists = 0;
  return {
    id: "fixture",
    list(ctx) {
      lists++;
      if (lists === 2) ctx.warn("/fixture/late.md", "late");
      return [
        { name: "frob", description: "Frobnicate", kind: "widget", source: "fake", scope: "user", rank: 200, run: () => {} },
        { name: "hum", description: "Hum along", kind: "gadget", source: "fake", scope: "project", rank: 200, run: () => {} },
      ];
    },
  };
}

test("typing / lists the registry's entries, refreshing once per opening, warning once, sending nothing", async () => {
  resetFakeCapsuleScripts();
  const scan = { cwd: "/", home: "/", env: {}, config: DEFAULT_CONFIG };
  const registry = new CountingRegistry(scan, [builtinSlashProvider, fixtureProvider()]);
  const { app, tui } = await launchApp({ workdir: "/test/workdir", slashRegistry: registry });
  try {
    const commits: string[][] = [];
    const originalCommit = tui.commit.bind(tui);
    tui.commit = (lines: string[]) => {
      commits.push(lines);
      originalCommit(lines);
    };

    const before = registry.refreshes;
    tui.focusedComponent.handleInput(parseKey("/"));
    assert.equal(registry.refreshes, before + 1, "opening the list refreshes once");

    const frame = app.sessionScreen.render(80).map(stripAnsi);
    for (const name of ["/help", "/config", "/hum", "/frob"]) {
      const row = (line: string) => /^(    |  ❯ )\//.test(line) && line.includes(`${name} `);
      assert.ok(frame.some(row), `${name} in\n${frame.join("\n")}`);
    }
    assert.ok(frame.some((line: string) => line === "  › /█"));

    tui.focusedComponent.handleInput(parseKey("h"));
    assert.equal(registry.refreshes, before + 1, "typing on does not refresh");

    const warned = commits.flat().map(stripAnsi).filter((l) => l.includes("skipped /fixture/late.md: late"));
    assert.equal(warned.length, 1, commits.flat().join("\n"));
    assert.deepEqual(getStreamedPayloads(), []);
  } finally {
    if (app.aliveTimer) clearInterval(app.aliveTimer);
    for (const unregister of app.unregisterBindings?.splice(0) ?? []) unregister();
  }
});
