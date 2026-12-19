import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Prompts kept for each folder; the oldest go first. */
export const PROMPT_HISTORY_LIMIT = 100;

// Beside `configPath()`, under the user's murmur directory: what a person typed is
// theirs, not something a checkout should carry.
export function promptHistoryPath(home: string = os.homedir()): string {
  return path.join(home, ".murmur", "nexus-prompt-history.json");
}

/** The file's shape. Each folder's array is oldest first. */
interface PromptHistoryFile {
  version: 1;
  projects: Record<string, unknown>;
  [other: string]: unknown;
}

type ReadResult =
  | { kind: "missing" }
  // There, and not readable: it may hold prompts, so it is never overwritten.
  | { kind: "unreadable" }
  // Not JSON, or JSON that is not an object: it held nothing nexus could read.
  | { kind: "corrupt" }
  // An object with a `version` other than 1, from a newer nexus or a hand: kept as it is.
  | { kind: "foreign" }
  | { kind: "ok"; doc: PromptHistoryFile };

function readFile(file: string): ReadResult {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "corrupt" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { kind: "corrupt" };
  const doc = parsed as Record<string, unknown>;
  if (doc.version !== 1) return { kind: "foreign" };
  const projects = typeof doc.projects === "object" && doc.projects !== null && !Array.isArray(doc.projects)
    ? doc.projects as Record<string, unknown>
    : {};
  return { kind: "ok", doc: { ...doc, version: 1, projects } };
}

/** The strings of a folder's saved array, oldest first, at most the limit. */
function promptsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string").slice(-PROMPT_HISTORY_LIMIT);
}

/** The key a folder is saved under: its real path, so a symlink and its target share one history. */
function projectKey(folder: string): string {
  const resolved = path.resolve(folder);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * The prompts sent from nexus in one folder, kept in one file for every folder.
 *
 * The file is read once here and again on each `record`, so a send from another
 * window in the same folder is merged in rather than overwritten. Two windows
 * recording in the same instant can still lose one of the two sends (the last
 * rename wins); that is accepted rather than locking the file.
 */
export class PromptHistory {
  readonly project: string;
  private readonly file: string;
  // Newest first.
  private list: string[];

  constructor(project: string, file: string = promptHistoryPath()) {
    this.project = projectKey(project);
    this.file = file;
    const read = readFile(file);
    this.list = read.kind === "ok" ? promptsOf(read.doc.projects[this.project]).reverse() : [];
  }

  /** The folder's prompts, newest first. */
  entries(): readonly string[] {
    return this.list;
  }

  /**
   * Saves `text` as the newest prompt, unless it is the newest already. Text with
   * nothing but whitespace is not a prompt and is ignored. The write is synchronous,
   * so a prompt that ends the process is already saved. Returns false, instead of
   * throwing, when the file is not written; `entries()` has `text` either way.
   */
  record(text: string): boolean {
    if (!/\S/.test(text)) return true;
    if (this.list[0] !== text) this.list = [text, ...this.list].slice(0, PROMPT_HISTORY_LIMIT);

    const read = readFile(this.file);
    if (read.kind === "unreadable" || read.kind === "foreign") return false;
    const doc: PromptHistoryFile = read.kind === "ok" ? read.doc : { version: 1, projects: {} };
    const saved = promptsOf(doc.projects[this.project]);
    if (saved[saved.length - 1] !== text) saved.push(text);
    const kept = saved.slice(-PROMPT_HISTORY_LIMIT);
    const next: PromptHistoryFile = { ...doc, version: 1, projects: { ...doc.projects, [this.project]: kept } };
    if (!writeFile(this.file, `${JSON.stringify(next, null, 2)}\n`)) return false;
    this.list = [...kept].reverse();
    return true;
  }
}

/** Writes `text` to `file` through a temporary file, so a reader never sees half of it. Owner-only: a prompt can hold anything. */
function writeFile(file: string, text: string): boolean {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    // `mode` applies only when the file is created; a leftover temporary file keeps its own.
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* never written */ }
    return false;
  }
}
