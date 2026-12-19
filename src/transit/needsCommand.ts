import path from "node:path";
import { parseArgs } from "node:util";

import { errorMessage } from "../util.js";
import { openExistingBoard, presetFileFor, writeUsageError, type TransitCliIo } from "./command.js";
import { TRANSIT_USAGE } from "./usage.js";
import { refuse, writeJson } from "./json.js";
import { formatNeeds, needsJson, readNeeds } from "./needs.js";

// `nexus transit needs`: the needs list alone (./needs.ts). cli.ts loads this
// module only for this command.

/**
 * `nexus transit needs [--json] [--project <dir>] [--preset <file>]`: what waits
 * on a person, with the commands that move each on. Opens only an existing
 * board; writes nothing and runs no mur. 0 listed (items or not), 1 refused, 2 usage.
 */
export async function runNeedsCommand(args: readonly string[], io: TransitCliIo): Promise<number> {
  let values: { project?: string; preset?: string; json?: boolean; help?: boolean };
  try {
    values = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: { project: { type: "string" }, preset: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    }).values;
  } catch (err) {
    return writeUsageError(io, `nexus transit needs: ${errorMessage(err)}`);
  }
  if (values.help) {
    io.stdout.write(TRANSIT_USAGE);
    return 0;
  }
  const json = values.json === true;
  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const presetFile = presetFileFor(io, projectDir, values.preset);
  const board = await openExistingBoard(io, projectDir, "needs", { json });
  if (board === null) return 1;
  try {
    const now = (io.now ?? io.clock ?? Date.now)();
    const view = await readNeeds(board, { projectDir, presetFile, now });
    if (json) writeJson(io.stdout, needsJson(view));
    else io.stdout.write(formatNeeds(view));
    return 0;
  } catch (err) {
    refuse(io, "failed", `nexus transit needs: ${errorMessage(err)}`);
    return 1;
  } finally {
    await board.close();
  }
}
