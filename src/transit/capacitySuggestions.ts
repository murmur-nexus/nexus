// The `suggested limits` section of `nexus transit capacity`: for each stage address that runs
// a capsule, the largest use its runs were measured at, a memory and a CPU limit with headroom,
// and what applies each one. It only prints: no limit is changed here.

import type { RunProfile } from "./board/index.js";
import { shellQuote } from "./host/shell.js";
import type { LimitParameter, LimitSource } from "./presetPackage/index.js";
import { readRoster, type RosterMember } from "./preset/rosterMembers.js";
import { shownPath } from "./readiness/index.js";
import {
  LIMIT_HEADROOM,
  MEMORY_LIMIT_STEP_BYTES,
  MUR_DEFAULT_CGROUP_MEMORY_BYTES,
  declaredLimits,
  formatGB,
  formatSize,
  measuredPeaks,
  reachedLimit,
  suggestCpuPercent,
  suggestMemoryBytes,
  type MeasuredPeaks,
  type RunRoster,
  type SuggestedLimit,
} from "./resources/index.js";

export interface SuggestionInput {
  projectDir: string;
  /** Each stage address that runs a capsule or a team, in preset order, with its newest rows. */
  addresses: readonly { address: string; roster: RunRoster; profiles: readonly RunProfile[] }[];
  /** Null when the host rules are off. */
  vcpus: number | null;
  limits: LimitSource;
}

type Field = "memory" | "cpu";
const RESOURCE: Readonly<Record<Field, string>> = { memory: "cgroup_memory_bytes", cpu: "cgroup_cpu_percent" };

/** The capsule whose limits a one member roster's runs suggest: a `source:` member's manifest, or an installed member. */
type LimitSubject = { form: "source"; manifest: string } | { form: "installed"; capsule: string; version: string };

/** One capsule's limit at one address, with what its own runs suggest. */
interface Limit {
  address: string;
  field: Field;
  roster: LimitSubject;
  /** What sets it: addresses with the same key share one limit. */
  key: string;
  /** Null for an installed capsule: its manifest is inside its package, where no `--set` reaches. */
  parameter: LimitParameter | null;
  /** Bytes or percent, as the manifest declares it; null when it does not. */
  present: number | null;
  /** The largest peak of the address's runs, in the limit's unit, and the runs it was taken from. */
  peak: number;
  runs: number;
  suggested: SuggestedLimit;
}

/** A measured address: its peaks, and the limits its runs suggest; `limits` is null for a team of two or more, with `team` saying why. */
interface Measured {
  peaks: MeasuredPeaks;
  limits: { memory: Limit; cpu: Limit | null } | null;
  team: string | null;
}

/**
 * The capsule whose limits a roster's runs suggest: its one member, as a manifest (`source:`) or
 * an installed capsule; else null with the line that says why there is none.
 */
function rosterLimitSubject(address: string, roster: RunRoster): { roster: LimitSubject } | { line: string } {
  let members: RosterMember[];
  try {
    members = readRoster(roster.file).members;
  } catch {
    return { line: "    no limit to suggest: each member's capsule has its own" };
  }
  if (members.length === 1) {
    const [m] = members;
    return { roster: m.form === "source" ? { form: "source", manifest: m.manifest } : { form: "installed", capsule: m.capsule, version: m.version } };
  }
  return {
    line: `    ${address}: the measured peak is the whole formation's (${members.length} members) and is not split among members; set each member's limits in its own murmur.yaml`,
  };
}

function runsText(n: number): string {
  return `${n} run${n === 1 ? "" : "s"}`;
}

/** `percent` of one core as cores: one decimal, or two when one would round it. */
function coresText(percent: number): string {
  const cores = percent / 100;
  return `${Number.isInteger(percent) && percent % 10 === 0 ? cores.toFixed(1) : cores.toFixed(2)} cores`;
}

function valueText(field: Field, value: number): string {
  return field === "memory" ? formatSize(value) : coresText(value);
}

/** The limit a run is held to now: the declared one, else mur's default for memory, and none for CPU. */
function limitNow(limit: Limit): number | null {
  return limit.present ?? (limit.field === "memory" ? MUR_DEFAULT_CGROUP_MEMORY_BYTES : null);
}

function limitsOf(address: string, roster: LimitSubject, peaks: MeasuredPeaks, input: SuggestionInput): { memory: Limit; cpu: Limit | null } {
  const declared = roster.form === "source" ? declaredLimits(roster.manifest) : { memoryBytes: null, cpuPercent: null };
  const parameters = roster.form === "source" ? input.limits.of(roster.manifest) : null;
  const common = (field: Field) => {
    const parameter = parameters?.[field] ?? null;
    const key =
      parameter?.kind === "set"
        ? `set ${field} ${parameter.parameter.name}`
        : roster.form === "source"
          ? `manifest ${field} ${roster.manifest}`
          : `installed ${field} ${roster.capsule}@${roster.version}`;
    return { address, field, roster, key, parameter, bounds: parameter?.kind === "set" ? parameter.parameter : undefined };
  };
  const memory = common("memory");
  const cpu = common("cpu");
  return {
    memory: {
      ...memory,
      present: declared.memoryBytes,
      peak: peaks.memoryPeakBytes,
      runs: peaks.runs,
      suggested: suggestMemoryBytes(peaks.memoryPeakBytes, memory.bounds),
    },
    cpu:
      peaks.peakCoresMilli === null
        ? null
        : {
            ...cpu,
            present: declared.cpuPercent,
            peak: peaks.peakCoresMilli / 10,
            runs: peaks.coreRuns,
            suggested: suggestCpuPercent(peaks.peakCoresMilli, { bounds: cpu.bounds, vcpus: input.vcpus }),
          },
  };
}

/** For each key, the limit whose runs peaked highest: what every address sharing the key is shown. */
function largestByKey(limits: readonly Limit[]): Map<string, Limit> {
  const largest = new Map<string, Limit>();
  for (const limit of limits) {
    const held = largest.get(limit.key);
    if (held === undefined || limit.peak > held.peak) largest.set(limit.key, limit);
  }
  return largest;
}

/** Whether the host sizes this limit: its parameter is `auto` on this board. */
function isAutoLimit(limit: Limit): boolean {
  return limit.parameter?.kind === "set" && limit.parameter.auto;
}

function nowText(limit: Limit, suggested: number): string {
  const reached = reachedLimit(limit.peak, limitNow(limit)) ? ", reached by a run" : "";
  if (isAutoLimit(limit)) return `auto, from the host${reached}`;
  if (limit.present === null) return limit.field === "memory" ? `${formatSize(MUR_DEFAULT_CGROUP_MEMORY_BYTES)}, mur's default${reached}` : `no limit${reached}`;
  return `${limit.present === suggested ? "the same" : valueText(limit.field, limit.present)}${reached}`;
}

function boundText(suggested: SuggestedLimit, parameter: LimitParameter | null): string {
  if (suggested.bound === "host") return ", all this host has";
  if (suggested.bound === null || parameter?.kind !== "set") return "";
  return `, the ${suggested.bound === "max" ? "most" : "least"} ${parameter.parameter.name} allows`;
}

function howText(limit: Limit, value: number, projectDir: string): string {
  const { parameter, roster } = limit;
  if (parameter?.kind === "set" && parameter.auto) return `for information only; ${parameter.parameter.name} is auto, so nothing needs setting`;
  if (parameter?.kind === "set") return `--set ${parameter.parameter.name}=${value}`;
  const set = `set capabilities.resources.${RESOURCE[limit.field]}: ${value} in`;
  if (roster.form === "installed") return `${set} the manifest of ${roster.capsule} ${roster.version}`;
  return `${set} ${shownPath(roster.manifest, projectDir)}; no --set applies it: ${parameter?.why ?? ""}`;
}

/** One limit's line; `from` is the limit the suggestion comes from, which may be another address's. */
function limitLine(limit: Limit, from: Limit, projectDir: string): string {
  const { value } = from.suggested;
  const present = limitNow(limit);
  let text = `    ${limit.field}  ${valueText(limit.field, value)}, based on ${runsText(from.runs)}`;
  if (limit.roster.form === "source") {
    text += ` (now ${nowText(limit, value)})`;
    if (present !== null && value < present && !isAutoLimit(limit)) text += ", lower than now";
  }
  text += boundText(from.suggested, from.parameter);
  if (from !== limit) text += `, set by ${from.address}`;
  return `${text}: ${howText(limit, value, projectDir)}`;
}

function measuredLine(address: string, peaks: MeasuredPeaks, team: boolean): string {
  const cores =
    peaks.peakCoresMilli === null
      ? `${peaks.averageCores.toFixed(1)} cores on average (no peak recorded)`
      : `${(peaks.peakCoresMilli / 1000).toFixed(1)} cores${peaks.coreRuns < peaks.runs ? ` (cores from ${peaks.coreRuns} of ${runsText(peaks.runs)})` : ""}`;
  return `  ${address}  measured in ${runsText(peaks.runs)}: peak ${formatGB(peaks.memoryPeakBytes)}, ${cores}${team ? ", for the whole team" : ""}`;
}

function unmeasuredLine(address: string, profiles: readonly RunProfile[]): string {
  const last = profiles.find((p) => p.unmeasured !== null);
  return `  ${address}  no measured run yet, so nothing to suggest${last === undefined ? "" : `; last unmeasured: ${last.unmeasured}`}`;
}

/** The whole install command, with each `--set` that raises a limit; null when no parameter has a suggestion. */
function applyLine(shown: readonly { limit: Limit; value: number }[], input: SuggestionInput): string | null {
  const { source, upgrade } = input.limits;
  const raised = new Map<string, number>();
  let any = false;
  for (const { limit, value } of shown) {
    if (limit.parameter?.kind !== "set" || limit.parameter.auto) continue;
    any = true;
    const present = limitNow(limit);
    if (present !== null && value > present) raised.set(limit.parameter.parameter.name, value);
  }
  if (!any || source === null) return null;
  const sets = [...raised].flatMap(([name, value]) => ["--set", `${name}=${value}`]);
  const command = shellQuote(["nexus", "transit", "preset", "install", source, "--project", input.projectDir, ...sets]);
  return (
    `  apply  ${command}${sets.length === 0 ? ", with the --set values you want" : ""}` +
    (upgrade === null ? "" : `  (this also upgrades the preset from ${upgrade.from} to ${upgrade.to})`)
  );
}

/** The section's lines, without its header. */
export function suggestionLines(input: SuggestionInput): string[] {
  if (input.addresses.length === 0) return ["  (no stage runs a capsule)"];
  const measured = input.addresses.map(({ address, roster, profiles }): Measured | null => {
    const peaks = measuredPeaks(profiles);
    if (peaks === null) return null;
    const subject = rosterLimitSubject(address, roster);
    return "line" in subject ? { peaks, limits: null, team: subject.line } : { peaks, limits: limitsOf(address, subject.roster, peaks, input), team: null };
  });
  const largest = largestByKey(measured.flatMap((m) => [m?.limits?.memory, m?.limits?.cpu]).filter((l) => l !== undefined && l !== null));

  const lines = [
    `  a limit is the largest measured peak × ${LIMIT_HEADROOM}, rounded up to the next ${formatSize(MEMORY_LIMIT_STEP_BYTES)} or half a core; nothing is changed here`,
  ];
  const shown: { limit: Limit; value: number }[] = [];
  const show = (limit: Limit) => {
    const from = largest.get(limit.key)!;
    shown.push({ limit, value: from.suggested.value });
    lines.push(limitLine(limit, from, input.projectDir));
  };
  input.addresses.forEach(({ address, profiles }, i) => {
    const m = measured[i];
    if (m === null) {
      lines.push(unmeasuredLine(address, profiles));
      return;
    }
    lines.push(measuredLine(address, m.peaks, m.limits === null));
    if (m.limits === null) {
      lines.push(m.team ?? "    no limit to suggest: each member's capsule has its own");
      return;
    }
    show(m.limits.memory);
    if (m.limits.cpu !== null) show(m.limits.cpu);
    else lines.push("    cpu  no suggestion: these runs recorded only an average, and a limit from an average would slow the busiest moments");
  });
  const apply = applyLine(shown, input);
  if (apply !== null) lines.push(apply);
  return lines;
}
