// S9: a watched team member stopped by a safety check, over a real authenticated loopback
// door through the real murmur-sdk-ts. Watching, the check is shown, not opened; Enter opens
// the newest image, fetched from the member's door with the member's token; after s and y
// the panel opens, and y answers it with a SendMessage carrying that token.
// This file must never import the stream harness, which mocks the SDK away.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { App } from "../src/App.js";
import { TUI } from "../src/tui/tui.js";
import type { Terminal } from "../src/tui/terminal.js";
import { attachTarget } from "../src/capsuleRegistry.js";
import type { WatchOutcome } from "../src/watchMode.js";
import { artifactFrame, attachmentEntry, startFakeDoor, statusFrame } from "./support/fakeDoor.js";
import type { FakeDoor, FakeDoorAttachment } from "./support/fakeDoor.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";
import { KeyTerminal } from "./support/keyTerminal.js";
import { pngBytes } from "./support/images.js";
import type { ImageSupport } from "../src/tui/imageSupport.js";

const T = "mdt_watch_sc_token_0123456789abcdef";
const FRM = formationId("5");
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const NONE: ImageSupport = { protocol: "none", tmux: false, why: "this terminal did not answer the capability query" };
const PROMPT = [
  "safety check on tool call 'image-tool' (call_1):",
  "irrelevant_domain: The page is not the one the task named.",
  "reply yes to acknowledge and run the action; any other reply declines it",
].join("\n");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-watchsc-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let doors: FakeDoor[] = [];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let apps: any[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) {
    app.detach({ kind: "detached" });
    await app.attachments.idle();
  }
  for (const door of doors.splice(0)) await door.close();
});

async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("S9: watched, shown as steering; Enter opens the image; s, y, then y answers with the member's token", async () => {
  const attachment: FakeDoorAttachment = { taskId: "tsk_lead1", bytes: pngBytes(1440, 900, 120), mediaType: "image/png" };
  const door = await startFakeDoor({
    sessionId: "ses_worker",
    token: T,
    capsuleName: "demo-worker",
    tasks: [{ id: "tsk_lead1", state: "TASK_STATE_INPUT_REQUIRED", timestamp: new Date(Date.now() - 60_000).toISOString(), prompt: PROMPT }],
    watchFrames: [
      statusFrame("tsk_lead1", "TASK_STATE_WORKING"),
      artifactFrame("tsk_lead1", { toolName: "image-tool", toolCallId: "call_0", content: "attached img-1.png", attachments: [attachmentEntry(attachment)] }),
      statusFrame("tsk_lead1", "TASK_STATE_INPUT_REQUIRED", PROMPT),
    ],
    attachments: [attachment],
    holdWatch: true,
  });
  doors.push(door);

  const term = new KeyTerminal();
  term.width = 140;
  const tui = new TUI(term as unknown as Terminal);
  tui.start();
  const detaches: WatchOutcome[] = [];
  const opened: string[] = [];
  const cacheDir = path.join(tmp, "attachments");
  const record = capsuleRecord({
    sessionId: "ses_worker",
    url: door.url.replace(/^http:\/\//, ""),
    pid: 0x7fffffff,
    formationId: FRM,
    formationMember: "worker",
    doorToken: T,
  });
  const app = new App(tui, {
    watch: { target: attachTarget(record), member: "worker", formationId: FRM, onDetach: (o) => detaches.push(o) },
    attachmentsDir: cacheDir,
    images: { detect: async () => NONE, openSystemViewer: (file) => { opened.push(file); return { opened: true }; } },
  });
  tui.addChild(app.root);
  apps.push(app);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const appAny = app as any;

  await until(() => appAny.taskState.status === "input-required", "the safety check");
  await appAny.attachments.idle();
  const said = () => tui.historyRows().map(plain).join("\n").replace(/\s+/g, " ");
  const frame = () => plain((appAny.sessionScreen?.render(term.width) ?? []).join("\n"));
  await until(() => said().includes("image · 1440x900 ·"), "the screenshot line to name the fetched file");

  // Watching: the check is in the transcript, and no panel is open.
  assert.match(said(), /worker is waiting for a safety check: action: image-tool \(call_1\) irrelevant_domain: The page is not the one the task named\. image · 1440x900 · \d+ B · \S+\.png That check came from .*\. Answering it is steering: press s\./);
  assert.ok(!frame().includes("safety check —"), "no panel while watching");
  assert.ok(!frame().includes("agent is waiting for your input"));

  // The attachment came from the member's door, with the member's token.
  const gets = door.requests.filter((r) => r.path.startsWith("/attachments/"));
  assert.equal(gets.length, 1);
  assert.equal(gets[0].authorization, `Bearer ${T}`);
  assert.equal(gets[0].httpMethod, "GET");

  // Enter in the watch line opens the newest image.
  term.press("enter");
  await until(() => opened.length === 1, "the image to open");
  assert.equal(path.dirname(opened[0]), cacheDir);
  assert.equal(door.requests.filter((r) => r.rpcMethod === "SendMessage").length, 0, "watching sends nothing");

  // Steering opens the panel; y answers.
  term.press("s");
  term.press("y");
  await until(() => frame().includes("safety check — the capsule waits for you before it runs this action"), "the panel");
  assert.match(frame(), /action: image-tool \(call_1\)/);
  assert.match(frame(), /\[y\] allow {2}\[n\] refuse {2}\[v\] view screenshot/);
  term.press("y");
  await until(() => door.requests.some((r) => r.rpcMethod === "SendMessage"), "the SendMessage");
  const sends = door.requests.filter((r) => r.rpcMethod === "SendMessage");
  assert.equal(sends.length, 1);
  assert.equal(sends[0].authorization, `Bearer ${T}`);
  const message = sends[0].params!.message as { taskId?: string; parts: { text: string }[] };
  assert.equal(message.taskId, "tsk_lead1");
  assert.equal(message.parts[0].text, "yes");
  assert.ok(!frame().includes("safety check —"), "the panel is gone");
  assert.ok(!term.writes.some((w) => w.includes(T)), "no frame carries the token");
  assert.ok(!term.writes.some((w) => w.includes("\x1b_G") || w.includes("]1337;File=")));
  assert.deepEqual(detaches, []);
});
