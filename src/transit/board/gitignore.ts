import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { publishFile, removeQuietly } from "./boardFile.js";

// The `.gitignore` Transit writes in `<project>/.nexus/transit/` so a project
// can commit its board's process while the board's runtime state stays out of
// git. It is written only when nothing is at the path, and never rewritten.

/**
 * What `ensureBoardGitignore` writes: a deny list relative to `.nexus/transit/`
 * naming everything Transit and nexus write there at runtime.
 */
export const BOARD_GITIGNORE_TEXT = [
  "# Written by nexus transit because no .gitignore was here. nexus transit never",
  "# rewrites this file: edit it freely, or empty it to have git see everything.",
  "# Deleting it brings it back the next time a nexus transit command opens the board.",
  "# Everything not listed here (preset, templates, capsules, cards, and docs/ where",
  "# cards' documents land) is the board's process and is meant to be committed.",
  "",
  "# The board's state: content store and its lock, lease file, driver lock, chat holds, gc stamp.",
  "/board/",
  "",
  "# Script stages' per-card logs and deliverables.",
  "/scripts/crd_*/",
  "",
  "# Manifests nexus writes beside a capsule's own when it launches or resumes it.",
  "murmur.nexus-launch.yaml",
  "murmur.nexus-chat.yaml",
  "*.nexus-model-*.yaml",
  "",
].join("\n");

/** `written`: the file was created; `kept`: something was already at the path; `failed`: writing it failed. */
export type GitignoreOutcome = "written" | "kept" | "failed";

/**
 * Writes `BOARD_GITIGNORE_TEXT` to `file` when nothing (no file, directory or
 * symlink, dangling or not) is there; anything already there is left exactly as
 * it is. Never throws: a failure removes its temporary file and returns `failed`.
 */
export function ensureBoardGitignore(file: string): GitignoreOutcome {
  try {
    fs.lstatSync(file);
    return "kept";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return "failed";
  }
  const tmp = path.join(path.dirname(file), `${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, BOARD_GITIGNORE_TEXT, { flag: "wx", mode: 0o644 });
    // A file another process published meanwhile wins; publishFile keeps it.
    publishFile(tmp, file);
    return "written";
  } catch {
    removeQuietly(tmp);
    return "failed";
  }
}
