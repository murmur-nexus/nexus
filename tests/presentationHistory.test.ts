import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { enrichPresentationHistory, presentationHistorySummary, savePresentationHistory } from "../src/presentationHistory.js";
import { saveOpenTurns } from "../src/openTurns.js";
import { conversationToMessages } from "../src/components/conversationToMessages.js";
import type { Conversation } from "../src/client.js";
import type { Message } from "../src/state.js";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexus-presentation-"));
}

function user(id: string, text: string): Message {
  return { id, role: "user", text };
}

function basicAgent(id: string, text: string): Message {
  return {
    id,
    role: "agent",
    taskId: id,
    finalState: "completed",
    items: [{ kind: "text", content: text, complete: true }],
    replayed: true,
  };
}

function richAgent(id: string, answer: string): Message {
  return {
    id,
    role: "agent",
    taskId: id,
    finalState: "completed",
    durationMs: 1234,
    items: [
      { kind: "thinking", content: "considering", complete: true },
      { kind: "tool", source: "shell", summary: "$ pwd", fenceSource: undefined, outcome: undefined },
      { kind: "text", content: answer, complete: true },
    ],
  };
}

/** A message as it reads back from disk, where undefined fields are dropped. */
function stored(message: Message): Message {
  return JSON.parse(JSON.stringify(message)) as Message;
}

function historyFile(dir: string, contextId = "ctx_test"): string {
  return path.join(dir, ".murmur", "nexus-history", `${contextId}-presentation-history.json`);
}

describe("presentation history enrichment", () => {
  test("round-trips rich agent items without replacing authoritative user messages", () => {
    const dir = tempDir();
    const rich = richAgent("a-local", "done");
    savePresentationHistory(dir, "ctx_test", [user("u-local", "go"), rich]);

    const authoritative = [user("resume-u-0", "go"), basicAgent("resume-a-1", "done")];
    const result = enrichPresentationHistory(dir, "ctx_test", authoritative);

    assert.equal(result.length, 2);
    assert.deepStrictEqual(result[0], authoritative[0]);
    assert.deepStrictEqual(result[1], stored(rich));
    assert.equal("thinkingLayout" in result[1], false, "presentation settings are not persisted per message");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a refused user message is not saved as a turn's user text", () => {
    const dir = tempDir();
    savePresentationHistory(dir, "ctx_test", [
      user("u-1", "go"),
      { id: "u-2", role: "user", text: "never delivered", refused: true },
      richAgent("a-1", "done"),
    ]);
    const saved = JSON.parse(fs.readFileSync(historyFile(dir), "utf8")) as { turns: { userText: string }[] };
    assert.deepEqual(
      saved.turns.map((t) => t.userText),
      ["go"],
    );
    assert.ok(!fs.readFileSync(historyFile(dir), "utf8").includes("never delivered"));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("never hides a newer authoritative turn when the cache is stale", () => {
    const dir = tempDir();
    savePresentationHistory(dir, "ctx_test", [user("u1", "one"), richAgent("a1", "first")]);

    const authoritative = [
      user("u1r", "one"),
      basicAgent("a1r", "first"),
      user("u2r", "two"),
      basicAgent("a2r", "second"),
    ];
    const result = enrichPresentationHistory(dir, "ctx_test", authoritative);

    assert.equal(result.length, authoritative.length);
    assert.equal(result[1].role === "agent" ? result[1].items.length : 0, 3);
    assert.deepStrictEqual(result[2], authoritative[2]);
    assert.deepStrictEqual(result[3], authoritative[3]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("does not apply enrichment when assistant text does not match", () => {
    const dir = tempDir();
    savePresentationHistory(dir, "ctx_test", [user("u1", "old question"), richAgent("a1", "old answer")]);
    const authoritative = [user("u1r", "new question"), basicAgent("a1r", "new answer")];

    assert.deepStrictEqual(enrichPresentationHistory(dir, "ctx_test", authoritative), authoritative);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("falls back cleanly for corrupt or malformed nested data", () => {
    const dir = tempDir();
    const file = historyFile(dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      version: 2,
      contextId: "ctx_test",
      turns: [{
        index: 0,
        userText: "go",
        assistantText: "done",
        message: {
          id: "a1",
          role: "agent",
          taskId: "t1",
          finalState: "completed",
          items: [{ kind: "tool", source: "shell" }],
        },
      }],
    }));
    const authoritative = [basicAgent("a1r", "done")];

    assert.deepStrictEqual(enrichPresentationHistory(dir, "ctx_test", authoritative), authoritative);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("ignores version-one files, which hold turns flattened by an earlier replay", () => {
    const dir = tempDir();
    const file = historyFile(dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, messages: [user("u1", "go"), richAgent("a1", "done")] }));
    const authoritative = [user("ur", "go"), basicAgent("ar", "done")];

    assert.deepStrictEqual(enrichPresentationHistory(dir, "ctx_test", authoritative), authoritative);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("enriches every turn of a recorded model log with tool steps and hook-inserted context", () => {
    const dir = tempDir();
    const prompt = (text: string) => ({
      role: "user",
      content: [{ type: "text", text: `<untrusted-content source=task:event>\n${text}\n</untrusted-content>` }],
    });
    const tool = (text: string) => ({
      role: "tool",
      content: [{ type: "text", text: `<untrusted-content source=tool:shell>\n${text}\n</untrusted-content>` }],
    });
    const conversation: Conversation = {
      sessionId: "ctx_test",
      createdAt: new Date(),
      messages: [
        prompt("look at murmur.yaml"),
        { role: "assistant", content: [{ type: "text", text: "**Inspecting**\n\nreading it" }] },
        tool("name: capsule"),
        { role: "assistant", content: [{ type: "text", text: "It defines a capsule." }] },
        prompt("which model?"),
        { role: "user", content: [{ type: "text", text: "Summary of the session so far." }] },
        { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "editor", input: {} }] },
        tool("model: sol"),
        { role: "assistant", content: [{ type: "text", text: "It uses sol." }] },
      ],
    };
    const first = richAgent("a1", "It defines a capsule.");
    const second = richAgent("a2", "It uses sol.");
    savePresentationHistory(dir, "ctx_test", [
      user("u1", "look at murmur.yaml"), first,
      user("u2", "/config"),
      user("u3", "which model?"), second,
    ]);

    const replayed = conversationToMessages(conversation);
    assert.deepStrictEqual(replayed.map((m) => m.role), ["user", "agent", "user", "agent"]);

    const result = enrichPresentationHistory(dir, "ctx_test", replayed);
    assert.deepStrictEqual(result[1], stored(first));
    assert.deepStrictEqual(result[3], stored(second));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a saved turn the record lacks does not stop later turns from matching", () => {
    const dir = tempDir();
    const later = richAgent("a2", "second");
    savePresentationHistory(dir, "ctx_test", [
      user("u1", "one"), richAgent("a1", "first"),
      user("u2", "lost"), richAgent("ax", "never recorded"),
      user("u3", "two"), later,
    ]);
    const authoritative = [user("r1", "one"), basicAgent("r2", "first"), user("r3", "two"), basicAgent("r4", "second")];

    const result = enrichPresentationHistory(dir, "ctx_test", authoritative);
    assert.equal(result[1].role === "agent" ? result[1].items.length : 0, 3);
    assert.deepStrictEqual(result[3], stored(later));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a resumed session keeps its enrichment across a second resume and never saves replayed turns", () => {
    const dir = tempDir();
    const first = richAgent("a1", "first");
    savePresentationHistory(dir, "ctx_test", [user("u1", "one"), first]);

    // First resume: turn one enriched, turn two only in the record, then a new turn.
    const resumed = enrichPresentationHistory(dir, "ctx_test", [
      user("r1", "one"), basicAgent("r2", "first"),
      user("r3", "two"), basicAgent("r4", "second"),
    ]);
    const third = richAgent("a3", "third");
    savePresentationHistory(dir, "ctx_test", [...resumed, user("u5", "three"), third]);

    const saved = JSON.parse(fs.readFileSync(historyFile(dir), "utf8")) as { turns: { message: Message }[] };
    assert.deepStrictEqual(saved.turns.map((t) => t.message.id), ["a1", "a3"]);

    const again = enrichPresentationHistory(dir, "ctx_test", [
      user("s1", "one"), basicAgent("s2", "first"),
      user("s3", "two"), basicAgent("s4", "second"),
      user("s5", "three"), basicAgent("s6", "third"),
    ]);
    assert.deepStrictEqual(again[1], stored(first));
    assert.equal(again[3].role === "agent" && again[3].replayed, true);
    assert.deepStrictEqual(again[5], stored(third));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("skips turns an earlier build saved from replayed messages", () => {
    const dir = tempDir();
    const file = historyFile(dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const flattened = { ...basicAgent("resume-a-1", "first"), replayed: undefined };
    const rich = richAgent("a1", "first");
    fs.writeFileSync(file, JSON.stringify({
      version: 2,
      contextId: "ctx_test",
      turns: [
        { index: 0, userText: "one", assistantText: "first", message: flattened },
        { index: 1, userText: "one", assistantText: "first", message: rich },
      ],
    }));

    const result = enrichPresentationHistory(dir, "ctx_test", [user("r1", "one"), basicAgent("r2", "first")]);
    assert.deepStrictEqual(result[1], stored(rich));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("savePresentationHistory reports whether it had to trim", () => {
    const dir = tempDir();
    const under = savePresentationHistory(dir, "ctx_test", [user("u1", "one"), richAgent("a1", "first")]);
    assert.equal(under, false);

    const padded = "x".repeat(6 * 1024 * 1024);
    const over = savePresentationHistory(dir, "ctx_test", [
      user("u1", "one"), richAgent("a1", padded),
      user("u2", "two"), richAgent("a2", padded),
    ]);
    assert.equal(over, true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("crossing the size cap keeps the newest turns' enrichment and drops the oldest", () => {
    const dir = tempDir();
    const padded = "x".repeat(6 * 1024 * 1024);
    const pad = (message: Message): Message => {
      if (message.role !== "agent") return message;
      return { ...message, items: [{ kind: "tool", source: "shell", summary: padded, fenceSource: undefined, outcome: undefined }, ...message.items] };
    };
    const first = pad(richAgent("a1", "first"));
    const second = pad(richAgent("a2", "second"));

    const trimmed = savePresentationHistory(dir, "ctx_test", [
      user("u1", "one"), first,
      user("u2", "two"), second,
    ]);
    assert.equal(trimmed, true);

    const authoritative = [user("r1", "one"), basicAgent("r2", "first"), user("r3", "two"), basicAgent("r4", "second")];
    const result = enrichPresentationHistory(dir, "ctx_test", authoritative);

    // The oldest turn no longer fits and was dropped: it comes back as its
    // plain authoritative form, not an error, and does not block later turns.
    assert.deepStrictEqual(result[1], authoritative[1]);
    // The newest turn fit under the cap and kept its rich enrichment.
    assert.deepStrictEqual(result[3], stored(second));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("presentation history summary", () => {
  test("summary counts open turns", () => {
    const dir = tempDir();
    const open = (taskId: string, userText: string) => ({
      taskId,
      sessionId: "ses_one",
      userText,
      state: "queued" as const,
      items: [],
      savedAt: 1,
    });
    // Nothing saved: no row to name.
    assert.equal(presentationHistorySummary(dir, "ctx_test"), null);

    // Only an open turn: its prompt names the row, and it counts as a prompt and an answer.
    saveOpenTurns(dir, "ctx_test", [open("tsk_1", "  first, still running  ")]);
    assert.deepEqual(presentationHistorySummary(dir, "ctx_test"), { firstPrompt: "first, still running", messageCount: 2 });

    // Settled turns name it first; every open turn still counts 2.
    savePresentationHistory(dir, "ctx_test", [user("u1", "settled one"), richAgent("a-tsk_0", "done")]);
    saveOpenTurns(dir, "ctx_test", [open("tsk_1", "first"), open("tsk_2", "second")]);
    assert.deepEqual(presentationHistorySummary(dir, "ctx_test"), { firstPrompt: "settled one", messageCount: 6 });

    // An open turn the history already settled is not counted twice.
    saveOpenTurns(dir, "ctx_test", [open("a-tsk_0", "settled one")]);
    assert.deepEqual(presentationHistorySummary(dir, "ctx_test"), { firstPrompt: "settled one", messageCount: 2 });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
