import { createHash } from "node:crypto";
import fs from "node:fs";

import { parse as parseYaml } from "yaml";

import { readRoster, type RosterMember } from "../preset/rosterMembers.js";

// What a run may use before any run of it has been measured: its capsule's
// declared caps. A manifest's `capabilities.resources` is read the way mur
// reads it, and so is each `source:` roster member's. An installed capsule's
// manifest, and each installed roster member's, lives only inside its `.mur.zip`
// in mur's store: mur prints no installed capsule's manifest or store path,
// and nexus does not compute mur store paths. Those get mur's defaults per
// capsule; a stage's `expected_memory` is the person's control over them.

/** mur's `cgroup_memory_bytes` when a manifest declares none: 4 GiB. */
export const MUR_DEFAULT_CGROUP_MEMORY_BYTES = 4 * 2 ** 30;
/** Cores a capsule is expected to use when it declares no `cgroup_cpu_percent` (mur then writes no cpu.max). */
export const DEFAULT_CORES_PER_CAPSULE = 1;

/** The roster a run launches (src/transit/preset's `RosterRef`): every model stage binds a roster folder (ADR 0022). */
export type RunRoster = { kind: "roster"; dir: string; file: string };

export interface Caps {
  memoryBytes: number;
  cores: number;
  /** Set when the caps are mur's defaults because the manifest could not be read. */
  note?: string;
}

/** Why a roster member is counted at mur's defaults. */
const MEMBER_DEFAULTS_WHY = "an installed member's manifest is not readable here (mur prints no installed capsule's manifest), nor is a source: member's that does not read";

/** Why a roster is counted at mur's defaults, one per capsule the stage reserves: its roster.yaml cannot be read. */
export const ROSTER_CAPS_NOTE = "the roster.yaml could not be read, so its members are not known; mur's defaults per member";

/**
 * The key a run's profile is kept under, beside its stage address: `roster:<sha256>` over the
 * roster.yaml's bytes and then each `source:` member's murmur.yaml, in roster order, so a change to
 * a member's manifest (its declared limits, say) starts a new profile as a change to the roster
 * does; `roster:unreadable` when the roster.yaml does not read. An installed member counts by its
 * `capsule`/`version`, which are in the roster.yaml. Profiles kept under `manifest:` or
 * `installed:` keys, by runs of a single capsule before ADR 0022, stay on the board and match no
 * run now.
 */
export function capsuleKeyOf(roster: RunRoster): string {
  let text: Buffer;
  try {
    text = fs.readFileSync(roster.file);
  } catch {
    return "roster:unreadable";
  }
  const hash = createHash("sha256").update(text);
  let members: RosterMember[] = [];
  try {
    members = readRoster(roster.file).members;
  } catch {
    // A roster.yaml that reads but does not parse keys by its bytes alone.
  }
  for (const m of members) {
    if (m.form !== "source") continue;
    hash.update("\0").update(m.name).update("\0");
    try {
      hash.update(fs.readFileSync(m.manifest));
    } catch {
      hash.update("unreadable");
    }
  }
  return `roster:${hash.digest("hex")}`;
}

/** A manifest's `capabilities.resources` as written, `{}` when it has none; null when the file does not read or parse. */
export function resourcesOf(manifestFile: string): Record<string, unknown> | null {
  let text: string;
  try {
    text = fs.readFileSync(manifestFile, "utf8");
  } catch {
    return null;
  }
  return resourcesOfText(text);
}

/** `resourcesOf` for a manifest's text. */
export function resourcesOfText(text: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch {
    return null;
  }
  const capabilities = isMapping(parsed) ? parsed.capabilities : undefined;
  const resources = isMapping(capabilities) ? capabilities.resources : undefined;
  return isMapping(resources) ? resources : {};
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positive(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function limitsIn(resources: Record<string, unknown>): { memoryBytes: number | null; cpuPercent: number | null } {
  const memory = positive(resources.cgroup_memory_bytes);
  return { memoryBytes: memory === null ? null : Math.floor(memory), cpuPercent: positive(resources.cgroup_cpu_percent) };
}

/** The two limits as the manifest declares them; null for one it does not declare, and for both when it cannot be read. */
export function declaredLimits(manifestFile: string): { memoryBytes: number | null; cpuPercent: number | null } {
  return limitsIn(resourcesOf(manifestFile) ?? {});
}

/**
 * A run's caps: the sum over the roster's members, each `source:` member as its manifest
 * declares (`manifestCaps`) and each installed one at mur's defaults, or `capsules` times the
 * defaults when roster.yaml cannot be read.
 */
export function capsOf(roster: RunRoster, capsules: number): Caps {
  const n = Math.max(1, capsules);
  let members: RosterMember[];
  try {
    members = readRoster(roster.file).members;
  } catch {
    return { memoryBytes: n * MUR_DEFAULT_CGROUP_MEMORY_BYTES, cores: n * DEFAULT_CORES_PER_CAPSULE, note: ROSTER_CAPS_NOTE };
  }
  // The sum over members: a `source:` member's declared limits; mur's defaults for the rest.
  let memoryBytes = 0;
  let cores = 0;
  const defaulted: string[] = [];
  for (const member of members) {
    const caps = member.form === "source" ? manifestCaps(member.manifest) : null;
    memoryBytes += caps?.memoryBytes ?? MUR_DEFAULT_CGROUP_MEMORY_BYTES;
    cores += caps?.cores ?? DEFAULT_CORES_PER_CAPSULE;
    if (caps === null || caps.note !== undefined) defaulted.push(member.name);
  }
  return defaulted.length === 0
    ? { memoryBytes, cores }
    : { memoryBytes, cores, note: `${defaulted.length === 1 ? "member" : "members"} ${defaulted.join(", ")} ${defaulted.length === 1 ? "uses" : "use"} mur's defaults: ${MEMBER_DEFAULTS_WHY}` };
}

/**
 * One manifest's caps: its `capabilities.resources.cgroup_memory_bytes` (else mur's 4 GiB)
 * and `cgroup_cpu_percent / 100` cores (else 1); mur's defaults, with a note, when it cannot be read.
 */
export function manifestCaps(manifestFile: string): Caps {
  const resources = resourcesOf(manifestFile);
  if (resources === null) {
    return { memoryBytes: MUR_DEFAULT_CGROUP_MEMORY_BYTES, cores: DEFAULT_CORES_PER_CAPSULE, note: "the manifest could not be read; mur's defaults" };
  }
  const { memoryBytes, cpuPercent } = limitsIn(resources);
  return {
    memoryBytes: memoryBytes ?? MUR_DEFAULT_CGROUP_MEMORY_BYTES,
    cores: cpuPercent === null ? DEFAULT_CORES_PER_CAPSULE : cpuPercent / 100,
  };
}
