// S5: the key decoder hands terminal replies to the reply listener, never as keys, and
// keys typed around them arrive intact. A lone ESC P is Alt+P once the timeout passes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { KeyDecoder, splitKeySequences, incompleteEscapeStart } from "../src/tui/keys.js";
import type { KeyEvent } from "../src/tui/keys.js";
import { parseTerminalReply } from "../src/tui/terminalReplies.js";
import type { TerminalReply } from "../src/tui/terminalReplies.js";
import { Terminal } from "../src/tui/terminal.js";

function decoder() {
  const replies: TerminalReply[] = [];
  const timedOut: KeyEvent[][] = [];
  const d = new KeyDecoder({ onReply: (r) => replies.push(r), onTimeout: (e) => timedOut.push(e), timeoutMs: 20 });
  return { d, replies, timedOut };
}

const keys = (events: KeyEvent[]) => events.map((e) => (e.alt ? `alt+${e.key}` : e.key));

test("the reply grammar", () => {
  assert.deepEqual(parseTerminalReply("\x1b[?62;22c"), { kind: "da1", params: "62;22" });
  assert.deepEqual(parseTerminalReply("\x1bP>|kitty(0.35.2)\x1b\\"), { kind: "xtversion", name: "kitty(0.35.2)" });
  assert.deepEqual(parseTerminalReply("\x1b[6;20;10t"), { kind: "cell-size", height: 20, width: 10 });
  assert.deepEqual(parseTerminalReply("\x1b]1337;ReportCellSize=17.0;8.0;2.0\x07"), { kind: "iterm-cell-size", height: 17, width: 8, scale: 2 });
  assert.deepEqual(parseTerminalReply("\x1b]1337;ReportCellSize=17;8\x1b\\"), { kind: "iterm-cell-size", height: 17, width: 8 });
  assert.equal(parseTerminalReply("\x1b[A"), undefined);
  assert.equal(parseTerminalReply("a"), undefined);
  assert.equal(parseTerminalReply("\x1bP"), undefined, "an unterminated DCS is not a reply");
});

test("DA1, XTVERSION, the cell size and OSC 1337 go to the reply listener, never as keys", () => {
  const { d, replies } = decoder();
  const events = d.feed("a\x1b[?62;22cb\x1bP>|kitty(0.35.2)\x1b\\c\x1b[6;20;10td\x1b]1337;ReportCellSize=17;8\x07e");
  assert.deepEqual(keys(events), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(replies.map((r) => r.kind), ["da1", "xtversion", "cell-size", "iterm-cell-size"]);
  d.reset();
});

test("XTVERSION split across two reads is held, then delivered whole", () => {
  const { d, replies, timedOut } = decoder();
  assert.deepEqual(keys(d.feed("x\x1bP>|kit")), ["x"]);
  assert.equal(d.pendingEscape, "\x1bP>|kit");
  assert.deepEqual(keys(d.feed("ty(0.35.2)\x1b")), [], "still open, with the ESC of its ST here");
  assert.deepEqual(keys(d.feed("\\y")), ["y"]);
  assert.deepEqual(replies, [{ kind: "xtversion", name: "kitty(0.35.2)" }]);
  assert.deepEqual(timedOut, []);
  d.reset();
});

test("a lone ESC P becomes Alt+P after the timeout", async () => {
  const { d, timedOut, replies } = decoder();
  assert.deepEqual(d.feed("\x1bP"), []);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(timedOut.map(keys), [["alt+P"]]);
  assert.deepEqual(replies, []);
});

test("an unterminated string sequence broken by another key splits as Alt+letter", () => {
  assert.deepEqual(splitKeySequences("\x1bPfoo\x1b[A"), ["\x1bP", "foo", "\x1b[A"]);
  assert.equal(incompleteEscapeStart("ab\x1b]1337;Rep"), 2);
  assert.equal(incompleteEscapeStart("\x1bP>|done\x1b\\"), -1);
});

test("Terminal routes a reply to its listeners, and a removed listener hears nothing", () => {
  const term = new Terminal();
  const heard: TerminalReply[] = [];
  const remove = term.addReplyListener((r) => heard.push(r));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const events = (term as any).decoder.feed("\x1b[?62c") as KeyEvent[];
  assert.deepEqual(events, []);
  assert.deepEqual(heard, [{ kind: "da1", params: "62" }]);
  remove();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (term as any).decoder.feed("\x1b[?62c");
  assert.equal(heard.length, 1);
});
