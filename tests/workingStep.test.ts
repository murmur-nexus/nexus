// The working line's phrase: each tool's present-tense wording from its renderer,
// the step the live items say is current, and the line cut to the width.
import { test, describe, mock, afterEach } from "node:test";
import assert from "node:assert/strict";

import { presentToolCall } from "../src/components/toolRegistry.js";
import { describeCurrentStep, formatWorkingLine, openHandOffs } from "../src/components/workingStep.js";
import type { StepContext } from "../src/components/workingStep.js";
import { SessionScreen } from "../src/screens/SessionScreen.js";
import { stripAnsi, visibleWidth } from "../src/tui/index.js";
import type { TUI } from "../src/tui/index.js";
import type { DisplayItem } from "../src/state.js";
import { CALL_MEMBER_FENCE_SOURCE, notedMemberCallResult } from "./fixtures/memberCallResult.js";

const ctx = { workdir: "/w" };

describe("S1: each tool's phrase, worded from a whole input", () => {
  const cases: Array<[string, string, string]> = [
    ["tool-read", '{"path":"/w/src/App.ts"}', "Reading src/App.ts"],
    ["tool-read", '{"path":"src/App.ts","start_line":40,"end_line":90}', "Reading src/App.ts, lines 40 to 90"],
    ["tool-read", '{"path":"src/App.ts","start_line":40}', "Reading src/App.ts, from line 40"],
    ["tool-find", '{"pattern":"lease","dir":"src"}', 'Searching for "lease" in src'],
    ["tool-find", '{"pattern":"lease"}', 'Searching for "lease"'],
    ["tool-find", '{"pattern":"lease","glob":"*.ts"}', 'Searching for "lease" in *.ts'],
    ["tool-edit", '{"path":"src/App.ts","edits":[{"old":"a","new":"b"},{"old":"c","new":"d"}]}', "Editing src/App.ts, 2 changes"],
    ["tool-edit", '{"path":"src/App.ts","edits":[{"old":"a","new":"b"}]}', "Editing src/App.ts, 1 change"],
    ["tool-write", '{"path":"./notes.md","content":"x"}', "Writing notes.md"],
    ["bash", '{"command":"cargo test && cargo fmt; ls"}', "Running cargo test, and 2 more"],
    ["bash", '{"command":"cargo test"}', "Running cargo test"],
    ["sh", '{"command":"make; make check"}', "Running make, and 1 more"],
    ["tool-git", '{"operation":"status"}', "Checking git status"],
    ["tool-git", '{"operation":"commit","message":"x"}', "Committing"],
    ["tool-git", '{"operation":"cherry_pick"}', "Running git cherry pick"],
    ["tool-git", '{"operation":"switch","branch":"main"}', "Switching to main"],
    ["tool-git", '{"operation":"checkout"}', "Switching branches"],
    ["tool-create", '{"type":"tool","name":"tool-x"}', "Creating tool tool-x"],
    ["tool-request-input", '{"prompt":"which?"}', "Asking you a question"],
    ["call-member", '{"member":"worker","task":"t"}', "Asking worker"],
    ["delegate-task", '{"capsule":"coding-agent","version":"1.0.0","task":"t"}', "Handing off to coding-agent"],
  ];
  for (const [name, input, expected] of cases) {
    test(`${name} ${input} → ${expected}`, () => {
      assert.equal(presentToolCall(name, input, ctx), expected);
    });
  }

  test("a path outside the work folder shows as given, and the work folder itself as .", () => {
    assert.equal(presentToolCall("tool-read", '{"path":"/etc/hosts"}', ctx), "Reading /etc/hosts");
    assert.equal(presentToolCall("tool-read", '{"path":"/wx/a.ts"}', ctx), "Reading /wx/a.ts");
    assert.equal(presentToolCall("tool-find", '{"pattern":"x","dir":"/w"}', ctx), 'Searching for "x" in .');
    assert.equal(presentToolCall("tool-read", '{"path":"/w/a.ts"}', { workdir: undefined }), "Reading /w/a.ts");
  });

  test("an escaped string reads unescaped", () => {
    assert.equal(presentToolCall("tool-find", '{"pattern":"say \\"hi\\""', ctx), 'Searching for "say "hi""');
  });
});

describe("S2: a phrase from an input still arriving", () => {
  test("tool-read shows each field once it has arrived", () => {
    for (const prefix of [undefined, "", '{"pa', '{"path":"src/Ap']) {
      assert.equal(presentToolCall("tool-read", prefix, ctx), "Reading…", String(prefix));
    }
    assert.equal(presentToolCall("tool-read", '{"path":"src/App.ts"', ctx), "Reading src/App.ts");
    assert.equal(presentToolCall("tool-read", '{"path":"src/App.ts","start_line":4', ctx), "Reading src/App.ts");
    assert.equal(
      presentToolCall("tool-read", '{"path":"src/App.ts","start_line":40,"end_line":90}', ctx),
      "Reading src/App.ts, lines 40 to 90",
    );
  });

  const bare: Array<[string, string, string]> = [
    ["tool-find", '{"pattern":"lea', "Searching…"],
    ["tool-edit", '{"path":"src/Ap', "Editing…"],
    ["tool-write", '{"path":"no', "Writing…"],
    ["bash", '{"command":"cargo te', "Running a command…"],
    ["tool-git", '{"operation":"sta', "Using git…"],
    ["call-member", '{"member":"wor', "Asking a member…"],
    ["delegate-task", '{"capsule":"codi', "Handing off…"],
  ];
  for (const [name, prefix, expected] of bare) {
    test(`${name}: ${expected} with no input and with its key field cut`, () => {
      assert.equal(presentToolCall(name, undefined, ctx), expected);
      assert.equal(presentToolCall(name, prefix, ctx), expected);
      assert.ok(expected.endsWith("…"), "a bare phrase ends in …");
    });
  }

  test("tool-edit with its path in and its edits cut names the file but no count", () => {
    assert.equal(presentToolCall("tool-edit", '{"path":"src/App.ts","edits":[{"old":"a"', ctx), "Editing src/App.ts");
  });
});

describe("S3: a tool with no phrase", () => {
  test("reads Using <name>", () => {
    assert.equal(presentToolCall("tool-x", undefined, ctx), "Using tool-x");
    assert.equal(presentToolCall("tool-x", '{"a":1}', ctx), "Using tool-x");
    assert.equal(presentToolCall("cargo", '{"command":"test"}', ctx), "Using cargo");
  });

  test("harness-internal names get none of the capsule tools' phrases", () => {
    assert.equal(presentToolCall("Read", '{"file_path":"/w/a.ts"}', ctx), "Using Read");
    assert.equal(presentToolCall("Bash", '{"command":"ls"}', ctx), "Using Bash");
  });
});

describe("S4: the line is cut to the width, phrase first", () => {
  const phrase = `Reading ${"a".repeat(200)}`;
  const tail = "(12s · 1.2k tokens)";
  for (const width of [40, 72, 120]) {
    test(`at ${width} the tail stays whole and the phrase gives way`, () => {
      const line = formatWorkingLine("\x1b[38;5;21m∞", phrase, tail, width, (p) => `\x1b[1m${p}\x1b[22m`);
      assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}`);
      assert.ok(!line.includes("\n"));
      assert.ok(stripAnsi(line).endsWith(`… ${tail}`), stripAnsi(line));
      assert.ok(stripAnsi(line).startsWith("  ∞ Reading "), stripAnsi(line));
    });
  }

  test("a phrase that fits is left whole", () => {
    assert.equal(stripAnsi(formatWorkingLine("∞", "Thinking", "(3s)", 72)), "  ∞ Thinking (3s)");
  });

  test("at 10 the whole line is cut", () => {
    const line = formatWorkingLine("∞", phrase, tail, 10);
    assert.ok(visibleWidth(line) <= 10, stripAnsi(line));
    assert.ok(stripAnsi(line).endsWith("…"));
  });

  test("a newline in the phrase does not wrap the line", () => {
    const line = formatWorkingLine("∞", "Running a\nb", "(1s)", 72);
    assert.ok(!line.includes("\n"));
    assert.equal(stripAnsi(line), "  ∞ Running a b (1s)");
  });
});

// ── describeCurrentStep ───────────────────────────────────────────────────────

const tool = (source: string, summary: string, fenceSource: string | null | undefined = undefined): DisplayItem =>
  ({ kind: "tool", source, summary, fenceSource, outcome: undefined });
const text = (complete: boolean): DisplayItem => ({ kind: "text", content: "some words", complete });
const pending = (toolName: string): DisplayItem => ({ kind: "pending", toolCallId: "c9", toolName, inputBytes: 12 });
const memberCall = (status: string, member = "worker", callId = "mcl_1") =>
  tool("call-member", JSON.stringify({ call_id: callId, member, status, task_id: "tsk_w1" }));
const notedMemberCall = (status: "started" | "busy" | "failed" | "rejected", fenceSource: string | null | undefined) =>
  tool("call-member", notedMemberCallResult(status), fenceSource);
const step = (items: DisplayItem[], openedAt: Record<string, number> = {}, now = 41_000): string =>
  describeCurrentStep(items, { workdir: "/w", now, openedAt: new Map(Object.entries(openedAt)) } satisfies StepContext);

describe("the step the items say is current", () => {
  test("nothing yet, thinking, text arriving, a finished tool", () => {
    assert.equal(step([]), "Thinking");
    assert.equal(step([{ kind: "thinking", content: "hm", complete: false }]), "Thinking");
    assert.equal(step([text(false)]), "Writing the answer");
    assert.equal(step([text(true)]), "Writing the answer");
    assert.equal(step([tool("tool-read", '{"content":"x","total_lines":1}')]), "Thinking");
    assert.equal(step([pending("tool-find")]), "Searching…");
  });
});

describe("S7: waiting on a hand-off", () => {
  test("a started call-member, then the closing text, waits on the member", () => {
    assert.equal(step([memberCall("started"), text(true)], { mcl_1: 1000 }), "Waiting on worker, 40s");
  });

  test("busy is still open", () => {
    assert.equal(step([memberCall("busy"), text(true)], { mcl_1: 1000 }), "Waiting on worker, 40s");
  });

  test("the wire's call-member result, with the runtime's note after the fence, waits on the member", () => {
    for (const fenceSource of [CALL_MEMBER_FENCE_SOURCE, null, undefined]) {
      for (const status of ["started", "busy"] as const) {
        const items = [notedMemberCall(status, fenceSource), text(true)];
        assert.equal(step(items, { mcl_1: 1000 }), "Waiting on worker, 40s", `${status} ${fenceSource}`);
      }
      for (const status of ["failed", "rejected"] as const) {
        assert.equal(step([notedMemberCall(status, fenceSource)], { mcl_1: 1000 }), "Thinking");
        assert.equal(step([notedMemberCall(status, fenceSource), text(true)], { mcl_1: 1000 }), "Writing the answer");
      }
    }
  });

  test("failed, rejected and a refusal close it", () => {
    const refusal: DisplayItem = {
      kind: "tool", source: "call-member", summary: "member worker is not in this team", fenceSource: undefined,
      outcome: { isError: true, exitCode: null, durationMs: 1, truncated: false, toolCallId: "c1" },
    };
    for (const closed of [memberCall("failed"), memberCall("rejected"), refusal]) {
      assert.equal(step([closed], { mcl_1: 1000 }), "Thinking");
      assert.equal(step([closed, text(true)], { mcl_1: 1000 }), "Writing the answer");
    }
  });

  test("a delegate-task, plain and fenced", () => {
    const body = JSON.stringify({ delegation_id: "dlg_1", capsule: "reviewer", status: "started" });
    const fenced = `<untrusted-content source=tool:delegate-task>\n${body}\n</untrusted-content>`;
    assert.match(step([tool("delegate-task", body)], { dlg_1: 31_000 }), /^Waiting on reviewer, 10s$/);
    assert.match(step([tool("delegate-task", fenced, "tool:delegate-task")]), /^Waiting on reviewer, 0s$/);
    assert.match(step([tool("delegate-task", fenced, undefined)]), /^Waiting on reviewer, /);
  });

  test("two open hand-offs are named together, timed from the earliest", () => {
    const items = [memberCall("started", "worker", "mcl_1"), memberCall("started", "critic", "mcl_2")];
    assert.equal(step(items, { mcl_1: 1000, mcl_2: 5000 }), "Waiting on worker and critic, 40s");
    const three = [...items, memberCall("busy", "tester", "mcl_3")];
    assert.equal(step(three, { mcl_1: 1000 }), "Waiting on worker, critic and tester, 40s");
    assert.deepEqual(openHandOffs(three).map((h) => h.callId), ["mcl_1", "mcl_2", "mcl_3"]);
  });

  test("a call in flight after the hand-off is the step", () => {
    assert.equal(step([memberCall("started"), pending("tool-read")], { mcl_1: 1000 }), "Reading…");
  });

  test("parallel calls: one answered first does not hide one still in flight", () => {
    assert.equal(step([pending("tool-read"), tool("tool-find", '{"matches":[]}')]), "Reading…");
  });

  test("text being written after the hand-off is the step", () => {
    assert.equal(step([memberCall("started"), text(false)], { mcl_1: 1000 }), "Writing the answer");
  });

  test("a hand-off before another finished tool is no longer the last thing done", () => {
    assert.deepEqual(openHandOffs([memberCall("started"), tool("tool-read", '{"content":"x","total_lines":1}')]), []);
  });
});

class StubTUI {
  width = 80;
  height = 40;
  historyLength = 0;
  setFocus(): void {}
  requestRender(): void {}
  requestRenderThrottled(): void {}
}

function screenSetup() {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000_000 });
  return new SessionScreen(new StubTUI() as unknown as TUI, "/w", { kind: "none" } as never);
}

describe("through SessionScreen", () => {
  afterEach(() => mock.timers.reset());

  test("S4: a long member name keeps the working line on one row at each width", () => {
    const screen = screenSetup();
    screen.setTurnActive(true);
    screen.setLiveTask("t1", "working", [memberCall("started", "m".repeat(200))]);
    for (const w of [40, 72, 120]) {
      const rows = screen.render(w).filter((l) => stripAnsi(l).includes("Waiting on"));
      assert.equal(rows.length, 1, `one working line at ${w}`);
      assert.ok(visibleWidth(rows[0]) <= w, `${visibleWidth(rows[0])} > ${w}`);
    }
    screen.clearLiveTask();
  });

  test("S7: the wait counts from when the hand-off first appeared, and starts over next turn", () => {
    const screen = screenSetup();
    const line = () => stripAnsi(screen.render(100).find((l) => stripAnsi(l).includes("Waiting on")) ?? "");
    screen.setTurnActive(true);
    mock.timers.tick(5000);
    screen.setLiveTask("t1", "working", [memberCall("started")]);
    assert.match(line(), /Waiting on worker, 0s \(5s · \d+ tokens\)/);
    mock.timers.tick(12_000);
    screen.setLiveTask("t1", "working", [memberCall("started"), text(true)]);
    assert.match(line(), /Waiting on worker, 12s \(17s/);

    screen.setTurnActive(false);
    mock.timers.tick(30_000);
    screen.setTurnActive(true);
    screen.setLiveTask("t1", "working", [memberCall("started")]);
    assert.match(line(), /Waiting on worker, 0s \(0s/);
    screen.clearLiveTask();
  });
});
