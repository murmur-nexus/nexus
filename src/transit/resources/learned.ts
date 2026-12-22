import fs from "node:fs";
import path from "node:path";

import { parse as parseYaml } from "yaml";

import { writeAtomically } from "../cards/atomicWrite.js";
import type { LimitParameter } from "../presetPackage/limitParameters.js";
import { MUR_DEFAULT_CGROUP_MEMORY_BYTES } from "./caps.js";
import type { HostLimits } from "./fit.js";
import type { HostFacts } from "./host.js";
import { LIMIT_HEADROOM, MEMORY_LIMIT_STEP_BYTES } from "./suggest.js";
import { errorMessage } from "../../util.js";

// The memory limits a board learned (ADR 0018): a run on an `auto` limit that the kernel
// killed at that limit raises it, and the raised limit is kept in one file beside the
// preset, `.nexus/transit/learned-limits.json`, keyed by stage address and capsule name.
// The file holds bytes only, never a host fact, a path or a time, so it travels with the
// board to another machine; each host caps it at what that host can give. It is outside the
// manifest (the installed manifest is never written; a run reaches mur through a copy beside
// it) and outside the profile key, so a raise starts no new profile.

/** The file of learned limits, in `.nexus/transit/`. */
export const LEARNED_LIMITS_FILE = "learned-limits.json";
export const LEARNED_LIMITS_SCHEMA = 1;
/** A raise at least doubles the limit. */
export const RAISE_FACTOR = 2;
/** Raises in one stage visit, counted from its start or from the newest retry, rerun or restart. */
export const MAX_RAISES_PER_VISIT = 2;

export interface LearnedLimit {
  /** The learned limit, in bytes. */
  limitBytes: number;
  /** The limit the killed run had, in bytes. */
  reachedBytes: number;
}

export interface LearnedLimits {
  schema: typeof LEARNED_LIMITS_SCHEMA;
  /** By stage address (`Stage` or `Stage.track`), then by capsule name (the manifest's `name:`). */
  memory: Record<string, Record<string, LearnedLimit>>;
}

export type LearnedLimitsRead = { ok: true; limits: LearnedLimits } | { ok: false; file: string; why: string };

export type LearnedLimitWrite = { ok: true; file: string; kept: LearnedLimit } | { ok: false; file: string; why: string };

/** `<transitDir>/learned-limits.json`. */
export function learnedLimitsFile(transitDir: string): string {
  return path.join(transitDir, LEARNED_LIMITS_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBytes(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function emptyLimits(): LearnedLimits {
  return { schema: LEARNED_LIMITS_SCHEMA, memory: {} };
}

/** The file's text checked: null with the limits, or why it does not read. */
function parseLearned(text: string): { limits: LearnedLimits } | { why: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { why: `it is not JSON (${errorMessage(err)})` };
  }
  if (!isRecord(parsed)) return { why: "it is not a JSON object" };
  if (parsed.schema !== LEARNED_LIMITS_SCHEMA) return { why: `its schema is ${JSON.stringify(parsed.schema)}, and this nexus reads schema ${LEARNED_LIMITS_SCHEMA}` };
  const memory = parsed.memory ?? {};
  if (!isRecord(memory)) return { why: "its memory is not an object" };
  const out: LearnedLimits["memory"] = {};
  for (const [address, capsules] of Object.entries(memory)) {
    if (!isRecord(capsules)) return { why: `memory.${address} is not an object` };
    const entries: Record<string, LearnedLimit> = {};
    for (const [capsule, entry] of Object.entries(capsules)) {
      const at = `memory.${address}.${capsule}`;
      if (!isRecord(entry)) return { why: `${at} is not an object` };
      if (!isBytes(entry.limitBytes)) return { why: `${at}.limitBytes must be a positive whole number of bytes, got ${JSON.stringify(entry.limitBytes)}` };
      if (!isBytes(entry.reachedBytes)) return { why: `${at}.reachedBytes must be a positive whole number of bytes, got ${JSON.stringify(entry.reachedBytes)}` };
      entries[capsule] = { limitBytes: entry.limitBytes, reachedBytes: entry.reachedBytes };
    }
    out[address] = entries;
  }
  return { limits: { schema: LEARNED_LIMITS_SCHEMA, memory: out } };
}

/**
 * The board's learned limits. An absent file is none learned. Invalid JSON, another
 * `schema`, or an entry whose `limitBytes` or `reachedBytes` is not a positive whole number
 * does not read, and says why. Never throws.
 */
export function readLearnedLimits(transitDir: string): LearnedLimitsRead {
  const file = learnedLimitsFile(transitDir);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, limits: emptyLimits() };
    return { ok: false, file, why: errorMessage(err) };
  }
  const parsed = parseLearned(text);
  return "why" in parsed ? { ok: false, file, why: parsed.why } : { ok: true, limits: parsed.limits };
}

/** The file's text: two-space indentation, a final newline, addresses and capsules sorted. */
export function learnedLimitsText(limits: LearnedLimits): string {
  const memory: LearnedLimits["memory"] = {};
  for (const address of Object.keys(limits.memory).sort()) {
    const capsules: Record<string, LearnedLimit> = {};
    for (const capsule of Object.keys(limits.memory[address]).sort()) {
      const { limitBytes, reachedBytes } = limits.memory[address][capsule];
      capsules[capsule] = { limitBytes, reachedBytes };
    }
    memory[address] = capsules;
  }
  return `${JSON.stringify({ schema: LEARNED_LIMITS_SCHEMA, memory }, null, 2)}\n`;
}

/**
 * Learns `limit` for `capsule` at `address`: reads the file, merges, and writes it whole
 * through a temporary file renamed over it. An entry already there with a larger
 * `limitBytes` is kept (a limit only grows). A file that does not read is never
 * overwritten. Never throws.
 */
export function writeLearnedLimit(transitDir: string, address: string, capsule: string, limit: LearnedLimit): LearnedLimitWrite {
  const file = learnedLimitsFile(transitDir);
  if (!isBytes(limit.limitBytes) || !isBytes(limit.reachedBytes)) {
    return { ok: false, file, why: `a learned limit must be positive whole numbers of bytes, got ${JSON.stringify(limit)}` };
  }
  const read = readLearnedLimits(transitDir);
  if (!read.ok) return { ok: false, file, why: `it does not read, so it is not overwritten: ${read.why}` };
  const limits = read.limits;
  const held = limits.memory[address]?.[capsule];
  const kept = held !== undefined && held.limitBytes >= limit.limitBytes ? held : { limitBytes: limit.limitBytes, reachedBytes: limit.reachedBytes };
  if (held !== undefined && kept === held) return { ok: true, file, kept };
  limits.memory[address] = { ...(limits.memory[address] ?? {}), [capsule]: kept };
  try {
    writeAtomically(transitDir, LEARNED_LIMITS_FILE, learnedLimitsText(limits));
  } catch (err) {
    return { ok: false, file, why: errorMessage(err) };
  }
  return { ok: true, file, kept };
}

/** The most memory one run may be given on this host: its total less `capacity.memory_reserve`, never below 0. */
export function hostMostMemoryBytes(facts: Pick<HostFacts, "memTotalBytes">, limits: Pick<HostLimits, "memoryReserveBytes">): number {
  return Math.max(0, facts.memTotalBytes - limits.memoryReserveBytes);
}

/** The limit a run killed at `limitBytes` with `peakBytes` wants: the larger of RAISE_FACTOR × the limit and the peak × LIMIT_HEADROOM, rounded up to MEMORY_LIMIT_STEP_BYTES. */
export function wantedMemoryBytes(limitBytes: number, peakBytes: number | null): number {
  const want = Math.max(RAISE_FACTOR * limitBytes, Math.ceil((peakBytes ?? 0) * LIMIT_HEADROOM));
  return Math.ceil(want / MEMORY_LIMIT_STEP_BYTES) * MEMORY_LIMIT_STEP_BYTES;
}

export type RaisedMemory = { kind: "raise"; toBytes: number } | { kind: "at-host-most" };

/**
 * The raised limit for a run the kernel killed at `limitBytes`: `wantedMemoryBytes`, at
 * most `hostMostBytes`; `at-host-most` when the limit is already that much.
 */
export function raisedMemoryBytes(input: { limitBytes: number; peakBytes: number | null; hostMostBytes: number }): RaisedMemory {
  if (input.limitBytes >= input.hostMostBytes) return { kind: "at-host-most" };
  return { kind: "raise", toBytes: Math.min(wantedMemoryBytes(input.limitBytes, input.peakBytes), input.hostMostBytes) };
}

/** Where a run's memory limit comes from. */
export type LaunchMemorySource = "learned" | "learned-capped" | "auto" | "set" | "manifest" | "default";

/** The memory limit a run of a manifest launches with. */
export interface LaunchMemory {
  bytes: number;
  source: LaunchMemorySource;
  /** The installed manifest of the roster's lead. */
  manifest: string;
  /** `capabilities.resources.cgroup_memory_bytes` as the installed manifest declares it; null when it does not. */
  declaredBytes: number | null;
  /** The manifest's `name:`; null when it cannot be read. */
  capsule: string | null;
  /** The package parameter behind the limit, as `limitSource(...).of(manifest).memory` gives it. */
  parameter: LimitParameter;
}

/** Whether the host sizes `source`'s limit, so the board may raise it. */
export function isAutoMemory(source: LaunchMemorySource): boolean {
  return source === "auto" || source === "learned" || source === "learned-capped";
}

/** A manifest's top-level `name:`; null when the file does not read or parse, or has none. */
export function manifestCapsuleName(manifestFile: string): string | null {
  try {
    const parsed: unknown = parseYaml(fs.readFileSync(manifestFile, "utf8"));
    const name = isRecord(parsed) ? parsed.name : undefined;
    return typeof name === "string" && name !== "" ? name : null;
  } catch {
    return null;
  }
}

/**
 * The memory limit a run launches with. An `auto` parameter with a learned entry for
 * (`address`, `capsule`) starts at the learned limit, at most `hostMostBytes`, when the host
 * is known; any other limit is the manifest's, else mur's default.
 */
export function launchMemoryOf(input: {
  manifest: string;
  address: string;
  capsule: string | null;
  declaredBytes: number | null;
  parameter: LimitParameter;
  learned: LearnedLimits | null;
  /** `hostMostMemoryBytes` of this host; null when its memory is not known. */
  hostMostBytes: number | null;
}): LaunchMemory {
  const { manifest, declaredBytes, capsule, parameter } = input;
  const base = { manifest, declaredBytes, capsule, parameter };
  if (declaredBytes === null) return { bytes: MUR_DEFAULT_CGROUP_MEMORY_BYTES, source: "default", ...base };
  if (parameter.kind === "edit") return { bytes: declaredBytes, source: "manifest", ...base };
  if (!parameter.auto) return { bytes: declaredBytes, source: "set", ...base };
  const learned = capsule === null ? undefined : input.learned?.memory[input.address]?.[capsule];
  if (learned === undefined || input.hostMostBytes === null || input.hostMostBytes <= 0) return { bytes: declaredBytes, source: "auto", ...base };
  return learned.limitBytes > input.hostMostBytes
    ? { bytes: input.hostMostBytes, source: "learned-capped", ...base }
    : { bytes: learned.limitBytes, source: "learned", ...base };
}
