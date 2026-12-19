// applyLifecycleOverride: the lifecycle a conversation-only relaunch writes into the
// manifest it launches, in place of mur run's --lifecycle-* flags.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { applyLifecycleOverride, chatManifestPath, CONVERSATION_LIFECYCLE } from "../src/manifestOverlay.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHIPPED = path.join(root, "presets/transit/research/capsules/writer-agent/murmur.yaml");

test("(a) a shipped preset's manifest gains exactly lifecycle queue/sleep", () => {
  const text = fs.readFileSync(SHIPPED, "utf8");
  const out = applyLifecycleOverride(text, CONVERSATION_LIFECYCLE);
  assert.equal(out.changed, true);
  assert.equal(out.refused, undefined);
  assert.deepEqual(parse(out.text), { ...parse(text), lifecycle: { task_acceptance: "queue", after_task: "sleep" } });
});

test("(b) a block lifecycle has its two keys set and keeps the others", () => {
  const text = [
    "name: x",
    "lifecycle:",
    "  conversation: threaded",
    "  task_acceptance: single",
    "  after_task: exit",
    "  queue_depth: 2",
    "",
  ].join("\n");
  const out = applyLifecycleOverride(text, CONVERSATION_LIFECYCLE);
  assert.equal(out.changed, true);
  assert.deepEqual(parse(out.text).lifecycle, {
    conversation: "threaded",
    task_acceptance: "queue",
    after_task: "sleep",
    queue_depth: 2,
  });
});

test("(c) a flow-style lifecycle gains both keys", () => {
  const out = applyLifecycleOverride("name: x\nlifecycle: { conversation: threaded }\n", CONVERSATION_LIFECYCLE);
  assert.equal(out.changed, true);
  assert.deepEqual(parse(out.text).lifecycle, { conversation: "threaded", task_acceptance: "queue", after_task: "sleep" });
});

test("an empty lifecycle block gains both keys", () => {
  const out = applyLifecycleOverride("name: x\nlifecycle:\n", CONVERSATION_LIFECYCLE);
  assert.equal(out.changed, true);
  assert.deepEqual(parse(out.text).lifecycle, { task_acceptance: "queue", after_task: "sleep" });
});

test("(d) a manifest already queue/sleep is left byte for byte", () => {
  const text = "name: x\nlifecycle:\n  task_acceptance:   queue\n  after_task: sleep   # already\n";
  const out = applyLifecycleOverride(text, CONVERSATION_LIFECYCLE);
  assert.equal(out.changed, false);
  assert.equal(out.refused, undefined);
  assert.equal(out.text, text);
});

test("(e) unparseable YAML, or a lifecycle that is not a mapping, is refused with the text unchanged", () => {
  for (const text of ["name: x\nartifacts: [\n", "name: x\nlifecycle: 3\n", "name: x\nlifecycle: [queue]\n"]) {
    const out = applyLifecycleOverride(text, CONVERSATION_LIFECYCLE);
    assert.equal(out.changed, false, text);
    assert.equal(out.text, text, text);
    assert.ok(out.refused, text);
  }
});

test("(f) comments survive", () => {
  const text = "# the capsule\nname: x # its name\n# before lifecycle\nlifecycle:\n  conversation: threaded\n";
  const out = applyLifecycleOverride(text, CONVERSATION_LIFECYCLE);
  assert.match(out.text, /^# the capsule$/m);
  assert.match(out.text, /# its name/);
  assert.match(out.text, /^# before lifecycle$/m);
});

test("chatManifestPath is murmur.nexus-chat.yaml beside the manifest", () => {
  assert.equal(chatManifestPath("/a/b/murmur.yaml"), "/a/b/murmur.nexus-chat.yaml");
});
