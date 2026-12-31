import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

import { enrichPresentationHistory, presentationHistoryMessages, presentationHistorySummary, savePresentationHistory } from "../src/presentationHistory.js";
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

describe("two windows on one conversation", () => {
  const MIB = 1024 * 1024;
  const CAP = 10 * MIB;

  /** One turn as a window holds it: its own prompt and the answer. */
  const exchange = (taskId: string, answer = `answer ${taskId}`): Message[] => [user(`u-${taskId}`, `prompt ${taskId}`), richAgent(taskId, answer)];

  /** What reads back, as `[prompt, task id]` for each turn. */
  function readBack(dir: string): Array<[string, string]> {
    const messages = presentationHistoryMessages(dir, "ctx_test") ?? [];
    const turns: Array<[string, string]> = [];
    let prompt = "";
    for (const message of messages) {
      if (message.role === "user") prompt = message.text;
      else turns.push([prompt, message.taskId]);
    }
    return turns;
  }
  const expected = (...ids: string[]): Array<[string, string]> => ids.map((id) => [`prompt ${id}`, id]);

  test("two writers saving alternately keep every turn of both, once and in order", () => {
    const dir = tempDir();
    const a: Message[] = [];
    const b: Message[] = [];
    for (const [list, id] of [[a, "a1"], [b, "b1"], [a, "a2"], [b, "b2"]] as const) {
      list.push(...exchange(id));
      savePresentationHistory(dir, "ctx_test", list);
    }
    assert.deepEqual(readBack(dir), expected("a1", "b1", "a2", "b2"));
    const ids = (presentationHistoryMessages(dir, "ctx_test") ?? []).map((m) => m.id);
    assert.equal(new Set(ids).size, ids.length, "every message id is unique");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a turn both windows followed is saved once", () => {
    const dir = tempDir();
    savePresentationHistory(dir, "ctx_test", exchange("shared"));
    savePresentationHistory(dir, "ctx_test", [...exchange("b1"), ...exchange("shared")]);
    assert.deepEqual(readBack(dir), expected("shared", "b1"));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("an interrupted turn is replaced in place once it finishes, and never the other way round", () => {
    const dir = tempDir();
    const cut: Message = { ...(richAgent("x", "half") as Extract<Message, { role: "agent" }>), finalState: "failed", interrupted: true };
    const interrupted = [user("u-x", "prompt x"), cut];
    savePresentationHistory(dir, "ctx_test", interrupted);
    savePresentationHistory(dir, "ctx_test", exchange("y"));
    savePresentationHistory(dir, "ctx_test", exchange("x", "finished"));
    assert.deepEqual(readBack(dir), expected("x", "y"));
    const answer = presentationHistoryMessages(dir, "ctx_test")![1];
    assert.deepStrictEqual(answer, stored(richAgent("x", "finished")));

    const before = fs.readFileSync(historyFile(dir), "utf8");
    savePresentationHistory(dir, "ctx_test", interrupted);
    assert.equal(fs.readFileSync(historyFile(dir), "utf8"), before);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("the cap holds across two writers and a trimmed turn does not come back", () => {
    const dir = tempDir();
    const writers = [
      { messages: [] as Message[], held: new Set<string>() },
      { messages: [] as Message[], held: new Set<string>() },
    ];
    const padded = "x".repeat(1.5 * MIB);
    const saved: string[] = [];
    let trimmed = false;
    for (let i = 0; i < 8; i++) {
      const writer = writers[i % 2]!;
      const id = `t${i}`;
      writer.messages.push(...exchange(id, padded));
      saved.push(id);
      trimmed = savePresentationHistory(dir, "ctx_test", writer.messages, writer.held) || trimmed;
      assert.ok(fs.statSync(historyFile(dir)).size <= CAP);
      const ids = readBack(dir).map(([, taskId]) => taskId);
      assert.ok(ids.length > 0);
      assert.deepEqual(ids, saved.slice(saved.length - ids.length), "the newest turns, in order, with no gap");
    }
    assert.equal(trimmed, true);
    assert.ok(readBack(dir).length < saved.length);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a turn too large for the file leaves the others", () => {
    const dir = tempDir();
    savePresentationHistory(dir, "ctx_test", exchange("a"));
    assert.equal(savePresentationHistory(dir, "ctx_test", exchange("huge", "x".repeat(11 * MIB))), true);
    assert.deepEqual(readBack(dir), expected("a"));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a window writes what it has when the file is gone", () => {
    const dir = tempDir();
    const held = new Set<string>();
    const messages = exchange("a");
    savePresentationHistory(dir, "ctx_test", messages, held);
    fs.rmSync(historyFile(dir));
    messages.push(...exchange("b"));
    savePresentationHistory(dir, "ctx_test", messages, held);
    assert.deepEqual(readBack(dir), expected("a", "b"));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a file that cannot be read is not overwritten", (t) => {
    const dir = tempDir();
    savePresentationHistory(dir, "ctx_test", exchange("a"));
    const file = historyFile(dir);
    const before = fs.readFileSync(file);
    const read = fs.readFileSync;
    const mocked = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
      if (args[0] === file) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      return read(...args);
    });
    const held = new Set<string>();
    assert.equal(savePresentationHistory(dir, "ctx_test", exchange("b"), held), false);
    mocked.mock.restore();
    assert.deepEqual(fs.readFileSync(file), before);
    assert.equal(held.size, 0);

    savePresentationHistory(dir, "ctx_test", exchange("b"), held);
    assert.deepEqual(readBack(dir), expected("a", "b"));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a save goes ahead when the lock cannot be taken", () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, ".murmur", "nexus-history.lock"), { recursive: true });
    savePresentationHistory(dir, "ctx_test", exchange("a"));
    savePresentationHistory(dir, "ctx_test", exchange("b"));
    assert.deepEqual(readBack(dir), expected("a", "b"));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("processes saving at once lose nothing", async () => {
    const dir = tempDir();
    const child = fileURLToPath(new URL("./support/savedTurnsRaceChild.ts", import.meta.url));
    const names = ["a", "b", "c", "d"];
    const turns = 10;
    const children = names.map((name) => fork(child, [dir, "ctx_test", name, String(turns)], { execArgv: ["--import", "tsx"] }));
    const exits = children.map((c) => new Promise<number | null>((resolve) => c.once("exit", resolve)));
    await Promise.all(children.map((c, i) => Promise.race([
      new Promise<void>((resolve) => c.once("message", () => resolve())),
      exits[i]!.then((code) => assert.fail(`child ${names[i]} exited with ${code} before it was ready`)),
    ])));
    for (const c of children) c.send("go");
    assert.deepEqual(await Promise.all(exits), [0, 0, 0, 0]);

    const ids = readBack(dir).map(([, taskId]) => taskId);
    assert.equal(ids.length, names.length * turns);
    for (const name of names) {
      assert.deepEqual(ids.filter((id) => id.startsWith(`${name}-`)), Array.from({ length: turns }, (_, i) => `${name}-${i}`));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("S11: an observed turn is not saved", () => {
    const dir = tempDir();
    const observed = { ...richAgent("theirs", "theirs"), observed: true } as Message;
    savePresentationHistory(dir, "ctx_test", [observed, ...exchange("a")]);
    assert.deepEqual(readBack(dir), expected("a"));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("each answer is saved with its own task's prompt", () => {
  const sent = (id: string, text: string, extra: Partial<Extract<Message, { role: "user" }>> = {}): Message =>
    ({ id, role: "user", text, ...extra });
  const prompts = (dir: string) =>
    presentationHistoryMessages(dir, "ctx_test")!.map((m) => (m.role === "user" ? m.text : m.taskId));

  test("prompts that stand before both answers pair by task id, an answer to a question never", () => {
    const dir = tempDir();
    savePresentationHistory(dir, "ctx_test", [
      sent("u1", "own prompt", { taskId: "t1" }),
      sent("u2", "other prompt", { taskId: "t2" }),
      sent("u3", "main", { taskId: "t2", answer: true }),
      richAgent("t2", "answer two"),
      richAgent("t1", "answer one"),
    ]);
    assert.deepEqual(prompts(dir), ["other prompt", "t2", "own prompt", "t1"]);
  });

  test("prompts naming no task pair as before: the last one above the answer", () => {
    const dir = tempDir();
    savePresentationHistory(dir, "ctx_test", [
      user("u1", "first"),
      richAgent("t1", "answer one"),
      user("u2", "second"),
      sent("u3", "refused", { refused: true }),
      sent("u4", "someone else's", { taskId: "t9" }),
      richAgent("t2", "answer two"),
    ]);
    assert.deepEqual(prompts(dir), ["first", "t1", "second", "t2"]);
  });
});
