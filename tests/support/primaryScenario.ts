// The scripted event sequence used for the primary "transcript stays byte-for-byte
// identical" scenario. Shared between the one-off baseline capture
// (tests/support/capture-baseline.ts) and the regression test
// (tests/App.stream.test.ts) so both run the exact same script.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { FakeEvent } from "./streamHarness.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function buildPrimaryScenarioEvents(): FakeEvent[] {
  const diff = readFileSync(path.join(__dirname, "..", "fixtures", "modified.diff"), "utf8");
  const diffSummaryContent = JSON.stringify({
    session_id: "s1",
    files: [{ path: "src/example.ts", language: "typescript", diff }],
  });

  return [
    // Three consecutive thinking chunks — must coalesce into one thinking item.
    { type: "TaskThinkingOutputEvent", taskId: "t1", text: "Let me check ", final: false },
    { type: "TaskThinkingOutputEvent", taskId: "t1", text: "the failing test ", final: false },
    { type: "TaskThinkingOutputEvent", taskId: "t1", text: "first.", final: true },

    // A non-diff tool artifact.
    { type: "TaskArtifactUpdateEvent", taskId: "t1", artifact: { tool_name: "tool-bash", content: "ran: npm test" } },

    // Three consecutive text chunks — must coalesce into one closing-narrative item.
    { type: "TaskTextOutputEvent", taskId: "t1", text: "Fixed the ", final: false },
    { type: "TaskTextOutputEvent", taskId: "t1", text: "off-by-one ", final: false },
    { type: "TaskTextOutputEvent", taskId: "t1", text: "bug.", final: true },

    // A diff-summary artifact after the closing narrative — must splice in before it.
    { type: "TaskArtifactUpdateEvent", taskId: "t1", artifact: { tool_name: "hook-diff-summary", content: diffSummaryContent } },

    { type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "completed" }, final: true },
  ];
}
