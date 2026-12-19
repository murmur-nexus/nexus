// S11 (registry half): `/loop` is nexus's built-in. A folder skill named `loop` keeps
// only its qualified address, so a harness's own loop never runs from a bare `/loop`.
import { test } from "node:test";
import assert from "node:assert/strict";

import { SlashRegistry, builtinSlashProvider, type SlashProvider } from "../src/components/commandRegistry.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { LOOP_NOT_HERE } from "../src/triggers/words.js";

const claudeLoop: SlashProvider = {
  id: "fake-claude",
  list: () => [{ name: "loop", description: "the harness's own loop", kind: "skill", source: "claude", scope: "project", rank: 100, run: () => {} }],
};

test("lookup('loop') is the built-in; lookup('claude:loop') is the claude entry", () => {
  const registry = new SlashRegistry({ cwd: "/", home: "/", env: {}, config: DEFAULT_CONFIG }, [builtinSlashProvider, claudeLoop]);
  const bare = registry.lookup("loop")!;
  assert.equal(bare.scope, "built-in");
  assert.equal(bare.source, "nexus");
  assert.match(bare.description, /each clock wake costs a model turn/);
  const qualified = registry.lookup("claude:loop")!;
  assert.equal(qualified.source, "claude");
  assert.equal(qualified.description, "the harness's own loop");
});

test("in a window with no triggers, /loop says so and runs nothing", () => {
  const registry = SlashRegistry.builtinsOnly();
  const said: string[] = [];
  registry.lookup("loop")!.run(["5m", "hi"], {
    showSystemMessage: (t) => said.push(t),
    openConfig: () => assert.fail(),
    openTasks: () => assert.fail(),
    listEntries: () => registry.entries(),
    address: "loop",
    argumentText: "5m hi",
    line: "/loop 5m hi · nexus",
    send: () => assert.fail("/loop never sends the line"),
    placeForCapsule: () => assert.fail(),
  });
  assert.deepEqual(said, [LOOP_NOT_HERE]);
  assert.equal(LOOP_NOT_HERE, "/loop needs a window that runs its own capsule");
});

test("with runLoop set, /loop hands it the argument text", () => {
  const registry = SlashRegistry.builtinsOnly();
  const loops: string[] = [];
  registry.lookup("loop")!.run(["5m", "hi"], {
    showSystemMessage: () => assert.fail(),
    openConfig: () => assert.fail(),
    openTasks: () => assert.fail(),
    listEntries: () => registry.entries(),
    address: "loop",
    argumentText: "5m say  hi",
    line: "/loop 5m say  hi · nexus",
    send: () => assert.fail("/loop never sends the line"),
    placeForCapsule: () => assert.fail(),
    runLoop: (text) => loops.push(text),
  });
  assert.deepEqual(loops, ["5m say  hi"]);
});
