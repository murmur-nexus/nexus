// A card's touch declaration: the repository paths it expects to change. An
// entry is a repository-relative path that covers itself and everything beneath
// it (`src` covers `src/cli.rs`). Globs are refused rather than half-supported.
// Pure: the `touches` command, `touches_from` and the `touch-lock` admission
// rule all read declarations through here.

/** The most entries one declaration may hold. */
export const MAX_TOUCH_ENTRIES = 500;
/** The longest one entry may be, in UTF-8 bytes, after normalising. */
export const MAX_TOUCH_ENTRY_BYTES = 1024;

type TouchEntryResult = { ok: true; entry: string } | { ok: false; why: string };
export type TouchListResult =
  | { ok: true; entries: string[] }
  | { ok: false; why: string; line?: number; entry?: string };

const GLOB_REFUSAL = "globs are not supported; name a file, or a directory that covers everything under it";

/**
 * One entry, normalised: surrounding whitespace trimmed, every leading `./` and
 * one trailing `/` stripped. Refused when empty, absolute, holding an empty,
 * `.` or `..` segment, a NUL byte or a glob character, or longer than
 * MAX_TOUCH_ENTRY_BYTES. Case-sensitive; nothing else is rewritten.
 */
export function normalizeTouchEntry(text: string): TouchEntryResult {
  let entry = text.trim();
  if (entry.includes("\0")) return { ok: false, why: "it holds a NUL byte" };
  if (/[*?[]/.test(entry)) return { ok: false, why: GLOB_REFUSAL };
  while (entry.startsWith("./")) entry = entry.slice(2);
  if (entry.endsWith("/") && entry.length > 1) entry = entry.slice(0, -1);
  if (entry === "") return { ok: false, why: "it is empty; name a path relative to the repository root" };
  if (entry.startsWith("/")) return { ok: false, why: "it is absolute; name a path relative to the repository root" };
  const segments = entry.split("/");
  if (segments.some((s) => s === "")) return { ok: false, why: "it has an empty path segment (\"//\")" };
  if (segments.some((s) => s === "." || s === "..")) return { ok: false, why: "it has a \".\" or \"..\" segment; name the path from the repository root" };
  if (Buffer.byteLength(entry, "utf8") > MAX_TOUCH_ENTRY_BYTES) {
    return { ok: false, why: `it is longer than ${MAX_TOUCH_ENTRY_BYTES} bytes` };
  }
  return { ok: true, entry };
}

/** Sorted, de-duplicated entries; refused past MAX_TOUCH_ENTRIES. */
function declaration(entries: readonly string[]): TouchListResult {
  const out = [...new Set(entries)].sort();
  if (out.length > MAX_TOUCH_ENTRIES) {
    return { ok: false, why: `${out.length} entries is more than ${MAX_TOUCH_ENTRIES}` };
  }
  return { ok: true, entries: out };
}

/**
 * A declaration from separate entries (the `touches` command's positionals).
 * The first invalid entry refuses the whole list. An empty result means "no
 * declaration".
 */
export function touchDeclaration(texts: readonly string[]): TouchListResult {
  const entries: string[] = [];
  for (const text of texts) {
    const one = normalizeTouchEntry(text);
    if (!one.ok) return { ok: false, why: one.why, entry: text };
    entries.push(one.entry);
  }
  return declaration(entries);
}

/**
 * A declaration from a file body, one entry per line. Blank lines and lines
 * whose first non-blank character is `#` are skipped. The first invalid line
 * refuses the whole list, with its 1-based number.
 */
export function parseTouchList(text: string): TouchListResult {
  const entries: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const one = normalizeTouchEntry(raw);
    if (!one.ok) return { ok: false, why: one.why, line: i + 1, entry: trimmed };
    entries.push(one.entry);
  }
  return declaration(entries);
}

/** A refused list in one phrase: `line <n> "<entry>": <why>`, `"<entry>": <why>`, or `<why>`. */
export function touchListRefusal(result: Extract<TouchListResult, { ok: false }>): string {
  const where = [result.line === undefined ? null : `line ${result.line}`, result.entry === undefined ? null : JSON.stringify(result.entry)]
    .filter((s): s is string => s !== null)
    .join(" ");
  return where === "" ? result.why : `${where}: ${result.why}`;
}

/** Whether two entries overlap: equal, or one is a directory above the other. Case-sensitive. */
export function touchesOverlap(a: string, b: string): boolean {
  return a === b || b.startsWith(a + "/") || a.startsWith(b + "/");
}

/** The entries of `mine` that overlap some entry of `theirs`, sorted. */
export function overlapOf(mine: readonly string[], theirs: readonly string[]): string[] {
  return [...new Set(mine.filter((a) => theirs.some((b) => touchesOverlap(a, b))))].sort();
}

/**
 * A stored declaration read back: a JSON array of strings. NULL, a malformed
 * value or a non-array reads as no declaration.
 */
export function readStoredTouches(value: string | null | undefined): string[] {
  if (value === null || value === undefined || value === "") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((e): e is string => typeof e === "string");
  } catch {
    return [];
  }
}

/** A declaration as stored: a JSON array, or NULL for none. */
export function storedTouches(entries: readonly string[]): string | null {
  return entries.length === 0 ? null : JSON.stringify(entries);
}

/** `a, b, c`, or `none`. */
export function touchesText(entries: readonly string[], max?: number): string {
  if (entries.length === 0) return "none";
  if (max === undefined || entries.length <= max) return entries.join(", ");
  return `${entries.slice(0, max).join(", ")}, and ${entries.length - max} more`;
}
