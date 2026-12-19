// The last line of a refusal that says how the refused move can still be made:
// by a person running a command, or by no one, and why. The needs list (needs.ts)
// names the same commands. Pure and dependency-free.

/** What every lift line begins with. */
export const LIFT_PREFIX = "to move it: ";

/** `to move it: a person runs <command>`. */
export function personLifts(command: string): string {
  return `${LIFT_PREFIX}a person runs ${command}`;
}

/** `message`, then the lift line on a line of its own. */
export function withLift(message: string, lift: string): string {
  return `${message}\n${lift}`;
}
