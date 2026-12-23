// `nexus transit preset needs <source> [--set <name>=<value>]... [--project <dir> | --repo
// <git url | absolute path>] --json`: prints what a preset package needs (needs.ts) as one
// JSON document on stdout, and changes nothing. With --project or --repo the values and
// credential variables that project recorded count (projectRecord.ts). A refusal or a usage
// error goes to stderr alone, so stdout holds the whole document or nothing. Exits 0 with
// the document, 1 when the package or the project is refused, 2 on a usage error.

import path from "node:path";
import { parseArgs } from "node:util";

import { errorMessage } from "../../util.js";
import { writeUsageError, type TransitCliIo } from "../command.js";
import { TRANSIT_USAGE } from "../usage.js";
import { writeJson } from "../json.js";
import { parseRepo, type ParsedRepo } from "../target/project.js";
import { redactUrl } from "../workspace/git.js";
import { presetNeeds, type PresetNeeds } from "./needs.js";
import { recordOfFolder, recordOfRepo, recordRefusal } from "./projectRecord.js";
import { parseAssignments, readPackageSource } from "./readSource.js";
import { defaultPresetLibrary } from "./source.js";

const PREFIX = "nexus transit preset needs";

class Usage extends Error {}

interface NeedsFlags {
  source: string;
  sets: Map<string, string>;
  /** `--project`, as given. */
  project: string | null;
  repo: ParsedRepo | null;
}

/** `home` is what `~/` in `--repo` expands against; default: the user's. */
function parseFlags(args: readonly string[], home: string | undefined): NeedsFlags | "help" {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        set: { type: "string", multiple: true },
        project: { type: "string" },
        repo: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (err) {
    throw new Usage(errorMessage(err));
  }
  const { values, positionals } = parsed;
  if (values.help) return "help";
  if (positionals.length === 0) throw new Usage("name the package: a folder, a file in it, or <name>[@<version>]");
  if (positionals.length > 1) throw new Usage(`unexpected argument "${positionals[1]}"`);
  const sets = parseAssignments("--set", "<name>=<value>", values.set ?? []);
  if (!sets.ok) throw new Usage(sets.message);
  if (values.project !== undefined && values.repo !== undefined) throw new Usage("give --project or --repo, not both");
  const repo = values.repo === undefined ? null : parseRepo(values.repo, home);
  if (repo !== null && "problem" in repo) throw new Usage(repo.problem);
  if (values.json !== true) throw new Usage("give --json: JSON is the only form this command prints");
  return { source: positionals[0], sets: sets.values, project: values.project ?? null, repo };
}

/** What the package `flags` names needs, for the project they name when they name one. */
async function needsOf(flags: NeedsFlags, io: TransitCliIo): Promise<PresetNeeds | { ok: false; problems: readonly string[] }> {
  const projectDir = flags.project === null ? null : path.resolve(io.cwd, flags.project);
  const source = readPackageSource(flags.source, { cwd: io.cwd, library: io.presetLibrary ?? defaultPresetLibrary(), project: projectDir, home: io.presetNeeds?.env?.HOME });
  if (!source.ok) return source;
  try {
    if (flags.project === null && flags.repo === null) return presetNeeds(source.pkg, flags.sets, null, source.permissions);
    const project = flags.repo !== null ? await recordOfRepo(flags.repo, io.presetNeeds) : recordOfFolder(projectDir!);
    if (!project.ok) return project;
    const refusal = project.record === null ? null : recordRefusal(source.pkg, project.record, project);
    if (refusal !== null) return { ok: false, problems: [refusal.message] };
    const needs = presetNeeds(source.pkg, flags.sets, project.record, source.permissions);
    // A recorded value that is refused is printed, and may be a URL that holds a password.
    return needs.ok ? needs : { ok: false, problems: needs.problems.map(redactUrl) };
  } finally {
    source.release();
  }
}

/** Runs `nexus transit preset needs`. Resolves with the exit code: 0 the document, 1 refused, 2 usage. */
export async function runPresetNeedsCommand(args: readonly string[], io: TransitCliIo): Promise<number> {
  let flags: NeedsFlags | "help";
  try {
    flags = parseFlags(args, io.presetNeeds?.env?.HOME);
  } catch (err) {
    if (err instanceof Usage) return writeUsageError(io, `${PREFIX}: ${err.message}`);
    throw err;
  }
  if (flags === "help") {
    io.stdout.write(TRANSIT_USAGE);
    return 0;
  }
  let needs: Awaited<ReturnType<typeof needsOf>>;
  try {
    needs = await needsOf(flags, io);
  } catch (err) {
    // A folder or file of the package that cannot be read.
    needs = { ok: false, problems: [errorMessage(err)] };
  }
  if (!needs.ok) {
    for (const p of needs.problems) io.stderr.write(`${PREFIX}: ${p}\n`);
    return 1;
  }
  writeJson(io.stdout, needs.document);
  return 0;
}
