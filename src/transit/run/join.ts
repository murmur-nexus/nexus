import type { Report, ReportOutcome } from "../board/index.js";
import type { JoinMode, Stage } from "../preset/index.js";

// The join after a fan-out stage: the card moves only once every fanned track
// of the current visit has a result. Pure.

export interface TrackResult {
  track: string;
  outcome: ReportOutcome;
  reportId: string;
  summary: string | null;
}

export type JoinResolution =
  | { kind: "pending"; waitingOn: string[] }
  | { kind: "passed"; results: TrackResult[] }
  | { kind: "failed"; outcome: Exclude<ReportOutcome, "success">; results: TrackResult[] };

/** Most severe first: a join that does not pass takes the first of these among its tracks. */
const SEVERITY: readonly Exclude<ReportOutcome, "success">[] = ["failed", "blocked", "rejected"];

/** Per track, the last of `reports` (oldest first) for `stage` and `visit`. In order of first appearance. */
export function latestTrackResults(reports: readonly Report[], stage: string, visit: number): TrackResult[] {
  const latest = new Map<string, TrackResult>();
  for (const r of reports) {
    if (r.stage !== stage || r.visit !== visit || r.track === null) continue;
    latest.set(r.track, { track: r.track, outcome: r.outcome, reportId: r.reportId, summary: r.summary });
  }
  return [...latest.values()];
}

function trackNames(fanStage: Stage): string[] {
  return fanStage.work.kind === "tracks" ? fanStage.work.tracks.map((t) => t.name) : [];
}

/** `join: all` passes when every track succeeded, `join: any` when one did; each waits for every track. */
export function resolveJoin(fanStage: Stage, join: JoinMode, results: readonly TrackResult[]): JoinResolution {
  const byTrack = new Map(results.map((r) => [r.track, r]));
  const names = trackNames(fanStage);
  const waitingOn = names.filter((name) => !byTrack.has(name));
  if (waitingOn.length > 0) return { kind: "pending", waitingOn };
  const ordered = names.map((name) => byTrack.get(name)!);
  const successes = ordered.filter((r) => r.outcome === "success").length;
  const passed = join === "all" ? successes === ordered.length : successes > 0;
  if (passed) return { kind: "passed", results: ordered };
  const outcome = SEVERITY.find((o) => ordered.some((r) => r.outcome === o))!;
  return { kind: "failed", outcome, results: ordered };
}

/** `join all at "Panel": security success; style failed (<its summary>)` */
export function joinSummary(fanStage: Stage, join: JoinMode, resolution: JoinResolution): string {
  const head = `join ${join} at "${fanStage.name}": `;
  if (resolution.kind === "pending") return `${head}waiting for ${resolution.waitingOn.join(", ")}`;
  return (
    head +
    resolution.results
      .map((r) => (r.outcome === "success" || r.summary === null ? `${r.track} ${r.outcome}` : `${r.track} ${r.outcome} (${r.summary})`))
      .join("; ")
  );
}
