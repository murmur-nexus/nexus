// What a changed setting (`target set`) leaves to a person, and which of those items still
// hold later. Three things a fresh install cannot put in force by itself: a file a person
// edited, which the install keeps; a file it could not place; and a briefing template, whose
// text a live daemon read when it loaded the preset and reads again only when the preset
// file's own bytes change. Nothing here writes, and nothing signals a daemon.

import fs from "node:fs";
import path from "node:path";

import { boardPaths } from "../board/paths.js";
import { shellQuote } from "../host/shell.js";
import { fillPresetMachineValues } from "../preset/machineValues.js";
import { presetFileReferences } from "../preset/index.js";
import { installSource, readRegularFile, type PlaceOutcome } from "../presetPackage/files.js";
import { parameterPlaceholders } from "../presetPackage/substitute.js";
import type { HandOverItem } from "./document.js";
import { NO_OWN_UNIT_CODE } from "./ownUnit.js";

/** An `install` item: the setting is written in a file a person changed, which the install kept. */
export const FILE_KEPT_CODE = "file-kept";
/** An `install` item: the setting is written in a file that could not be placed. */
export const FILE_BLOCKED_CODE = "file-blocked";
/** A `daemon` item: the live daemon still holds the briefing text from before the change. */
export const DAEMON_RESTART_CODE = "restart";

/** `rel` (relative to `.nexus/transit/`) as a person finds it from the project. */
function shownRel(rel: string): string {
  return `.nexus/transit/${rel}`;
}

/** Which of `names` the package's own copy of `rel` is written with. */
function settingsIn(source: string, rel: string, names: readonly string[]): string[] {
  if (source === "") return [];
  const bytes = readRegularFile(path.join(source, ...rel.split("/")));
  if (bytes === null || bytes === "absent") return [];
  const used = parameterPlaceholders(bytes);
  return names.filter((n) => used.includes(n));
}

/** The briefing templates the installed preset names, relative to `transitDir`, each once; none when the preset file does not read. */
function presetTemplates(transitDir: string, presetFile: string): Set<string> {
  const bytes = readRegularFile(presetFile);
  if (bytes === null || bytes === "absent") return new Set();
  const { text } = fillPresetMachineValues(bytes.toString("utf8"), presetFile);
  const refs = presetFileReferences(text, { file: presetFile, baseDir: path.dirname(presetFile) });
  return new Set(refs.filter((r) => r.field === "template").map((r) => path.relative(transitDir, r.abs).split(path.sep).join("/")));
}

/**
 * The items a change of the settings `names` gives, from what the install did with each file:
 * a `file-kept` or `file-blocked` one for each such file the package writes one of `names` in,
 * and a `restart` one when the daemon `livePid` runs, a template the preset names was written
 * or refreshed, and the preset file did not change with it (`presetReloads`).
 */
export function settingHandOver(input: {
  files: readonly PlaceOutcome[];
  /** The settings that were asked for. */
  names: readonly string[];
  project: string;
  /** The installed preset file, absolute. */
  presetFile: string;
  /** Whether the live daemon loads the preset again by itself, the file's digest having changed. */
  presetReloads: boolean;
  livePid: number | null;
  host: string;
}): HandOverItem[] {
  const { transitDir } = boardPaths(input.project);
  const source = installSource(transitDir);
  const out: HandOverItem[] = [];
  for (const f of input.files) {
    if (f.action !== "kept" && f.action !== "blocked") continue;
    const names = settingsIn(source, f.rel, input.names);
    if (names.length === 0) continue;
    const subject = shownRel(f.rel);
    const file = path.join(transitDir, ...f.rel.split("/"));
    const which = names.length === 1 ? `the setting ${names[0]} is` : `the settings ${names.join(", ")} are`;
    if (f.action === "kept") {
      out.push({
        kind: "install",
        code: FILE_KEPT_CODE,
        subject,
        why: `${which} not in force in ${subject}, which a person changed: the file was kept, and the new copy is ${subject}.new; merge the two, remove ${subject}.new, then run provision again`,
        command: shellQuote(["diff", file, `${file}.new`]),
        runOn: input.host,
      });
    } else {
      out.push({
        kind: "install",
        code: FILE_BLOCKED_CODE,
        subject,
        why: `${which} not in force in ${subject}, which could not be placed: ${f.why}; make it a folder, then run set again`,
        command: null,
        runOn: input.host,
      });
    }
  }
  if (input.livePid !== null && !input.presetReloads) {
    const templates = presetTemplates(transitDir, input.presetFile);
    const changed = input.files.filter((f) => (f.action === "wrote" || f.action === "refreshed") && templates.has(f.rel)).map((f) => shownRel(f.rel));
    if (changed.length > 0) {
      out.push({
        kind: "daemon",
        code: DAEMON_RESTART_CODE,
        subject: String(input.livePid),
        why: `the daemon (pid ${input.livePid}) still briefs capsules with the text ${changed.join(", ")} had before this change: it reads a briefing template when it loads the preset, and the preset file did not change; stop that daemon when no card is running, then run provision or set again, which starts another`,
        command: `kill ${input.livePid}`,
        runOn: input.host,
      });
    }
  }
  return out;
}

/** Whether `item` is one of the three `settingHandOver` gives. */
export function isSettingItem(item: HandOverItem): boolean {
  return (item.kind === "install" && (item.code === FILE_KEPT_CODE || item.code === FILE_BLOCKED_CODE)) || (item.kind === "daemon" && item.code === DAEMON_RESTART_CODE);
}

/**
 * `items` without those a person has settled since: a `file-kept` one whose `.new` copy is
 * gone, a `restart` one about another daemon than the live one, and a `no-own-unit` one once
 * another daemon runs. Every other item stays.
 */
export function stillOpen(items: readonly HandOverItem[], at: { project: string; livePid: number | null }): HandOverItem[] {
  return items.filter((i) => {
    if (i.kind === "install" && i.code === FILE_KEPT_CODE && i.subject !== null) return fs.existsSync(path.join(at.project, ...`${i.subject}.new`.split("/")));
    if (i.kind === "daemon" && i.code === DAEMON_RESTART_CODE) return at.livePid !== null && i.subject === String(at.livePid);
    if (i.kind === "daemon" && i.code === NO_OWN_UNIT_CODE) return at.livePid === null || i.subject === String(at.livePid);
    return true;
  });
}

/**
 * The earlier setting items a `set` still has to carry: none about a file this install just
 * placed or took away, or that `fresh` lists again, and no `restart` once the daemon reloads
 * the preset, and its templates with it, by itself.
 */
export function carriedItems(earlier: readonly HandOverItem[], now: { files: readonly PlaceOutcome[]; fresh: readonly HandOverItem[]; presetReloads: boolean }): HandOverItem[] {
  const stillThere = new Set(now.files.filter((f) => f.action === "kept" || f.action === "blocked").map((f) => shownRel(f.rel)));
  const judged = new Set(now.files.map((f) => shownRel(f.rel)));
  return earlier.filter((i) => {
    if (!isSettingItem(i)) return false;
    if (i.kind === "daemon") return !now.presetReloads && !now.fresh.some((f) => f.kind === "daemon" && f.code === DAEMON_RESTART_CODE);
    if (now.fresh.some((f) => f.kind === "install" && f.subject === i.subject)) return false;
    return i.subject === null || !judged.has(i.subject) || stillThere.has(i.subject);
  });
}
