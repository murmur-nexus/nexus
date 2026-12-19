import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { applyInferenceOverride, modelManifestPath, type InferenceOverride } from "../../manifestOverlay.js";
import { manifestInferenceSettings, type ManifestInferenceSettings } from "../preset/index.js";
import { errorMessage } from "../../util.js";

// The manifest a run launches with when its preset sets `executor.model`, `effort` or
// `thinking`: a copy of the stage's manifest beside it, differing only in its `inference:`
// settings. mur takes them only from the manifest it is given, so the copy is the way a
// preset's settings reach it. The original manifest is never written, and nexus never
// deletes a copy: a changed manifest or override gets a new name.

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

/**
 * The manifest that runs `manifestPath`'s capsule with `override`. Reuses a copy already
 * written with exactly this text; otherwise writes it through a temporary file in the same
 * directory renamed over the target, so two runs preparing the same copy at once both end
 * with the same file. Never throws.
 */
export function prepareInferenceManifest(manifestPath: string, override: InferenceOverride): PreparedInferenceManifest {
  let text: string;
  try {
    text = fs.readFileSync(manifestPath, "utf8");
  } catch (err) {
    return { ok: false, reason: message(err) };
  }
  const overlay = applyInferenceOverride(text, override);
  if (overlay.refused !== undefined) return { ok: false, reason: overlay.refused };
  const manifest = manifestInferenceSettings(text);
  if (!overlay.changed) return { ok: true, manifestPath, copy: false, manifest };

  const target = modelManifestPath(manifestPath, overlay.text);
  try {
    if (fs.readFileSync(target, "utf8") === overlay.text) return { ok: true, manifestPath: target, copy: true, manifest };
  } catch {
    // Not there yet, or unreadable: written below.
  }
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, overlay.text, { flag: "wx", mode: 0o644 });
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
