import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { applyInferenceOverride, applyMemoryLimitOverride, modelManifestPath, type InferenceOverride } from "../../manifestOverlay.js";
import { manifestInferenceSettings, type ManifestInferenceSettings } from "../preset/index.js";
import { errorMessage } from "../../util.js";

// The manifest a run launches with when its preset sets `executor.model`, `effort` or
// `thinking`, or its board learned a memory limit for it: a copy of the stage's manifest
// beside it, differing only in its `inference:` settings and its
// `capabilities.resources.cgroup_memory_bytes`. mur takes them only from the manifest it is
// given, so the copy is the way they reach it. The original manifest is never written, and
// nexus never deletes a copy: a changed manifest or override gets a new name.

export type PreparedInferenceManifest =
  /**
   * `manifestPath` is the copy (`copy: true`), or the original when it already holds the
   * settings. `manifest` is what the original's `inference:` block set, as read.
   */
  | { ok: true; manifestPath: string; copy: boolean; manifest: ManifestInferenceSettings }
  /** `reason` names no manifest path: the caller says which manifest it was. */
  | { ok: false; reason: string };

function message(err: unknown): string {
  return errorMessage(err);
}

/** What a launch changes in its manifest: the preset's inference settings, and a memory limit in bytes. Null changes nothing. */
export interface LaunchOverride {
  inference: InferenceOverride | null;
  memoryBytes: number | null;
}

/** Whether `override` sets any inference setting. */
function setsInference(override: InferenceOverride | null): override is InferenceOverride {
  return override !== null && (override.model !== null || override.effort !== null || override.thinking !== null);
}

/**
 * The manifest that runs `manifestPath`'s capsule with `override`: one copy holding both
 * changes, named by `modelManifestPath`. Reuses a copy already written with exactly this
 * text; otherwise writes it through a temporary file in the same directory renamed over the
 * target, so two runs preparing the same copy at once both end with the same file. Never
 * throws.
 */
export function prepareLaunchManifest(manifestPath: string, override: LaunchOverride): PreparedInferenceManifest {
  let text: string;
  try {
    text = fs.readFileSync(manifestPath, "utf8");
  } catch (err) {
    return { ok: false, reason: message(err) };
  }
  let copyText = text;
  let changed = false;
  if (setsInference(override.inference)) {
    const overlay = applyInferenceOverride(copyText, override.inference);
    if (overlay.refused !== undefined) return { ok: false, reason: overlay.refused };
    copyText = overlay.text;
    changed ||= overlay.changed;
  }
  if (override.memoryBytes !== null) {
    const overlay = applyMemoryLimitOverride(copyText, override.memoryBytes);
    if (overlay.refused !== undefined) return { ok: false, reason: overlay.refused };
    copyText = overlay.text;
    changed ||= overlay.changed;
  }
  const manifest = manifestInferenceSettings(text);
  if (!changed) return { ok: true, manifestPath, copy: false, manifest };

  const target = modelManifestPath(manifestPath, copyText);
  try {
    if (fs.readFileSync(target, "utf8") === copyText) return { ok: true, manifestPath: target, copy: true, manifest };
  } catch {
    // Not there yet, or unreadable: written below.
  }
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, copyText, { flag: "wx", mode: 0o644 });
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Best effort: the failure itself is what is reported.
    }
    return { ok: false, reason: message(err) };
  }
  return { ok: true, manifestPath: target, copy: true, manifest };
}

/** `prepareLaunchManifest` with the inference settings alone. */
export function prepareInferenceManifest(manifestPath: string, override: InferenceOverride): PreparedInferenceManifest {
  // Refused as before for a manifest with no inference: block, whatever the override sets.
  return prepareLaunchManifest(manifestPath, { inference: override, memoryBytes: null });
}

/**
 * The inference settings a run of `manifestPath` launches with when its preset sets none:
 * the manifest's `inference.model`, `effort` and `thinking`, all null when the manifest
 * cannot be read.
 */
export function manifestInferenceAt(manifestPath: string): ManifestInferenceSettings {
  try {
    return manifestInferenceSettings(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    return { model: null, effort: null, thinking: null };
  }
}
