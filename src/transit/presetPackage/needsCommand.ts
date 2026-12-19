// `nexus transit preset needs <source> [--set <name>=<value>]... --json`: prints what a
// preset package needs (needs.ts) as one JSON document on stdout, and changes nothing. A
// refusal or a usage error goes to stderr alone, so stdout holds the whole document or
// nothing. Exits 0 with the document, 1 when the package is refused, 2 on a usage error.

import { parseArgs } from "node:util";

import { errorMessage } from "../../util.js";
import { writeUsageError, type TransitCliIo } from "../command.js";
import { TRANSIT_USAGE } from "../usage.js";
import { writeJson } from "../json.js";
import { presetNeeds, type PresetNeeds } from "./needs.js";
import { parseAssignments, readPackageSource } from "./readSource.js";
import { defaultPresetLibrary } from "./source.js";

const PREFIX = "nexus transit preset needs";

class Usage extends Error {}

function parseFlags(args: readonly string[]): { source: string; sets: Map<string, string> } | "help" {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        set: { type: "string", multiple: true },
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
  if (values.json !== true) throw new Usage("give --json: JSON is the only form this command prints");
  return { source: positionals[0], sets: sets.values };
}

/** Runs `nexus transit preset needs`. Resolves with the exit code: 0 the document, 1 refused, 2 usage. */
export async function runPresetNeedsCommand(args: readonly string[], io: TransitCliIo): Promise<number> {
  let flags: ReturnType<typeof parseFlags>;
  try {
    flags = parseFlags(args);
  } catch (err) {
    if (err instanceof Usage) return writeUsageError(io, `${PREFIX}: ${err.message}`);
    throw err;
  }
  if (flags === "help") {
    io.stdout.write(TRANSIT_USAGE);
    return 0;
  }
  let needs: PresetNeeds | { ok: false; problems: readonly string[] };
  try {
    const source = readPackageSource(flags.source, { cwd: io.cwd, library: io.presetLibrary ?? defaultPresetLibrary() });
    needs = source.ok ? presetNeeds(source.pkg, flags.sets) : source;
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
