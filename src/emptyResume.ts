import path from "node:path";
import { hasDoor } from "./capsuleRegistry.js";
import type { CapsuleRecord } from "./capsuleRegistry.js";

/**
 * What `nexus --resume` says when this project has no recorded conversation, on
 * screen and in the piped listing alike.
 *
 * The list holds recorded conversations of both session roots of the project folder,
 * `<dir>` and `<dir>/workdir`, so a bare `mur run` in this folder is listed once it has
 * run a task. One that has not is reached with `nexus --url <address>`, with the
 * address `mur ps` prints. A live capsule no listed conversation accounts for is
 * named with that line ready to copy; its address is the registry's bare host:port. One
 * `mur ps` lists with no door (`url: null`) is named as having none.
 */
export function formatEmptyResume(workdir: string, unrecorded: readonly CapsuleRecord[]): string[] {
  const lines = [
    "No session of this project has a conversation to continue.",
    `Looked for recorded conversations of the project at ${workdir} and ${path.join(workdir, "workdir")}.`,
    "A session that ran no task records nothing to resume.",
    "",
    "To reach a capsule started outside nexus, run: nexus --url <address>",
    "The address is the one `mur ps` prints.",
  ];
  if (unrecorded.length > 0) {
    lines.push("", "Live capsules on this machine that no listed conversation accounts for:");
    for (const record of unrecorded) {
      lines.push(
        hasDoor(record)
          ? `  ${record.capsuleName}  nexus --url ${record.url}`
          : `  ${record.capsuleName}  no door (nexus cannot reach it)`,
      );
    }
  }
  return lines;
}
