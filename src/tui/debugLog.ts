// Opt-in diagnostics for the terminal machinery: every stdin read with the
// events decoded from it, and every frame's timings, appended to a file. A
// terminal UI owns stdout and the screen, so neither can carry them.
//
//   NEXUS_DEBUG_INPUT=1   log each read, held fragment and escape timeout
//   NEXUS_DEBUG_RENDER=1  log each frame
//
// Either switch alone opens $TMPDIR/nexus-debug-<pid>.log. The input log holds
// every key typed, prompts included.

import { openSync, writeSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import type { KeyEvent } from "./keys.js";

export interface DebugSink {
  readonly path: string;
  /** Appends `<ms since the log was opened> <text>`. */
  line(text: string): void;
}

type Sinks = { input: DebugSink | null; render: DebugSink | null };

/**
 * Opens the log when `NEXUS_DEBUG_INPUT` or `NEXUS_DEBUG_RENDER` is exactly
 * "1", or returns null and creates nothing when neither is.
 */
export function openDebugLog(
  env: NodeJS.ProcessEnv,
  dir = os.tmpdir(),
  pid = process.pid,
): { sink: DebugSink; input: boolean; render: boolean } | null {
  const input = env.NEXUS_DEBUG_INPUT === "1";
  const render = env.NEXUS_DEBUG_RENDER === "1";
  if (!input && !render) return null;
  const path = join(dir, `nexus-debug-${pid}.log`);
  const fd = openSync(path, "a");
  const openedAt = performance.now();
  const sink: DebugSink = {
    path,
    line(text: string): void {
      try {
        writeSync(fd, `${(performance.now() - openedAt).toFixed(3)} ${text}\n`);
      } catch {
        // A full disk must not take the session down with it.
      }
    },
  };
  const on = [input && "NEXUS_DEBUG_INPUT", render && "NEXUS_DEBUG_RENDER"].filter(Boolean).join(" ");
  sink.line(`nexus debug log: ${on} at ${new Date().toISOString()}`);
  return { sink, input, render };
}

let sinks: Sinks | null = null;
let openedPath: string | null = null;

/**
 * The sinks for this process. The first call reads the environment and, when
 * a log opens, says where on stderr; later calls return the same sinks.
 */
export function debugSinks(): Sinks {
  if (sinks) return sinks;
  const opened = openDebugLog(process.env);
  sinks = {
    input: opened?.input ? opened.sink : null,
    render: opened?.render ? opened.sink : null,
  };
  if (opened) {
    openedPath = opened.sink.path;
    try {
      writeSync(2, `nexus: debug log: ${openedPath}\n`);
    } catch {
      // stderr closed: the log is still written.
    }
  }
  return sinks;
}

/** Installs sinks directly, for tests; null goes back to "not yet read". */
export function setDebugSinks(next: Sinks | null): void {
  sinks = next;
  openedPath = null;
}

/** The path of the log this process opened, if it opened one. */
export function debugLogPath(): string | null {
  return openedPath;
}

function describeEvent(e: KeyEvent): string {
  if (e.mouse) return `mouse(${e.mouse.kind},${e.mouse.button},${e.mouse.x},${e.mouse.y})`;
  if (e.key === "unknown") return `unknown(${JSON.stringify(e.raw)})`;
  if (e.key === e.raw && !e.raw.startsWith("\x1b")) return `text(${JSON.stringify(e.raw)})`;
  return e.key;
}

export function describeEvents(events: KeyEvent[]): string {
  return events.map(describeEvent).join(",");
}

export function formatReadLine(read: string, events: KeyEvent[]): string {
  return `input read=${JSON.stringify(read)} events=${describeEvents(events)}`;
}

export function formatHeldLine(held: string): string {
  return `input held=${JSON.stringify(held)}`;
}

export function formatTimeoutLine(events: KeyEvent[]): string {
  return `input timeout events=${describeEvents(events)}`;
}

export interface FrameTiming {
  /** From the first request for this frame to the start of the render. */
  waitMs: number;
  /** Rendering the children, or null when the frame skipped them. */
  childrenMs: number | null;
  /** From after the children to just before the write. */
  composeMs: number;
  writeMs: number;
  history: number;
  live: number;
  /** null while following the live end. */
  scrollTop: number | null;
  /** Rows rewritten. */
  changed: number;
  bytes: number;
}

export function formatFrameLine(f: FrameTiming): string {
  return (
    `render wait=${f.waitMs.toFixed(3)} children=${f.childrenMs === null ? "skipped" : f.childrenMs.toFixed(3)}` +
    ` compose=${f.composeMs.toFixed(3)} write=${f.writeMs.toFixed(3)} history=${f.history} live=${f.live}` +
    ` scroll=${f.scrollTop === null ? "live" : f.scrollTop} changed=${f.changed} bytes=${f.bytes}`
  );
}
