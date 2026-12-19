// Projects and readiness reports for the readiness tests: stages whose manifests each
// live in their own folder as murmur.yaml, as a real board's capsules do, and a
// `checked` report built from a preset with the verdicts a test names.

import fs from "node:fs";
import path from "node:path";

import type { Preset } from "../../src/transit/preset/index.js";
import { boundCapsules, type AddressReadiness, type DoctorFinding, type ReadinessReport } from "../../src/transit/readiness/index.js";
import { MISSING_ARTIFACT_FINDING } from "../fixtures/murDoctorJson.js";
import { makeTracksProject, type TracksProject } from "./transitRun.js";

export const HOST = "host-a";

/** A roster stage on `folder/murmur.yaml`, written verbatim as preset YAML. */
export function manifestStage(name: string, folder: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    executor: { type: "roster", roster: { manifest: `../../${folder}/murmur.yaml` }, template: "../../templates/brief.md", stage_intent: `Do the ${name} work.` },
    advance_on: "executor_success",
    ...extra,
  };
}

export interface ReadinessProject extends TracksProject {
  /** Each capsule folder by name, absolute. */
  folders: Record<string, string>;
}

/** A project whose stages are written verbatim, with a `<folder>/murmur.yaml` agent manifest for each of `folders`. */
export function makeReadinessProject(folders: string[], stages: Record<string, unknown>[]): ReadinessProject {
  const project = makeTracksProject({ manifests: [], stages, workspace: "none" });
  const out: Record<string, string> = {};
  for (const folder of folders) {
    const dir = path.join(project.dir, folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "murmur.yaml"), `name: local/${folder}\nversion: 0.1.0\ninference:\n  model: stub\n`);
    out[folder] = fs.realpathSync(dir);
  }
  return { ...project, folders: out };
}

/** Build and Review, each on its own murmur.yaml folder, then Done. */
export function buildReviewProject(): ReadinessProject {
  return makeReadinessProject(["build", "review"], [
    manifestStage("Build", "build"),
    manifestStage("Review", "review"),
    { name: "Done", executor: null, advance_on: "manual" },
  ]);
}

export type Verdict = "ready" | { refused: DoctorFinding[] } | { unchecked: string };

export const REFUSED: Verdict = { refused: [{ ...MISSING_ARTIFACT_FINDING }] };

/** A `checked` report of every capsule address of `preset`: `verdicts[address]`, else ready. */
export function reportFor(preset: Preset, projectDir: string, verdicts: Record<string, Verdict> = {}, host = HOST): Extract<ReadinessReport, { kind: "checked" }> {
  const addresses: AddressReadiness[] = [];
  for (const capsule of boundCapsules(preset, projectDir)) {
    for (const at of capsule.addresses) {
      const v = verdicts[at.address] ?? "ready";
      addresses.push({
        ...at,
        capsule,
        verdict: v === "ready" ? "ready" : "refused" in v ? "refused" : "unchecked",
        errors: v !== "ready" && "refused" in v ? v.refused : [],
        warnings: [],
        reason: v !== "ready" && "unchecked" in v ? v.unchecked : null,
      });
    }
  }
  return { kind: "checked", host, mur: "/stub/mur", murVersion: "stub", capsules: [], addresses };
}
