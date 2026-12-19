// Pure-logic coverage for lifecycleStatus.ts: a hand-written manifest missing
// nexus's lifecycle keys, one that already has all of them (manifestTemplate.ts's
// own shape), an unparsable queue_depth, and the task_acceptance shapes that
// were previously misread via queue_depth alone.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { readLifecycleStatus, buildLifecycleWarnings, queueRefusalManifestNote } from "../src/lifecycleStatus.js";

describe("readLifecycleStatus", () => {
  test("a manifest with no lifecycle block at all is missing both features", () => {
    const status = readLifecycleStatus("name: hand-written\nversion: \"1.0.0\"\n");

    assert.equal(status.conversationThreaded, false);
    assert.equal(status.queueDepth, 1);
    assert.deepEqual(
      status.missing.map((f) => f.key),
      ["lifecycle.conversation: threaded", "lifecycle.task_acceptance: queue"],
    );
  });

  test("a manifest with both keys present and correct reports nothing missing", () => {
    const text = `name: full\nversion: "1.0.0"\n\nlifecycle:\n  task_acceptance: queue\n  queue_depth: 8\n  after_task: sleep\n  shell_grace_secs: 600\n  conversation: threaded\n`;
    const status = readLifecycleStatus(text);

    assert.equal(status.conversationThreaded, true);
    assert.equal(status.queueDepth, 8);
    assert.deepEqual(status.missing, []);
  });

  test("task_acceptance: queue with no queue_depth counts as present (queue_depth defaults to 1, which still accepts one pending task)", () => {
    const text = `lifecycle:\n  conversation: threaded\n  task_acceptance: queue\n`;
    const status = readLifecycleStatus(text);
    assert.deepEqual(status.missing, []);
  });

  test("an unparsable queue_depth is treated as the runtime default of 1, not a crash", () => {
    const text = `lifecycle:\n  conversation: threaded\n  task_acceptance: queue\n  queue_depth: not-a-number\n`;
    const status = readLifecycleStatus(text);

    assert.equal(status.queueDepth, 1);
    assert.deepEqual(status.missing, []);
  });

  test("a lifecycle block that omits queue_depth entirely falls back to the runtime default", () => {
    const text = `lifecycle:\n  conversation: threaded\n  task_acceptance: queue\n`;
    const status = readLifecycleStatus(text);
    assert.equal(status.queueDepth, 1);
  });

  test("conversation: stateless (set on purpose) is reported missing like any other non-threaded value", () => {
    const text = `lifecycle:\n  conversation: stateless\n  task_acceptance: queue\n  queue_depth: 8\n`;
    const status = readLifecycleStatus(text);
    assert.equal(status.conversationThreaded, false);
    assert.deepEqual(
      status.missing.map((f) => f.key),
      ["lifecycle.conversation: threaded"],
    );
  });

  test("queue_depth: 8 with no task_acceptance still reports the mid-turn feature missing (task_acceptance defaults to single, which is the actual gate)", () => {
    const text = `lifecycle:\n  queue_depth: 8\n  conversation: threaded\n`;
    const status = readLifecycleStatus(text);
    assert.equal(status.taskAcceptance, "single");
    assert.deepEqual(
      status.missing.map((f) => f.key),
      ["lifecycle.task_acceptance: queue"],
    );
  });

  test("task_acceptance: queue with no queue_depth key at all is not reported as missing the mid-turn feature", () => {
    const text = `lifecycle:\n  task_acceptance: queue\n  conversation: threaded\n`;
    const status = readLifecycleStatus(text);
    assert.equal(status.queueDepth, 1);
    assert.deepEqual(status.missing, []);
  });

  test("task_acceptance: none is reported distinctly from the mid-turn-follow-up feature", () => {
    const text = `lifecycle:\n  task_acceptance: none\n  conversation: threaded\n`;
    const status = readLifecycleStatus(text);
    assert.deepEqual(
      status.missing.map((f) => f.key),
      ["lifecycle.task_acceptance: none"],
    );
  });
});

describe("buildLifecycleWarnings", () => {
  test("produces one title/detail pair per missing feature, naming task_acceptance as the remedy", () => {
    const status = readLifecycleStatus("name: hand-written\n");
    const warnings = buildLifecycleWarnings(status);

    assert.equal(warnings.length, 2);
    assert.match(warnings[0].title, /memory across turns/);
    assert.match(warnings[0].detail, /lifecycle\.conversation: threaded/);
    assert.match(warnings[1].title, /mid-turn follow-ups/);
    assert.match(warnings[1].detail, /lifecycle\.task_acceptance/);
    assert.match(warnings[1].detail, /set lifecycle\.task_acceptance to queue/);
  });

  test("a fully-featured manifest produces no warnings", () => {
    const text = `lifecycle:\n  conversation: threaded\n  task_acceptance: queue\n  queue_depth: 8\n`;
    assert.deepEqual(buildLifecycleWarnings(readLifecycleStatus(text)), []);
  });

  test("task_acceptance: none produces a distinct title/detail in plain words, naming no wire method", () => {
    const text = `lifecycle:\n  task_acceptance: none\n  conversation: threaded\n`;
    const status = readLifecycleStatus(text);
    const warnings = buildLifecycleWarnings(status);

    assert.equal(warnings.length, 1);
    assert.match(warnings[0].title, /does not accept tasks/);
    assert.match(warnings[0].detail, /accepts no task/);
    assert.match(warnings[0].detail, /set lifecycle\.task_acceptance to queue/);
    for (const said of [warnings[0].detail, status.missing[0].description]) {
      for (const wireName of [/message\//, /SendMessage/, /SendStreamingMessage/]) {
        assert.doesNotMatch(said, wireName);
      }
    }
  });
});

describe("queueRefusalManifestNote", () => {
  test("names task_acceptance as the cause when it's single (the default)", () => {
    const status = readLifecycleStatus("lifecycle:\n  queue_depth: 1\n");
    const note = queueRefusalManifestNote(status);
    assert.match(note ?? "", /lifecycle\.task_acceptance is "single"/);
    assert.match(note ?? "", /set lifecycle\.task_acceptance to queue/);
  });

  test("is undefined once task_acceptance is queue, even if queue_depth is only 1", () => {
    const status = readLifecycleStatus("lifecycle:\n  task_acceptance: queue\n  queue_depth: 1\n  conversation: threaded\n");
    assert.equal(queueRefusalManifestNote(status), undefined);
  });
});
