// S10: which command opens a file in the system viewer, and when there is none.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { openWithSystemViewer, systemViewerCommand } from "../src/systemViewer.js";

test("darwin opens with open", () => {
  assert.deepEqual(systemViewerCommand("darwin", {}, "/x.png"), { command: "open", args: ["/x.png"] });
});

test("linux with DISPLAY or WAYLAND_DISPLAY opens with xdg-open", () => {
  assert.deepEqual(systemViewerCommand("linux", { DISPLAY: ":0" }, "/x.png"), { command: "xdg-open", args: ["/x.png"] });
  assert.deepEqual(systemViewerCommand("linux", { WAYLAND_DISPLAY: "wayland-0", SSH_TTY: "/dev/pts/1" }, "/x.png"), { command: "xdg-open", args: ["/x.png"] });
});

test("linux over SSH without a display is refused, naming SSH", () => {
  const r = systemViewerCommand("linux", { SSH_CONNECTION: "1.2.3.4 5 6.7.8.9 22" });
  assert.ok("refusal" in r);
  assert.match(r.refusal, /SSH session with no display/);
  const plain = systemViewerCommand("linux", {});
  assert.ok("refusal" in plain && /display/.test(plain.refusal));
});

test("win32 is refused", () => {
  const r = systemViewerCommand("win32", {});
  assert.ok("refusal" in r);
  assert.match(r.refusal, /win32/);
});

test("openWithSystemViewer spawns detached and unref'd, and a spawn error becomes a notice", () => {
  const calls: { command: string; args: string[]; options: Record<string, unknown> }[] = [];
  const errors: string[] = [];
  let unrefd = false;
  const child = Object.assign(new EventEmitter(), { unref: () => { unrefd = true; } });
  const fakeSpawn = ((command: string, args: string[], options: Record<string, unknown>) => {
    calls.push({ command, args, options });
    return child;
  }) as never;
  const result = openWithSystemViewer("/c/x.png", { platform: "linux", env: { DISPLAY: ":0" }, spawn: fakeSpawn, onError: (m) => errors.push(m) });
  assert.deepEqual(result, { opened: true });
  assert.deepEqual(calls, [{ command: "xdg-open", args: ["/c/x.png"], options: { detached: true, stdio: "ignore" } }]);
  assert.ok(unrefd);
  child.emit("error", new Error("ENOENT"));
  assert.deepEqual(errors, ["xdg-open could not open /c/x.png: ENOENT"]);
  assert.deepEqual(openWithSystemViewer("/c/x.png", { platform: "linux", env: {}, spawn: fakeSpawn }), {
    refusal: "there is no display to open it on (neither DISPLAY nor WAYLAND_DISPLAY is set)",
  });
  assert.equal(calls.length, 1, "nothing spawned without a viewer");
});
