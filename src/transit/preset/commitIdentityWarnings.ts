// The `commit_identity` warning a preset loads with: a capsule manifest that
// merges pull requests through murmur/tool-github with a `merge_trailer` that
// is not the board's co-author line. GitHub makes that merge commit, so
// Transit cannot add the line afterwards; only the manifest can. Reads
// manifests, runs no mur, rewrites nothing.

import { readFileSync } from "node:fs";

import { GITHUB_TOOL_ARTIFACT } from "../../artifactNames.js";
import { coAuthorTrailer } from "../commitIdentity.js";
import type { IssueSink, PresetIssue } from "./errors.js";
import { manifestGithubMerge } from "./manifest.js";
import type { Preset } from "./types.js";
import { readRoster } from "./rosterMembers.js";
import type { PendingRoster } from "./validate.js";

/** The board's co-author line, or null when `commit_identity` is off or sets `co_author: false`. Pure. */
function boardTrailer(draft: Pick<Preset, "commitIdentity">): string | null {
  const config = draft.commitIdentity;
  if (!config.enabled || config.coAuthor === null) return null;
  return coAuthorTrailer(config.coAuthor);
}

/**
 * For each readable manifest an executor binds (its own, or each `source:` member of its mur
 * roster) whose tool-github entry has
 * `allow_merge: true`: a warning when the board has a co-author line and the
 * entry sets no `merge_trailer`, or a different one; or when the board has
 * none and the entry still sets one. Each has `field: "commit_identity"`, the
 * stage, the track for a track's executor, and the line of the executor's
 * `roster.manifest` (or `roster.path`) when it can be found.
 */
export function mergeTrailerWarnings(draft: Preset, pending: readonly PendingRoster[], sink: IssueSink): PresetIssue[] {
  const trailer = boardTrailer(draft);
  const warnings: PresetIssue[] = [];
  for (const { scope, executor } of pending) {
    const roster = executor.roster;
    // A mur roster's `source:` members are checked as manifests, each warning at the roster's path.
    let manifests: string[];
    let at: string;
    if (roster.kind === "manifest") {
      manifests = [roster.manifest];
      at = "manifest";
    } else if (roster.kind === "roster" && roster.file !== "") {
      try {
        manifests = readRoster(roster.file).members.flatMap((m) => (m.form === "source" ? [m.manifest] : []));
      } catch {
        continue;
      }
      at = "path";
    } else continue;
    for (const manifest of new Set(manifests)) {
      let text: string;
      try {
        text = readFileSync(manifest, "utf8");
      } catch {
        continue;
      }
      const merge = manifestGithubMerge(text);
      if (merge === null || !merge.allowMerge) continue;
      const m = merge.mergeTrailer;
      let message: string | null = null;
      if (trailer !== null && m === null) {
        message =
          `${manifest} merges pull requests through ${GITHUB_TOOL_ARTIFACT} with no merge_trailer, so its merge commits carry no ` +
          `Co-authored-by line; set merge_trailer: "${trailer}" on that entry`;
      } else if (trailer !== null && m !== null && m !== trailer) {
        message =
          `${manifest} adds merge_trailer "${m}" when it merges through ${GITHUB_TOOL_ARTIFACT}, not the board's co-author line ` +
          `"${trailer}" (commit_identity); set merge_trailer: "${trailer}" on that entry`;
      } else if (trailer === null && m !== null) {
        message = `${manifest} still adds merge_trailer "${m}" when it merges through ${GITHUB_TOOL_ARTIFACT}, though commit_identity sets no co-author`;
      }
      if (message === null) continue;
      const pos = sink.locate([...scope.base, "executor", "roster", at]);
      warnings.push({
        file: sink.file,
        ...(pos === undefined ? {} : { line: pos.line, column: pos.column }),
        ...(scope.stage === undefined ? {} : { stage: scope.stage }),
        ...(scope.track === undefined ? {} : { track: scope.track }),
        field: "commit_identity",
        message,
      });
    }
  }
  return warnings;
}
