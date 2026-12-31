// The open-turns file: what a window saves of the turns it has not seen settle, how a
// later window reads it, how saved items join a replay, and how a turn nexus can no
// longer follow is shown.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { interruptedTurnMessages, loadOpenTurns, mergeAdoptedItems, saveOpenTurns } from "../src/openTurns.js";
import type { OpenTurn } from "../src/openTurns.js";
import { historyDir } from "../src/presentationHistory.js";
import type { DisplayItem, Message } from "../src/state.js";

const scratch: string[] = [];
after(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-open-turns-"));
  scratch.push(dir);
  return dir;
}

function openFile(dir: string, contextId = "ctx_test"): string {
  return path.join(dir, ".murmur", "nexus-history", `${contextId}-open-turns.json`);
}

const text = (content: string, complete = true): DisplayItem => ({ kind: "text", content, complete });
const tool = (summary: string): DisplayItem => ({ kind: "tool", source: "shell", summary, fenceSource: undefined, outcome: undefined });

function turn(overrides: Partial<OpenTurn> = {}): OpenTurn {
  return {
    taskId: "tsk_1",
    sessionId: "ses_one",
    userText: "do the thing",
    state: "running",
    items: [text("looking"), tool("$ ls")],
    startedAt: 1_000,
    savedAt: 2_000,
    ...overrides,
  };
}

describe("open turns file", () => {
  test("save and load round-trip", () => {
    const dir = tempDir();
    const turns = [turn(), turn({ taskId: "tsk_2", state: "queued", items: [], startedAt: undefined })];
    saveOpenTurns(dir, "ctx_test", turns);
    const file = openFile(dir);
    assert.ok(fs.existsSync(file));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const body = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(body.version, 1);
    assert.equal(body.contextId, "ctx_test");
    assert.deepEqual(body.turns.map((t: OpenTurn) => t.taskId), ["tsk_1", "tsk_2"]);
    assert.deepEqual(loadOpenTurns(dir, "ctx_test", []), JSON.parse(JSON.stringify(turns)));
    // No temp file is left beside it.
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["ctx_test-open-turns.json"]);
  });

  test("the file sits beside the presentation history, under the same safe id", () => {
    const dir = tempDir();
    saveOpenTurns(dir, "ctx/odd:id", [turn()]);
    const { dir: folder, safeId } = historyDir(dir, "ctx/odd:id");
    assert.equal(safeId, "ctx_odd_id");
    assert.ok(fs.existsSync(path.join(folder, "ctx_odd_id-open-turns.json")));
  });

  test("pending items are never written", () => {
    const dir = tempDir();
    saveOpenTurns(dir, "ctx_test", [
      turn({ items: [text("a"), { kind: "pending", toolCallId: "c1", toolName: "shell", inputBytes: 3 }] }),
    ]);
    assert.deepEqual(loadOpenTurns(dir, "ctx_test", [])[0]!.items, [text("a")]);
  });

  test("an empty list removes the file", () => {
    const dir = tempDir();
    saveOpenTurns(dir, "ctx_test", [turn()]);
    assert.ok(fs.existsSync(openFile(dir)));
    saveOpenTurns(dir, "ctx_test", []);
    assert.ok(!fs.existsSync(openFile(dir)));
    // An absent file is fine.
    saveOpenTurns(dir, "ctx_test", []);
    assert.deepEqual(loadOpenTurns(dir, "ctx_test", []), []);
  });

  test("a work folder that is gone is not created by a save", () => {
    const dir = path.join(tempDir(), "gone");
    saveOpenTurns(dir, "ctx_test", [turn()]);
    assert.ok(!fs.existsSync(dir));
  });

  test("a file over the cap keeps the turns with items: [] and itemsDropped", () => {
    const dir = tempDir();
    const big = "x".repeat(6 * 1024 * 1024);
    saveOpenTurns(dir, "ctx_test", [
      turn({ items: [text(big)] }),
      turn({ taskId: "tsk_2", state: "queued", items: [text(big)] }),
    ]);
    const loaded = loadOpenTurns(dir, "ctx_test", []);
    assert.deepEqual(loaded.map((t) => [t.taskId, t.items, t.itemsDropped]), [
      ["tsk_1", [], true],
      ["tsk_2", [], true],
    ]);
  });

  test("an invalid turn is skipped", () => {
    const dir = tempDir();
    saveOpenTurns(dir, "ctx_test", [turn(), turn({ taskId: "tsk_2" }), turn({ taskId: "tsk_3" })]);
    const file = openFile(dir);
    const body = JSON.parse(fs.readFileSync(file, "utf8"));
    body.turns[0].state = "finished";
    body.turns[1].items = [{ kind: "pending", toolCallId: "c", toolName: "t", inputBytes: 1 }];
    fs.writeFileSync(file, JSON.stringify(body));
    assert.deepEqual(loadOpenTurns(dir, "ctx_test", []).map((t) => t.taskId), ["tsk_3"]);
  });

  test("a wrong contextId or version gives []", () => {
    const dir = tempDir();
    saveOpenTurns(dir, "ctx_test", [turn()]);
    const file = openFile(dir);
    const body = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...body, contextId: "ctx_other" }));
    assert.deepEqual(loadOpenTurns(dir, "ctx_test", []), []);
    fs.writeFileSync(file, JSON.stringify({ ...body, version: 2 }));
    assert.deepEqual(loadOpenTurns(dir, "ctx_test", []), []);
    fs.writeFileSync(file, "{not json");
    assert.deepEqual(loadOpenTurns(dir, "ctx_test", []), []);
  });

  test("an open turn already settled in the history file is dropped on load", () => {
    const dir = tempDir();
    saveOpenTurns(dir, "ctx_test", [turn(), turn({ taskId: "tsk_2", state: "queued" })]);
    const settled: Message[] = [
      { id: "history-u-0", role: "user", text: "do the thing" },
      { id: "a-tsk_1", role: "agent", taskId: "tsk_1", finalState: "completed", items: [text("done")] },
    ];
    assert.deepEqual(loadOpenTurns(dir, "ctx_test", settled).map((t) => t.taskId), ["tsk_2"]);
  });
});

describe("two windows on one conversation", () => {
  const dir = tempDir();
  const a = turn({ taskId: "tsk_a", state: "queued" });
  const b = turn({ taskId: "tsk_b" });
  const mineA = new Set(["tsk_a"]);
  const mineB = new Set(["tsk_b"]);
  const loaded = () => loadOpenTurns(dir, "ctx_test", []).map((t) => t.taskId);

  test("a window's save keeps the turns another window has open", () => {
    saveOpenTurns(dir, "ctx_test", [a], mineA);
    saveOpenTurns(dir, "ctx_test", [b], mineB);
    assert.deepEqual(loaded(), ["tsk_b", "tsk_a"]);
    saveOpenTurns(dir, "ctx_test", [], mineA);
    assert.deepEqual(loaded(), ["tsk_b"]);
  });

  test("the file goes once no window has a turn open", () => {
    saveOpenTurns(dir, "ctx_test", [], mineB);
    assert.deepEqual(fs.readdirSync(path.dirname(openFile(dir))), []);
  });

  test("over the cap, this window's items go before another window's", () => {
    const work = tempDir();
    saveOpenTurns(work, "ctx_test", [a], mineA);
    saveOpenTurns(work, "ctx_test", [turn({ taskId: "tsk_b", items: [text("x".repeat(11 * 1024 * 1024))] })], mineB);
    const [mine, other] = loadOpenTurns(work, "ctx_test", []);
    assert.equal(mine!.taskId, "tsk_b");
    assert.deepEqual(mine!.items, []);
    assert.equal(mine!.itemsDropped, true);
    assert.deepEqual(other!.items, a.items.map((item) => JSON.parse(JSON.stringify(item))));
    assert.equal(other!.itemsDropped, undefined);
  });
});

describe("mergeAdoptedItems", () => {
  const t1 = text("first");
  const t2 = text("second");
  const tool1 = tool("$ one");
  const tool2 = tool("$ two");
  const tool3 = tool("$ three");
  const tool9 = tool("$ nine");

  test("saved is a prefix of the replay: the replay is shown", () => {
    assert.deepEqual(mergeAdoptedItems([t1, tool1], [t1, tool1, tool2]), { items: [t1, tool1, tool2], gap: false });
  });

  test("the replay starts inside what was saved: the overlap is shown once", () => {
    assert.deepEqual(mergeAdoptedItems([t1, tool1, t2], [tool1, t2, tool3]), { items: [t1, tool1, t2, tool3], gap: false });
  });

  test("an incomplete saved text matches the replay's longer one", () => {
    assert.deepEqual(mergeAdoptedItems([text("Hel", false)], [text("Hello", true)]), { items: [text("Hello", true)], gap: false });
  });

  test("a replay that does not overlap is appended and reports a gap", () => {
    assert.deepEqual(mergeAdoptedItems([t1], [tool9]), { items: [t1, tool9], gap: true });
  });

  test("an empty replay shows what was saved", () => {
    assert.deepEqual(mergeAdoptedItems([t1, tool1], []), { items: [t1, tool1], gap: false });
    assert.deepEqual(mergeAdoptedItems([], [tool9]), { items: [tool9], gap: false });
  });

  test("a replayed call still being written is the saved call it will become", () => {
    const call = (summary: string, toolCallId: string): DisplayItem =>
      ({ kind: "tool", source: "bash", summary, fenceSource: undefined, outcome: { isError: false, exitCode: 0, durationMs: 5, truncated: false, toolCallId } });
    const pending = (toolCallId: string, toolName = "bash"): DisplayItem => ({ kind: "pending", toolCallId, toolName, inputBytes: undefined });
    const one = call("step-one", "c1");
    const two = call("step-two", "c2");
    assert.deepEqual(mergeAdoptedItems([one, two], [pending("c1")]), { items: [one, two], gap: false });
    assert.deepEqual(mergeAdoptedItems([one, two], [one, pending("c2")]), { items: [one, two], gap: false });
    assert.deepEqual(mergeAdoptedItems([one, two], [one, two, pending("c3")]), { items: [one, two, pending("c3")], gap: false });
    // A different call is no match.
    assert.equal(mergeAdoptedItems([one], [pending("c9")]).gap, true);
    // Without an id, the tool name decides.
    assert.equal(mergeAdoptedItems([tool("$ ls")], [pending("c1", "shell")]).gap, false);
  });

  test("a replay still catching up on what was saved reports no gap", () => {
    assert.deepEqual(mergeAdoptedItems([t1, tool1, t2], [t1]), { items: [t1, tool1, t2], gap: false });
    assert.deepEqual(mergeAdoptedItems([t1, tool1, t2], [tool1, text("sec", false)]), { items: [t1, tool1, t2], gap: false });
  });
});

describe("interruptedTurnMessages", () => {
  test("gives the prompt and an interrupted answer naming the trace", () => {
    const [user, agent] = interruptedTurnMessages(turn({ items: [text("half", false)] }), "/work/dir");
    assert.deepEqual(user, { id: "history-open-u-tsk_1", role: "user", text: "do the thing" });
    assert.deepEqual(agent, {
      id: "a-tsk_1",
      role: "agent",
      taskId: "tsk_1",
      finalState: "failed",
      interrupted: true,
      items: [text("half", true)],
      reason:
        "this turn had not finished when the window that sent it closed, and the capsule that ran it has ended since, "
        + "so nexus has only what it saw. The capsule's own record: mur trace show ses_one --workdir=/work/dir",
    });
  });

  test("says when the steps were too large to keep", () => {
    const [, agent] = interruptedTurnMessages(turn({ items: [], itemsDropped: true }), "/work/dir");
    assert.equal(agent.role === "agent" && agent.reason,
      "this turn had not finished when the window that sent it closed, and the capsule that ran it has ended since, "
      + "so nexus has only what it saw (its steps were too large to keep). "
      + "The capsule's own record: mur trace show ses_one --workdir=/work/dir");
  });
});

describe("S11: two windows' open turns", () => {
  const ids = (dir: string) => loadOpenTurns(dir, "ctx_test", []).map((t) => t.taskId);

  test("S11: with `mine`, another window's turns are kept, and each keeps its place", () => {
    const dir = tempDir();
    saveOpenTurns(dir, "ctx_test", [turn({ taskId: "tsk_a" })], new Set(["tsk_a"]));
    saveOpenTurns(dir, "ctx_test", [turn({ taskId: "tsk_b" })], new Set(["tsk_b"]));
    assert.deepEqual(ids(dir), ["tsk_a", "tsk_b"]);
    saveOpenTurns(dir, "ctx_test", [turn({ taskId: "tsk_a" })], new Set(["tsk_a"]));
    assert.deepEqual(ids(dir), ["tsk_a", "tsk_b"]);
    // This window's turn settled: only its own entry goes.
    saveOpenTurns(dir, "ctx_test", [], new Set(["tsk_a"]));
    assert.deepEqual(ids(dir), ["tsk_b"]);
    saveOpenTurns(dir, "ctx_test", [], new Set(["tsk_b"]));
    assert.ok(!fs.existsSync(openFile(dir)));
  });

  test("S11: without `mine` the file is replaced", () => {
    const dir = tempDir();
    saveOpenTurns(dir, "ctx_test", [turn({ taskId: "tsk_a" })]);
    saveOpenTurns(dir, "ctx_test", [turn({ taskId: "tsk_b" })]);
    assert.deepEqual(ids(dir), ["tsk_b"]);
  });
});
