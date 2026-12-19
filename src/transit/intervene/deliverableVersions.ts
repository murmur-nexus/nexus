// A card's deliverables as versions: each kind's records numbered v1, v2, …
// oldest first across every producer, and each record's state. This is the
// only place that decides a record is `replaced`, so `deliverables`, `show`
// and every plan agree about which records are current.
import type { Deliverable } from "../board/index.js";

/**
 * - `current`: what the card holds of that kind now.
 * - `superseded`: a routed backward move superseded it (`supersededAt`).
 * - `replaced`: a later current record of the same producer, kind and uri
 *   exists, so this one names a file that record attached again.
 */
export type DeliverableState = "current" | "superseded" | "replaced";

export interface DeliverableVersion {
  deliverable: Deliverable;
  /** 1-based, counted within the kind in (`at`, `deliverableId`) order across all producers. */
  version: number;
  state: DeliverableState;
  /** For `replaced`: the version of the next record of the same producer, kind and uri; else null. */
  replacedBy: number | null;
}

function byAge(a: Deliverable, b: Deliverable): number {
  if (a.at !== b.at) return a.at - b.at;
  return a.deliverableId < b.deliverableId ? -1 : a.deliverableId > b.deliverableId ? 1 : 0;
}

/**
 * Every record of `deliverables` with its version and state, in input order.
 * Give it every record of the card, superseded ones included and no kind
 * filtered out, then filter the result: versions count across all of them.
 * Pure; does not change its input.
 */
export function deliverableVersions(deliverables: readonly Deliverable[]): DeliverableVersion[] {
  const ordered = [...deliverables].sort(byAge);
  const versionOf = new Map<Deliverable, number>();
  const perKind = new Map<string, number>();
  for (const d of ordered) {
    const n = (perKind.get(d.kind) ?? 0) + 1;
    perKind.set(d.kind, n);
    versionOf.set(d, n);
  }
  // The next record of the same producer, kind and uri, in age order.
  const next = new Map<Deliverable, Deliverable>();
  const last = new Map<string, Deliverable>();
  for (const d of ordered) {
    const key = JSON.stringify([d.producedBy, d.kind, d.uri]);
    const before = last.get(key);
    if (before !== undefined) next.set(before, d);
    last.set(key, d);
  }
  return deliverables.map((d) => {
    const version = versionOf.get(d)!;
    if (d.supersededAt !== null) return { deliverable: d, version, state: "superseded", replacedBy: null };
    const later = next.get(d);
    if (later !== undefined) return { deliverable: d, version, state: "replaced", replacedBy: versionOf.get(later)! };
    return { deliverable: d, version, state: "current", replacedBy: null };
  });
}
