// S5: inline drawing only on reported support — the decideImageSupport table, and
// detection that waits for first use, caches, and never writes an image code.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { decideImageSupport, detectImageSupport, forgetImageSupport, askTmux, IMAGE_SUPPORT_QUERIES } from "../src/tui/imageSupport.js";
import type { ReplyListener } from "../src/tui/terminal.js";
import type { TerminalReply } from "../src/tui/terminalReplies.js";

const xt = (name: string): TerminalReply => ({ kind: "xtversion", name });
const da1: TerminalReply = { kind: "da1", params: "62;22" };

beforeEach(() => forgetImageSupport());

test("XTVERSION kitty and ghostty draw with kitty", () => {
  for (const name of ["kitty(0.35.2)", "ghostty 1.1.0", "Ghostty 1.0"]) {
    const s = decideImageSupport({ env: {}, replies: [xt(name), da1] });
    assert.equal(s.protocol, "kitty", name);
    assert.equal(s.tmux, false);
  }
});

test("iTerm2, WezTerm, or any ReportCellSize reply draw with iterm", () => {
  assert.equal(decideImageSupport({ env: {}, replies: [xt("iTerm2 3.5.4")] }).protocol, "iterm");
  assert.equal(decideImageSupport({ env: {}, replies: [xt("WezTerm 20240203-110809-5046fc22")] }).protocol, "iterm");
  const cell = decideImageSupport({ env: {}, replies: [{ kind: "iterm-cell-size", width: 8, height: 17, scale: 2 }, da1] });
  assert.equal(cell.protocol, "iterm");
  assert.deepEqual(cell.cell, { width: 16, height: 34 });
});

test("anything else, DA1 alone, or no reply is none, with a why", () => {
  const foot = decideImageSupport({ env: {}, replies: [xt("foot(1.16.2)"), da1] });
  assert.equal(foot.protocol, "none");
  assert.equal(foot.why, "this terminal did not say it draws images (it answered as foot(1.16.2))");
  assert.equal(decideImageSupport({ env: {}, replies: [xt("xterm(390)")] }).protocol, "none");
  const daOnly = decideImageSupport({ env: {}, replies: [da1] });
  assert.equal(daOnly.protocol, "none");
  assert.match(daOnly.why, /did not say it draws images/);
  const silent = decideImageSupport({ env: {}, replies: [] });
  assert.equal(silent.protocol, "none");
  assert.equal(silent.why, "this terminal did not answer the capability query");
});

test("the cell size reply is kept", () => {
  const s = decideImageSupport({ env: {}, replies: [xt("kitty(0.35.2)"), { kind: "cell-size", width: 10, height: 20 }, da1] });
  assert.deepEqual(s.cell, { width: 10, height: 20 });
});

test("tmux with passthrough off is none, naming allow-passthrough", () => {
  const s = decideImageSupport({ env: { TMUX: "/tmp/tmux-1/default,1,0" }, replies: [], tmux: { passthrough: "off", termtype: "kitty(0.35.2)" } });
  assert.equal(s.protocol, "none");
  assert.equal(s.tmux, true);
  assert.equal(s.why, "tmux passthrough is off (set -g allow-passthrough on)");
});

test("tmux with passthrough on maps the client's termtype", () => {
  const env = { TMUX: "/tmp/tmux-1/default,1,0" };
  const kitty = decideImageSupport({ env, replies: [], tmux: { passthrough: "on", termtype: "kitty(0.35.2)", cellWidth: 9, cellHeight: 18 } });
  assert.deepEqual({ protocol: kitty.protocol, tmux: kitty.tmux, cell: kitty.cell }, { protocol: "kitty", tmux: true, cell: { width: 9, height: 18 } });
  const iterm = decideImageSupport({ env, replies: [], tmux: { passthrough: "all", termtype: "iTerm2 3.5.4" } });
  assert.deepEqual({ protocol: iterm.protocol, tmux: iterm.tmux }, { protocol: "iterm", tmux: true });
  const xterm = decideImageSupport({ env, replies: [], tmux: { passthrough: "on", termtype: "xterm(390)" } });
  assert.equal(xterm.protocol, "none");
  assert.equal(decideImageSupport({ env, replies: [], tmux: { error: "no server" } }).protocol, "none");
});

class FakeTerminal {
  writes: string[] = [];
  listeners: ReplyListener[] = [];
  constructor(private readonly answer: (data: string, reply: (r: TerminalReply) => void) => void) {}
  write(data: string): void {
    this.writes.push(data);
    this.answer(data, (r) => queueMicrotask(() => { for (const l of [...this.listeners]) l(r); }));
  }
  addReplyListener(l: ReplyListener): () => void {
    this.listeners.push(l);
    return () => { this.listeners = this.listeners.filter((x) => x !== l); };
  }
}

test("outside tmux: writes the four queries once, ends on DA1, caches for the process", async () => {
  const term = new FakeTerminal((_d, reply) => { reply(xt("kitty(0.35.2)")); reply({ kind: "cell-size", width: 10, height: 20 }); reply(da1); });
  const first = await detectImageSupport(term, {});
  assert.equal(first.protocol, "kitty");
  assert.deepEqual(term.writes, [IMAGE_SUPPORT_QUERIES]);
  assert.equal(term.listeners.length, 0, "the listener is removed once answered");
  const second = await detectImageSupport(term, {});
  assert.equal(second, first);
  assert.equal(term.writes.length, 1, "asked once per process");
  for (const w of term.writes) {
    assert.ok(!w.includes("\x1b_G") && !w.includes("]1337;File="), "no image code while detecting");
  }
});

test("outside tmux: a terminal that answers nothing is none after the timeout", async () => {
  const term = new FakeTerminal(() => {});
  const s = await detectImageSupport(term, {}, { timeoutMs: 20 });
  assert.equal(s.protocol, "none");
  assert.equal(s.why, "this terminal did not answer the capability query");
  assert.equal(term.listeners.length, 0);
});

test("inside tmux: asks tmux, never the terminal", async () => {
  const term = new FakeTerminal(() => assert.fail("the terminal must not be queried under tmux"));
  const calls: string[][] = [];
  const s = await detectImageSupport(term, { TMUX: "x", TMUX_PANE: "%3" }, {
    runTmux: async (args) => { calls.push(args); return "on\tkitty(0.35.2)\t10\t21\n"; },
  });
  assert.deepEqual({ protocol: s.protocol, tmux: s.tmux, cell: s.cell }, { protocol: "kitty", tmux: true, cell: { width: 10, height: 21 } });
  assert.deepEqual(term.writes, []);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 4), ["display-message", "-p", "-t", "%3"]);
  assert.match(calls[0][4], /allow-passthrough.*client_termtype.*client_cell_width.*client_cell_height/);
});

test("askTmux reports a failed tmux as an error", async () => {
  const answers = await askTmux({ TMUX: "x" }, async () => { throw new Error("no server running"); });
  assert.deepEqual(answers, { error: "no server running" });
});
