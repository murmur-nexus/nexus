// DiffView — renders a parsed diff (DiffFile[]) into transcript lines, used by
// the `edit`-kind tool renderer for hook-diff-summary artifacts (see
// toolRegistry.ts's editRender()).
//
// Visual layer order (bottom → top):
//   1. Base background   — solid dark fill for the whole code block
//   2. Syntax token colours — foreground ANSI codes from syntaxHighlight
//   3. Diff line tint    — per-line background shift (+green / -red)
//
// The tint replaces the base background on a per-line basis, but it is
// still dark enough for syntax colours to remain clearly readable.
//
// Layout per code line:
//
//   [bg] [1-sp margin] [G-col gutter, right-aligned, dim] [sign] [sp] [code …] [fill] [reset]
//
// where G = max(3, digits(max_line_number)), chosen once across all files.

import { visibleWidth, truncateToWidth } from "../tui/index.js";
import type { DiffFile, DiffHunk, DiffLine } from "../state.js";
import { highlightLine, detectLanguage, type Language } from "./syntaxHighlight.js";

// ── Colours ───────────────────────────────────────────────────────────────────

// Code block backgrounds (24-bit RGB)
const BASE_BG    = "\x1b[48;2;22;27;38m";  // deep navy-black
const ADDED_BG   = "\x1b[48;2;12;36;18m";  // dark forest green
const REMOVED_BG = "\x1b[48;2;40;12;18m";  // dark crimson
const HEADER_BG  = "\x1b[48;2;28;34;52m";  // slightly lighter navy (file header)

// Signs
const SIGN_ADD = "\x1b[38;5;114m+\x1b[0m"; // bright green +
const SIGN_REM = "\x1b[38;5;203m-\x1b[0m"; // bright salmon -

const RESET = "\x1b[0m";

// ── Background injection helper ───────────────────────────────────────────────
//
// Re-injects `bgCode` after every \x1b[0m in `content` so that syntax-
// highlight resets and gutter-style resets don't clear the line background.
// A leading `bgCode` is prepended so the very first character has the right bg.

function withBg(bgCode: string, content: string): string {
  return bgCode + content.replace(/\x1b\[0m/g, RESET + bgCode);
}

// Build a full-width line: apply bg, pad with spaces to `width`, then reset.
function bgLine(bgCode: string, content: string, width: number): string {
  const pad = " ".repeat(Math.max(0, width - visibleWidth(content)));
  return withBg(bgCode, content + pad) + RESET;
}

// ── Public entry point ────────────────────────────────────────────────────────

export function renderDiff(files: DiffFile[], width: number): string[] {
  if (files.length === 0) return [];

  const out: string[] = [];

  // Section header — plain dim text, no background
  const n = files.length;
  const label = n === 1 ? "Changes · 1 file" : `Changes · ${n} files`;
  out.push(`  \x1b[2m${label}\x1b[0m`);
  out.push("");

  // Gutter width is shared across all files so numbers stay aligned
  const gutterW = computeGutterWidth(files);

  for (let fi = 0; fi < files.length; fi++) {
    const file = files[fi];
    const lang: Language = (file.language as Language | undefined) ?? detectLanguage(file.path);

    out.push(...renderFileHeader(file, width));

    for (const hunk of file.hunks) {
      out.push(renderHunkHeader(hunk, width));
      for (const dl of hunk.lines) {
        out.push(renderCodeLine(dl, lang, gutterW, width));
      }
    }

    // Blank line between files (but not after the last one)
    if (fi < files.length - 1) out.push("");
  }

  return out;
}

// ── File header ───────────────────────────────────────────────────────────────
//
//  [HEADER_BG]  path/to/file.ts     ···   modified  [RESET]

function renderFileHeader(file: DiffFile, width: number): string[] {
  const status = fileStatus(file);
  const pathW   = visibleWidth(file.path);
  const statusW = visibleWidth(status);

  // Right-pad path, right-align status
  const inner = width - 2 - 2; // 2-sp left margin + 2-sp right padding
  const midW  = Math.max(1, inner - pathW - statusW);

  const content =
    "  " +
    "\x1b[1m" + file.path + RESET +
    " ".repeat(midW) +
    "\x1b[2m" + status + RESET +
    "  ";

  return [bgLine(HEADER_BG, content, width)];
}

function fileStatus(file: DiffFile): string {
  switch (file.status) {
    case "added":   return "new file";
    case "deleted": return "deleted";
    case "renamed": return `renamed from ${file.oldPath ?? "?"}`;
    default:        return "modified";
  }
}

// ── Hunk header ───────────────────────────────────────────────────────────────
//
//  [BASE_BG]  @@ -10,7 +12,9 @@ optional context   [RESET]

function renderHunkHeader(hunk: DiffHunk, width: number): string {
  const maxContentW = Math.max(0, width - 2);
  const truncated   = truncateToWidth(hunk.header, maxContentW);
  const content     = "  \x1b[2m" + truncated + RESET;
  return bgLine(BASE_BG, content, width);
}

// ── Code lines ────────────────────────────────────────────────────────────────
//
//  [line_bg] [1-sp] [gutter, dim] [sign, coloured] [sp] [highlighted code] [fill] [RESET]

function renderCodeLine(
  dl: DiffLine,
  lang: Language,
  gutterW: number,
  width: number,
): string {
  const lineBg = dl.type === "added"   ? ADDED_BG
               : dl.type === "removed" ? REMOVED_BG
               : BASE_BG;

  // Gutter: right-aligned line number, dim
  const lineNo  = dl.type === "removed" ? dl.oldNo : dl.newNo;
  const numStr  = lineNo !== undefined ? String(lineNo) : "";
  const gutter  = "\x1b[2m" + numStr.padStart(gutterW) + RESET;

  // Sign character
  const sign = dl.type === "added"   ? SIGN_ADD
             : dl.type === "removed" ? SIGN_REM
             : " ";

  // Syntax-highlighted code, truncated to available width
  const prefixCols = 1 + gutterW + 1 + 1; // margin + gutter + sign + space
  const codeAvail  = Math.max(0, width - prefixCols);
  const code       = truncateToWidth(highlightLine(dl.content, lang), codeAvail);

  const content = " " + gutter + sign + " " + code;
  return bgLine(lineBg, content, width);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function computeGutterWidth(files: DiffFile[]): number {
  let max = 0;
  for (const f of files) {
    for (const h of f.hunks) {
      for (const l of h.lines) {
        if ((l.newNo ?? 0) > max) max = l.newNo!;
        if ((l.oldNo ?? 0) > max) max = l.oldNo!;
      }
    }
  }
  return Math.max(3, String(max).length);
}
