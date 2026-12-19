import type { ReportDeliverable } from "murmur-sdk-ts";

import { parseTouchList, touchListRefusal, MAX_TOUCH_ENTRIES, MAX_TOUCH_ENTRY_BYTES } from "../touches.js";
import { deliverableWorkspacePath, readDeliverableFile } from "./deliverableContent.js";
import { resolveDeliverableUri } from "./postConditions.js";

// A stage's `touches_from` (preset spec): after a successful run, the last
// deliverable of the named kind the run attached is read as a touch list
// (src/transit/touches.ts), and becomes the card's declaration in the run's
// result write. A file that is missing, outside the workspace, unreadable or
// invalid fails the run instead.

/** What a run's touches_from read gave. */
export type TouchesFromRead =
  /** The run attached no deliverable of the kind: the declaration is unchanged. */
  | { kind: "none"; deliverableKind: string }
  /** The declaration to write, sorted; empty clears it. */
  | { kind: "set"; entries: string[]; name: string }
  /** The run fails with this summary prefix; the declaration is unchanged. */
  | { kind: "refused"; problem: string };

/** Room for MAX_TOUCH_ENTRIES full-length entries, comments and blank lines. */
const TOUCH_FILE_MAX_BYTES = 2 * MAX_TOUCH_ENTRIES * (MAX_TOUCH_ENTRY_BYTES + 1);

/**
 * Reads the last deliverable of `deliverableKind` in `deliverables` as a touch
 * list. Never rejects: every problem is a `refused` with a summary starting
 * `touches_from: the <kind> deliverable "<name>"`.
 */
export async function readTouchesFrom(input: {
  deliverableKind: string;
  deliverables: readonly Pick<ReportDeliverable, "name" | "kind" | "uri">[];
  workspace: string | null;
}): Promise<TouchesFromRead> {
  const { deliverableKind } = input;
  const matching = input.deliverables.filter((d) => d.kind === deliverableKind);
  const last = matching[matching.length - 1];
  if (last === undefined) return { kind: "none", deliverableKind };
  const head = `touches_from: the ${deliverableKind} deliverable ${JSON.stringify(last.name)}`;
  const refused = (why: string): TouchesFromRead => ({ kind: "refused", problem: `${head} ${why}` });

  const resolved = resolveDeliverableUri(last.uri, input.workspace);
  if ("problem" in resolved) return refused(`cannot be read: ${resolved.problem}`);
  const read = await readDeliverableFile(resolved.path, { maxBytes: TOUCH_FILE_MAX_BYTES });
  if (!("sha256" in read)) return refused(`cannot be read: ${read.problem}`);
  if ((await deliverableWorkspacePath(last.uri, input.workspace)) === null) {
    return refused(`is not a file inside the card's workspace (${resolved.path})`);
  }
  const parsed = parseTouchList(read.bytes.toString("utf8"));
  if (!parsed.ok) return refused(`is not a valid touch list: ${touchListRefusal(parsed)}`);
  return { kind: "set", entries: parsed.entries, name: last.name };
}
