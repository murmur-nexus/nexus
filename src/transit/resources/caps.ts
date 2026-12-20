import { createHash } from "node:crypto";
import fs from "node:fs";

import { parse as parseYaml } from "yaml";

// What a run may use before any run of it has been measured: its capsule's
// declared caps. A manifest's `capabilities.resources` is read the way mur
// reads it. An installed capsule's manifest, and each roster member's (a
// roster member is an installed coordinate), lives only inside its `.mur.zip`
// in mur's store: mur prints no installed capsule's manifest or store path,
// and nexus does not compute mur store paths. Those get mur's defaults per
// capsule; a stage's `expected_memory` is the person's control over them.

/** mur's `cgroup_memory_bytes` when a manifest declares none: 4 GiB. */
export const MUR_DEFAULT_CGROUP_MEMORY_BYTES = 4 * 2 ** 30;
/** Cores a capsule is expected to use when it declares no `cgroup_cpu_percent` (mur then writes no cpu.max). */
export const DEFAULT_CORES_PER_CAPSULE = 1;

/** The roster kinds a run can launch (src/transit/preset's `Roster`). */
export type RunRoster =
  | { kind: "manifest"; manifest: string }
  | { kind: "installed"; capsule: string; version: string }
  | { kind: "roster"; dir: string; file: string };

export interface Caps {
  memoryBytes: number;
  cores: number;
  /** Set when the caps are mur's defaults because the manifest could not be read. */
  note?: string;
}

export const INSTALLED_CAPS_NOTE =
  "an installed capsule's manifest is not readable here (mur prints no installed capsule's manifest); mur's defaults";
export const ROSTER_CAPS_NOTE =
  "a roster's member manifests are not readable here (mur prints no installed capsule's manifest); mur's defaults per member";

function sha256Of(file: string): string | null {
  try {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * The key a run's profile is kept under, beside its stage address:
 * `manifest:<sha256 of the manifest file>`, `installed:<capsule>@<version>`,
 * or `roster:<sha256 of roster.yaml>`. An unreadable file keys as
 * `manifest:unreadable` or `roster:unreadable`.
 */
export function capsuleKeyOf(roster: RunRoster): string {
  if (roster.kind === "installed") return `installed:${roster.capsule}@${roster.version}`;
  if (roster.kind === "manifest") return `manifest:${sha256Of(roster.manifest) ?? "unreadable"}`;
  return `roster:${sha256Of(roster.file) ?? "unreadable"}`;
}

/** A manifest's `capabilities.resources` as written, `{}` when it has none; null when the file does not read or parse. */
export function resourcesOf(manifestFile: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = parseYaml(fs.readFileSync(manifestFile, "utf8"));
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
 * A run's caps: for a manifest, its `capabilities.resources.cgroup_memory_bytes`
 * (else mur's 4 GiB) and `cgroup_cpu_percent / 100` cores (else 1); for an
 * installed capsule those defaults; for a roster, `capsules` times them.
 */
export function capsOf(roster: RunRoster, capsules: number): Caps {
  const n = Math.max(1, capsules);
  if (roster.kind === "installed") {
    return { memoryBytes: MUR_DEFAULT_CGROUP_MEMORY_BYTES, cores: DEFAULT_CORES_PER_CAPSULE, note: INSTALLED_CAPS_NOTE };
  }
  if (roster.kind === "roster") {
    return { memoryBytes: n * MUR_DEFAULT_CGROUP_MEMORY_BYTES, cores: n * DEFAULT_CORES_PER_CAPSULE, note: ROSTER_CAPS_NOTE };
  }
  const resources = resourcesOf(roster.manifest);
  if (resources === null) {
    return { memoryBytes: MUR_DEFAULT_CGROUP_MEMORY_BYTES, cores: DEFAULT_CORES_PER_CAPSULE, note: "the manifest could not be read; mur's defaults" };
  }
  const { memoryBytes, cpuPercent } = limitsIn(resources);
  return {
    memoryBytes: memoryBytes ?? MUR_DEFAULT_CGROUP_MEMORY_BYTES,
    cores: cpuPercent === null ? DEFAULT_CORES_PER_CAPSULE : cpuPercent / 100,
  };
}
