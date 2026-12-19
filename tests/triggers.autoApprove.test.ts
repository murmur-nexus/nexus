// A window that is told to approve its own capsule's inbox adds does so, and says so; one
// that is not asks as before. Only an add this window took is approved: a request another
// writer left in the folder still waits for a person.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { ConfigOverlay } from "../src/components/ConfigOverlay.js";
import type { KeyEvent } from "../src/tui/index.js";
import { stripAnsi } from "../src/tui/utils.js";
import { DEFAULT_CONFIG, CONFIG_SETTINGS, loadConfig } from "../src/config.js";
import * as words from "../src/triggers/words.js";
import { folderInbox, folderWindow, readAnswer, readTrigger, surfaceText, tempFolder, writeRequest } from "./support/triggers.js";
import os from "node:os";
import path from "node:path";

const RID = "f0f0f0f0f0f0f0f0";
const ADD = { v: 1, op: "add", until: "true", every: "1s", label: "x" };

function windowWith(dir: string, skip: () => boolean) {
  const marked = new Set<string>();
  const w = folderWindow(dir, {}, { takeAutoApproval: (id) => marked.delete(id) && skip() });
  const inbox = folderInbox(dir, w.store, w.clock, {
    autoApprove: (id) => {
      if (!skip()) return false;
      marked.add(id);
      return true;
    },
  });
  return { w, inbox };
}

describe("trigger approval skipped by the window", () => {
  test("the answer says it is approved, the record is sealed and waiting, and no approval block is shown", async () => {
    const dir = tempFolder();
    const { w, inbox } = windowWith(dir, () => true);
    writeRequest(dir, RID, ADD);
    await inbox.poll();
    assert.deepEqual(readAnswer(dir, RID)?.out, [words.addedAutoApproved("t1", dir)]);
    await w.clock.advance(1_000);
    await w.clock.advance(1_000);
    const t1 = readTrigger(dir, "t1");
    assert.equal(t1.record.state, "waiting");
    assert.notEqual(t1.approval, null);
    assert.ok(!surfaceText(w.calls).includes(words.approvalTitle("t1")), surfaceText(w.calls).join("\n"));
    assert.ok(w.checks.calls.length > 0, "the check runs without a person");
    w.stop();
  });

  test("a window that does not skip asks, as before", async () => {
    const dir = tempFolder();
    const { w, inbox } = windowWith(dir, () => false);
    writeRequest(dir, RID, ADD);
    await inbox.poll();
    assert.deepEqual(readAnswer(dir, RID)?.out, [words.requestedInFolder("t1", dir)]);
    await w.clock.advance(1_000);
    assert.equal(readTrigger(dir, "t1").record.state, "awaiting-approval");
    assert.ok(surfaceText(w.calls).includes(words.approvalTitle("t1")));
    w.stop();
  });

  test("a request this window did not take still waits for a person", async () => {
    const dir = tempFolder();
    const { w, inbox } = windowWith(dir, () => true);
    // Another window's inbox (not marked here) writes it.
    const other = folderInbox(dir, w.store, w.clock);
    writeRequest(dir, RID, ADD);
    await other.poll();
    await w.clock.advance(1_000);
    assert.equal(readTrigger(dir, "t1").record.state, "awaiting-approval");
    assert.ok(surfaceText(w.calls).includes(words.approvalTitle("t1")));
    void inbox;
    w.stop();
  });
});

describe("the triggerApproval setting", () => {
  test("asks by default, and a saved choice survives a restart; an unknown value falls back", () => {
    assert.equal(DEFAULT_CONFIG.triggerApproval, "ask");
    assert.deepEqual(
      CONFIG_SETTINGS.find((s) => s.key === "triggerApproval")?.options.map((o) => o.value),
      ["ask", "skip"],
    );
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-cfg-")), "c.json");
    fs.writeFileSync(file, JSON.stringify({ triggerApproval: "skip" }));
    assert.equal(loadConfig(file).triggerApproval, "skip");
    fs.writeFileSync(file, JSON.stringify({ triggerApproval: "yes" }));
    assert.equal(loadConfig(file).triggerApproval, "ask");
  });

  test("/config in an unconfined session says unconfined and leaves the setting alone", () => {
    const row = CONFIG_SETTINGS.findIndex((s) => s.key === "triggerApproval");
    const overlay = new ConfigOverlay(DEFAULT_CONFIG, { unconfined: true });
    let changed = false;
    overlay.onChange = () => { changed = true; };
    for (let i = 0; i < row; i++) overlay.handleInput({ key: "down" } as KeyEvent);
    const text = overlay.render(100).map(stripAnsi).join("\n");
    assert.match(text, /\[unconfined\]/);
    assert.match(text, /runs unconfined, so triggers start without approval/);
    overlay.handleInput({ key: "right" } as KeyEvent);
    assert.equal(changed, false);
    assert.doesNotMatch(new ConfigOverlay(DEFAULT_CONFIG).render(100).map(stripAnsi).join("\n"), /\[unconfined\]/);
  });
});
