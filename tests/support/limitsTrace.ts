// A session's `trace.jsonl` as mur leaves it: a `session_start` line and a `session_end` line,
// with or without the `resources_used` a mur that measures limits adds to the second.
import fs from "node:fs";
import path from "node:path";

const T0 = 1_790_000_000_000;

export const SESSION_START = JSON.stringify({ event_type: "session_start", timestamp: T0, model: "stub" });

/** A `session_end` line; without an argument it has no `resources_used`, as an older mur writes it. */
export function sessionEnd(...resourcesUsed: [] | [unknown]): string {
  return JSON.stringify({
    event_type: "session_end",
    timestamp: T0 + 60_000,
    duration_ms: 60_000,
    exit_status: "ok",
    ...(resourcesUsed.length === 0 ? {} : { resources_used: resourcesUsed[0] }),
  });
}

/** Writes `text` as the trace in `recordsDir`; returns the file. */
export function writeTraceText(recordsDir: string, text: string): string {
  fs.mkdirSync(recordsDir, { recursive: true });
  const file = path.join(recordsDir, "trace.jsonl");
  fs.writeFileSync(file, text);
  return file;
}

/** Writes a whole trace of a session that ended, with `resourcesUsed` when it is given; returns the file. */
export function writeLimitsTrace(recordsDir: string, ...resourcesUsed: [] | [unknown]): string {
  return writeTraceText(recordsDir, `${SESSION_START}\n${sessionEnd(...resourcesUsed)}\n`);
}
