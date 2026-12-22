// The content a preset runs with, as one digest: the preset file, each briefing
// template, and each manifest and roster.yaml it binds, with every file of each
// roster's `source:` member folders. A driver records it on the
// board when it takes a preset up, so a later move of the board to another host has
// something to compare against.

import { readFileSync } from "node:fs";
import path from "node:path";

import type { Executor, Preset } from "../preset/index.js";
import { readRoster, rosterSourceFiles, type RosterRead } from "../preset/rosterMembers.js";
import { shownPath } from "./capsules.js";
import { sha256Hex } from "../../util.js";

export interface PresetContentFile {
  /** Relative to the project when inside it, else absolute. */
  path: string;
  /** Hex; null when the file could not be read. */
  sha256: string | null;
}

export interface PresetContentDigest {
  /** `sha256:` over the lines `<hex or ->  <path>\n`, in `files` order. */
  digest: string;
  /** Sorted by path, each once. */
  files: PresetContentFile[];
}

function fileHash(file: string): string | null {
  try {
    return sha256Hex(readFileSync(file));
  } catch {
    return null;
  }
}

/** The digest of what `preset` runs with: files read now, templates as loaded. */
export function presetContentDigest(preset: Preset, projectDir: string): PresetContentDigest {
  const byPath = new Map<string, string | null>();
  const add = (abs: string, hash: () => string | null) => {
    const shown = shownPath(path.resolve(abs), projectDir);
    if (!byPath.has(shown)) byPath.set(shown, hash());
  };
  add(preset.file, () => fileHash(preset.file));
  const executors: Executor[] = [];
  for (const stage of preset.stages) {
    if (stage.work.kind === "single") executors.push(stage.work.executor);
    else if (stage.work.kind === "tracks") for (const track of stage.work.tracks) executors.push(track.executor);
  }
  for (const executor of executors) {
    if (executor.type !== "roster") continue;
    const template = executor.template;
    if (template !== undefined && template !== null && typeof template.path === "string") add(template.path, () => sha256Hex(template.text));
    const roster = executor.roster;
    if (roster.kind === "manifest") add(roster.manifest, () => fileHash(roster.manifest));
    else if (roster.kind === "roster") {
      add(roster.file, () => fileHash(roster.file));
      // Each `source:` member's folder: what that member runs is its files, not only its manifest.
      let read: RosterRead | null = null;
      try {
        read = readRoster(roster.file);
      } catch {
        // Unreadable: its roster.yaml alone, as read.
      }
      if (read !== null) for (const file of rosterSourceFiles(read)) add(file, () => fileHash(file));
    }
  }
  const files = [...byPath.entries()]
    .map(([p, h]) => ({ path: p, sha256: h }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const digest = `sha256:${sha256Hex(files.map((f) => `${f.sha256 ?? "-"}  ${f.path}\n`).join(""))}`;
  return { digest, files };
}
