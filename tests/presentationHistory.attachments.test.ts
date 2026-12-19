// S11: presentation history keeps a tool item's attachments, drops bad entries, and loads
// a file without the field as before.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { presentationHistoryMessages, savePresentationHistory } from "../src/presentationHistory.js";
import type { DisplayItem, Message } from "../src/state.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-phatt-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const SHA = "c".repeat(64);
const REF = { mediaType: "image/png" as const, sizeBytes: 86, sha256: SHA, url: `/attachments/tsk_1/${SHA}` };

function turn(items: DisplayItem[]): Message[] {
  return [
    { id: "u-1", role: "user", text: "take a screenshot" },
    { id: "a-1", role: "agent", taskId: "tsk_1", finalState: "completed", items },
  ];
}

// As saved: JSON keeps no `outcome: undefined`.
const shot = (extra: Record<string, unknown> = {}): DisplayItem =>
  ({ kind: "tool", source: "image-tool", summary: "attached img-1.png", fenceSource: null, ...extra }) as DisplayItem;

function agentItems(workdir: string): DisplayItem[] {
  const messages = presentationHistoryMessages(workdir, "ctx_1");
  assert.ok(messages);
  const agent = messages.find((m) => m.role === "agent");
  assert.ok(agent && agent.role === "agent");
  return agent.items;
}

test("attachments round-trip", () => {
  const workdir = path.join(tmp, "round");
  savePresentationHistory(workdir, "ctx_1", turn([shot({ attachments: [REF] }), { kind: "text", content: "done", complete: true }]));
  const items = agentItems(workdir);
  assert.deepEqual(items[0], shot({ attachments: [REF] }));
});

test("a file without the field loads as before", () => {
  const workdir = path.join(tmp, "plain");
  savePresentationHistory(workdir, "ctx_1", turn([shot()]));
  const items = agentItems(workdir);
  assert.deepEqual(items[0], shot());
  assert.ok(!("attachments" in items[0]));
});

test("bad entries are dropped and never throw; a field with none left is removed", () => {
  const workdir = path.join(tmp, "bad");
  savePresentationHistory(workdir, "ctx_1", turn([shot({ attachments: [REF] }), shot({ attachments: [REF] }), shot({ attachments: [REF] })]));
  const dir = path.join(workdir, ".murmur", "nexus-history");
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  const items = stored.turns[0].message.items;
  items[0].attachments = [REF, { ...REF, url: "https://evil.example/x" }, { nope: true }, null];
  items[1].attachments = "not an array";
  items[2].attachments = [{ ...REF, sha256: "short" }];
  fs.writeFileSync(file, JSON.stringify(stored));
  let loaded: DisplayItem[] = [];
  assert.doesNotThrow(() => { loaded = agentItems(workdir); });
  assert.deepEqual(loaded[0], shot({ attachments: [REF] }));
  assert.deepEqual(loaded[1], shot());
  assert.deepEqual(loaded[2], shot());
});
