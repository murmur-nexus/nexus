import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";

import { cleanText } from "../cleanText.js";
import { errorMessage } from "../../util.js";

// What a script stage attaches to its card (preset spec "Script",
// "Deliverables"): before `apply` runs, transit creates an empty file and names
// it in $TRANSIT_DELIVERABLES; the script may write `<kind> <uri>` lines to it.
// After an exit 0 every line is checked, and either all of them become the
// run's deliverables or none do. Only the deliverables file is read here: the
// file a uri names is never opened by this check. Once attached, the engine
// hashes it (deliverableContent.ts), and only that hash and size reach the
// board, never the file's contents.

/** A deliverables file larger than this is refused whole, unread. */
export const SCRIPT_DELIVERABLES_MAX_BYTES = 65_536;
/** How many problems a refusal's summary names before it counts the rest. */
const PROBLEMS_SHOWN = 5;
const QUOTE_MAX = 200;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
/** C0 controls other than tab, DEL, and C1 controls. */
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f-\x9f]/;

export interface ScriptDeliverablesCheck {
  /** The preset's `deliverable_kinds` names. */
  kinds: readonly string[];
  /** The stage's `produces`. */
  produces: readonly string[];
  stage: string;
  /** The run's workspace; null when the stage runs in none, so no relative path is accepted. */
  workspace: string | null;
}

export interface ScriptDeliverable {
  name: string;
  kind: string;
  /** Exactly as the script wrote it. */
  uri: string;
}

export type ScriptDeliverablesRead = { ok: true; deliverables: ScriptDeliverable[] } | { ok: false; problems: string[] };

const TOO_LARGE = `the deliverables file is larger than ${SCRIPT_DELIVERABLES_MAX_BYTES} bytes`;

/** A URL: a scheme other than `file:`. */
function isUrl(uri: string): boolean {
  return SCHEME.test(uri) && !/^file:/i.test(uri);
}

/** A deliverable's name: a URL's last non-empty path segment, else its host, else the uri; a path's basename, else the uri. Pure. */
export function deliverableName(uri: string): string {
  if (isUrl(uri)) {
    try {
      const url = new URL(uri);
      const last = url.pathname.split("/").filter((s) => s !== "").at(-1);
      return last ?? (url.hostname !== "" ? url.hostname : uri);
    } catch {
      return uri;
    }
  }
  const base = path.posix.basename(uri);
  return base === "" ? uri : base;
}

function quote(line: string): string {
  const chars = [...cleanText(line.trim())];
  return chars.length > QUOTE_MAX ? `${chars.slice(0, QUOTE_MAX - 1).join("")}…` : chars.join("");
}

/** Why one non-blank line does not check, or the deliverable it names. */
function checkLine(line: string, check: ScriptDeliverablesCheck): { problem: string } | ScriptDeliverable {
  if (CONTROL.test(line)) return { problem: "the line holds a control character" };
  const match = /^(\S+)\s*([^]*)$/.exec(line.trim())!;
  const kind = match[1];
  const uri = match[2].trim();
  if (uri === "") return { problem: `expected "<kind> <uri>"` };
  if (!check.kinds.includes(kind)) return { problem: `kind "${kind}" is not one of the preset's deliverable_kinds` };
  if (!check.produces.includes(kind)) return { problem: `stage "${check.stage}" does not list kind "${kind}" in produces` };
  if (!isUrl(uri)) {
    if (SCHEME.test(uri) || path.isAbsolute(uri)) return { problem: `uri "${uri}" is not a URL or a path relative to the workspace` };
    if (check.workspace === null) return { problem: `uri "${uri}" is relative and stage "${check.stage}" runs without a workspace` };
    const normal = path.posix.normalize(uri);
    if (normal === ".." || normal.startsWith("../")) return { problem: `uri "${uri}" leaves the workspace` };
  }
  return { name: deliverableName(uri), kind, uri };
}

/**
 * A deliverables file's text, checked line by line: every bad line is
 * reported as `line <n> "<line>": <why>`, and one bad line attaches nothing.
 * Blank lines are skipped and a repeated `(kind, uri)` is kept once. Pure.
 */
export function parseScriptDeliverables(text: string, check: ScriptDeliverablesCheck): ScriptDeliverablesRead {
  if (Buffer.byteLength(text, "utf8") > SCRIPT_DELIVERABLES_MAX_BYTES) return { ok: false, problems: [TOO_LARGE] };
  const problems: string[] = [];
  const deliverables: ScriptDeliverable[] = [];
  const seen = new Set<string>();
  text.split("\n").forEach((raw, i) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.trim() === "") return;
    const checked = checkLine(line, check);
    if ("problem" in checked) {
      problems.push(`line ${i + 1} "${quote(line)}": ${checked.problem}`);
      return;
    }
    const key = `${checked.kind}\n${checked.uri}`;
    if (seen.has(key)) return;
    seen.add(key);
    deliverables.push(checked);
  });
  return problems.length > 0 ? { ok: false, problems } : { ok: true, deliverables };
}

/** The problems a refusal's summary names: the first five, then how many more. */
export function joinDeliverableProblems(problems: readonly string[]): string {
  const shown = problems.slice(0, PROBLEMS_SHOWN).join("; ");
  return problems.length > PROBLEMS_SHOWN ? `${shown}; and ${problems.length - PROBLEMS_SHOWN} more` : shown;
}

function errnoText(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code ?? (errorMessage(err));
}

/**
 * The deliverables file of a run that exited 0, read and checked. A file the
 * script removed attaches nothing; one that is not a regular file, or is too
 * large, is refused. Never rejects.
 */
export async function readScriptDeliverables(file: string, check: ScriptDeliverablesCheck): Promise<ScriptDeliverablesRead> {
  const notRegular: ScriptDeliverablesRead = { ok: false, problems: [`${file} is not a regular file`] };
  try {
    const stat = await lstat(file);
    if (!stat.isFile()) return notRegular;
    if (stat.size > SCRIPT_DELIVERABLES_MAX_BYTES) return { ok: false, problems: [TOO_LARGE] };
  } catch (err) {
    if (errnoText(err) === "ENOENT") return { ok: true, deliverables: [] };
    return { ok: false, problems: [`${file} could not be read (${errnoText(err)})`] };
  }
  let handle;
  try {
    // O_NOFOLLOW: a symlink put in its place since the lstat is refused too.
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    const code = errnoText(err);
    if (code === "ENOENT") return { ok: true, deliverables: [] };
    if (code === "ELOOP") return notRegular;
    return { ok: false, problems: [`${file} could not be read (${code})`] };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return notRegular;
    const buf = Buffer.alloc(SCRIPT_DELIVERABLES_MAX_BYTES + 1);
    let size = 0;
    while (size < buf.length) {
      const { bytesRead } = await handle.read(buf, size, buf.length - size, size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size > SCRIPT_DELIVERABLES_MAX_BYTES) return { ok: false, problems: [TOO_LARGE] };
    return parseScriptDeliverables(buf.subarray(0, size).toString("utf8"), check);
  } catch (err) {
    return { ok: false, problems: [`${file} could not be read (${errnoText(err)})`] };
  } finally {
    await handle.close().catch(() => {});
  }
}
