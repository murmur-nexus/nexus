// `auto`: the value of an integer parameter that declares `auto: cpu` or `auto: memory`
// when nothing else gives it one. It is worked out on the machine that installs, from that
// host's vCPUs and total memory and the board's own `max_concurrent_capsules` and
// `capacity.memory_reserve`, so a board with nobody setting a limit sizes its capsules to
// the host it runs on. `auto: cpu` puts no CPU cap in a capsule manifest (substitute.ts
// leaves its key out) and gives its share as a number everywhere else; `auto: memory` gives
// the memory share. The tracked record keeps `auto`; the number belongs to one machine.

import { parse } from "yaml";

import type { HostFacts } from "../resources/host.js";
import { DEFAULT_MEMORY_RESERVE_BYTES } from "../resources/fit.js";
import { parseByteSize } from "../resources/units.js";
import type { PackageFile } from "./files.js";
import type { AutoRule, PackageParameter, PresetPackage } from "./manifest.js";
import { renderFile, type SubstitutionValue } from "./substitute.js";
import { AUTO, type ParameterValue } from "./values.js";

export { AUTO };

/** Whether `v` is the value `auto`. */
export function isAuto(v: unknown): v is typeof AUTO {
  return v === AUTO;
}

/** A memory share is rounded down to a multiple of this: 512 MiB. */
export const AUTO_MEMORY_STEP_BYTES = 512 * 2 ** 20;

/** What `auto` reads of the host: its vCPUs, and its total memory, null when the host gives no figure. */
export interface AutoHost {
  vcpus: number;
  memTotalBytes: number | null;
}

/** The host as `auto` sees it: no memory figure where available memory is unknown (no `/proc/meminfo`, or a facts file with `memAvailableBytes: null`). */
export function autoHostOf(facts: HostFacts): AutoHost {
  return { vcpus: facts.vcpus, memTotalBytes: facts.memoryUnknown === null ? facts.memTotalBytes : null };
}

/** What one capsule's share of the host is divided by: the board's capsule ceiling, and the memory it keeps back. */
export interface BoardShare {
  /** `max_concurrent_capsules`; 1 when the preset leaves it out or sets `auto`. */
  capsules: number;
  /** `capacity.memory_reserve` in bytes; `DEFAULT_MEMORY_RESERVE_BYTES` when absent. */
  memoryReserveBytes: number;
}

/**
 * The share of the preset text `presetText`: its `max_concurrent_capsules` when that is a
 * positive whole number, else 1, and its `capacity.memory_reserve`, else 1 GiB. Never
 * throws: a value that does not read takes its default, and loading the preset refuses it.
 */
export function boardShareOf(presetText: string): BoardShare {
  let top: unknown;
  try {
    top = parse(presetText);
  } catch {
    top = null;
  }
  const doc = top !== null && typeof top === "object" && !Array.isArray(top) ? (top as Record<string, unknown>) : {};
  const max = doc.max_concurrent_capsules;
  const capsules = typeof max === "number" && Number.isSafeInteger(max) && max > 0 ? max : 1;
  const capacity = doc.capacity;
  const reserve = capacity !== null && typeof capacity === "object" && !Array.isArray(capacity) ? (capacity as Record<string, unknown>).memory_reserve : undefined;
  let memoryReserveBytes = DEFAULT_MEMORY_RESERVE_BYTES;
  if (typeof reserve === "string" || typeof reserve === "number") {
    try {
      memoryReserveBytes = parseByteSize(reserve);
    } catch {
      memoryReserveBytes = DEFAULT_MEMORY_RESERVE_BYTES;
    }
  }
  return { capsules, memoryReserveBytes };
}

/** One `auto` value worked out: from the host, or the parameter's `default` where the host gives no figure. */
export interface WorkedOut {
  name: string;
  rule: AutoRule;
  value: number;
  from: "host" | "default";
}

function fallback(param: PackageParameter): { value: number; from: "default" } {
  return { value: param.default as number, from: "default" };
}

/**
 * The memory share: (total − reserve) ÷ capsules, rounded down to 512 MiB, at least `min`
 * (else one step). The parameter's `default` when there is no host or no memory figure.
 * `max` bounds a number a person gives, not this.
 */
export function autoMemoryBytes(param: PackageParameter, share: BoardShare, host: AutoHost | null): { value: number; from: "host" | "default" } {
  if (host === null || host.memTotalBytes === null) return fallback(param);
  const each = Math.max(0, host.memTotalBytes - share.memoryReserveBytes) / share.capsules;
  const stepped = Math.floor(each / AUTO_MEMORY_STEP_BYTES) * AUTO_MEMORY_STEP_BYTES;
  return { value: Math.max(stepped, param.min ?? AUTO_MEMORY_STEP_BYTES), from: "host" };
}

/** The CPU share in percent of one core: vCPUs × 100 ÷ capsules, rounded down, at least `min` (else 1). The `default` when there is no host. */
export function autoCpuSharePercent(param: PackageParameter, share: BoardShare, host: AutoHost | null): { value: number; from: "host" | "default" } {
  if (host === null) return fallback(param);
  const each = Math.floor((host.vcpus * 100) / share.capsules);
  return { value: Math.max(each, param.min ?? 1), from: "host" };
}

/** Whether `v` is an `auto` value: `auto` for a parameter of `pkg` that declares `auto:` (a select or text may hold the text `auto` too). */
export function isAutoValue(pkg: Pick<PresetPackage, "parameters">, v: { name: string; value: ParameterValue }): boolean {
  return isAuto(v.value) && (pkg.parameters.find((p) => p.name === v.name)?.auto ?? null) !== null;
}

/** The names of the values that are `auto`, in order. */
export function autoParameters(pkg: Pick<PresetPackage, "parameters">, values: readonly { name: string; value: ParameterValue }[]): string[] {
  return values.filter((v) => isAutoValue(pkg, v)).map((v) => v.name);
}

/** Every resolved value that is `auto`, worked out for `share` on `host` (null: no host, so each takes its `default`). */
export function workOutAutoValues(
  pkg: Pick<PresetPackage, "parameters">,
  values: readonly { name: string; value: ParameterValue }[],
  share: BoardShare,
  host: AutoHost | null,
): Map<string, WorkedOut> {
  const out = new Map<string, WorkedOut>();
  for (const v of values) {
    if (!isAuto(v.value)) continue;
    const param = pkg.parameters.find((p) => p.name === v.name);
    if (param === undefined || param.auto === null) continue;
    const r = param.auto === "memory" ? autoMemoryBytes(param, share, host) : autoCpuSharePercent(param, share, host);
    out.set(v.name, { name: v.name, rule: param.auto, ...r });
  }
  return out;
}

/**
 * The share the package's preset file gives once rendered with every value that is not
 * `auto` (the preset file holds no `auto` placeholder: `packageFileProblems` refuses one).
 * A preset file that does not render is read as written; loading it later says why.
 */
export function presetShare(
  pkg: PresetPackage,
  files: readonly PackageFile[],
  typedOthers: ReadonlyMap<string, SubstitutionValue>,
  credentials: ReadonlyMap<string, string>,
): BoardShare {
  const preset = files.find((f) => f.rel === pkg.preset);
  if (preset === undefined) return boardShareOf("");
  const r = renderFile(preset.rel, preset.bytes, typedOthers, credentials);
  return boardShareOf((r.packageErrors.length === 0 ? r.bytes : preset.bytes).toString("utf8"));
}

/**
 * Every `auto` value among `values` worked out as an install on this machine works it out:
 * the preset's share, and the host from `readHost`, called once and only when some value
 * is `auto` (it may throw; null means no host). Empty, without reading anything, when no
 * value is `auto`.
 */
export function autoValuesFor(
  pkg: PresetPackage,
  files: readonly PackageFile[],
  values: readonly { name: string; value: ParameterValue }[],
  credentials: ReadonlyMap<string, string>,
  readHost: () => AutoHost | null,
): Map<string, WorkedOut> {
  if (autoParameters(pkg, values).length === 0) return new Map();
  const others = new Map<string, SubstitutionValue>();
  for (const v of values) {
    if (isAutoValue(pkg, v)) continue;
    const type = pkg.parameters.find((p) => p.name === v.name)?.type;
    if (type !== undefined) others.set(v.name, { value: v.value, type });
  }
  const share = presetShare(pkg, files, others, credentials);
  return workOutAutoValues(pkg, values, share, readHost());
}
