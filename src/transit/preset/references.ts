// What a preset's roster stages point at: the roster or manifest path and the briefing
// template. Runs after validate.ts, on the executors it found. Reads files, runs no mur and
// writes nothing: whether mur would run a capsule on this host is readiness's.

import { readFileSync, statSync, type Stats } from "node:fs";
import path from "node:path";

import { q, type IssueSink, type PresetIssue, type Scope } from "./errors.js";
import { isReportTool, manifestArtifactNames, manifestInference } from "./manifest.js";
import { readRoster, RosterReadError } from "./rosterMembers.js";
import { findPlaceholders, readTemplate, type TemplateRead } from "./templates.js";
import { TEMPLATE_PLACEHOLDERS, type Preset } from "./types.js";
import type { PendingRoster } from "./validate.js";
import { errorMessage } from "../../util.js";

const REGISTRY_LIKE = /^[\w.-]+\/[\w.-]+@[\w.-]+$/;

function stat(file: string): Stats | null {
  try {
    return statSync(file);
  } catch {
    return null;
  }
}

/**
 * Checks every pending roster executor's files. Adds issues to `sink`, completes the draft's
 * executors in place, and returns the warnings (`require_report` with no tool-report).
 */
export function checkReferences(draft: Preset, pending: readonly PendingRoster[], sink: IssueSink): PresetIssue[] {
  const templates = new Map<string, TemplateRead>();
  const kinds = draft.deliverableKinds.map((k) => k.name);
  const allowed = [...TEMPLATE_PLACEHOLDERS, ...kinds.map((k) => `deliverables.${k}`)];
  const allowedText = `card, deliverables, deliverables.<kind> for a declared kind${kinds.length === 0 ? " (none are declared)" : ` (${kinds.join(", ")})`}, stage_intent, notes, workspace, commit_identity`;

  for (const p of pending) {
    const { scope, executor } = p;

    // The briefing template.
    if (p.template !== null) {
      const { abs, written } = p.template;
      let read = templates.get(abs);
      if (read === undefined) {
        read = readTemplate(abs);
        templates.set(abs, read);
      }
      if (!read.ok) {
        if (read.reason === "missing") {
          const registry = REGISTRY_LIKE.test(written) ? "; there is no template registry, name the file by path" : "";
          sink.add(scope, ["executor", "template"], `no template file at ${q(abs)}${registry}`);
        } else {
          sink.add(scope, ["executor", "template"], `cannot read template ${q(abs)}: ${read.detail}`);
        }
      } else if (read.text.trim() === "") {
        sink.add(scope, ["executor", "template"], `template ${q(abs)} is empty`);
      } else {
        const placeholders: string[] = [];
        for (const { name, line } of findPlaceholders(read.text)) {
          if (!allowed.includes(name)) {
            sink.push({
              file: abs,
              line,
              ...(scope.stage === undefined ? {} : { stage: scope.stage }),
              ...(scope.track === undefined ? {} : { track: scope.track }),
              field: "executor.template",
              message: `unknown placeholder {{${JSON.stringify(name).slice(1, -1)}}} (allowed: ${allowedText})`,
            });
          } else if (!placeholders.includes(name)) {
            placeholders.push(name);
          }
        }
        const intentHasIssue = sink.issues.some(
          (i) => i.stage === scope.stage && i.track === scope.track && i.field === "executor.stage_intent",
        );
        if (placeholders.includes("stage_intent") && executor.stageIntent === null && !intentHasIssue) {
          sink.add(scope, ["executor", "stage_intent"], "template uses {{stage_intent}} but executor.stage_intent is not set");
        }
        executor.template = { path: abs, text: read.text, placeholders };
      }
    }

    // The roster reference's files (ADR 0017 c).
    const ref = p.ref;
    if (ref?.form === "path") {
      const found = stat(ref.abs);
      if (found === null) {
        sink.add(scope, ["executor", "roster", "path"], `no file or directory at ${q(ref.abs)}`);
      } else if (found.isDirectory()) {
        const file = path.join(ref.abs, "roster.yaml");
        if (stat(file)?.isFile() === true) {
          executor.roster = { kind: "roster", dir: ref.abs, file };
          checkRosterMembers(scope, file, sink);
        } else sink.add(scope, ["executor", "roster", "path"], `${q(ref.abs)} holds no roster.yaml; a mur roster is the directory holding roster.yaml`);
      } else if (path.basename(ref.abs) !== "roster.yaml") {
        sink.add(
          scope,
          ["executor", "roster", "path"],
          `a mur roster file is named roster.yaml, and ${q(ref.abs)} is not; a single capsule's manifest goes in roster: { manifest: … }`,
        );
      } else {
        executor.roster = { kind: "roster", dir: path.dirname(ref.abs), file: ref.abs };
        checkRosterMembers(scope, ref.abs, sink);
      }
    } else if (ref?.form === "manifest") {
      if (stat(ref.abs)?.isFile() !== true) sink.add(scope, ["executor", "roster", "manifest"], `no manifest file at ${q(ref.abs)}`);
      else {
        const keys = INFERENCE_KEYS.filter((key) => executor[key] !== null);
        if (keys.length > 0) checkInferenceManifest(scope, ref.abs, keys, sink);
      }
    }
  }

  const hasIssue = (scope: Scope) =>
    sink.issues.some((i) => i.stage === scope.stage && i.track === scope.track && i.field.startsWith("executor"));
  return reportWarnings(draft, pending, sink, hasIssue);
}

/**
 * The roster's members: one issue when roster.yaml cannot be run as written, else one for each
 * `source:` member whose folder holds no murmur.yaml. A missing murmur.lock is mur's to refuse
 * at launch (E-ROS-007), and provisioning writes it.
 */
function checkRosterMembers(scope: Scope, file: string, sink: IssueSink): void {
  let read;
  try {
    read = readRoster(file);
  } catch (err) {
    if (!(err instanceof RosterReadError)) throw err;
    sink.add(scope, ["executor", "roster", "path"], err.message);
    return;
  }
  for (const member of read.members) {
    if (member.form === "source" && stat(member.manifest)?.isFile() !== true) {
      sink.add(scope, ["executor", "roster", "path"], `${file}: member ${member.name}: source ${q(member.source)} holds no murmur.yaml (looked for ${member.manifest})`);
    }
  }
}

/** The roster executor keys that replace a setting in the manifest's `inference:` block. */
const INFERENCE_KEYS = ["model", "effort", "thinking"] as const;
type InferenceKey = (typeof INFERENCE_KEYS)[number];

/**
 * `executor.model`, `effort` and `thinking` replace settings in the manifest's `inference:`
 * block, so the manifest must have one. Reads the file once and adds one issue per set key.
 */
function checkInferenceManifest(scope: Scope, manifest: string, keys: readonly InferenceKey[], sink: IssueSink): void {
  const addAll = (problem: string) => {
    for (const key of keys) sink.add(scope, ["executor", key], `${key} is set, but ${manifest} ${problem}`);
  };
  let text: string;
  try {
    text = readFileSync(manifest, "utf8");
  } catch (err) {
    addAll(`cannot be read: ${errorMessage(err)}`);
    return;
  }
  const inference = manifestInference(text);
  if (inference.kind === "unreadable") addAll(`cannot be read as YAML: ${inference.detail}`);
  else if (inference.kind === "none") addAll("has no inference: block, so it runs no model");
}

/**
 * `require_report` on a stage whose runs can file no report this build can read: a manifest
 * that declares no tool-report artifact. Warnings, never errors: the stage runs, and every run
 * of it ends failed.
 */
function reportWarnings(draft: Preset, pending: readonly PendingRoster[], sink: IssueSink, hasIssue: (scope: Scope) => boolean): PresetIssue[] {
  const warnings: PresetIssue[] = [];
  for (const { scope, executor } of pending) {
    const index = scope.base[1];
    const stage = typeof index === "number" ? draft.stages[index] : undefined;
    if (stage === undefined || !stage.requireReport || hasIssue(scope)) continue;
    const roster = executor.roster;
    if (roster.kind !== "manifest") continue;
    let text: string;
    try {
      text = readFileSync(roster.manifest, "utf8");
    } catch {
      continue;
    }
    if (manifestArtifactNames(text).some(isReportTool)) continue;
    const message = `require_report is set, but ${roster.manifest} declares no tool-report artifact, so every run of this stage will end failed`;
    const pos = sink.locate(["stages", index, "require_report"]);
    warnings.push({
      file: sink.file,
      ...(pos === undefined ? {} : { line: pos.line, column: pos.column }),
      ...(scope.stage === undefined ? {} : { stage: scope.stage }),
      ...(scope.track === undefined ? {} : { track: scope.track }),
      field: "require_report",
      message,
    });
  }
  return warnings;
}
