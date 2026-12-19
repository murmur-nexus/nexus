// Where a hand-off's capsule can be watched from: the team member a `call-member` named,
// or the session a `delegate-task` started, as one `mur ps --json` lists them. Pure.

import { hasDoor, NO_DOOR_REASON } from "./capsuleRegistry.js";
import type { CapsuleRecord, Formation, FormationMember, MachineCapsules } from "./capsuleRegistry.js";
import type { HandoffReach, HandoffRow } from "./handoffs.js";

/** What a hand-off watch opens on. Records are the listing's own objects, so their door tokens stay on them. */
export type HandoffTarget =
  | { kind: "member"; formation: Formation; member: FormationMember }
  | { kind: "sub-capsule"; record: CapsuleRecord; label: string };

type HandoffResolution = {
  reach: HandoffReach;
  target?: HandoffTarget;
  /** `name@version` of the member's record, once found. */
  capsule?: string;
};

/**
 * Finds `row`'s capsule in `machine`. `callerSessionId` is the session that made the
 * call: the window's own for a row of depth 0, the parent row's resolved record's for a
 * nested one. A member is looked up by name in the team that lists the caller; a
 * sub-capsule by the session id its result named.
 */
export function resolveHandoffReach(
  row: HandoffRow,
  callerSessionId: string,
  machine: MachineCapsules,
): HandoffResolution {
  if (row.kind === "member") {
    const formation = machine.formations.find((f) => f.members.some((m) => m.record.sessionId === callerSessionId));
    if (!formation) return { reach: { kind: "unreachable", reason: "mur lists this session in no team" } };
    const member = formation.members.find((m) => m.name !== undefined && m.name === row.name);
    if (!member) {
      return {
        reach: { kind: "unreachable", reason: `mur does not list ${row.name ?? "that member"} in team ${formation.formationId}` },
      };
    }
    return {
      reach: { kind: "reachable" },
      target: { kind: "member", formation, member },
      capsule: `${member.record.capsuleName}@${member.record.capsuleVersion}`,
    };
  }
  if (row.kind === "sub-capsule") {
    const record = row.sessionId !== undefined ? machine.capsules.get(row.sessionId) : undefined;
    if (!record) return { reach: { kind: "unreachable", reason: `mur does not list session ${row.sessionId ?? "(none named)"}` } };
    if (!hasDoor(record)) return { reach: { kind: "unreachable", reason: NO_DOOR_REASON } };
    return { reach: { kind: "reachable" }, target: { kind: "sub-capsule", record, label: row.name ?? "sub-capsule" } };
  }
  return { reach: row.reach };
}
