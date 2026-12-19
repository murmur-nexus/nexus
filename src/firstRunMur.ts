import { checkMurCommands, type MurCommand } from "murmur-sdk-ts";
import { murCannotListLines } from "./murCannotList.js";
import type { ModelTableEntry } from "./modelTable.js";
import { inferenceSettingsLines } from "./manifestTemplate.js";

// A first run checks the `mur` on $PATH before it asks anything or writes anything.
// It asks through the SDK, which looks the commands up in the `commands` map of the first
// `mur` on $PATH's `mur version --json`: the same `mur` that `mur install` will run when
// the wizard scaffolds.

/** The commands a first run needs: launching the capsule it sets up. */
export const FIRST_RUN_COMMANDS: readonly MurCommand[] = ["mur run --json"];

/**
 * What else a mur must serve for the SDK to launch the manifest written for `entry`: when that
 * manifest sets `inference.effort` or `inference.thinking`, the SDK refuses the launch unless the
 * mur serves explain-scope at the schema that reports them. Empty when it sets neither.
 */
export function inferenceSettingsCommands(entry: ModelTableEntry): readonly MurCommand[] {
  return inferenceSettingsLines(entry) === "" ? [] : ["mur run --explain-scope --json"];
}

/**
 * Why the mur on $PATH cannot set up a first run, as lines to print; undefined when it can.
 * With `entry`, also why it cannot launch the manifest the wizard would write for that choice.
 */
export function firstRunMurRefusal(entry?: ModelTableEntry): string[] | undefined {
  try {
    checkMurCommands([...FIRST_RUN_COMMANDS, ...(entry ? inferenceSettingsCommands(entry) : [])]);
    return undefined;
  } catch (err) {
    const lines = murCannotListLines(err, "nexus");
    if (lines === undefined) throw err;
    return lines;
  }
}
