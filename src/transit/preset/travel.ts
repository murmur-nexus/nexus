// What travels with a card's branch. A stage that produces deliverables in a
// `git-clone` workspace keeps them only in this host's clone unless something
// commits them: its capsule or script, or nexus with `commit_deliverables`.
// Only the second is something the preset declares, so a producing git-clone
// stage without it is a warning at preset load (and in f109d404's doctor). A
// kind the preset marks in `uncommitted_deliverables` is left out of that
// warning: the preset has said nothing commits it on purpose, and doctor lists
// the marks instead.

import { cleanText } from "../cleanText.js";
import type { PresetIssue } from "./errors.js";
import type { Preset } from "./types.js";

function message(kinds: readonly string[]): string {
  return (
    `nothing in the preset commits these deliverables (${kinds.join(", ")}): unless the stage's capsule or script commits ` +
    `each file, it stays in this host's clone and does not travel with the card's branch; ` +
    `set commit_deliverables: true to have nexus commit them after each run`
  );
}

/**
 * One warning per stage with work and a non-empty `produces`, and without
 * `commit_deliverables`, whose run works in a `git-clone` workspace: for a
 * single stage, when its effective provider is `git-clone`; for a tracks
 * stage, one per track whose effective provider is, with `track` set. A kind
 * the preset marks in `uncommitted_deliverables` is left out of `produces`
 * first (order kept), and a stage left with none gets no warning. Field
 * `produces`, no line. Pure.
 */
export function deliverableTravelWarnings(preset: Preset): PresetIssue[] {
  const marked = new Set(preset.uncommittedDeliverables.map((m) => m.kind));
  const issues: PresetIssue[] = [];
  for (const stage of preset.stages) {
    if (stage.work.kind === "none" || stage.commitDeliverables) continue;
    const kinds = stage.produces.filter((kind) => !marked.has(kind));
    if (kinds.length === 0) continue;
    const text = message(kinds);
    if (stage.work.kind === "single") {
      if (stage.effectiveWorkspaceProvider.type === "git-clone") {
        issues.push({ file: preset.file, stage: stage.name, field: "produces", message: text });
      }
      continue;
    }
    for (const track of stage.work.tracks) {
      if (track.effectiveWorkspaceProvider.type === "git-clone") {
        issues.push({ file: preset.file, stage: stage.name, track: track.name, field: "produces", message: text });
      }
    }
  }
  return issues;
}

/**
 * The `uncommitted_deliverables` marks as `nexus transit doctor` prints them:
 * a header and one `  <kind>  <reason>` line per mark, in preset order, the
 * reason stripped of control characters; `[]` with no marks. Pure.
 */
export function uncommittedDeliverableLines(preset: Preset): string[] {
  const marks = preset.uncommittedDeliverables;
  if (marks.length === 0) return [];
  return ["deliverable kinds left uncommitted on purpose:", ...marks.map((m) => `  ${m.kind}  ${cleanText(m.reason)}`)];
}
