// How readiness reads: `nexus transit doctor`'s text, a driver's `ready`/`unready`
// lines, and the hold `why` prints. Mur's code, message and fix are printed verbatim,
// control characters removed and nothing else.

import { cleanText } from "../cleanText.js";
import type { AddressReadiness, ReadinessReport } from "./check.js";
import type { ReadinessHold } from "./types.js";

/** What a refused capsule's reason says when mur's document names no error. */
export const REFUSED_NO_ERROR = "mur doctor refused it and named no error";
/** What an unchecked capsule's reason says when none was recorded. */
export const UNCHECKED_NO_REASON = "not checked";

type Checked = Extract<ReadinessReport, { kind: "checked" }>;

/** `<code> <message>` of the first error for refused; the reason for unchecked; empty for ready. */
export function holdReason(a: Pick<AddressReadiness, "verdict" | "errors" | "reason">): string {
  if (a.verdict === "refused") {
    const first = a.errors[0];
    return first === undefined ? REFUSED_NO_ERROR : cleanText(`${first.code} ${first.message}`);
  }
  if (a.verdict === "unchecked") return cleanText(a.reason ?? UNCHECKED_NO_REASON);
  return "";
}

/** The engine's hold for an address that is not ready; null for a ready one. */
export function holdOf(a: AddressReadiness, host: string): ReadinessHold | null {
  if (a.verdict === "ready") return null;
  return { address: a.address, capsule: a.capsule.label, verdict: a.verdict, host, reason: holdReason(a) };
}

/** A driver's line for an address whose verdict changed. */
export function stageLine(a: AddressReadiness, host: string): string {
  if (a.verdict === "ready") return `${"ready".padEnd(10)} ${a.address}  ${a.capsule.label} on ${host}`;
  return `${"unready".padEnd(10)} ${a.address}  ${a.capsule.label} is ${a.verdict} on ${host}: ${holdReason(a)}`;
}

/** One address's block, as `nexus transit doctor` prints it: errors before warnings, in mur's order. */
export function addressBlock(a: AddressReadiness): string[] {
  const head = a.verdict === "unchecked" ? `${a.address}  unchecked  ${a.capsule.label}: ${cleanText(a.reason ?? "")}` : `${a.address}  ${a.verdict}  ${a.capsule.label}`;
  const lines = [head];
  for (const f of [...a.errors, ...a.warnings]) {
    lines.push(`    ${f.severity} ${cleanText(f.code)}  ${cleanText(f.message)}`);
    lines.push(`      Fix: ${cleanText(f.fix)}`);
  }
  return lines;
}

/** `<r> ready, <f> refused, <u> unchecked of <n> capsule stages and tracks on <host>`. */
export function doctorTally(report: Checked): string {
  const n = (v: string) => report.addresses.filter((a) => a.verdict === v).length;
  return `${n("ready")} ready, ${n("refused")} refused, ${n("unchecked")} unchecked of ${report.addresses.length} capsule stages and tracks on ${report.host}`;
}

/** `nexus transit doctor`'s text for a checked preset. */
export function formatDoctorText(report: Checked): string[] {
  if (report.addresses.length === 0) return ["no stage or track runs a capsule; nothing to check"];
  const version = report.murVersion === null ? "no mur_version" : `mur_version ${JSON.stringify(report.murVersion)}`;
  return [`host ${report.host}  mur ${report.mur ?? "(none)"}  (${version})`, ...report.addresses.flatMap(addressBlock), doctorTally(report)];
}
