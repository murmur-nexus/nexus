// Parse the JSON written by murmur/hook-diff-summary into DiffFile[].
//
// The hook produces:
//   { session_id: string; files: HookFile[] }
//
// where each HookFile has a `diff` field containing standard unified diff text
// (--- a/…, +++ b/…, @@ … @@ hunks).

import type { DiffFile, DiffHunk } from "./state.js";

interface HookFile {
  path: string;
  language: string;
  diff?: string;
  binary?: boolean;
  added_lines?: number;
  removed_lines?: number;
  truncated?: boolean;
}

interface HookSummary {
  session_id?: string;
  files?: HookFile[];
}

// ── Public API ────────────────────────────────────────────────────────────────

export function parseDiffSummary(json: string): DiffFile[] {
  let summary: HookSummary;
  try {
    summary = JSON.parse(json) as HookSummary;
  } catch {
    return [];
  }

  return (summary.files ?? [])
    .filter((f) => !f.binary && typeof f.diff === "string" && f.diff.trim().length > 0)
    .flatMap((f) => {
      const parsed = parseUnifiedDiff(f.diff!, f.path, f.language);
      return parsed ?? [];
    });
}

// ── Unified diff parser ───────────────────────────────────────────────────────

function parseUnifiedDiff(diffText: string, path: string, language: string): DiffFile | null {
  const lines = diffText.split("\n");
  const hunks: DiffHunk[] = [];

  let status: DiffFile["status"] = "modified";
  let currentHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const line of lines) {
    // File headers
    if (line.startsWith("--- ")) {
      if (line === "--- /dev/null") status = "added";
      continue;
    }
    if (line.startsWith("+++ ")) {
      if (line === "+++ /dev/null") status = "deleted";
      continue;
    }

    // Hunk header: @@ -old_start[,count] +new_start[,count] @@ optional context
    if (line.startsWith("@@ ")) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (!m) continue;
      oldLine = parseInt(m[1], 10);
      newLine = parseInt(m[2], 10);
      currentHunk = { header: line, lines: [] };
      hunks.push(currentHunk);
      continue;
    }

    if (!currentHunk) continue;

    // Diff content lines
    if (line.startsWith("+")) {
      currentHunk.lines.push({ type: "added",   content: line.slice(1), newNo: newLine++ });
    } else if (line.startsWith("-")) {
      currentHunk.lines.push({ type: "removed", content: line.slice(1), oldNo: oldLine++ });
    } else if (line.startsWith(" ")) {
      currentHunk.lines.push({ type: "context", content: line.slice(1), newNo: newLine++, oldNo: oldLine++ });
    }
    // Skip "\ No newline at end of file" and other meta lines
  }

  if (hunks.length === 0) return null;

  return { path, status, language, hunks };
}
