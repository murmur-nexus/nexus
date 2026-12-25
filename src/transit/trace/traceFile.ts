import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { errorMessage, isRecord } from "../../util.js";
import { parseResourcesUsed, type ResourcesUsed } from "../resources/index.js";

// One session's `trace.jsonl`, summed: murmur's documented session trace format
// (murmur docs, reference/observability-schemas.md, "Session trace (`trace.jsonl`)
// schema"). mur prints its trace for people only, so nexus reads the file itself,
// and only three event types: `session_start` (the first line), `inference` and
// `session_end`. A final line that does not parse is a write cut short and is
// skipped, as `mur trace show` skips it. Two readers below want one field each and stream the
// file on their own: `readResourcesUsed` reads the `resources_used` of `session_end`, and
// `countMemoryLimitKills` the `resource_limit` of any line.
//
// Every `inference` line's tokens are read on their own basis (`lineBasis`): the
// provider's count, the harness's own count, or mur's cl100k estimate. Tokens are
// summed per basis from the lines, never taken from `session_end`'s totals, which add
// bases together and carry no basis of their own.

/** What kind of number an `inference` line's tokens are. */
export type TokenBasis = "provider" | "harness" | "estimate";

/** Bases in the order every list of them is given. */
export const TOKEN_BASES: readonly TokenBasis[] = ["provider", "harness", "estimate"];

/** The tokens of the `inference` lines of one basis, summed. */
export interface TokenPart {
  basis: TokenBasis;
  /** Input without cache read or cache write. */
  inputTokens: number;
  outputTokens: number;
  /** `cached_tokens`. */
  cacheReadTokens: number;
  /** `cache_write_tokens`. */
  cacheWriteTokens: number;
  /** The `inference` lines summed here. */
  lines: number;
  /** Of `lines`, those not marked `actual` counted from their `input_tokens_actual` and `output_tokens_actual`. */
  fromActualLines: number;
}

/** One `inference` line's tokens on its basis. */
interface LineTokens {
  basis: TokenBasis;
  inputTokens: number;
  outputTokens: number;
  /** Counted from the `*_actual` pair of a line not marked `tokens_basis: "actual"`. */
  fromActual: boolean;
}

export type TraceSummary =
  | {
      kind: "read";
      /** Whether the trace has a `session_end`. */
      ended: boolean;
      /** The `session_end`'s `exit_status`; null when it has none. */
      exitStatus: unknown;
      /** `session_start.timestamp`, epoch ms. */
      startedAt: number;
      /** `session_end.duration_ms`, else the last line's `timestamp` minus `startedAt`. */
      timeMs: number;
      /** The sum of `tokens[].inputTokens`. */
      inputTokens: number;
      /** The sum of `tokens[].outputTokens`. */
      outputTokens: number;
      /** The sum of `inference.cached_tokens`, a line with no token basis included. */
      cacheReadTokens: number;
      /** The sum of `inference.cache_write_tokens`, a line with no token basis included. */
      cacheWriteTokens: number;
      /** One part per basis that has lines, in `TOKEN_BASES` order. */
      tokens: TokenPart[];
      /** `session_start.model` when it is a non-empty string; null otherwise. */
      model: string | null;
    }
  | { kind: "gone"; path: string }
  | { kind: "unreadable"; path: string; why: string };

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const count = (value: unknown): number => (isCount(value) ? value : 0);

/**
 * An `inference` line's tokens and their basis; null when it carries none of
 * `input_tokens`, `output_tokens`, `input_tokens_actual`, `output_tokens_actual`.
 *
 * - `tokens_basis: "actual"`: `provider`. mur's `input_tokens` then holds cache read and
 *   cache write too, so input is `input_tokens_actual`, else `input_tokens` minus both (floor 0).
 * - Otherwise a line with both `*_actual` counts: `provider`, counted from them.
 * - `tokens_basis: "estimate"`, or no `tokens_basis` with `max_output_tokens` (an `http`
 *   record): `estimate`.
 * - Anything else (the `process` transport): `harness`, whose input excludes cache.
 */
export function lineBasis(event: Record<string, unknown>): LineTokens | null {
  const { input_tokens: input, output_tokens: output, input_tokens_actual: inputActual, output_tokens_actual: outputActual } = event;
  if (!isCount(input) && !isCount(output) && !isCount(inputActual) && !isCount(outputActual)) return null;
  if (event.tokens_basis === "actual") {
    return {
      basis: "provider",
      inputTokens: isCount(inputActual) ? inputActual : Math.max(0, count(input) - count(event.cached_tokens) - count(event.cache_write_tokens)),
      outputTokens: isCount(outputActual) ? outputActual : count(output),
      fromActual: false,
    };
  }
  if (isCount(inputActual) && isCount(outputActual)) return { basis: "provider", inputTokens: inputActual, outputTokens: outputActual, fromActual: true };
  const estimate = event.tokens_basis === "estimate" || (event.tokens_basis === undefined && event.max_output_tokens !== undefined);
  return { basis: estimate ? "estimate" : "harness", inputTokens: count(input), outputTokens: count(output), fromActual: false };
}

/** Sums trace lines fed one at a time, so a large trace is never held whole. */
class TraceAccumulator {
  private lineNo = 0;
  private started: number | null = null;
  private failure: string | null = null;
  /** A line that did not parse: fatal only if a non-empty line follows it. */
  private torn: number | null = null;
  private lastTimestamp: number | null = null;
  private end: Record<string, unknown> | null = null;
  private model: string | null = null;
  private cacheRead = 0;
  private cacheWrite = 0;
  private readonly parts = new Map<TokenBasis, TokenPart>();

  constructor(private readonly path: string) {}

  /** False once the trace is known unreadable: stop feeding it. */
  add(text: string): boolean {
    this.lineNo += 1;
    if (this.failure !== null) return false;
    if (text.trim() === "") return true;
    if (this.torn !== null) {
      this.failure = `line ${this.torn} is not valid JSON`;
      return false;
    }
    let event: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) event = parsed as Record<string, unknown>;
    } catch {
      // Not JSON.
    }
    if (this.started === null) {
      if (event === null || event.event_type !== "session_start" || typeof event.timestamp !== "number") {
        this.failure = `its first line (line ${this.lineNo}) is not a session_start event with a timestamp`;
        return false;
      }
      this.started = event.timestamp;
      this.lastTimestamp = event.timestamp;
      if (typeof event.model === "string" && event.model !== "") this.model = event.model;
      return true;
    }
    if (event === null) {
      this.torn = this.lineNo;
      return true;
    }
    if (typeof event.timestamp === "number" && Number.isFinite(event.timestamp)) this.lastTimestamp = event.timestamp;
    if (event.event_type === "inference") {
      const cacheRead = count(event.cached_tokens);
      const cacheWrite = count(event.cache_write_tokens);
      this.cacheRead += cacheRead;
      this.cacheWrite += cacheWrite;
      const tokens = lineBasis(event);
      if (tokens !== null) {
        let part = this.parts.get(tokens.basis);
        if (part === undefined) {
          part = { basis: tokens.basis, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, lines: 0, fromActualLines: 0 };
          this.parts.set(tokens.basis, part);
        }
        part.inputTokens += tokens.inputTokens;
        part.outputTokens += tokens.outputTokens;
        part.cacheReadTokens += cacheRead;
        part.cacheWriteTokens += cacheWrite;
        part.lines += 1;
        if (tokens.fromActual) part.fromActualLines += 1;
      }
    } else if (event.event_type === "session_end") {
      this.end = event;
    }
    return true;
  }

  finish(): TraceSummary {
    if (this.failure !== null) return { kind: "unreadable", path: this.path, why: this.failure };
    if (this.started === null) return { kind: "unreadable", path: this.path, why: "it has no session_start event (it is empty)" };
    const end = this.end;
    const tokens = TOKEN_BASES.flatMap((basis) => {
      const part = this.parts.get(basis);
      return part === undefined ? [] : [{ ...part }];
    });
    return {
      kind: "read",
      ended: end !== null,
      exitStatus: end === null || end.exit_status === undefined ? null : end.exit_status,
      startedAt: this.started,
      timeMs: end !== null ? count(end.duration_ms) : Math.max(0, (this.lastTimestamp ?? this.started) - this.started),
      inputTokens: tokens.reduce((n, p) => n + p.inputTokens, 0),
      outputTokens: tokens.reduce((n, p) => n + p.outputTokens, 0),
      cacheReadTokens: this.cacheRead,
      cacheWriteTokens: this.cacheWrite,
      tokens,
      model: this.model,
    };
  }
}

/** The summary of a trace's lines, in file order. Pure. `path` is only named in the result. */
export function summarizeTraceLines(lines: Iterable<string>, path: string): TraceSummary {
  const acc = new TraceAccumulator(path);
  for (const text of lines) if (!acc.add(text)) break;
  return acc.finish();
}

/** Streams `<recordsDir>/trace.jsonl` line by line and sums it. Never rejects. */
export async function readTraceSummary(recordsDir: string): Promise<TraceSummary> {
  const file = path.join(recordsDir, "trace.jsonl");
  const acc = new TraceAccumulator(file);
  const stream = fs.createReadStream(file, { encoding: "utf8" });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const text of lines) if (!acc.add(text)) break;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "gone", path: file };
    return { kind: "unreadable", path: file, why: errorMessage(err) };
  } finally {
    lines.close();
    stream.destroy();
  }
  return acc.finish();
}

/** The `resource_limit` mur writes on a command the kernel killed at the scope's memory limit. */
export const MEMORY_LIMIT_RESOURCE = "cgroup_memory_bytes";

/**
 * How many lines of `<recordsDir>/trace.jsonl` carry a top-level `resource_limit` of
 * `cgroup_memory_bytes`, whatever their `event_type`: mur writes it on a `shell` event, or a
 * background command's completion, whose command the kernel killed at the session scope's
 * memory limit while no other command ran there (murmur docs, reference/resource-limits.md,
 * "Which limit a subprocess hit"). A line that does not parse is skipped. Null when the file
 * is missing or cannot be read. Never rejects.
 */
export async function countMemoryLimitKills(recordsDir: string): Promise<number | null> {
  const file = path.join(recordsDir, "trace.jsonl");
  let kills = 0;
  let stream: fs.ReadStream | null = null;
  let lines: readline.Interface | null = null;
  try {
    stream = fs.createReadStream(file, { encoding: "utf8" });
    lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const text of lines) {
      // A cheap test first: most lines never name a limit.
      if (!text.includes(MEMORY_LIMIT_RESOURCE)) continue;
      let event: unknown;
      try {
        event = JSON.parse(text);
      } catch {
        continue;
      }
      if (typeof event === "object" && event !== null && (event as { resource_limit?: unknown }).resource_limit === MEMORY_LIMIT_RESOURCE) kills++;
    }
  } catch {
    return null;
  } finally {
    lines?.close();
    stream?.destroy();
  }
  return kills;
}

export type ResourcesUsedRead =
  | { kind: "read"; used: ResourcesUsed }
  /** No figures: no trace, no `session_end`, or a mur that measured nothing. */
  | { kind: "none" }
  | { kind: "unreadable"; path: string; why: string };

/** A line as its JSON object; null when it is not one. */
function jsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * What the session of `<recordsDir>/trace.jsonl` reached of its limits: the `resources_used` of
 * its last `session_end` line. A trace without one that ends in a line cut short is unreadable,
 * since that line may have been it. `why` never holds text of the trace. Never rejects.
 */
export async function readResourcesUsed(recordsDir: string): Promise<ResourcesUsedRead> {
  const file = path.join(recordsDir, "trace.jsonl");
  let end: Record<string, unknown> | null = null;
  let last: string | null = null;
  let stream: fs.ReadStream | null = null;
  let lines: readline.Interface | null = null;
  try {
    stream = fs.createReadStream(file, { encoding: "utf8" });
    lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const text of lines) {
      if (text.trim() === "") continue;
      last = text;
      // A cheap test first: one line of a trace is its end.
      if (!text.includes('"session_end"')) continue;
      const event = jsonObject(text);
      if (event?.event_type === "session_end") end = event;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "none" };
    return { kind: "unreadable", path: file, why: errorMessage(err) };
  } finally {
    lines?.close();
    stream?.destroy();
  }
  if (end === null) {
    if (last !== null && jsonObject(last) === null) return { kind: "unreadable", path: file, why: "its last line is not valid JSON" };
    return { kind: "none" };
  }
  if (end.resources_used === undefined) return { kind: "none" };
  try {
    const used = parseResourcesUsed(end.resources_used);
    return Object.keys(used).length === 0 ? { kind: "none" } : { kind: "read", used };
  } catch (err) {
    return { kind: "unreadable", path: file, why: errorMessage(err) };
  }
}
