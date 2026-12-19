// A card held by a chat: <board dir>/chat-holds/<cardId>.json, taken by `nexus transit
// resume` and triage's `r`, read by the tick.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { processStartToken } from "murmur-sdk-ts";

import { CHAT_HOLDS_DIR, chatHolds, holdCardForChat, type ChatHolder } from "../src/transit/run/chatHold.js";

const dirs: string[] = [];
after(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function board() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-chat-hold-"));
  dirs.push(dir);
  return { paths: { projectDir: dir, transitDir: dir, gitignoreFile: "", dir, contentFile: "", leaseFile: "", gcStampFile: "", capFile: "", movedOutFile: "", targetFile: "" } };
}

function holdPath(b: ReturnType<typeof board>, cardId: string): string {
  return path.join(b.paths.dir, CHAT_HOLDS_DIR, `${cardId}.json`);
}

function plant(b: ReturnType<typeof board>, cardId: string, content: string): void {
  fs.mkdirSync(path.join(b.paths.dir, CHAT_HOLDS_DIR), { recursive: true });
  fs.writeFileSync(holdPath(b, cardId), content);
}

test("a hold writes chat-holds/<cardId>.json naming this process", () => {
  const b = board();
  const held = holdCardForChat(b, "crd_1", { clock: () => 1234 });
  assert.equal(held.kind, "held");
  if (held.kind !== "held") return;
  assert.equal(held.hold.path, holdPath(b, "crd_1"));
  const written = JSON.parse(fs.readFileSync(holdPath(b, "crd_1"), "utf8")) as ChatHolder;
  assert.deepEqual(written, { pid: process.pid, startToken: processStartToken(process.pid) ?? null, cardId: "crd_1", startedAt: 1234 });
  assert.deepEqual(held.hold.holder, written);
  assert.deepEqual(fs.readdirSync(path.join(b.paths.dir, CHAT_HOLDS_DIR)), ["crd_1.json"], "no temp file is left");
  held.hold.release();
});

test("a second hold on the same card while the first is live is busy, naming the holder", () => {
  const b = board();
  const first = holdCardForChat(b, "crd_1");
  assert.equal(first.kind, "held");
  const second = holdCardForChat(b, "crd_1");
  assert.equal(second.kind, "busy");
  if (second.kind === "busy" && first.kind === "held") assert.deepEqual(second.holder, first.hold.holder);
  assert.equal(holdCardForChat(b, "crd_2").kind, "held", "another card is not held by it");
});

test("a dead pid, a wrong start token, or unparseable bytes are stale and taken over", () => {
  const b = board();
  const stale = [
    JSON.stringify({ pid: 2147483647, startToken: "1", cardId: "crd_1", startedAt: 0 }),
    JSON.stringify({ pid: process.pid, startToken: "not-this-process", cardId: "crd_1", startedAt: 0 }),
    "{ not json",
  ];
  for (const content of stale) {
    plant(b, "crd_1", content);
    const held = holdCardForChat(b, "crd_1");
    assert.equal(held.kind, "held", content);
    if (held.kind === "held") {
      assert.equal(JSON.parse(fs.readFileSync(holdPath(b, "crd_1"), "utf8")).pid, process.pid);
      held.hold.release();
    }
  }
});

test("release removes the hold, is idempotent, and leaves a hold another holder replaced", () => {
  const b = board();
  const held = holdCardForChat(b, "crd_1");
  assert.equal(held.kind, "held");
  if (held.kind !== "held") return;
  held.hold.release();
  assert.equal(fs.existsSync(holdPath(b, "crd_1")), false);
  held.hold.release();

  const again = holdCardForChat(b, "crd_1");
  assert.equal(again.kind, "held");
  if (again.kind !== "held") return;
  const other = JSON.stringify({ pid: 1, startToken: "someone else", cardId: "crd_1", startedAt: 9 });
  plant(b, "crd_1", other);
  again.hold.release();
  assert.equal(fs.readFileSync(holdPath(b, "crd_1"), "utf8"), other);
});

test("chatHolds lists the live holds only; a board with none is an empty map", () => {
  const b = board();
  assert.deepEqual(chatHolds(b), new Map());
  const held = holdCardForChat(b, "crd_live");
  plant(b, "crd_dead", JSON.stringify({ pid: 2147483647, startToken: "1", cardId: "crd_dead", startedAt: 0 }));
  plant(b, "crd_junk", "nope");
  const live = chatHolds(b);
  assert.deepEqual([...live.keys()], ["crd_live"]);
  assert.equal(live.get("crd_live")?.pid, process.pid);
  assert.deepEqual([...chatHolds(b, { isAlive: () => false }).keys()], [], "isAlive decides");
  if (held.kind === "held") held.hold.release();
});

test("holdCardForChat takes an injected liveness check", () => {
  const b = board();
  plant(b, "crd_1", JSON.stringify({ pid: 2147483647, startToken: "1", cardId: "crd_1", startedAt: 0 }));
  const busy = holdCardForChat(b, "crd_1", { isAlive: () => true });
  assert.equal(busy.kind, "busy");
  if (busy.kind === "busy") assert.equal(busy.holder.pid, 2147483647);
});
