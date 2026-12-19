// Recognises a harness turn that failed because the harness inside the capsule
// has no login, and words what nexus tells the user instead of the harness's own
// hint. The harness's hint names a command of the harness's own UI, which nexus
// does not have; and logging in inside the capsule would write to its temporary
// home and be thrown away with it. Every harness-specific string comes from the
// model table entry, so another harness needs only an entry there.

import { MODEL_TABLE } from "./modelTable.js";
import type { ModelTableEntry, ProcessModelEntry } from "./modelTable.js";

/** The code the runtime gives a failed reason when the harness turn itself failed. */
export const HARNESS_TURN_FAILED_CODE = "E-RUN-033";

const HARNESS_TURN_FAILED = new RegExp(`\\b${HARNESS_TURN_FAILED_CODE}\\b`);

/** An artifact name without the `@<version>` a manifest may pin it to. */
function unversioned(artifact: string): string {
  return artifact.replace(/@[^/@]*$/, "");
}

/**
 * The process entry whose harness failed a turn for want of a login, or
 * `undefined` when `reason` is any other failure. When the capsule names its
 * driver, only the entry for that driver can match; a capsule attached by URL
 * names none, and the text alone decides.
 */
export function findHarnessLoginFailure(
  reason: string,
  driverArtifact?: string,
  table: Readonly<Record<string, ModelTableEntry>> = MODEL_TABLE,
): ProcessModelEntry | undefined {
  if (!HARNESS_TURN_FAILED.test(reason)) return undefined;
  const lowered = reason.toLowerCase();
  const driver = driverArtifact ? unversioned(driverArtifact) : undefined;
  for (const entry of Object.values(table)) {
    if (entry.transport !== "process") continue;
    if (!entry.notLoggedInText || !lowered.includes(entry.notLoggedInText.toLowerCase())) continue;
    if (driver !== undefined && driver !== entry.driverArtifact) continue;
    return entry;
  }
  return undefined;
}

/** What the transcript says in place of a not-logged-in failure, as plain text. */
export function harnessLoginFailureLines(
  entry: ProcessModelEntry,
  sessionId: string | undefined,
): { headline: string; guidance: readonly string[] } {
  const report = sessionId ? `report it with session ${sessionId}.` : "report it.";
  return {
    headline: "the harness inside the capsule could not find a login",
    guidance: [
      `If \`${entry.harnessBinary}\` works in your terminal, the capsule could not reach that login. That is a bug: ${report}`,
      `Otherwise run \`${entry.loginCommand}\` in a terminal, then send the message again.`,
    ],
  };
}
