import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { buildInfo } from "../../buildInfo.js";
import { runTransitCli } from "../cli.js";
import { TRANSIT_USAGE, TRANSIT_USAGE_HINT } from "../usage.js";
import type { TransitCliIo } from "../command.js";
import { errorDocument, writeJson, type TransitErrorCode } from "../json.js";
import { spawnInstallCommand, type PackageFile } from "../presetPackage/index.js";
import { DOOR_SEND_TIMEOUT_MS, presetDigest, sdkReportReader, sdkRunLauncher } from "../run/index.js";
import { PROVE_DEFAULT_DEADLINE_SECS, PROVE_MAX_REPEAT } from "./canary.js";
import { installLiveArtifacts, liveCapsules } from "./install.js";
import { formatProvingReport, provingReportJson, type ReportPackage } from "./report.js";
import { runProving } from "./run.js";
import { parseSets, prepareProveRun, ProveUsageError, renderPackageSource, reportPackage, resolveProveSource } from "./source.js";
import { errorMessage, line } from "../../util.js";

export { presetFileOf } from "./source.js";

// `nexus transit prove <preset>`: run the preset's own test project and canary cards on
// a throwaway board and report what they exercised. The one Transit command that runs
// without mur: steered runs never call it, and only --live runs a judge's real capsule
// (and, on a preset package, first installs that capsule's artifacts in the run's copy).
// cli.ts loads this module only for `prove`.

const UsageProblem = ProveUsageError;

function positiveInt(flag: string, raw: string | undefined, max?: number): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^[0-9]+$/.test(raw.trim()) || Number(raw) < 1 || (max !== undefined && Number(raw) > max)) {
    throw new UsageProblem(`nexus transit prove: --${flag} must be a whole number from 1${max === undefined ? " up" : ` to ${max}`}, got "${raw}"`);
  }
  return Number(raw);
}

/** Runs `nexus transit prove`. Resolves with the exit code: 0 every canary met, 1 refused or unmet, 2 usage, 130 interrupted. */
export async function runProveCommand(args: readonly string[], io: TransitCliIo): Promise<number> {
  const json = args.includes("--json");
  const refuse = (code: TransitErrorCode, lines: readonly string[], exit: number): number => {
    if (json) writeJson(io.stdout, errorDocument(code, lines.join("\n")));
    else {
      for (const l of lines) line(io.stderr, l);
      if (code === "usage") line(io.stderr, TRANSIT_USAGE_HINT);
    }
    return exit;
  };

  let values: { set?: string[]; live?: boolean; repeat?: string; deadline?: string; out?: string; keep?: boolean; json?: boolean; help?: boolean };
  let positionals: string[];
  let sets = new Map<string, string>();
  let repeat = 1;
  let deadlineSecs = PROVE_DEFAULT_DEADLINE_SECS;
  try {
    const parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        set: { type: "string", multiple: true },
        live: { type: "boolean" },
        repeat: { type: "string" },
        deadline: { type: "string" },
        out: { type: "string" },
        keep: { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
    if (values.help) {
      io.stdout.write(TRANSIT_USAGE);
      return 0;
    }
    if (positionals.length === 0) throw new UsageProblem("nexus transit prove: name a preset: its file, or the folder that holds its preset.yaml");
    if (positionals.length > 1) throw new UsageProblem(`nexus transit prove: one preset at a time, got ${positionals.length}: ${positionals.join(" ")}`);
    if (values.repeat !== undefined && !values.live) {
      throw new UsageProblem("nexus transit prove: --repeat runs the planted and control canaries again, and only --live runs them");
    }
    sets = parseSets(values.set ?? []);
    repeat = positiveInt("repeat", values.repeat, PROVE_MAX_REPEAT) ?? 1;
    deadlineSecs = positiveInt("deadline", values.deadline) ?? PROVE_DEFAULT_DEADLINE_SECS;
    if (values.out !== undefined && values.out.trim() === "") throw new UsageProblem("nexus transit prove: --out needs a folder");
  } catch (err) {
    return refuse("usage", [err instanceof UsageProblem ? err.message : `nexus transit prove: ${errorMessage(err)}`], 2);
  }

  // The source, its values and its render, all in memory: nothing is created before the copy.
  const resolved = resolveProveSource(io.cwd, positionals[0]);
  if (!resolved.ok) return refuse("failed", resolved.lines, 1);
  const source = resolved.source;
  let files: PackageFile[] | null = null;
  let pkg: ReportPackage | null = null;
  if (source.kind === "plain") {
    if (sets.size > 0) return refuse("failed", [`nexus transit prove: --set gives a preset package's parameters, and ${source.dir} holds no package.yaml`], 1);
  } else {
    const rendered = await renderPackageSource(source.pkg, sets, { projectDir: io.cwd });
    if (!rendered.ok) return refuse("failed", rendered.lines, 1);
    files = rendered.files;
    pkg = reportPackage(source.pkg, rendered.values);
  }

  // --out must be new or empty.
  const outDir = values.out === undefined ? null : path.resolve(io.cwd, values.out);
  if (outDir !== null && fs.existsSync(outDir)) {
    const empty = fs.statSync(outDir).isDirectory() && fs.readdirSync(outDir).length === 0;
    if (!empty) return refuse("failed", [`nexus transit prove: --out ${outDir} exists and is not empty; name a new or empty folder`], 1);
  }

  // The copy in the run's temporary folder, its preset loaded with no budgets, and the proving folder checked.
  const digest = presetDigest(source.presetFile);
  const nexusVersion = io.nexusVersion ?? buildInfo().version;
  const prepared = await prepareProveRun({ source, files, cwd: io.cwd, nexusVersion, warn: (l) => line(io.stderr, l) });
  if (!prepared.ok) return refuse("failed", prepared.lines, 1);
  const { root, copyDir, runPresetFile, preset, set: provingSet, shown } = prepared.run;

  // --live on a package: each live judge's murmur.yaml capsule gets its artifacts in the
  // run's copy before any canary card exists; a plain preset's capsule folders already hold
  // the stores preset install put there.
  if (values.live === true && source.kind === "package") {
    const capsules = liveCapsules(preset, provingSet.canaries);
    if (capsules.length > 0) {
      const cleanUp = (): string => {
        if (values.keep === true) return `kept ${root}`;
        fs.rmSync(root, { recursive: true, force: true });
        return `cleaned up ${root}`;
      };
      let installed: Awaited<ReturnType<typeof installLiveArtifacts>>;
      try {
        installed = await installLiveArtifacts({
          capsules,
          copyDir,
          sourceDir: source.dir,
          shown,
          run: io.proveInstall?.run ?? spawnInstallCommand,
          note: (l) => line(io.stderr, l),
        });
      } catch (err) {
        cleanUp();
        throw err;
      }
      if (installed.kind !== "installed") {
        const tail = cleanUp();
        if (installed.kind === "interrupted") return refuse("failed", ["nexus transit prove: interrupted while installing artifacts; nothing ran", tail], 130);
        return refuse("failed", [...installed.lines, `nexus transit prove: nothing ran; ${source.dir} was not written`, tail], 1);
      }
    }
  }

  const result = await runProving({
    preset,
    presetFile: source.presetFile,
    presetDigest: digest,
    root,
    runPresetFile,
    package: pkg,
    set: provingSet,
    live: values.live === true,
    repeat,
    deadlineSecs,
    keep: values.keep === true,
    io,
    nexusVersion,
    liveLauncher: () => io.proveLauncher ?? sdkRunLauncher({ ...(io.clock === undefined ? {} : { clock: io.clock }), sendTimeoutMs: DOOR_SEND_TIMEOUT_MS }),
    liveReports: () => io.proveReports ?? sdkReportReader(),
    runCli: runTransitCli,
    note: (text) => line(io.stderr, text),
  });

  if (result.kind === "refused") {
    const tail = result.cleanup.kept !== null ? `kept ${result.cleanup.kept}` : `cleaned up ${result.root}`;
    return refuse("failed", [...result.lines, "nexus transit prove: a canary card file was refused; nothing ran", tail], 1);
  }

  const { report, evidence } = result;
  const text = formatProvingReport(report);
  const doc = provingReportJson(report);
  let exitCode = report.exitCode;
  if (outDir !== null) {
    try {
      fs.mkdirSync(path.join(outDir, "evidence"), { recursive: true });
      fs.writeFileSync(path.join(outDir, "report.md"), text);
      fs.writeFileSync(path.join(outDir, "report.json"), `${JSON.stringify(doc, null, 2)}\n`);
      for (const e of evidence) fs.writeFileSync(path.join(outDir, "evidence", e.name), e.text);
    } catch (err) {
      line(io.stderr, `nexus transit prove: the report could not be written to ${outDir}: ${errorMessage(err)}`);
      if (exitCode === 0) exitCode = 1;
    }
  }
  if (json) writeJson(io.stdout, exitCode === report.exitCode ? doc : { ...doc, exitCode });
  else io.stdout.write(text);
  return exitCode;
}
