import fs from "node:fs";
import path from "node:path";

import { MACHINE_INSTALL_RECORD } from "../preset/machineValues.js";
import { readRoster } from "../preset/rosterMembers.js";
import { INSTALL_RECORD } from "../presetPackage/files.js";
import { limitSource, type LimitSource } from "../presetPackage/limitParameters.js";
import {
  declaredLimits,
  hostMostMemoryBytes,
  launchMemoryOf,
  manifestCapsuleName,
  readLearnedLimits,
  type HostFacts,
  type HostLimits,
  type LaunchMemory,
  type LearnedLimitsRead,
  type RunRoster,
} from "../resources/index.js";

// The memory limit a roster's lead launches with (src/transit/resources/learned.ts): its
// manifest's, or for an `auto` limit the one the board learned. Read at dispatch, for
// admission and for the launch copy of the roster the run launches with (launchRoster.ts).
// Only a roster whose members are all `source:` members is raised: an installed member's
// manifest is inside its artifact, where nothing reaches its limit.

/** Why the learned limits were not read: the file and the reason. */
export interface LearnedLimitsProblem {
  file: string;
  why: string;
}

export interface LaunchMemoryContext {
  /** `<project>/.nexus/transit`. */
  transitDir: string;
  /** Where `limitSource` finds the package when the folder it was installed from is gone; null for none. */
  library: string | null;
  /** The host's facts; null when the host rules are off. */
  facts: HostFacts | null;
  /** The preset's `capacity:`. */
  limits: HostLimits;
  /** Default `limitSource(transitDir, { library })`. */
  limitSource?: LimitSource;
  /** Default `readLearnedLimits(transitDir)`. */
  learned?: LearnedLimitsRead;
}

/**
 * The manifest of `roster`'s lead when every member of it is a `source:` member: the manifest
 * whose limit a learned raise changes. Null when a member is installed, or roster.yaml does not
 * read. Never throws.
 */
export function raisableLeadManifest(roster: RunRoster): string | null {
  try {
    const read = readRoster(roster.file);
    if (read.members.some((m) => m.form !== "source")) return null;
    return read.entry.form === "source" ? read.entry.manifest : null;
  } catch {
    return null;
  }
}

/**
 * The launch memory of a run of `roster` at `address`: its lead's (`raisableLeadManifest`),
 * keyed in the learned limits by `address` and the lead's capsule name, as a single capsule's
 * run was before ADR 0022. Null for a roster with an installed member, which is never raised.
 * A learned file that does not read leaves the run at its manifest's limit and comes back as
 * `problem`. Never throws.
 */
export function launchMemoryFor(
  roster: RunRoster,
  address: string,
  ctx: LaunchMemoryContext,
): { memory: LaunchMemory | null; problem: LearnedLimitsProblem | null } {
  const manifest = raisableLeadManifest(roster);
  if (manifest === null) return { memory: null, problem: null };
  const parameter = (ctx.limitSource ?? limitSource(ctx.transitDir, { library: ctx.library })).of(manifest).memory;
  const read = ctx.learned ?? readLearnedLimits(ctx.transitDir);
  const memory = launchMemoryOf({
    manifest,
    address,
    capsule: manifestCapsuleName(manifest),
    declaredBytes: declaredLimits(manifest).memoryBytes,
    parameter,
    learned: read.ok ? read.limits : null,
    hostMostBytes: ctx.facts === null ? null : hostMostMemoryBytes(ctx.facts, ctx.limits),
  });
  // A problem only matters where a learned limit could apply.
  const problem = !read.ok && parameter.kind === "set" && parameter.auto ? { file: read.file, why: read.why } : null;
  return { memory, problem };
}

/** A file's identity for a cache: its size and mtime, or `-` when it is not there. */
function stamp(file: string): string {
  try {
    const st = fs.statSync(file);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return "-";
  }
}

/**
 * `launchMemoryFor` for one board, as a daemon asks it at each dispatch: the package's
 * parameters are read again only when an install record changed, and a learned file that
 * does not read is reported once until it changes.
 */
export class LaunchMemoryResolver {
  private source: { key: string; value: LimitSource } | null = null;
  private warned: string | null = null;

  constructor(
    private readonly transitDir: string,
    private readonly library: string | null,
  ) {}

  private limitSource(): LimitSource {
    const key = [INSTALL_RECORD, MACHINE_INSTALL_RECORD].map((name) => stamp(path.join(this.transitDir, name))).join("|");
    if (this.source === null || this.source.key !== key) this.source = { key, value: limitSource(this.transitDir, { library: this.library }) };
    return this.source.value;
  }

  /** As `launchMemoryFor`; `problem` is set only the first time a given unreadable file is met. */
  resolve(roster: RunRoster, address: string, facts: HostFacts | null, limits: HostLimits): { memory: LaunchMemory | null; problem: LearnedLimitsProblem | null } {
    if (raisableLeadManifest(roster) === null) return { memory: null, problem: null };
    let source: LimitSource;
    try {
      source = this.limitSource();
    } catch {
      return { memory: null, problem: null };
    }
    const found = launchMemoryFor(roster, address, { transitDir: this.transitDir, library: this.library, facts, limits, limitSource: source });
    if (found.problem === null) return found;
    const key = `${stamp(found.problem.file)}|${found.problem.why}`;
    if (this.warned === key) return { memory: found.memory, problem: null };
    this.warned = key;
    return found;
  }
}

/** The warning a learned file that does not read gives. */
export function learnedProblemText(problem: LearnedLimitsProblem): string {
  return `the learned memory limits in ${problem.file} were not read, so runs start at their auto limit: ${problem.why}`;
}
