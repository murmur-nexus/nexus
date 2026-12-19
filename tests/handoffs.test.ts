// The hand-off rows: what a session's tool calls, results and task ends make of them,
// and what a followed child's own events add.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  HANDOFF_DONE_LINGER_MS,
  HandoffTracker,
  INSIDE_HARNESS_NOTE,
  formatElapsed,
  handoffRowText,
  parseDelegateResult,
  parseMemberCallResult,
  sanitizeWireText,
} from "../src/handoffs.js";
import type { HandoffSource } from "../src/handoffs.js";
import type { A2AEvent } from "../src/client.js";

const SESSION: HandoffSource = { kind: "session" };

const started = (taskId: string, toolCallId: string, toolName: string): A2AEvent =>
  ({ type: "TaskToolCallStartedEvent", taskId, toolCallId, toolName });
const artifact = (
  taskId: string,
  toolName: string,
  content: unknown,
  toolCallId: string | null,
  isError?: boolean,
): A2AEvent =>
  ({
    type: "TaskArtifactUpdateEvent",
    taskId,
    artifact: {
      tool_name: toolName,
      content,
      fence_source: null,
      tool_call_id: toolCallId,
      is_error: isError,
      duration_ms: null,
      exit_code: null,
      truncated: undefined,
      raw: {},
    },
    final: false,
  }) as A2AEvent;
const status = (taskId: string, state: string, final: boolean, extra: Record<string, unknown> = {}): A2AEvent =>
  ({ type: "TaskStatusUpdateEvent", taskId, status: { state, ...extra }, final }) as A2AEvent;

const DELEGATED = {
  delegation_id: "dlg_1",
  session_id: "ses_child",
  capsule: "reviewer",
  version: "1.0.0",
  status: "started",
  child_workdir: "/tmp/child",
};
const fenced = (tool: string, obj: object, note?: string) =>
  `<untrusted-content source=tool:${tool}>\n${JSON.stringify(obj)}\n</untrusted-content>${note ? `\n${note}` : ""}`;

describe("a delegate call adds a sub-capsule row", () => {
  const shapes: [string, unknown][] = [
    ["an object", DELEGATED],
    ["a JSON string", JSON.stringify(DELEGATED)],
    ["a fenced string with a note after it", fenced("delegate-task", DELEGATED, "[delegate-task] the child is running")],
  ];
  for (const [name, content] of shapes) {
    test(`content as ${name}`, () => {
      const t = new HandoffTracker();
      assert.equal(t.note(SESSION, started("tsk_p", "call_1", "delegate-task"), 0), true);
      assert.equal(t.rows()[0].state, "starting");
      assert.equal(t.rows()[0].kind, "sub-capsule");
      t.note(SESSION, artifact("tsk_p", "delegate-task", content, "call_1"), 1000);
      const rows = t.rows();
      assert.equal(rows.length, 1);
      const row = rows[0];
      assert.equal(row.id, "call_1");
      assert.equal(row.kind, "sub-capsule");
      assert.equal(row.state, "working");
      assert.equal(row.name, "reviewer");
      assert.equal(row.capsule, "reviewer@1.0.0");
      assert.equal(row.sessionId, "ses_child");
      assert.equal(row.delegationId, "dlg_1");
      assert.equal(row.callerTaskId, "tsk_p");
      assert.deepEqual(row.reach, { kind: "pending" });
      assert.equal(row.depth, 0);
      assert.equal(handoffRowText(row, 13_000), "sub-capsule reviewer@1.0.0 · working · 13s · finding its door…");
    });
  }

  test("a failed delegation stays failed, with its output as the reason", () => {
    const t = new HandoffTracker();
    t.note(SESSION, started("tsk_p", "call_1", "delegate-task"), 0);
    t.note(SESSION, artifact("tsk_p", "delegate-task", { delegation_id: "dlg_1", capsule: "reviewer", version: "1.0.0", status: "failed", output: "no such capsule" }, "call_1"), 3000);
    const row = t.rows()[0];
    assert.equal(row.state, "failed");
    assert.equal(handoffRowText(row, 99_000), "sub-capsule reviewer@1.0.0 · failed · 3s · no such capsule");
  });

  test("a result with no tool_call_id and no started event is keyed by its delegation id", () => {
    const t = new HandoffTracker();
    t.note(SESSION, artifact("tsk_p", "delegate-task", DELEGATED, null), 0);
    assert.equal(t.rows().length, 1);
    assert.equal(t.rows()[0].id, "dlg_1");
    assert.equal(t.rows()[0].state, "working");
  });

  test("two hand-offs in one turn are two rows, in the order they started", () => {
    const t = new HandoffTracker();
    t.note(SESSION, started("tsk_p", "call_1", "delegate-task"), 0);
    t.note(SESSION, started("tsk_p", "call_2", "call-member"), 10);
    t.note(SESSION, artifact("tsk_p", "call-member", { call_id: "mcl_1", member: "worker", status: "started", task_id: "tsk_w" }, "call_2"), 20);
    t.note(SESSION, artifact("tsk_p", "delegate-task", DELEGATED, "call_1"), 30);
    assert.deepEqual(t.rows().map((r) => r.id), ["call_1", "call_2"]);
  });
});

describe("a member call adds a member row", () => {
  test("started reads working; the capsule shows once known", () => {
    const t = new HandoffTracker();
    t.note(SESSION, started("tsk_l", "call_1", "call-member"), 0);
    t.note(SESSION, artifact("tsk_l", "call-member", fenced("call-member", { call_id: "mcl_1", member: "worker", status: "started", task_id: "tsk_w" }, "[call-member] worker started"), "call_1"), 0);
    const row = t.rows()[0];
    assert.equal(row.kind, "member");
    assert.equal(row.name, "worker");
    assert.equal(row.memberTaskId, "tsk_w");
    assert.equal(row.callId, "mcl_1");
    assert.equal(row.state, "working");
    t.setReach(row.id, { kind: "reachable" }, "tm-team-worker@0.1.0");
    assert.equal(handoffRowText(t.rows()[0], 12_000), "member worker · tm-team-worker@0.1.0 · working · 12s");
  });

  test("busy reads waiting", () => {
    const t = new HandoffTracker();
    t.note(SESSION, artifact("tsk_l", "call-member", { call_id: "mcl_1", member: "worker", status: "busy", output: "worker is busy" }, "call_1"), 0);
    assert.equal(t.rows()[0].state, "waiting");
  });

  for (const outcome of ["failed", "rejected"]) {
    test(`a ${outcome} call stays, with its output as the reason`, () => {
      const t = new HandoffTracker();
      t.note(SESSION, artifact("tsk_l", "call-member", { call_id: "mcl_1", member: "worker", status: outcome, output: "worker said no" }, "call_1"), 0);
      t.note(SESSION, status("tsk_l", "completed", true), 1000);
      t.prune(10 * HANDOFF_DONE_LINGER_MS);
      const row = t.rows()[0];
      assert.equal(row.state, "failed");
      assert.equal(row.reason, "worker said no");
    });
  }
});

describe("a refused call adds no row", () => {
  for (const [tool, text] of [
    ["call-member", "member reviewer is not in this formation's allow list"],
    ["delegate-task", "delegate-task refused: capsule `x` is not in capabilities.spawn.allow"],
  ]) {
    test(`${tool}: the placeholder goes`, () => {
      const t = new HandoffTracker();
      t.note(SESSION, started("tsk_p", "call_1", tool), 0);
      assert.equal(t.rows().length, 1);
      assert.equal(t.note(SESSION, artifact("tsk_p", tool, text, "call_1", true), 10), true);
      assert.deepEqual(t.rows(), []);
      assert.ok(t.isEmpty());
    });
  }

  test("JSON without the id is a refusal too", () => {
    const t = new HandoffTracker();
    t.note(SESSION, started("tsk_p", "call_1", "call-member"), 0);
    t.note(SESSION, artifact("tsk_p", "call-member", { error: "no task running" }, "call_1"), 10);
    assert.ok(t.isEmpty());
  });
});

describe("a finished row lingers 30 seconds; a failed one waits to be cleared", () => {
  test("present at 34.9 s, gone at 35 s", () => {
    const t = new HandoffTracker();
    t.note(SESSION, artifact("tsk_l", "call-member", { call_id: "mcl_1", member: "worker", status: "started", task_id: "tsk_w" }, "call_1"), 0);
    t.note(SESSION, status("tsk_l", "completed", true), 5000);
    assert.equal(t.rows()[0].state, "done");
    assert.equal(t.rows()[0].settledAt, 5000);
    assert.equal(t.prune(34_900), false);
    assert.equal(t.rows().length, 1);
    assert.equal(t.prune(35_000), true);
    assert.ok(t.isEmpty());
  });

  test("a failed row is never pruned, and dismiss removes it", () => {
    const t = new HandoffTracker();
    t.note(SESSION, artifact("tsk_l", "call-member", { call_id: "mcl_1", member: "worker", status: "started", task_id: "tsk_w" }, "call_1"), 0);
    t.note(SESSION, status("tsk_l", "failed", true, { reason: "boom" }), 1000);
    t.prune(1_000_000);
    assert.equal(t.rows().length, 1);
    assert.equal(t.dismiss("call_1"), true);
    assert.ok(t.isEmpty());
  });

  test("a live row cannot be dismissed", () => {
    const t = new HandoffTracker();
    t.note(SESSION, artifact("tsk_l", "call-member", { call_id: "mcl_1", member: "worker", status: "started", task_id: "tsk_w" }, "call_1"), 0);
    assert.equal(t.dismiss("call_1"), false);
    assert.equal(t.rows().length, 1);
  });
});

describe("the harness's own rows", () => {
  for (const tool of ["Agent", "Task"]) {
    test(`${tool}: a subagent row inside the harness, settled by its result`, () => {
      const t = new HandoffTracker();
      t.note(SESSION, started("tsk_p", "toolu_1", tool), 0);
      const row = t.rows()[0];
      assert.equal(row.kind, "subagent");
      assert.equal(row.state, "working");
      assert.deepEqual(row.reach, { kind: "inside-harness" });
      assert.equal(handoffRowText(row, 2000), `subagent · ${INSIDE_HARNESS_NOTE} · working · 2s`);
      t.note(SESSION, artifact("tsk_p", tool, "found it", "toolu_1", false), 4000);
      assert.equal(t.rows()[0].state, "done");
      assert.deepEqual(t.needingReach(), []);
      assert.deepEqual(t.toFollow(), []);
    });
  }

  test("a subagent result with no started row adds a settled row; an error reads failed", () => {
    const t = new HandoffTracker();
    t.note(SESSION, artifact("tsk_p", "Agent", "it broke", "toolu_9", true), 0);
    assert.equal(t.rows()[0].state, "failed");
  });

  test("a background Bash gives a background-shell row; a foreground one gives none", () => {
    const t = new HandoffTracker();
    t.note(SESSION, started("tsk_p", "toolu_1", "Bash"), 0);
    assert.ok(t.isEmpty(), "a started Bash adds nothing");
    t.note(SESSION, artifact("tsk_p", "Bash", "total 4\nsrc", "toolu_1"), 0);
    assert.ok(t.isEmpty(), "a foreground Bash adds nothing");
    t.note(SESSION, artifact("tsk_p", "Bash", "Command running in background with ID: bash_3", "toolu_2"), 0);
    const row = t.rows()[0];
    assert.equal(row.kind, "background-shell");
    assert.equal(row.name, "bash_3");
    assert.equal(row.state, "working");
    assert.deepEqual(row.reach, { kind: "inside-harness" });
    assert.equal(handoffRowText(row, 1000), `background shell bash_3 · ${INSIDE_HARNESS_NOTE} · working · 1s`);
  });
});

describe("the tree from a followed child's events", () => {
  function memberRow(): HandoffTracker {
    const t = new HandoffTracker();
    t.note(SESSION, artifact("tsk_l", "call-member", { call_id: "mcl_1", member: "worker", status: "started", task_id: "tsk_w" }, "call_1"), 0);
    return t;
  }
  const child: HandoffSource = { kind: "row", rowId: "call_1" };

  test("the member's hand-offs in its own task nest under it; other tasks of it add nothing", () => {
    const t = memberRow();
    t.note(child, started("tsk_other", "c_9", "delegate-task"), 5);
    assert.equal(t.rows().length, 1, "another task of the member adds nothing");
    t.note(child, started("tsk_w", "c_1", "delegate-task"), 10);
    t.note(child, artifact("tsk_w", "delegate-task", DELEGATED, "c_1"), 20);
    const rows = t.rows();
    assert.equal(rows.length, 2);
    assert.equal(rows[1].parentId, "call_1");
    assert.equal(rows[1].depth, 1);
    assert.equal(rows[1].callerTaskId, "tsk_w");
    assert.equal(rows[1].capsule, "reviewer@1.0.0");
  });

  test("its task's status moves the row to waiting, then done", () => {
    const t = memberRow();
    t.note(child, status("tsk_w", "input-required", false, { prompt: "which?" }), 10);
    assert.equal(t.rows()[0].state, "waiting");
    t.note(child, status("tsk_w", "working", false), 20);
    assert.equal(t.rows()[0].state, "working");
    t.note(child, status("tsk_other", "completed", true), 25);
    assert.equal(t.rows()[0].state, "working", "another task's end is not this hand-off's");
    t.note(child, status("tsk_w", "completed", true), 30);
    assert.equal(t.rows()[0].state, "done");
    assert.equal(t.rows()[0].settledAt, 30);
  });

  test("a child's failure carries its reason", () => {
    const t = memberRow();
    t.note(child, status("tsk_w", "failed", true, { reason: "out of budget" }), 30);
    assert.equal(t.rows()[0].state, "failed");
    assert.equal(t.rows()[0].reason, "out of budget");
  });

  test("no row is added past the deepest level", () => {
    const t = new HandoffTracker();
    t.note(SESSION, artifact("tsk_0", "delegate-task", { ...DELEGATED, delegation_id: "d0" }, "a"), 0);
    t.note({ kind: "row", rowId: "a" }, artifact("tsk_1", "delegate-task", { ...DELEGATED, delegation_id: "d1" }, "b"), 1);
    const depth1 = t.rows()[1].id;
    t.note({ kind: "row", rowId: depth1 }, artifact("tsk_2", "delegate-task", { ...DELEGATED, delegation_id: "d2" }, "c"), 2);
    const depth2 = t.rows()[2].id;
    assert.deepEqual(t.rows().map((r) => r.depth), [0, 1, 2]);
    t.note({ kind: "row", rowId: depth2 }, artifact("tsk_3", "delegate-task", { ...DELEGATED, delegation_id: "d3" }, "d"), 3);
    assert.equal(t.rows().length, 3);
    for (const id of ["a", depth1, depth2]) t.setReach(id, { kind: "reachable" });
    assert.deepEqual(t.toFollow().map((r) => r.depth), [0, 1], "only rows above the deepest level are followed");
  });
});

describe("the calling task's end settles its rows", () => {
  function three(): HandoffTracker {
    const t = new HandoffTracker();
    t.note(SESSION, artifact("tsk_l", "call-member", { call_id: "mcl_1", member: "worker", status: "started", task_id: "tsk_w" }, "call_1"), 0);
    t.note(SESSION, started("tsk_l", "call_2", "delegate-task"), 0);
    t.note(SESSION, artifact("tsk_other", "call-member", { call_id: "mcl_2", member: "worker", status: "started", task_id: "tsk_w2" }, "call_3"), 0);
    return t;
  }

  test("completed: live rows become done, placeholders go, other tasks' rows stay", () => {
    const t = three();
    t.note(SESSION, status("tsk_l", "completed", true), 100);
    assert.deepEqual(t.rows().map((r) => [r.id, r.state]), [["call_1", "done"], ["call_3", "working"]]);
  });

  for (const [state, word] of [["failed", "failed"], ["canceled", "canceled"], ["unknown", "in an unknown state"]] as const) {
    test(`${state}: live rows fail, saying the task ended ${word} before it reported back`, () => {
      const t = three();
      t.note(SESSION, status("tsk_l", state, state !== "unknown", state === "unknown" ? { raw: "odd" } : {}), 100);
      const row = t.get("call_1")!;
      assert.equal(row.state, "failed");
      assert.equal(row.reason, `the task that handed it on ended ${word} before it reported back`);
      assert.equal(t.get("call_2"), undefined, "the placeholder goes");
    });
  }

  test("a row already settled keeps its state", () => {
    const t = new HandoffTracker();
    t.note(SESSION, artifact("tsk_l", "call-member", { call_id: "mcl_1", member: "worker", status: "failed", output: "no" }, "call_1"), 0);
    t.note(SESSION, status("tsk_l", "completed", true), 100);
    assert.equal(t.rows()[0].state, "failed");
    assert.equal(t.rows()[0].reason, "no");
  });

  test("a non-final status settles nothing", () => {
    const t = three();
    assert.equal(t.note(SESSION, status("tsk_l", "working", false), 100), false);
    assert.ok(t.rows().some((r) => r.state === "working"));
  });
});

describe("wire text never draws on the terminal", () => {
  test("escapes, control characters and newlines are gone", () => {
    assert.equal(sanitizeWireText("wor\x1b[31mker\x1b[0m\n\tsecond\x07 line\x9b2J"), "worker second line");
    assert.equal(sanitizeWireText("\x1b]0;title\x07name"), "name");
  });

  test("a hostile member name and reason reach the row text as one plain line", () => {
    const t = new HandoffTracker();
    t.note(SESSION, artifact("tsk_l", "call-member", { call_id: "mcl_1", member: "w\x1b[2Jorker\r\nX", status: "failed", output: "bad\x1b[1A\nthing" }, "call_1"), 0);
    const text = handoffRowText(t.rows()[0], 0);
    assert.equal(text, "member worker X · failed · 0s · bad thing");
    assert.doesNotMatch(text, /[\x00-\x1f\x7f-\x9f]/);
  });
});

describe("formatElapsed", () => {
  test("seconds, minutes, hours", () => {
    assert.equal(formatElapsed(0), "0s");
    assert.equal(formatElapsed(59_999), "59s");
    assert.equal(formatElapsed(185_000), "3m 05s");
    assert.equal(formatElapsed(3_600_000 + 7 * 60_000), "1h 07m");
    assert.equal(formatElapsed(-5), "0s");
  });
});

describe("parsing results", () => {
  test("a fenced member result with a note line is parsed; plain text is not", () => {
    assert.equal(
      parseMemberCallResult(fenced("call-member", { call_id: "mcl_1", member: "w", status: "started", task_id: "t" }, "[call-member] ok"))?.call_id,
      "mcl_1",
    );
    assert.equal(parseDelegateResult("refused: not allowed"), undefined);
    assert.equal(parseDelegateResult(null), undefined);
    assert.equal(parseDelegateResult(42), undefined);
  });
});

describe("control: ordinary tool calls hand nothing on", () => {
  test("shell and read_file calls and a completed status leave the tracker empty", () => {
    const t = new HandoffTracker();
    t.note(SESSION, started("tsk_a", "call_1", "shell"), 0);
    t.note(SESSION, artifact("tsk_a", "shell", "$ ls\nsrc", "call_1"), 1);
    t.note(SESSION, started("tsk_a", "call_2", "read_file"), 2);
    t.note(SESSION, artifact("tsk_a", "read_file", { path: "a", content: "x" }, "call_2"), 3);
    t.note(SESSION, status("tsk_a", "completed", true), 4);
    assert.ok(t.isEmpty());
    assert.deepEqual(t.rows(), []);
  });
});
