// `nexus transit doctor`: readiness of every capsule the preset binds, on this host, as
// the drivers check it. It runs `mur doctor --json` once per capsule and prints doctor's
// verdict for each stage and track that runs one. It never opens or creates the board
// and writes nothing.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { errorMessage, line } from "../../util.js";
import { presetFileFor, workspaceProjectRefusal, writeUsageError, type TransitCliIo } from "../command.js";
import { TRANSIT_USAGE } from "../usage.js";
import { writeJson } from "../json.js";
import { formatIssue, loadPreset, PresetLoadError, uncommittedDeliverableLines, type Preset } from "../preset/index.js";
import { checkReadiness, type ReadinessCheckOptions, type ReadinessReport } from "./check.js";
import { formatDoctorText } from "./format.js";

const PREFIX = "nexus transit doctor";

/** `nexus transit doctor --json`'s document. */
interface DoctorDocument {
  host: string;
  /** The preset file, absolute. */
  preset: string;
  mur: { path: string; murVersion: string | null } | null;
  /** The whole refusal when the mur cannot run capsule stages at all; else null. */
  murRefusal: string[] | null;
  verdict: "ready" | "refused";
  stages: {
    address: string;
    stage: string;
    track: string | null;
    capsule: { kind: "manifest" | "roster" | "installed"; label: string; path: string | null; dir: string | null };
    verdict: "ready" | "refused" | "unchecked";
    errors: unknown[];
    warnings: unknown[];
    reason: string | null;
  }[];
  /** The preset's `uncommitted_deliverables`, in preset order; `[]` without marks. */
  uncommittedDeliverables: { kind: string; reason: string }[];
}

/** The document for `report`; `uncommitted` is the preset's `uncommitted_deliverables`. */
function doctorDocument(
  report: ReadinessReport,
  host: string,
  presetFile: string,
  uncommitted: readonly { kind: string; reason: string }[] = [],
): DoctorDocument {
  const uncommittedDeliverables = uncommitted.map((m) => ({ kind: m.kind, reason: m.reason }));
  if (report.kind === "mur-refused") {
    return { host, preset: presetFile, mur: null, murRefusal: report.lines, verdict: "refused", stages: [], uncommittedDeliverables };
  }
  const stages = report.addresses.map((a) => ({
    address: a.address,
    stage: a.stage,
    track: a.track,
    capsule: { kind: a.capsule.kind, label: a.capsule.label, path: a.capsule.path, dir: a.capsule.dir },
    verdict: a.verdict,
    errors: a.errors,
    warnings: a.warnings,
    reason: a.reason,
  }));
  return {
    host,
    preset: presetFile,
    mur: report.mur === null ? null : { path: report.mur, murVersion: report.murVersion },
    murRefusal: null,
    verdict: stages.every((s) => s.verdict === "ready") ? "ready" : "refused",
    stages,
    uncommittedDeliverables,
  };
}

/** `nexus transit doctor`: 0 when every bound capsule is ready, 1 when any is not or the mur is refused, 2 on a usage error. */
export async function runDoctorCommand(
  args: readonly string[],
  io: TransitCliIo,
  deps: Pick<ReadinessCheckOptions, "deps"> = {},
): Promise<number> {
  let values: { project?: string; preset?: string; json?: boolean; help?: boolean };
  try {
    values = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: { project: { type: "string" }, preset: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    }).values;
  } catch (err) {
    return writeUsageError(io, `${PREFIX}: ${errorMessage(err)}`);
  }
  if (values.help) {
    io.stdout.write(TRANSIT_USAGE);
    return 0;
  }

  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const refusal = workspaceProjectRefusal(projectDir);
  if (refusal !== null) {
    line(io.stderr, `${PREFIX}: ${refusal}`);
    return 1;
  }
  const presetFile = presetFileFor(io, projectDir, values.preset);
  if (!fs.existsSync(presetFile)) {
    line(io.stderr, `${PREFIX}: no preset at ${presetFile}; write one there, or name another file with --preset`);
    return 1;
  }
  let preset: Preset;
  try {
    const loaded = await loadPreset(presetFile);
    for (const warning of loaded.warnings) line(io.stderr, `warning: ${formatIssue(warning)}`);
    preset = loaded.preset;
  } catch (err) {
    if (err instanceof PresetLoadError) {
      for (const issue of err.issues) line(io.stderr, formatIssue(issue));
      line(io.stderr, `${PREFIX}: the preset ${presetFile} did not load`);
      return 1;
    }
    throw err;
  }

  const host = io.hostName ?? os.hostname();
  const rerun = ["nexus", "transit", "doctor", ...args].join(" ");
  const report = await checkReadiness(preset, { projectDir, rerun, host, ...deps });
  const doc = doctorDocument(report, host, preset.file, preset.uncommittedDeliverables);
  if (values.json === true) {
    writeJson(io.stdout, doc);
  } else {
    // The marks first, whether or not the mur can check anything.
    for (const l of uncommittedDeliverableLines(preset)) line(io.stdout, l);
    if (report.kind === "mur-refused") {
      for (const l of report.lines) line(io.stderr, l);
    } else {
      for (const l of formatDoctorText(report)) line(io.stdout, l);
    }
  }
  return doc.verdict === "ready" ? 0 : 1;
}
