// Which readiness verdicts the board does not hold yet. An address's record is written
// when its verdict, its capsule or its list of errors differs from the newest record
// for the same host and address, or when there is none. A warning or an unchecked
// reason that changes alone is not a change.

import type { ReadinessFinding, StageReadinessInput, StageReadinessRecord } from "../board/index.js";
import type { AddressReadiness, ReadinessReport } from "./check.js";

type Signed = Pick<StageReadinessInput, "verdict" | "capsule"> & { errors: readonly Pick<ReadinessFinding, "code" | "subject">[] };

/** What makes two verdicts of one address the same: verdict, capsule, and the ordered (code, subject) of the errors. */
export function readinessSignature(r: Signed): string {
  return JSON.stringify([r.verdict, r.capsule, r.errors.map((e) => [e.code, e.subject])]);
}

/** The record an address's readiness on `host` is stored as. */
export function readinessInput(a: AddressReadiness, host: string): StageReadinessInput {
  return {
    address: a.address,
    stage: a.stage,
    track: a.track,
    host,
    verdict: a.verdict,
    capsule: a.capsule.label,
    errors: a.errors.map((f) => ({ code: f.code, block: f.block, subject: f.subject, message: f.message, fix: f.fix })),
    warnings: a.warnings.length,
    reason: a.reason,
  };
}

/**
 * The records to write for `report`: one for each address whose signature differs from
 * `previous`'s record of it (the newest of `host`, keyed by address), or that has none. Pure.
 */
export function readinessChanges(
  previous: ReadonlyMap<string, StageReadinessRecord>,
  report: Extract<ReadinessReport, { kind: "checked" }>,
  host: string,
): StageReadinessInput[] {
  const out: StageReadinessInput[] = [];
  for (const a of report.addresses) {
    const next = readinessInput(a, host);
    const before = previous.get(a.address);
    if (before !== undefined && before.host === host && readinessSignature(before) === readinessSignature(next)) continue;
    out.push(next);
  }
  return out;
}
