// A tool call the model is still writing shows as one pending row in the live
// frame, grows with the byte count, is replaced in place by its artifact, and
// never reaches a settled message or the presentation history.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { runScenario, resetFakeCapsuleScripts, type FakeEvent, type ScenarioResult } from "./support/streamHarness.js";
import { buildPrimaryScenarioEvents } from "./support/primaryScenario.js";
import { AgentTask, PULSE_FRAMES } from "../src/components/AgentTask.js";
import { presentationHistoryMessages, savePresentationHistory } from "../src/presentationHistory.js";
import { stripAnsi } from "../src/tui/utils.js";
import type { DisplayItem, Message } from "../src/state.js";

const started = (id: string, name = "tool-edit"): FakeEvent =>
  ({ type: "TaskToolCallStartedEvent", taskId: "t1", toolCallId: id, toolName: name });
const progress = (id: string, inputBytes: number): FakeEvent =>
  ({ type: "TaskToolCallProgressEvent", taskId: "t1", toolCallId: id, inputBytes });
const artifact = (id: string | null, name = "tool-edit", content = `wrote ${name}`): FakeEvent =>
  ({ type: "TaskArtifactUpdateEvent", taskId: "t1", artifact: { tool_name: name, content, tool_call_id: id } });
const status = (state: string, final = true): FakeEvent =>
  ({ type: "TaskStatusUpdateEvent", taskId: "t1", status: { state }, final });

const pendingOf = (items: DisplayItem[]) => items.filter((i) => i.kind === "pending");
const lastAgent = (result: ScenarioResult) => {
  const msg = result.messages[result.messages.length - 1];
  assert.equal(msg.role, "agent");
  return msg as Extract<Message, { role: "agent" }>;
};
const sizes = (result: ScenarioResult) =>
  result.liveTaskSnapshots.map((s) => pendingOf(s).map((p) => (p as { inputBytes?: number }).inputBytes));

describe("tool call in flight", () => {
  test("S1: one row from started to artifact, replaced in place", async () => {
    resetFakeCapsuleScripts();
    const result = await runScenario([
      { type: "TaskTextOutputEvent", taskId: "t1", text: "Writing.", final: true },
      started("c1"),
      progress("c1", 900),
      progress("c1", 3200),
      artifact("c1"),
      status("completed"),
    ]);
    const withRow = result.liveTaskSnapshots.filter((s) => pendingOf(s).length > 0);
    assert.ok(withRow.every((s) => pendingOf(s).length === 1));
    assert.deepEqual(withRow.map((s) => (pendingOf(s)[0] as { inputBytes?: number }).inputBytes).filter((v, i, a) => a.indexOf(v) === i), [undefined, 900, 3200]);
    const index = withRow[0].findIndex((i) => i.kind === "pending");
    const after = result.liveTaskSnapshots.find((s) => s.some((i) => i.kind === "tool"))!;
    assert.equal(after[index].kind, "tool");
    assert.equal(pendingOf(after).length, 0);

    const labels = [undefined, 900, 3200].map((bytes) => {
      const frame = new AgentTask("working", [{ kind: "pending", toolCallId: "c1", toolName: "tool-edit", inputBytes: bytes }]).render(80);
      return stripAnsi(frame.join("\n")).trimEnd();
    });
    assert.match(labels[0], /tool-edit…$/);
    assert.match(labels[1], /tool-edit… 900 B$/);
    assert.match(labels[2], /tool-edit… 3\.1 KB$/);
    const raw = new AgentTask("working", withRow[0]).render(80).join("\n");
    assert.ok(PULSE_FRAMES.some((f) => stripAnsi(raw).includes(`${f} tool-edit…`)));

    assert.equal(pendingOf(lastAgent(result).items).length, 0);
    assert.equal(lastAgent(result).items.filter((i) => i.kind === "tool").length, 1);
  });

  test("S2: interleaved calls keep independent rows and order", async () => {
    resetFakeCapsuleScripts();
    const result = await runScenario([
      started("a", "tool-edit"),
      started("b", "tool-bash"),
      progress("a", 100),
      progress("b", 2048),
      artifact("b", "tool-bash", "ran: ls"),
      artifact("a", "tool-edit", "wrote a"),
      status("completed"),
    ]);
    const both = result.liveTaskSnapshots.find((s) => pendingOf(s).length === 2 && pendingOf(s).some((p) => (p as { inputBytes?: number }).inputBytes === 2048))!;
    const byId = Object.fromEntries(pendingOf(both).map((p) => [(p as { toolCallId: string }).toolCallId, (p as { inputBytes?: number }).inputBytes]));
    assert.deepEqual(byId, { a: 100, b: 2048 });
    const mid = result.liveTaskSnapshots.find((s) => s.length === 2 && s[1].kind === "tool" && s[0].kind === "pending")!;
    assert.equal((mid[0] as { toolCallId: string }).toolCallId, "a");
    assert.deepEqual(lastAgent(result).items.map((i) => i.kind === "tool" ? i.source : i.kind), ["tool-edit", "tool-bash"]);
  });

  for (const [name, terminal] of [
    ["completed", status("completed")],
    ["failed", status("failed")],
    ["canceled", status("canceled")],
    ["stream ending without a terminal status", status("working", true)],
  ] as const) {
    test(`S3/S4: ${name} with a call unanswered leaves no pending row`, async () => {
      resetFakeCapsuleScripts();
      const result = await runScenario([started("c1"), progress("c1", 500), terminal]);
      if (name.startsWith("stream")) assert.equal(result.messages.filter((m) => m.role === "agent").length, 0);
      else assert.equal(pendingOf(lastAgent(result).items).length, 0);
      assert.ok(result.finalLiveFrame.every((l) => !stripAnsi(l).includes("tool-edit…")));
      assert.equal(pendingOf(result.liveTaskSnapshots[result.liveTaskSnapshots.length - 1]).length, 1);

      const agents = result.messages.filter((m) => m.role === "agent");
      if (agents.length === 0) return;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-pending-"));
      try {
        savePresentationHistory(dir, "ctx_pending", [{ id: "u", role: "user", text: "hi" }, ...agents]);
        const files = fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".json"));
        assert.ok(files.length > 0);
        for (const f of files) assert.ok(!fs.readFileSync(path.join(dir, f), "utf8").includes('"pending"'));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test("S4: a hand-written pending item is rejected by the loader", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-pending-"));
    try {
      const msg: Message = { id: "a", role: "agent", taskId: "t", finalState: "completed", items: [{ kind: "text", content: "x", complete: true }] };
      savePresentationHistory(dir, "ctx_hand", [{ id: "u", role: "user", text: "hi" }, msg]);
      assert.ok(presentationHistoryMessages(dir, "ctx_hand"));
      const file = fs.readdirSync(dir, { recursive: true }).map(String).find((f) => f.endsWith(".json"))!;
      const full = path.join(dir, file);
      const doc = JSON.parse(fs.readFileSync(full, "utf8"));
      doc.turns[0].message.items.push({ kind: "pending", toolCallId: "c", toolName: "t", inputBytes: 1 });
      fs.writeFileSync(full, JSON.stringify(doc));
      assert.equal(presentationHistoryMessages(dir, "ctx_hand"), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("S5: stray, repeated and late frames are harmless", async () => {
    resetFakeCapsuleScripts();
    const result = await runScenario([
      progress("ghost", 10),
      started("c1"),
      started("c1"),
      progress("c1", 2000),
      progress("c1", 1500),
      status("working", false),
      artifact("c1"),
      started("c1"),
      status("completed"),
    ]);
    for (const s of result.liveTaskSnapshots) assert.ok(pendingOf(s).length <= 1);
    assert.ok(!sizes(result).flat().includes(10));
    assert.ok(!sizes(result).flat().includes(1500));
    assert.ok(sizes(result).flat().includes(2000));
    const last = result.liveTaskSnapshots[result.liveTaskSnapshots.length - 1];
    assert.equal(pendingOf(last).length, 0);
    assert.equal(lastAgent(result).items.length, 1);
  });

  test("S6: before-closing-text and null classification", async () => {
    resetFakeCapsuleScripts();
    const baseline = await runScenario(buildPrimaryScenarioEvents());
    assert.equal(pendingOf(lastAgent(baseline).items).length, 0);

    const diff = buildPrimaryScenarioEvents().find(
      (e) => e.type === "TaskArtifactUpdateEvent" && (e.artifact as { tool_name: string }).tool_name === "hook-diff-summary",
    )!;
    const art = diff.artifact as { tool_name: string; content: string };
    resetFakeCapsuleScripts();
    const result = await runScenario([
      started("d1", "hook-diff-summary"),
      { type: "TaskTextOutputEvent", taskId: "t1", text: "Done.", final: true },
      artifact("d1", art.tool_name, art.content),
      status("completed"),
    ]);
    const items = lastAgent(result).items;
    assert.deepEqual(items.map((i) => i.kind), ["tool", "text"]);

    resetFakeCapsuleScripts();
    const gone = await runScenario([
      started("n1", "hook-diff-summary"),
      artifact("n1", "hook-diff-summary", "{}"),
      status("completed"),
    ]);
    const nullish = lastAgent(gone).items;
    assert.equal(pendingOf(nullish).length, 0);
  });

  test("a null tool_call_id artifact is placed as before", async () => {
    resetFakeCapsuleScripts();
    const result = await runScenario([started("c1"), artifact(null, "tool-bash", "ran: ls"), status("completed")]);
    assert.deepEqual(lastAgent(result).items.map((i) => i.kind), ["tool"]);
  });
});
