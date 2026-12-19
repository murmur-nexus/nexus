import { MurBinaryNotFoundError, MurCommandNotServedError, MurListingError } from "murmur-sdk-ts";

// ── When nexus cannot use the mur on $PATH ───────────────────────────────────
//
// Every `mur` command nexus runs goes through murmur-sdk-ts, which looks the command up
// in the `commands` map of that `mur`'s `mur version --json` before it runs it. What can
// stop a command: no `mur`, a `mur` that does not say it serves the command, or a `mur`
// that refuses with an `E-` code. The SDK's messages are written for a library caller
// (they name `murBinary`, which a nexus user cannot pass, and carry mur's whole stderr),
// so these lines are what nexus says instead: which `mur` it ran, what that `mur` said
// or lacks, and, where another `mur` is the cure, how to put one first on $PATH, the
// only way nexus chooses a `mur`.

/**
 * Nexus's account of why the `mur` on $PATH could not answer, for exactly
 * MurBinaryNotFoundError, MurCommandNotServedError and MurListingError; undefined for
 * anything else. `rerun` is the nexus command the user ran (e.g. "nexus --resume ses_x"),
 * used in the line that shows how to point nexus at another mur.
 */
export function murCannotListLines(err: unknown, rerun: string): string[] | undefined {
  const onPath = [
    "To use one, put its directory first on $PATH:",
    `  PATH=<directory holding that mur>:$PATH ${rerun}`,
  ];

  if (err instanceof MurBinaryNotFoundError) {
    const found =
      err.binary === undefined
        ? "There is no mur on $PATH."
        : `There is no usable mur at ${err.binary}: it is not an executable file.`;
    return [found, "Nexus needs a mur whose `mur version --json` lists the commands nexus runs.", ...onPath];
  }
  if (err instanceof MurCommandNotServedError) {
    const where = err.source === "$PATH" ? "The mur on $PATH" : "The mur";
    const who = err.murVersion === undefined ? err.binary : `${err.binary} (mur_version ${err.murVersion})`;
    const command = `\`${err.command}\``;
    let found: string;
    switch (err.reason) {
      case "no-version-report":
        found = `${where}, ${who}, gave no \`mur version --json\` report, so it does not say whether it serves ${command}.`;
        break;
      case "no-commands-map":
        found = `${where}, ${who}, has no \`commands\` map in its \`mur version --json\`, so it does not say whether it serves ${command}.`;
        break;
      case "not-in-map":
        found = `${where}, ${who}, does not serve ${command}: its \`mur version --json\` does not list it.`;
        break;
      case "other-schema":
        found = `${where}, ${who}, serves ${command} at schema ${err.served}, and nexus reads schema ${err.needed}.`;
        break;
    }
    return [found, `Nexus needs a mur that serves ${command} at schema ${err.needed}.`, ...onPath];
  }
  if (err instanceof MurListingError) {
    const status =
      (err.exitCode === null ? "no exit status" : `exit ${err.exitCode}`) +
      (err.code === undefined ? "" : `, ${err.code}`);
    const lines = [`The mur on $PATH, ${err.binary}, could not answer \`${err.command}\` (${status}).`];
    // mur colours nothing on a pipe; a stray escape sequence is still not nexus's to pass on.
    const said = err.stderr.split("\n")[0].replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim();
    if (said !== "") lines.push(`  ${said}`);
    return lines;
  }
  return undefined;
}

/**
 * What a nexus command that needed the session list says when it cannot get it: a
 * headline naming the command, then `lines` from murCannotListLines.
 */
export function cannotListMessage(rerun: string, lines: readonly string[]): string {
  return [`${rerun} needs this project's sessions, and cannot list them.`, ...lines].join("\n");
}
