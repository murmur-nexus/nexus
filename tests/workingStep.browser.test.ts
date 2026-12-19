// The working line for a browser call: `describeCurrentStep` hands the phrase the turn's
// earlier tool items, so a click names the button a snapshot showed; live, no frame
// carries the call's input, so a pending call reads `Using the browser…`.
import { test } from "node:test";
import assert from "node:assert/strict";

import { presentToolCall, registerToolRenderer } from "../src/components/toolRegistry.js";
import type { PresentContext } from "../src/components/toolRegistry.js";
import { describeCurrentStep, finishedToolsBefore } from "../src/components/workingStep.js";
import type { StepContext } from "../src/components/workingStep.js";
import type { DisplayItem } from "../src/state.js";

const SNAPSHOT = `page: Notes — file:///w/index.html
- textbox "Title" [ref=e1]
- button "Save" [ref=e2]`;

const step: StepContext = { workdir: "/w", now: 0, openedAt: new Map() };

function tool(source: string, summary: string): DisplayItem {
  return { kind: "tool", source, summary, fenceSource: null, outcome: undefined };
}

const ITEMS: DisplayItem[] = [
  { kind: "text", content: "Opening the page.", complete: true },
  tool("tool-browser", SNAPSHOT),
  tool("bash", "$ ls\nindex.html\nExit code: 0"),
  { kind: "pending", toolCallId: "call_2", toolName: "tool-browser", inputBytes: 30 },
];

test('Clicking "Save": the phrase from the input, with earlier built as describeCurrentStep builds it', () => {
  const earlier = finishedToolsBefore(ITEMS, ITEMS.length - 1);
  assert.deepEqual(earlier, [
    { source: "tool-browser", summary: SNAPSHOT, fenceSource: null },
    { source: "bash", summary: "$ ls\nindex.html\nExit code: 0", fenceSource: null },
  ]);
  assert.equal(presentToolCall("tool-browser", '{"action":"click","ref":"e2"}', { workdir: "/w", earlier }), 'Clicking "Save"');
});

test("a live pending browser call reads Using the browser…", () => {
  assert.equal(describeCurrentStep(ITEMS, step), "Using the browser…");
});

test("describeCurrentStep fills earlier with the finished tool items before the pending one, and still passes no input", () => {
  const seen: { input: string | undefined; context: PresentContext }[] = [];
  registerToolRenderer("probe", {
    match: () => false,
    classify: () => null,
    render: () => [],
    present: (toolName, input, context) => {
      if (toolName !== "probe-tool") return undefined;
      seen.push({ input, context });
      return "Probing";
    },
  });
  const items: DisplayItem[] = [
    tool("tool-browser", SNAPSHOT),
    { kind: "pending", toolCallId: "call_1", toolName: "probe-tool", inputBytes: undefined },
    tool("tool-read", '{"content":"x","total_lines":1}'),
  ];
  assert.equal(describeCurrentStep(items, step), "Probing");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].input, undefined);
  assert.equal(seen[0].context.workdir, "/w");
  assert.deepEqual(seen[0].context.earlier, [{ source: "tool-browser", summary: SNAPSHOT, fenceSource: null }]);
});
