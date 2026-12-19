import path from "node:path";
import { parseArgs } from "node:util";

import { checkReason, UsageError, writeUsageError, type TransitCliIo } from "../command.js";
import { errorMessage } from "../../util.js";
import { TRANSIT_USAGE } from "../usage.js";
import { takeBackup } from "./backup.js";
import { restoreBackup } from "./restore.js";

// `nexus transit board backup <dir> [--move]` and `nexus transit board restore <dir>`:
// a board written to one self-contained folder, and put back from one (./backup.ts,
// ./restore.ts, ./manifest.ts).

const SUBCOMMANDS = ["backup", "restore"] as const;
type BoardSubcommand = (typeof SUBCOMMANDS)[number];

/** Runs `nexus transit board <args>`. Resolves with the exit code: 0 done, 1 refused or failed, 2 usage. */
export async function runBoardCommand(args: readonly string[], io: TransitCliIo): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "--help" || sub === "-h") {
    io.stdout.write(TRANSIT_USAGE);
    return 0;
  }
  if (sub === undefined || !(SUBCOMMANDS as readonly string[]).includes(sub)) {
    return writeUsageError(io, `nexus transit board: unknown subcommand "${sub ?? ""}"; subcommands: ${SUBCOMMANDS.join(", ")}`);
  }
  const command = sub as BoardSubcommand;
  const label = `nexus transit board ${command}`;
  let values: { project?: string; move?: boolean; reason?: string; help?: boolean };
  let dirArg: string;
  let reason: string | undefined;
  try {
    if (command === "restore" && rest.some((a) => a === "--move" || a.startsWith("--move="))) {
      throw new UsageError(`${label}: --move applies to backup; a restore never moves anything out`);
    }
    const parsed = parseArgs({
      args: [...rest],
      strict: true,
      allowPositionals: true,
      options: {
        project: { type: "string" },
        reason: { type: "string" },
        help: { type: "boolean", short: "h" },
        ...(command === "backup" ? { move: { type: "boolean" as const } } : {}),
      },
    });
    values = parsed.values as typeof values;
    if (values.help) {
      io.stdout.write(TRANSIT_USAGE);
      return 0;
    }
    if (parsed.positionals.length === 0) throw new UsageError(`${label}: name the backup folder`);
    if (parsed.positionals.length > 1) throw new UsageError(`${label}: takes one backup folder, got ${parsed.positionals.length}`);
    dirArg = parsed.positionals[0]!;
    if (dirArg.trim() === "") throw new UsageError(`${label}: the backup folder is blank`);
    reason = checkReason(`board ${command}`, values.reason);
  } catch (err) {
    return writeUsageError(io, err instanceof UsageError ? err.message : `${label}: ${errorMessage(err)}`);
  }
  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const dir = path.resolve(io.cwd, dirArg);
  if (command === "backup") return takeBackup(io, { projectDir, dir, move: values.move === true, reason: reason ?? null });
  return restoreBackup(io, { projectDir, dir, reason: reason ?? null });
}
