// `nexus --version [--json]`, read before the subcommand dispatch and before meow, so it
// wins over every other top-level flag. It prints the version alone, or with --json the whole
// build info.

import { buildInfo, versionJson, type BuildInfo } from "./buildInfo.js";

/** The subcommands that parse their own flags: `--version` after one of them is theirs. */
const SUBCOMMANDS = ["transit", "slash", "skills"];

/**
 * What `nexus <argv>` prints for `--version` among its top-level args before any `--`: the
 * version on one line, or one JSON object with `--json` there too; null when that is not asked for.
 */
export function versionFlag(argv: readonly string[], info: () => BuildInfo = buildInfo): { exit: number; out: string } | null {
  if (argv.length > 0 && SUBCOMMANDS.includes(argv[0])) return null;
  const end = argv.indexOf("--");
  const top = end === -1 ? argv : argv.slice(0, end);
  if (!top.includes("--version")) return null;
  const out = top.includes("--json") ? versionJson(info()) : info().version;
  return { exit: 0, out: `${out}\n` };
}
