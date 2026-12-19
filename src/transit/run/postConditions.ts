import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { PostCondition } from "../preset/index.js";
import { errorMessage } from "../../util.js";

// A stage's post_conditions (preset spec "Run Integrity"): checks on the
// deliverables a successful run attached, run after the outcome is judged. They
// can turn a success into a failure and never define success. Each condition is
// checked against every deliverable of its kind this run attached.

export interface PostConditionDeliverable {
  name: string;
  kind: string;
  uri: string;
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** The file a deliverable's uri names, or why transit cannot read it. */
export function resolveDeliverableUri(uri: string, workspace: string | null): { path: string } | { problem: string } {
  if (uri.startsWith("file://")) {
    try {
      return { path: fileURLToPath(uri) };
    } catch (err) {
      return { problem: `${uri} is not a file transit can read: ${errorMessage(err)}` };
    }
  }
  if (SCHEME.test(uri)) return { problem: `${uri} is not a file transit can read` };
  if (path.isAbsolute(uri)) return { path: uri };
  if (workspace === null) return { problem: `${uri} is relative and the stage runs without a workspace` };
  return { path: path.resolve(workspace, uri) };
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;

/** The text of a Markdown ATX heading line, trimmed and without its closing `#`s; null for any other line. */
function headingText(line: string): string | null {
  const match = HEADING.exec(line);
  if (match === null) return null;
  let text = (match[2] ?? "").trim();
  if (/^#+$/.test(text)) return "";
  text = text.replace(/[ \t]+#+$/, "").trim();
  return text;
}

/** Whether `text` has an ATX heading (`#` to `######`) reading `name`, case-insensitively. Headings inside fenced code are not headings. */
export function hasSection(text: string, name: string): boolean {
  const wanted = name.trim().toLowerCase();
  let fence: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const opens = FENCE.exec(line);
    if (opens !== null) {
      if (fence === null) fence = opens[1][0];
      else if (opens[1][0] === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const heading = headingText(line);
    if (heading !== null && heading.toLowerCase() === wanted) return true;
  }
  return false;
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function readDeliverable(file: string): Promise<{ text: string } | { problem: string }> {
  try {
    return { text: await readFile(file, "utf8") };
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === "ENOENT") return { problem: `${file} does not exist` };
    if (code === "EISDIR") return { problem: `${file} is a directory, not a file` };
    return { problem: `${file} could not be read (${typeof code === "string" ? code : errorMessage(err)})` };
  }
}

/** Every post-condition failure for this run's deliverables, in condition order; empty when all hold. */
export async function checkPostConditions(input: {
  conditions: readonly PostCondition[];
  deliverables: readonly PostConditionDeliverable[];
  workspace: string | null;
}): Promise<string[]> {
  const failures: string[] = [];
  for (const condition of input.conditions) {
    const kind = condition.deliverableKind;
    const matching = input.deliverables.filter((d) => d.kind === kind);
    if (matching.length === 0) {
      failures.push(`no deliverable of kind "${kind}" was attached`);
      continue;
    }
    if (!condition.nonEmpty && condition.sections.length === 0) {
      // A kind alone still needs the file to be there; a uri that names no local file passes.
      for (const d of matching) {
        const resolved = resolveDeliverableUri(d.uri, input.workspace);
        if ("path" in resolved && !(await exists(resolved.path))) {
          failures.push(`deliverable "${d.name}" (${kind}): ${resolved.path} does not exist`);
        }
      }
      continue;
    }
    for (const d of matching) {
      const label = `deliverable "${d.name}" (${kind})`;
      const resolved = resolveDeliverableUri(d.uri, input.workspace);
      if ("problem" in resolved) {
        failures.push(`${label}: ${resolved.problem}`);
        continue;
      }
      const read = await readDeliverable(resolved.path);
      if ("problem" in read) {
        failures.push(`${label}: ${read.problem}`);
        continue;
      }
      if (condition.nonEmpty && read.text.trim() === "") {
        failures.push(`${label}: ${resolved.path} is empty`);
        continue;
      }
      for (const section of condition.sections) {
        if (!hasSection(read.text, section)) failures.push(`${label}: ${resolved.path} has no "${section}" section`);
      }
    }
  }
  return failures;
}
