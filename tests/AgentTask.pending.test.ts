import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { AgentTask, PULSE_FRAMES, PULSE_TICKS_PER_FRAME } from "../src/components/AgentTask.js";
import type { DisplayItem } from "../src/state.js";
import { stripAnsi } from "../src/tui/utils.js";

const pending = (id: string, bytes?: number): DisplayItem =>
  ({ kind: "pending", toolCallId: id, toolName: "tool-edit", inputBytes: bytes });
const heading: DisplayItem = { kind: "thinking", content: "Plan the edit", complete: true };

const draw = (task: AgentTask) => task.render(80).map(stripAnsi);

for (const layout of ["wrap", "linear"] as const) {
  describe(`AgentTask pending rows (${layout})`, () => {
    test("drawn on its own", () => {
      const lines = draw(new AgentTask("working", [pending("a", 3200)], { layout }));
      assert.equal(lines[0].slice(4), "tool-edit… 3.1 KB");
    });

    test("drawn under a heading", () => {
      const lines = draw(new AgentTask("working", [heading, pending("a", 900)], { layout }));
      assert.equal(lines[0], "  ● Plan the edit");
      assert.ok(lines.some((l) => l.endsWith("tool-edit… 900 B")));
    });

    test("every pending row pulses and none fold into a run", () => {
      const task = new AgentTask("working", [heading, pending("a"), pending("b")], { layout });
      const rows = () => draw(task).filter((l) => l.includes("tool-edit"));
      const lines = rows();
      assert.equal(lines.length, 2);
      assert.ok(lines.every((l) => !l.includes("×")));
      assert.deepEqual(lines.map((l) => l[2]), [PULSE_FRAMES[0], PULSE_FRAMES[0]]);
      task.setTick(PULSE_TICKS_PER_FRAME);
      assert.deepEqual(rows().map((l) => l[2]), [PULSE_FRAMES[1], PULSE_FRAMES[1]]);
    });

    test("marker changes with setTick", () => {
      const task = new AgentTask("working", [pending("a")], { layout });
      const seen = new Set<string>();
      for (let t = 0; t < PULSE_TICKS_PER_FRAME * PULSE_FRAMES.length; t++) {
        task.setTick(t);
        seen.add(draw(task)[0][2]);
      }
      assert.equal(seen.size, new Set(PULSE_FRAMES).size);
    });
  });
}

const result = (summary: string): DisplayItem =>
  ({ kind: "tool", source: "tool-write", summary, fenceSource: undefined, outcome: undefined });

test("wrap shows every call in flight when nothing was said", () => {
  const lines = draw(new AgentTask("working", [pending("a", 7), pending("b", 5)], { layout: "wrap" })).filter((l) => l !== "");
  assert.equal(lines.length, 2);
  assert.ok(lines[0].endsWith("… 7 B"));
  assert.ok(lines[1].endsWith("… 5 B"));
});

test("wrap keeps a call in flight above a parallel call's result", () => {
  const lines = draw(new AgentTask("working", [pending("a", 7), result("4402 bytes written")], { layout: "wrap" })).filter((l) => l !== "");
  assert.equal(lines.length, 2);
  assert.ok(lines[0].endsWith("tool-edit… 7 B"));
  assert.ok(lines[1].endsWith("Wrote a file (4.3 KB)"));
});

test("wrap keeps a call in flight that started before the latest heading", () => {
  const lines = draw(new AgentTask("working", [pending("a", 7), heading, pending("b", 5)], { layout: "wrap" })).filter((l) => l !== "");
  assert.deepEqual(lines.map((l) => l.slice(4)), ["tool-edit… 7 B", "Plan the edit", "tool-edit… 5 B"]);
});

test("wrap still folds away a finished step once nothing is in flight", () => {
  const lines = draw(new AgentTask("working", [result("10 bytes written"), result("20 bytes written")], { layout: "wrap" })).filter((l) => l !== "");
  assert.equal(lines.length, 1);
  assert.ok(lines[0].endsWith("Wrote a file (20 bytes)"));
});
