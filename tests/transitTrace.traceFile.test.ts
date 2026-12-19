// One session's trace.jsonl summed (9ec3df39): murmur's session trace format, of which
// nexus reads `session_start`, `inference` and `session_end` only. A torn last line is
// skipped as `mur trace show` skips it; anything else malformed makes it unreadable.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { lineBasis, readTraceSummary, summarizeTraceLines } from "../src/transit/trace/traceFile.js";

const T = 1_790_000_000_000;
const line = (event_type: string, at: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ event_type, event_id: `e${at}`, parent_id: null, session_id: "ses_x", timestamp: T + at, ...extra });

const START = line("session_start", 0, { capsule: "local/a" });

test("an ended trace: time from session_end, tokens and cache counts summed from inference lines (not session_end totals), other events ignored", () => {
  const summary = summarizeTraceLines(
    [
      START,
      line("inference", 100, { input_tokens: 10, output_tokens: 3, cached_tokens: 7, cache_write_tokens: 2 }),
      line("tool_call", 200, { input_tokens: 999 }),
      line("inference", 300, { input_tokens: 20, output_tokens: 5, cached_tokens: 1 }),
      // The totals differ from the inference sums (30 in, 8 out): the lines win, since
      // session_end totals add bases together and carry no basis.
      line("session_end", 900, { total_input_tokens: 45, total_output_tokens: 11, duration_ms: 880, exit_status: "success" }),
      "",
    ],
    "/r/trace.jsonl",
  );
  assert.deepEqual(summary, {
    kind: "read",
    ended: true,
    exitStatus: "success",
    startedAt: T,
    timeMs: 880,
    inputTokens: 30,
    outputTokens: 8,
    cacheReadTokens: 8,
    cacheWriteTokens: 2,
    tokens: [{ basis: "harness", inputTokens: 30, outputTokens: 8, cacheReadTokens: 8, cacheWriteTokens: 2, lines: 2, fromActualLines: 0 }],
    model: null,
  });
});

test("a trace with no session_end: tokens summed from inference, time to its last line", () => {
  const summary = summarizeTraceLines(
    [START, line("inference", 100, { input_tokens: 10, output_tokens: 3 }), line("inference", 400, { input_tokens: 5, cache_write_tokens: 4 }), line("tool_result", 650)],
    "/r/trace.jsonl",
  );
  assert.deepEqual(summary, {
    kind: "read",
    ended: false,
    exitStatus: null,
    startedAt: T,
    timeMs: 650,
    inputTokens: 15,
    outputTokens: 3,
    cacheReadTokens: 0,
    cacheWriteTokens: 4,
    tokens: [{ basis: "harness", inputTokens: 15, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 4, lines: 2, fromActualLines: 0 }],
    model: null,
  });
});

test("absent and non-number counts are 0, as under transport: process", () => {
  const summary = summarizeTraceLines(
    [START, line("inference", 10), line("inference", 20, { input_tokens: "12", output_tokens: null }), line("session_end", 30, { duration_ms: 30 })],
    "/r/trace.jsonl",
  );
  assert.ok(summary.kind === "read");
  assert.deepEqual([summary.inputTokens, summary.outputTokens, summary.cacheReadTokens, summary.cacheWriteTokens, summary.timeMs, summary.exitStatus], [0, 0, 0, 0, 30, null]);
});

test("a torn last line is skipped; a malformed middle line makes the trace unreadable, naming the line", () => {
  const torn = summarizeTraceLines([START, line("inference", 100, { input_tokens: 4 }), '{"event_type":"infer'], "/r/trace.jsonl");
  assert.ok(torn.kind === "read");
  assert.deepEqual([torn.inputTokens, torn.timeMs, torn.ended], [4, 100, false]);
  // Blank lines after a torn line leave it last.
  assert.equal(summarizeTraceLines([START, "{oops", "", "  "], "/r/trace.jsonl").kind, "read");

  const middle = summarizeTraceLines([START, "{oops", line("inference", 100)], "/r/trace.jsonl");
  assert.deepEqual(middle, { kind: "unreadable", path: "/r/trace.jsonl", why: "line 2 is not valid JSON" });
});

test("no session_start first, or nothing at all, is unreadable", () => {
  const first = summarizeTraceLines([line("inference", 1), START], "/r/trace.jsonl");
  assert.equal(first.kind, "unreadable");
  assert.match(first.kind === "unreadable" ? first.why : "", /first line \(line 1\) is not a session_start/);
  const noTimestamp = summarizeTraceLines([JSON.stringify({ event_type: "session_start" })], "/r/trace.jsonl");
  assert.equal(noTimestamp.kind, "unreadable");
  assert.equal(summarizeTraceLines(["{torn"], "/r/trace.jsonl").kind, "unreadable");
  const empty = summarizeTraceLines(["", ""], "/r/trace.jsonl");
  assert.equal(empty.kind, "unreadable");
});

test("readTraceSummary: streams the file; a missing file or directory is gone, a directory in its place unreadable", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-trace-file-"));
  try {
    const dir = path.join(root, "ses_x");
    fs.mkdirSync(dir);
    const lines = [START];
    for (let i = 1; i <= 2000; i++) lines.push(line("inference", i, { input_tokens: 1, cached_tokens: 2 }));
    fs.writeFileSync(path.join(dir, "trace.jsonl"), lines.join("\n") + "\n");
    const read = await readTraceSummary(dir);
    assert.ok(read.kind === "read");
    assert.deepEqual([read.inputTokens, read.cacheReadTokens, read.timeMs], [2000, 4000, 2000]);

    const noFile = path.join(root, "empty");
    fs.mkdirSync(noFile);
    assert.deepEqual(await readTraceSummary(noFile), { kind: "gone", path: path.join(noFile, "trace.jsonl") });
    assert.deepEqual(await readTraceSummary(path.join(root, "never")), { kind: "gone", path: path.join(root, "never", "trace.jsonl") });

    const odd = path.join(root, "odd");
    fs.mkdirSync(path.join(odd, "trace.jsonl"), { recursive: true });
    const unreadable = await readTraceSummary(odd);
    assert.equal(unreadable.kind, "unreadable");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── token basis (ee7b767c) ─────────────────────────────────────────────────

test("S6: each inference line's basis, as the classification table states it", () => {
  const cases: [string, Record<string, unknown>, ReturnType<typeof lineBasis>][] = [
    // An http turn on the provider's counts: input_tokens holds cache read and write; input is input_tokens_actual.
    [
      "actual, with the pair",
      { tokens_basis: "actual", input_tokens: 1889, output_tokens: 64, input_tokens_actual: 3, output_tokens_actual: 64, cached_tokens: 0, cache_write_tokens: 1886, max_output_tokens: 128000 },
      { basis: "provider", inputTokens: 3, outputTokens: 64, fromActual: false },
    ],
    // Marked actual without input_tokens_actual: input_tokens minus both cache counts, floor 0.
    ["actual, no pair", { tokens_basis: "actual", input_tokens: 500, output_tokens: 9, cached_tokens: 300, cache_write_tokens: 50 }, { basis: "provider", inputTokens: 150, outputTokens: 9, fromActual: false }],
    ["actual, cache above input", { tokens_basis: "actual", input_tokens: 10, output_tokens: 2, cached_tokens: 30 }, { basis: "provider", inputTokens: 0, outputTokens: 2, fromActual: false }],
    // Marked estimate, or unmarked, with the pair: counted from the pair.
    [
      "estimate with the pair",
      { tokens_basis: "estimate", input_tokens: 900, output_tokens: 40, input_tokens_actual: 870, output_tokens_actual: 41, cached_tokens: 5, max_output_tokens: 4096 },
      { basis: "provider", inputTokens: 870, outputTokens: 41, fromActual: true },
    ],
    ["unmarked with the pair", { input_tokens: 90, output_tokens: 4, input_tokens_actual: 100, output_tokens_actual: 5, cached_tokens: 25 }, { basis: "provider", inputTokens: 100, outputTokens: 5, fromActual: true }],
    // Half a pair is no pair.
    ["estimate, half a pair", { tokens_basis: "estimate", input_tokens: 70, output_tokens: 6, input_tokens_actual: 66, max_output_tokens: 4096 }, { basis: "estimate", inputTokens: 70, outputTokens: 6, fromActual: false }],
    ["estimate", { tokens_basis: "estimate", input_tokens: 70, output_tokens: 6, max_output_tokens: 4096 }, { basis: "estimate", inputTokens: 70, outputTokens: 6, fromActual: false }],
    // A hook's run-inference: no tokens_basis, an origin and max_output_tokens (an http record).
    ["hook run-inference", { origin: "hook:guard", input_tokens: 120, output_tokens: 8, max_output_tokens: 1024 }, { basis: "estimate", inputTokens: 120, outputTokens: 8, fromActual: false }],
    // The process transport: the harness's own count, input without cache.
    ["process", { input_tokens: 10, output_tokens: 1213, cached_tokens: 124167, cache_write_tokens: 2496 }, { basis: "harness", inputTokens: 10, outputTokens: 1213, fromActual: false }],
    ["process, output only", { output_tokens: 3 }, { basis: "harness", inputTokens: 0, outputTokens: 3, fromActual: false }],
    // No count at all: no basis, whatever else the line carries.
    ["no counts", { tokens_basis: "actual", cached_tokens: 40, max_output_tokens: 1024 }, null],
    ["non-number counts", { input_tokens: "12", output_tokens: null }, null],
  ];
  for (const [name, extra, expected] of cases) assert.deepEqual(lineBasis({ event_type: "inference", ...extra }), expected, name);
});

test("S6: a trace sums each basis apart; cache of a line with no basis counts overall only; session_start.model is kept", () => {
  const summary = summarizeTraceLines(
    [
      line("session_start", 0, { capsule: "local/a", model: "haiku-x" }),
      line("inference", 10, { tokens_basis: "actual", input_tokens: 1889, output_tokens: 64, input_tokens_actual: 3, output_tokens_actual: 64, cached_tokens: 0, cache_write_tokens: 1886, max_output_tokens: 128000 }),
      line("inference", 20, { tokens_basis: "estimate", input_tokens: 900, output_tokens: 40, input_tokens_actual: 870, output_tokens_actual: 41, cached_tokens: 5, max_output_tokens: 4096 }),
      line("inference", 30, { origin: "hook:guard", input_tokens: 120, output_tokens: 8, max_output_tokens: 1024 }),
      line("inference", 40, { input_tokens: 10, output_tokens: 1213, cached_tokens: 124167, cache_write_tokens: 2496 }),
      line("inference", 50, { cached_tokens: 7, cache_write_tokens: 1 }),
      line("session_end", 60, { total_input_tokens: 2919, total_output_tokens: 1325, duration_ms: 60, exit_status: "success" }),
    ],
    "/r/trace.jsonl",
  );
  assert.ok(summary.kind === "read");
  assert.deepEqual(summary.tokens, [
    { basis: "provider", inputTokens: 873, outputTokens: 105, cacheReadTokens: 5, cacheWriteTokens: 1886, lines: 2, fromActualLines: 1 },
    { basis: "harness", inputTokens: 10, outputTokens: 1213, cacheReadTokens: 124167, cacheWriteTokens: 2496, lines: 1, fromActualLines: 0 },
    { basis: "estimate", inputTokens: 120, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0, lines: 1, fromActualLines: 0 },
  ]);
  assert.deepEqual(
    [summary.inputTokens, summary.outputTokens, summary.cacheReadTokens, summary.cacheWriteTokens, summary.model],
    [873 + 10 + 120, 105 + 1213 + 8, 5 + 124167 + 7, 1886 + 2496 + 1, "haiku-x"],
  );
  const noModel = summarizeTraceLines([line("session_start", 0, { model: "" })], "/r/trace.jsonl");
  assert.ok(noModel.kind === "read");
  assert.deepEqual([noModel.model, noModel.tokens, noModel.inputTokens], [null, [], 0]);
});
