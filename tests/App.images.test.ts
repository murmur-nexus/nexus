// S7: the control and the positive case. A PNG attachment is fetched from the door as its
// frame arrives; Enter on the empty prompt opens it. On a terminal that draws nothing, no
// image escape is ever written — the system viewer gets the cached file, or a message says
// where it is. On a kitty terminal the image is transmitted, and Esc deletes it and repaints.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { launchApp, resetFakeCapsuleScripts, scriptCapsuleUrl, scriptEvents } from "./support/streamHarness.js";
import type { FakeEvent } from "./support/streamHarness.js";
import { attachmentEntry, startFakeDoor } from "./support/fakeDoor.js";
import type { FakeDoor, FakeDoorAttachment } from "./support/fakeDoor.js";
import { jpegBytes, pngBytes } from "./support/images.js";
import { keyEvent } from "./support/keyTerminal.js";
import type { ImageSupport } from "../src/tui/imageSupport.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-appimg-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const IMAGE_CODES = ["\x1b_G", "\x1b]1337;File="];
const NONE: ImageSupport = { protocol: "none", tmux: false, why: "this terminal did not answer the capability query" };
const KITTY: ImageSupport = { protocol: "kitty", tmux: false, cell: { width: 10, height: 20 }, why: "this terminal answered as kitty(0.35.2)" };

let doors: FakeDoor[] = [];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let apps: any[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) {
    if (app.aliveTimer) clearInterval(app.aliveTimer);
    app.aliveTimer = null;
    app.sessionScreen?.stopTimers();
    app.sessionScreen?.clearLiveTask();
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

function artifactEvents(taskId: string, attachment: FakeDoorAttachment): FakeEvent[] {
  return [
    { type: "TaskStatusUpdateEvent", taskId, status: { state: "working" } },
    {
      type: "TaskArtifactUpdateEvent",
      taskId,
      artifact: {
        tool_name: "image-tool",
        content: "attached img-1.png",
        fence_source: null,
        tool_call_id: "call_1",
        is_error: false,
        duration_ms: 1,
        exit_code: null,
        truncated: false,
        raw: { frame: "artifact", toolName: "image-tool", attachments: [attachmentEntry(attachment)] },
      },
    },
    { type: "TaskStatusUpdateEvent", taskId, status: { state: "completed", response: "done" }, final: true },
  ];
}

async function session(opts: { support: ImageSupport; viewer?: "display" | "none"; bytes?: Uint8Array; mediaType?: string }) {
  resetFakeCapsuleScripts();
  const attachment: FakeDoorAttachment = { taskId: "tsk_img", bytes: opts.bytes ?? pngBytes(1440, 900, 400), mediaType: opts.mediaType ?? "image/png" };
  const door = await startFakeDoor({ sessionId: "ses_img", attachments: [attachment] });
  doors.push(door);
  scriptCapsuleUrl(door.url);
  scriptEvents(artifactEvents("tsk_img", attachment));
  const dir = fs.mkdtempSync(path.join(tmp, "case-"));
  const cacheDir = path.join(dir, "attachments");
  const opened: string[] = [];
  let detects = 0;
  const { app, tui, term } = await launchApp({
    workdir: dir,
    attachmentsDir: cacheDir,
    images: {
      detect: async () => { detects++; return opts.support; },
      openSystemViewer: (file) => {
        if (opts.viewer === "none") return { refusal: "this is an SSH session with no display" };
        opened.push(file);
        return { opened: true };
      },
    },
  });
  apps.push(app);
  tui.refreshTmux = () => assert.fail("no tmux here");
  const sha = createHash("sha256").update(attachment.bytes).digest("hex");
  const history = () => tui.historyRows().map(plain).join("\n");
  const imageWrites = () => term.writes.filter((w) => IMAGE_CODES.some((c) => w.includes(c)));
  return { app, tui, term, door, cacheDir, opened, sha, history, imageWrites, detects: () => detects, attachment };
}

async function sendAndSettle(s: Awaited<ReturnType<typeof session>>): Promise<void> {
  assert.equal(s.door.requests.length, 0, "nothing is fetched at launch");
  assert.equal(s.detects(), 0, "nothing is detected at launch");
  s.app.handleSend("take a screenshot");
  await until(() => s.app.messages.some((m: { role: string }) => m.role === "agent"), "the task to settle");
  await s.app.attachments.idle();
  // Settled: the scrollback row has been redrawn from fetching to the fetched file.
  await until(() => s.history().includes("image · 1440x900 ·"), "the image row to name the fetched file");
}

test("support none, with a display: the viewer gets the cached path, and no image escape is ever written", async () => {
  const s = await session({ support: NONE });
  await sendAndSettle(s);
  const cached = path.join(s.cacheDir, `${s.sha}.png`);
  assert.ok(fs.existsSync(cached));
  // The row in scrollback now names the cached file.
  await until(() => s.history().includes(`image · 1440x900 ·`), "the row to show the fetched image");
  assert.match(s.history(), /⎿ image · 1440x900 · \d+ B · /);
  assert.equal(s.door.requests.filter((r) => r.path.startsWith("/attachments/")).length, 1);
  // The hint is the first to go on a short line, so it shows on a wide one.
  assert.match(plain(s.app.sessionScreen.render(160).join("\n")), /\[enter\] view image/);

  s.term.press(keyEvent("enter"));
  await until(() => s.opened.length === 1, "the system viewer");
  assert.deepEqual(s.opened, [cached]);
  assert.equal(s.detects(), 1);

  // A click on the image row opens it too.
  const row = [...s.app.sessionScreen.imageRows.keys()][0];
  assert.equal(typeof row, "number");
  assert.equal(s.tui.onRowClick(row), true);
  await until(() => s.opened.length === 2, "the click to open the image");
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(s.imageWrites(), [], "no image escape on a terminal that draws none");
  assert.equal(s.detects(), 1, "detection is cached");
});

test("support none and no viewer: still no image escape, and a message names the path and both reasons", async () => {
  const s = await session({ support: NONE, viewer: "none" });
  await sendAndSettle(s);
  s.term.press(keyEvent("enter"));
  await until(() => s.history().replace(/\s+/g, " ").includes("did not open it in a viewer"), "the message");
  const said = s.history().replace(/\s+/g, " ");
  assert.ok(said.replace(/ /g, "").includes(`Theimageisat${s.cacheDir}/${s.sha}.png`), said);
  assert.match(said, /nexus did not draw it: this terminal did not answer the capability query/);
  assert.match(said, /this is an SSH session with no display/);
  assert.deepEqual(s.imageWrites(), []);
});

test("kitty: Enter transmits the image with f=100; Esc deletes it and repaints every row", async () => {
  const s = await session({ support: KITTY });
  await sendAndSettle(s);
  assert.deepEqual(s.imageWrites(), [], "nothing drawn before it is opened");
  s.term.press(keyEvent("enter"));
  await until(() => s.imageWrites().length > 0, "the transmission");
  const sent = s.imageWrites().join("");
  assert.match(sent, /\x1b_Ga=T,f=100,i=\d+,c=\d+,r=\d+,q=2,m=[01];/);
  // The joined payload is the file's bytes.
  const data = [...sent.matchAll(/\x1b_G[^;]*;([^\x1b]*)\x1b\\/g)].map((m) => m[1]).join("");
  assert.equal(createHash("sha256").update(Buffer.from(data, "base64")).digest("hex"), s.sha);
  assert.match(plain(s.app.sessionScreen.render(80).join("\n")), /\[←\/→\] older\/newer {2}\[o\] open in viewer {2}\[esc\] back/);
  assert.match(plain(s.app.sessionScreen.render(80)[0]), /image · 1440x900 · .* 1\/1/);

  // An ordinary frame does not write it again.
  const before = s.imageWrites().length;
  s.tui.requestRender();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(s.imageWrites().length, before);

  const mark = s.term.writes.length;
  s.term.press(keyEvent("escape"));
  await until(() => s.term.writes.slice(mark).some((w) => w.includes("\x1b[24;1H")), "the repaint");
  const after = s.term.writes.slice(mark);
  const del = after.findIndex((w) => /\x1b_Ga=d,d=I,i=\d+\x1b\\/.test(w));
  assert.ok(del >= 0, "the delete is written");
  const repaint = after.findIndex((w, i) => i > del && [...w.matchAll(/\x1b\[(\d+);1H/g)].length === s.term.height);
  assert.ok(repaint > del, "then every row is repainted");
  assert.equal(s.tui.imageShown, false);
  assert.equal(s.app.sessionScreen.modalOpen, false);
  assert.deepEqual(s.opened, []);
});

test("a JPEG on kitty opens in the system viewer, and no \\x1b_G is written", async () => {
  const s = await session({ support: KITTY, bytes: jpegBytes(800, 600), mediaType: "image/jpeg" });
  s.app.handleSend("take a screenshot");
  await until(() => s.app.messages.some((m: { role: string }) => m.role === "agent"), "the task to settle");
  await s.app.attachments.idle();
  s.term.press(keyEvent("enter"));
  await until(() => s.opened.length === 1, "the system viewer");
  assert.equal(s.opened[0], path.join(s.cacheDir, `${s.sha}.jpg`));
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(s.imageWrites(), []);
  assert.equal(s.app.sessionScreen.modalOpen, false);
});

test("with no image in the session, Enter on an empty prompt does nothing", async () => {
  resetFakeCapsuleScripts();
  let detects = 0;
  const { app, term } = await launchApp({
    workdir: fs.mkdtempSync(path.join(tmp, "none-")),
    attachmentsDir: path.join(tmp, "none-cache"),
    images: { detect: async () => { detects++; return KITTY; }, openSystemViewer: () => assert.fail("nothing to open") },
  });
  apps.push(app);
  term.press(keyEvent("enter"));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(detects, 0);
  assert.doesNotMatch(plain(app.sessionScreen.render(80).join("\n")), /view image/);
});
