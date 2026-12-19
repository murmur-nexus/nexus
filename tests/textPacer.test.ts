import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { TextPacer, PACE_CATCHUP_MS, PACE_FRAME_MS } from "../src/components/textPacer.js";
import type { DisplayItem } from "../src/state.js";

function text(content: string, complete = false): DisplayItem {
  return { kind: "text", content, complete };
}

function words(n: number): string {
  let s = "";
  for (let i = 0; s.length < n; i++) s += `word${i} `;
  return s.slice(0, n);
}

function len(items: DisplayItem[]): number {
  const it = items[0];
  return it.kind === "text" ? it.content.length : -1;
}

describe("TextPacer", () => {
  test("a burst is revealed on word boundaries and caught up within the bound", () => {
    const pacer = new TextPacer();
    const full = words(2000);
    const items = [text(full)];
    pacer.update(items, 0);

    const lengths: number[] = [];
    let caughtUpAt = -1;
    for (let t = PACE_FRAME_MS; t <= PACE_CATCHUP_MS + PACE_FRAME_MS; t += PACE_FRAME_MS) {
      const n = len(pacer.view(items, t));
      lengths.push(n);
      if (n === full.length && caughtUpAt < 0) caughtUpAt = t;
    }
    assert.ok(lengths[0] > 0 && lengths[0] < 2000);
    for (let i = 1; i < lengths.length; i++) assert.ok(lengths[i] >= lengths[i - 1]);
    assert.ok(new Set(lengths).size >= 5);
    for (const n of lengths) {
      assert.ok(n === full.length || /\s/.test(full[n]), `length ${n} splits a word`);
    }
    assert.ok(caughtUpAt > 0);
    assert.equal(len(pacer.view(items, PACE_CATCHUP_MS)), full.length);
  });

  test("text arriving at reading speed is visible on the next frame, mid-word included", () => {
    const pacer = new TextPacer();
    const full = words(400);
    for (let i = 1; i <= 20; i++) {
      const now = i * 50;
      const so_far = full.slice(0, i * 20);
      const items = [text(so_far)];
      pacer.update(items, now);
      const shown = pacer.view(items, now + 1)[0];
      assert.equal(shown.kind === "text" && shown.content, so_far);
    }
  });

  test("thinking and tool items pass through; incomplete reveal reports incomplete", () => {
    const pacer = new TextPacer();
    const thinking: DisplayItem = { kind: "thinking", content: "hm", complete: true };
    const tool = { kind: "tool" } as unknown as DisplayItem;
    const items = [thinking, tool, text(words(2000), true)];
    pacer.update(items, 0);
    const out = pacer.view(items, 33);
    assert.equal(out[0], thinking);
    assert.equal(out[1], tool);
    const t = out[2];
    assert.ok(t.kind === "text" && t.content.length < 2000 && t.complete === false);
    const done = pacer.view(items, PACE_CATCHUP_MS)[2];
    assert.ok(done.kind === "text" && done.content.length === 2000 && done.complete === true);
  });

  test("a rewrite neither throws nor reveals more than the content has", () => {
    const pacer = new TextPacer();
    pacer.update([text(words(1000))], 0);
    pacer.view([text(words(1000))], 33);
    const rewritten = [text("completely different " + words(50))];
    pacer.update(rewritten, 40);
    const out = pacer.view(rewritten, 80)[0];
    assert.ok(out.kind === "text" && rewritten[0].kind === "text" && rewritten[0].content.startsWith(out.content));
    const shorter = [text("abc")];
    pacer.update(shorter, 90);
    assert.equal(len(pacer.view(shorter, 120)), 3);
  });

  test("pending is true while draining, false once revealed and complete; reset clears", () => {
    const pacer = new TextPacer();
    const items = [text(words(2000), true)];
    pacer.update(items, 0);
    pacer.view(items, 33);
    assert.equal(pacer.pending(), true);
    pacer.view(items, PACE_CATCHUP_MS);
    assert.equal(pacer.pending(), false);

    const open = [text("hi")];
    pacer.update(open, 2000);
    pacer.view(open, 2033);
    assert.equal(pacer.pending(), true, "an open item keeps the clock running");
    pacer.reset();
    assert.equal(pacer.pending(), false);
  });
});
