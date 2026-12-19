// S2: a tool row with an attachment reads `image · …` under it in every state, never folds
// into a ×N run, and a row without attachments renders exactly as before.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentTask } from "../src/components/AgentTask.js";
import { attachmentLine } from "../src/attachments.js";
import type { AttachmentRef, AttachmentStatus } from "../src/attachments.js";
import type { DisplayItem } from "../src/state.js";

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const SHA = "ab12cd34".repeat(8);
const HOME = "/home/someone";
const REF: AttachmentRef = { mediaType: "image/png", sizeBytes: 186368, sha256: SHA, url: `/attachments/tsk_1/${SHA}` };

function tool(attachments?: AttachmentRef[]): DisplayItem {
  const item: DisplayItem = { kind: "tool", source: "screenshot", summary: "saved shot.png", fenceSource: null, outcome: undefined };
  if (attachments) item.attachments = attachments;
  return item;
}

function rows(items: DisplayItem[], status?: AttachmentStatus, width = 100): string[] {
  const options = status ? { attachmentLine: (ref: AttachmentRef, room: number) => attachmentLine(ref, status, HOME, room) } : {};
  return new AgentTask("completed", items, options).render(width).map(plain);
}

test("the image line in each state, under the tool's own line", () => {
  const ready = rows([tool([REF])], { state: "ready", path: `${HOME}/.nexus/attachments/${SHA}.png`, width: 1440, height: 900 });
  assert.equal(ready[0], "  · saved shot.png");
  // Too long for the width: the folder gives way to the file's name. The text with a
  // 64-hex name is 100 columns, so at width 100 the gutter leaves it cut at the end.
  assert.ok(ready[1].startsWith(`    ⎿ image · 1440x900 · 182 KB · ~/…/${SHA.slice(0, 16)}`), ready[1]);
  assert.ok(ready[1].endsWith("…") && ready[1].length === 100, ready[1]);
  const mid = rows([tool([REF])], { state: "ready", path: `${HOME}/.nexus/attachments/${SHA}.png`, width: 1440, height: 900 }, 110);
  assert.equal(mid[1], `    ⎿ image · 1440x900 · 182 KB · ~/…/${SHA}.png`);
  const wide = rows([tool([REF])], { state: "ready", path: `${HOME}/.nexus/attachments/${SHA}.png`, width: 1440, height: 900 }, 160);
  assert.equal(wide[1], `    ⎿ image · 1440x900 · 182 KB · ~/.nexus/attachments/${SHA}.png`);
  assert.equal(rows([tool([REF])], { state: "fetching" })[1], "    ⎿ image · 182 KB · fetching…");
  assert.equal(rows([tool([REF])], { state: "unfetched" })[1], `    ⎿ image · 182 KB · sha ${SHA.slice(0, 8)}`);
  assert.equal(
    rows([tool([REF])], { state: "failed", reason: "no longer served by the capsule" })[1],
    "    ⎿ image · 182 KB · not fetched: no longer served by the capsule",
  );
  // Without a known size in pixels, the dimensions are left out.
  assert.equal(attachmentLine(REF, { state: "ready", path: "/var/x.png" }, HOME), "image · 182 KB · /var/x.png");
});

test("an image line is cut to the width", () => {
  const narrow = rows([tool([REF])], { state: "ready", path: `${HOME}/.nexus/attachments/${SHA}.png`, width: 1440, height: 900 }, 40);
  assert.ok(narrow[1].length <= 40, narrow[1]);
  assert.ok(narrow[1].endsWith("…"));
});

test("one line per attachment, in order", () => {
  const second: AttachmentRef = { ...REF, sha256: "f".repeat(64), url: `/attachments/tsk_1/${"f".repeat(64)}`, sizeBytes: 512 };
  const lines = rows([tool([REF, second])], { state: "fetching" });
  assert.deepEqual(lines.slice(1, 3), ["    ⎿ image · 182 KB · fetching…", "    ⎿ image · 512 B · fetching…"]);
});

test("three identical items with attachments give three rows, no ×N fold", () => {
  const lines = rows([tool([REF]), tool([REF]), tool([REF])], { state: "fetching" });
  assert.equal(lines.filter((l) => l.startsWith("  · saved shot.png")).length, 3);
  assert.equal(lines.filter((l) => l.includes("⎿ image")).length, 3);
  assert.ok(!lines.some((l) => /×\d/.test(l)));
});

test("items without attachments are unchanged: no image line, and runs still fold", () => {
  const before = rows([tool(), tool(), tool()]);
  assert.deepEqual(before.filter((l) => l !== ""), ["  · saved shot.png ×3"]);
  assert.deepEqual(rows([tool([])]), rows([tool()]), "[] renders as no field at all");
  assert.deepEqual(rows([tool()], { state: "fetching" }), rows([tool()]));
});

test("layoutRows reports where each image line landed", () => {
  const laid = new AgentTask("completed", [tool(), tool([REF])]).layoutRows(100);
  assert.equal(laid.images.length, 1);
  assert.match(plain(laid.lines[laid.images[0].offset]), /⎿ image · 182 KB · sha ab12cd34/);
  assert.equal(laid.images[0].ref, REF);
});
