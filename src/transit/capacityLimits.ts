// What each stage's runs reached of their limits, as mur recorded it: the `limits reached` section
// of `nexus transit capacity`, and the document of `capacity --json`. It only shows: no limit is
// changed here.

import type { RunProfile } from "./board/index.js";
import { cleanText } from "./cleanText.js";
import { LIMIT_HEADROOM, PROFILE_WINDOW, formatGB, formatMB, formatSize, limitsReached, type KeyFigures, type LimitsReached } from "./resources/index.js";

/** A stage address that runs a capsule, with the newest rows of its present capsule. */
interface StageRuns {
  address: string;
  profiles: readonly RunProfile[];
}

function runsText(n: number): string {
  return `${n} run${n === 1 ? "" : "s"}`;
}

function peakText(key: string, peak: number): string {
  if (key.endsWith("_percent")) return `${peak}%`;
  if (!key.endsWith("_bytes")) return String(peak);
  // A measured zero is told apart from a peak that only rounds to one.
  if (peak > 0 && peak < 1e6) return "under 1 MB";
  return peak < 1e9 ? formatMB(peak) : formatGB(peak);
}

function limitText(key: string, limit: number): string {
  if (key.endsWith("_percent")) return `${limit}%`;
  return key.endsWith("_bytes") ? formatSize(limit) : String(limit);
}

function limitsText(key: string, f: KeyFigures): string {
  if (f.lowestLimit === null || f.highestLimit === null) return "no limit";
  const lowest = limitText(key, f.lowestLimit);
  const range = f.lowestLimit === f.highestLimit ? lowest : `${lowest} to ${limitText(key, f.highestLimit)}`;
  return `limit ${range}${f.runsWithoutLimit === 0 ? "" : `, none in ${runsText(f.runsWithoutLimit)}`}`;
}

function keyLine(key: string, f: KeyFigures): string {
  if (f.averagePeak === null || f.largestPeak === null || f.suggestedLimit === null) return `${key}  not recorded`;
  const line =
    `${key}  ${runsText(f.runs)}: average ${peakText(key, f.averagePeak)}, largest ${peakText(key, f.largestPeak)}, ` +
    `${limitsText(key, f)}, suggested ${limitText(key, f.suggestedLimit)}`;
  return f.peakIs === "session-average" ? `${line}; each figure is a run's average, so take the CPU limit to set from suggested limits` : line;
}

/** The section's lines, without its header. */
export function limitsReachedLines(stages: readonly StageRuns[]): string[] {
  if (stages.length === 0) return ["  (no stage runs a capsule)"];
  const lines = [
    `  what mur recorded of each limit in the newest ${PROFILE_WINDOW} runs of the stage's present capsule; ` +
      `a suggested limit is the largest peak × ${LIMIT_HEADROOM}, rounded up; nothing is changed here`,
  ];
  for (const { address, profiles } of stages) {
    const { runs, recorded, members } = limitsReached(profiles);
    if (runs === 0) {
      lines.push(`  ${address}  no run yet`);
      continue;
    }
    if (recorded === 0) {
      lines.push(`  ${address}  not recorded in ${runsText(runs)}`);
      continue;
    }
    lines.push(`  ${address}  recorded in ${recorded} of ${runsText(runs)}`);
    const named = members.length > 1;
    for (const m of members) {
      if (named) lines.push(`    ${cleanText(m.member ?? "(no name)")}  recorded in ${runsText(m.recorded)}`);
      for (const [key, figures] of Object.entries(m.keys)) lines.push(`${named ? "      " : "    "}${keyLine(key, figures)}`);
    }
  }
  return lines;
}

/** The document of `capacity --json`: each stage holds one key a figure, so another can stand beside it. */
export function limitsReachedJson(stages: readonly StageRuns[]): { stages: Record<string, { limitsReached: LimitsReached }> } {
  return { stages: Object.fromEntries(stages.map(({ address, profiles }) => [address, { limitsReached: limitsReached(profiles) }])) };
}
