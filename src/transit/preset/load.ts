// Loading a preset: parse, check every structural rule, then every file it names. It runs no
// mur: whether mur would run a stage's capsule on this host is readiness's (src/transit/readiness/).
// All or nothing: a complete Preset, or a PresetLoadError carrying every problem found.
// loadPresetCardFields stops after the structural rules, for import's field check.

import { readFile } from "node:fs/promises";
import path from "node:path";

import { mergeTrailerWarnings } from "./commitIdentityWarnings.js";
import { IssueSink, PresetLoadError, sortIssues, type PresetIssue, type YamlPath } from "./errors.js";
import { parsePresetText } from "./parse.js";
import { checkBoardFileSource } from "./boardFiles.js";
import { fillPresetMachineValues, missingMachineValuesMessage } from "./machineValues.js";
import { checkReferences } from "./references.js";
import { deliverableTravelWarnings } from "./travel.js";
import type { CardFieldDecl, Preset } from "./types.js";
import { validatePreset, type DraftRosterRef, type PendingBoardFile } from "./validate.js";
import { errorMessage } from "../../util.js";

export interface LoadedPreset {
  preset: Preset;
  /**
   * What the preset loads with but should not be left as: `require_report` on
   * a manifest with no tool-report, then `deliverableTravelWarnings` (a stage
   * producing deliverables in a git-clone workspace that nothing commits),
   * then `mergeTrailerWarnings` (a manifest merging through tool-github with a
   * `merge_trailer` that disagrees with `commit_identity`'s co-author line).
   */
  warnings: PresetIssue[];
}

/** Reads and loads the preset at `file`; relative paths in it are resolved against its directory. */
export async function loadPreset(file: string): Promise<LoadedPreset> {
  const abs = path.resolve(file);
  return loadPresetText(await readPresetFile(abs), { file: abs, baseDir: path.dirname(abs) });
}

export interface PresetCardFields {
  /** The preset file, absolute. */
  file: string;
  cardFields: CardFieldDecl[];
  /** The name of the preset's first stage, where new cards enter. */
  firstStage: string;
}

/**
 * The card fields of the preset at `file`, after the structural checks only: no
 * file it names is read and `mur` is never run. A preset that fails a
 * structural check throws a PresetLoadError carrying every problem found.
 */
export async function loadPresetCardFields(file: string): Promise<PresetCardFields> {
  const abs = path.resolve(file);
  const { draft, sink } = validatePresetText(withMachineValues(await readPresetFile(abs), abs), abs, path.dirname(abs));
  if (draft === null || sink.issues.length > 0) throw new PresetLoadError(abs, sink.issues);
  return { file: abs, cardFields: draft.cardFields, firstStage: draft.stages[0].name };
}

async function readPresetFile(abs: string): Promise<string> {
  try {
    return await readFile(abs, "utf8");
  } catch (error) {
    const reason = errorMessage(error);
    throw new PresetLoadError(abs, [{ file: abs, field: "(file)", message: `the preset cannot be read: ${reason}` }]);
  }
}

/**
 * `text` with this machine's values filled in for the machine placeholders an install left
 * in it (`fillPresetMachineValues`); a machine value this machine lacks, or one the text
 * rule refuses, throws a PresetLoadError.
 */
function withMachineValues(text: string, file: string): string {
  const filled = fillPresetMachineValues(text, file);
  const issues: PresetIssue[] = [];
  if (filled.missing.length > 0 && filled.install !== null) issues.push({ file, field: "(machine)", message: missingMachineValuesMessage(filled.missing, filled.install) });
  for (const p of filled.problems) issues.push({ file, field: "(machine)", message: p });
  if (issues.length > 0) throw new PresetLoadError(file, issues);
  return filled.text;
}

/** Parses `text` and runs every structural rule; a YAML problem throws a PresetLoadError. */
function validatePresetText(text: string, file: string, baseDir: string) {
  const parsed = parsePresetText(text);
  if (parsed.value === undefined) {
    throw new PresetLoadError(
      file,
      parsed.problems.map((p) => ({
        file,
        ...(p.line === undefined ? {} : { line: p.line }),
        ...(p.column === undefined ? {} : { column: p.column }),
        field: "(yaml)",
        message: p.message,
      })),
    );
  }
  const sink = new IssueSink(file, parsed.lineOf);
  return { ...validatePreset(parsed.value, { file, baseDir, sink, sourceOf: parsed.sourceOf }), sink };
}

/** Loads preset `text` as if read from `where.file`, resolving its relative paths against `where.baseDir`. */
export async function loadPresetText(text: string, where: { file: string; baseDir: string }): Promise<LoadedPreset> {
  const file = path.resolve(where.file);
  const baseDir = path.resolve(where.baseDir);

  const { draft, pending, pendingBoardFiles, sink } = validatePresetText(withMachineValues(text, file), file, baseDir);
  let warnings: PresetIssue[] = [];
  if (draft !== null) {
    warnings = checkReferences(draft, pending, sink);
    checkBoardFileSources(draft.baseDir, pendingBoardFiles, sink);
  }
  if (draft === null || sink.issues.length > 0) throw new PresetLoadError(file, sink.issues);
  for (const issue of deliverableTravelWarnings(draft)) {
    const index = draft.stages.find((s) => s.name === issue.stage)?.index;
    const line = index === undefined ? undefined : sink.locate(["stages", index, "produces"])?.line;
    warnings.push(line === undefined ? issue : { ...issue, line });
  }
  warnings.push(...mergeTrailerWarnings(draft, pending, sink));
  return { preset: draft, warnings };
}

/** Finds each `board_files` `from` in the board's folder, completing its entry in place. */
function checkBoardFileSources(baseDir: string, pending: readonly PendingBoardFile[], sink: IssueSink): void {
  for (const { index, entry } of pending) {
    const checked = checkBoardFileSource(baseDir, entry.from);
    if (!checked.ok) {
      sink.add({ base: [] }, ["board_files", index, "from"], checked.message);
      continue;
    }
    entry.from = checked.from;
    entry.source = checked.source;
  }
}

/** A file a roster executor names, as the structural rules resolve it, before any file is read. */
export interface PresetFileReference {
  stage: string | null;
  track: string | null;
  field: "roster" | "template";
  /** Absolute: the roster folder or manifest file, or the briefing template. */
  abs: string;
}

/**
 * Every roster folder, manifest and briefing template preset `text` names, resolved
 * against `where.baseDir`, after the structural rules only: no file is read and nothing
 * is checked to exist. An installed capsule names no file. A preset whose YAML does not
 * parse names none (loading it reports why).
 */
export function presetFileReferences(text: string, where: { file: string; baseDir: string }): PresetFileReference[] {
  let pending;
  try {
    pending = validatePresetText(text, path.resolve(where.file), path.resolve(where.baseDir)).pending;
  } catch (err) {
    if (err instanceof PresetLoadError) return [];
    throw err;
  }
  const out: PresetFileReference[] = [];
  for (const p of pending) {
    const at = { stage: p.scope.stage ?? null, track: p.scope.track ?? null };
    if (p.ref !== null && p.ref.form !== "installed") out.push({ ...at, field: "roster", abs: p.ref.abs });
    if (p.template !== null) out.push({ ...at, field: "template", abs: p.template.abs });
  }
  return out;
}

/** One roster executor of a preset and the capsules it names, before any file is read. */
export interface PresetRosterUse {
  stage: string | null;
  track: string | null;
  /** The YAML path of the stage or track that holds the executor. */
  at: YamlPath;
  /** The roster as the structural rules resolve it; null when it is malformed (`issues` says why). */
  reference: DraftRosterRef | null;
}

/**
 * Every roster executor preset `text` holds, in preset order, resolved against
 * `where.baseDir`, after the structural rules only: no file is read. `issues` is what those
 * rules found, and `read` is false, with no uses, when the YAML does not parse or the preset
 * is of a version nexus does not read.
 */
export function presetRosterUses(text: string, where: { file: string; baseDir: string }): { uses: PresetRosterUse[]; issues: readonly PresetIssue[]; read: boolean } {
  try {
    const { draft, pending, sink } = validatePresetText(text, path.resolve(where.file), path.resolve(where.baseDir));
    const uses = pending.map((p) => ({ stage: p.scope.stage ?? null, track: p.scope.track ?? null, at: p.scope.base, reference: p.ref }));
    return { uses, issues: sortIssues(sink.issues), read: draft !== null };
  } catch (err) {
    if (err instanceof PresetLoadError) return { uses: [], issues: err.issues, read: false };
    throw err;
  }
}
