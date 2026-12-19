// A TUI has two routes to the system clipboard and neither works everywhere, so
// both are attempted. These cover picking the right one and shaping the escape
// sequence — not the copy itself, which is the terminal's or the helper's job.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { helperFor, wrapForTmux, osc52 } from "../src/tui/clipboard.js";

describe("clipboard helper selection", () => {
  test("macOS and Windows use their own tools regardless of display vars", () => {
    assert.deepEqual(helperFor({ DISPLAY: ":0" }, "darwin"), { cmd: "pbcopy", args: [] });
    assert.deepEqual(helperFor({}, "win32"), { cmd: "clip.exe", args: [] });
  });

  test("Wayland wins over an Xwayland DISPLAY", () => {
    // Xwayland sets DISPLAY too, and xclip talking to it does not reach a native
    // Wayland client's paste — so the order here matters.
    const helper = helperFor({ WAYLAND_DISPLAY: "wayland-1", DISPLAY: ":0" }, "linux");
    assert.deepEqual(helper, { cmd: "wl-copy", args: [] });
  });

  test("X11 alone uses xclip against the clipboard selection, not the primary one", () => {
    assert.deepEqual(helperFor({ DISPLAY: ":0" }, "linux"), { cmd: "xclip", args: ["-selection", "clipboard"] });
  });

  test("a headless session has no helper, leaving OSC 52 to carry it", () => {
    assert.equal(helperFor({}, "linux"), null);
  });
});

describe("OSC 52", () => {
  test("carries the text as base64", () => {
    assert.equal(osc52("hello"), `\x1b]52;c;${Buffer.from("hello").toString("base64")}\x07`);
  });

  test("is left alone outside tmux", () => {
    const seq = osc52("hi");
    assert.equal(wrapForTmux(seq, {}), seq);
  });

  test("is wrapped and its escapes doubled under tmux", () => {
    // tmux consumes the bare sequence; passthrough needs the DCS wrapper and
    // every inner ESC doubled.
    const wrapped = wrapForTmux(osc52("hi"), { TMUX: "/tmp/tmux-1000/default,1,0" });
    assert.ok(wrapped.startsWith("\x1bPtmux;"), "carries the tmux passthrough prefix");
    assert.ok(wrapped.endsWith("\x1b\\"), "terminated with ST");
    assert.ok(wrapped.includes("\x1b\x1b]52;c;"), "inner ESC is doubled");
  });
});
