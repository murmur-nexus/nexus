import type { LaunchWarning } from "./launchWarnings.js";

/**
 * The work-folder files every manifest nexus writes lists under
 * `inference.instruction_files`: the two names coding agents read their project
 * rules from. murmur appends each one it finds to the system prompt, after the
 * manifest's own prompt, as an `[Instruction file: <path>]` block.
 */
export const PROJECT_INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"] as const;

/** The `instruction_files` line, indented `indent` spaces, with no line ending. */
export function instructionFilesLine(indent: number): string {
  return `${" ".repeat(indent)}instruction_files: [${PROJECT_INSTRUCTION_FILES.join(", ")}]`;
}

interface InstructionFilesReconcile {
  readonly text: string;
  readonly changed: boolean;
  /** Why an `inference:` that needs the line could not take it. */
  readonly refused?: string;
}

const INFERENCE_KEY = "inference:";

function indentOf(line: string): number {
  return line.match(/^ */)![0].length;
}

function isBlank(line: string): boolean {
  return line.trim() === "";
}

function isComment(line: string): boolean {
  return line.trimStart().startsWith("#");
}

/**
 * Adds `instruction_files: [AGENTS.md, CLAUDE.md]` under a block-style top-level
 * `inference:` that has no direct `instruction_files` child. The line goes right
 * after the `system_prompt_file:` child (and its continuation lines), else after the
 * block's last entry, at the block's own child indent. Every other byte is kept.
 *
 * Any existing `instruction_files` value, `[]` included, is the developer's and is
 * left as it is. A manifest with no `inference:` comes back unchanged and not
 * refused: the key means nothing to a script capsule. An `inference:` written
 * inline, or with no entries, comes back unchanged with `refused` set.
 */
export function reconcileInstructionFiles(manifestText: string): InstructionFilesReconcile {
  const unchanged: InstructionFilesReconcile = { text: manifestText, changed: false };
  const lines = manifestText.split("\n");

  const keyIndex = lines.findIndex((line) => line.startsWith(INFERENCE_KEY));
  if (keyIndex === -1) return unchanged;

  const rest = lines[keyIndex].slice(INFERENCE_KEY.length).trim();
  if (rest !== "" && !rest.startsWith("#")) {
    return { ...unchanged, refused: "inference: is written inline" };
  }

  let end = keyIndex + 1; // exclusive
  while (end < lines.length) {
    const line = lines[end];
    if (isBlank(line) || isComment(line) || indentOf(line) > 0) end++;
    else break;
  }

  let childIndent: number | undefined;
  for (let i = keyIndex + 1; i < end; i++) {
    if (!isBlank(lines[i]) && !isComment(lines[i])) {
      childIndent = indentOf(lines[i]);
      break;
    }
  }
  if (childIndent === undefined) return { ...unchanged, refused: "inference: has no entries" };

  const childAt = (i: number, key: RegExp): boolean =>
    !isBlank(lines[i]) && !isComment(lines[i]) && indentOf(lines[i]) === childIndent && key.test(lines[i].slice(childIndent));

  for (let i = keyIndex + 1; i < end; i++) {
    if (childAt(i, /^instruction_files\s*:/)) return unchanged;
  }

  let anchor = -1;
  for (let i = keyIndex + 1; i < end; i++) {
    if (!childAt(i, /^system_prompt_file\s*:/)) continue;
    anchor = i;
    for (let j = i + 1; j < end; j++) {
      if (isBlank(lines[j])) continue;
      if (indentOf(lines[j]) <= childIndent) break;
      anchor = j;
    }
    break;
  }
  if (anchor === -1) {
    for (let i = end - 1; i > keyIndex; i--) {
      if (!isBlank(lines[i]) && !isComment(lines[i])) {
        anchor = i;
        break;
      }
    }
  }

  const ending = lines[anchor].endsWith("\r") ? "\r" : "";
  const next = [...lines.slice(0, anchor + 1), instructionFilesLine(childIndent) + ending, ...lines.slice(anchor + 1)];
  return { text: next.join("\n"), changed: true };
}

/** The launch warning for an `inference:` that `reconcileInstructionFiles` refused. */
export function instructionFilesWarning(manifestPath: string, refused: string): LaunchWarning {
  return {
    title: "Project instruction files not added",
    detail:
      `nexus could not add "${instructionFilesLine(0)}" under inference: in ${manifestPath} (${refused}). ` +
      `Add that line there yourself to give the agent the project's ${PROJECT_INSTRUCTION_FILES.join(" and ")}.`,
  };
}
