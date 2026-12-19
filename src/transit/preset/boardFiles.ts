// `board_files`: files that belong to the board and are copied into every card's clone
// at each stage start (transit-preset-spec.md, "Board files in the clone"). The `to`
// rules here are pure; `checkBoardFileSource` asks the file system about a `from`, so
// it runs with the other file checks after the structural rules (load.ts), never in
// validate.ts.

import { realpathSync, statSync } from "node:fs";
import path from "node:path";

import { q } from "./errors.js";

/** The keys of one `board_files` entry, both required. */
export const BOARD_FILE_KEYS = ["from", "to"] as const;

/**
 * One segment of a `to` path. The charset carries no gitignore or pathspec magic,
 * so `/<to>` is an anchored exclude pattern and `<to>` a verbatim pathspec.
 */
const BOARD_FILE_SEGMENT = /^[A-Za-z0-9._@+=,-]+$/;

type BoardFileToProblem = "shape" | "git";

/** Why `to` is not a usable destination in a clone, or null when it is. */
export function boardFileToProblem(to: string): BoardFileToProblem | null {
  if (to === "" || to.startsWith("/") || to.endsWith("/")) return "shape";
  const segments = to.split("/");
  for (const segment of segments) {
    if (segment === "." || segment === ".." || !BOARD_FILE_SEGMENT.test(segment)) return "shape";
  }
  if (segments[0] === ".git") return "git";
  return null;
}

export const BOARD_FILE_TO_SHAPE =
  "to must be a relative path in the card's clone made of letters, digits and . _ - + @ = , between slashes";

/** True when `folder` is a proper ancestor folder of `file`, both normalised `to` paths. */
export function isFolderOf(folder: string, file: string): boolean {
  return file.startsWith(`${folder}/`);
}

type BoardFileSourceCheck = { ok: true; source: string; from: string } | { ok: false; message: string };

function inside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolves a structurally valid relative `from` against the board's folder and
 * checks it there: inside `baseDir` after every symbolic link is followed, and a
 * regular file. Reads the file system; writes nothing.
 */
export function checkBoardFileSource(baseDir: string, from: string): BoardFileSourceCheck {
  const source = path.resolve(baseDir, from);
  const normalised = path.relative(baseDir, source) || ".";
  let realBase: string;
  try {
    realBase = realpathSync(baseDir);
  } catch {
    realBase = baseDir;
  }
  let real: string | null = null;
  try {
    real = realpathSync(source);
  } catch {
    real = null;
  }
  const outside = (where: string) => ({ ok: false as const, message: `from must stay inside the board's folder ${baseDir}; ${q(from)} is ${where}` });
  if (real === null) {
    if (!inside(baseDir, source)) return outside(source);
    return { ok: false, message: `from ${q(from)} is not a file in the board's folder: ${source} is missing` };
  }
  if (!inside(realBase, real)) return outside(real);
  let isFile = false;
  try {
    isFile = statSync(real).isFile();
  } catch {
    return { ok: false, message: `from ${q(from)} is not a file in the board's folder: ${source} is missing` };
  }
  if (!isFile) return { ok: false, message: `from ${q(from)} is not a file in the board's folder: ${source} is not a regular file` };
  return { ok: true, source, from: normalised };
}
