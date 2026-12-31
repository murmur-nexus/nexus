// How a person names a running capsule: the rules `mur watch` reads a session name by.

import type { CapsuleRecord } from "./capsuleRegistry.js";

export type AddressResult =
  | { kind: "found"; record: CapsuleRecord }
  | { kind: "refused"; message: string; candidates: readonly CapsuleRecord[] };

/** A full session id: `ses_` and 32 characters. */
const FULL_ID = /^ses_.{32}$/;
/** The shortest suffix that names a session. */
const MIN_SUFFIX = 4;

/** mur's order, the one `@N` counts in: session id descending. */
export function inMurOrder(records: Iterable<CapsuleRecord>): CapsuleRecord[] {
  return [...records].sort((a, b) => (a.sessionId < b.sessionId ? 1 : a.sessionId > b.sessionId ? -1 : 0));
}

/** The one running capsule `address` names among `records`, team members included. */
export function resolveCapsuleAddress(address: string, records: Iterable<CapsuleRecord>): AddressResult {
  const all = inMurOrder(records);
  const refused = (message: string, candidates: readonly CapsuleRecord[] = []): AddressResult => ({
    kind: "refused",
    message,
    candidates,
  });
  const found = (record: CapsuleRecord): AddressResult => ({ kind: "found", record });

  if (address.includes("/") || address.includes(":") || address.endsWith(".jsonl")) {
    return refused(`'${address}' is not a session name: use @1, a ses_ id, or its last 4 or more characters`);
  }
  const ordinal = address.startsWith("@");
  if (ordinal && !(/^@\d+$/.test(address) && Number(address.slice(1)) >= 1)) {
    return refused(`'${address}' is not an ordinal: use @1, @2, …`);
  }
  if (!ordinal && address.length < MIN_SUFFIX) {
    return refused(`'${address}' is too short to name a session: give at least its last 4 characters`);
  }
  if (all.length === 0) return refused("No capsule is running on this machine.");

  const none = () => refused(`'${address}' names no running capsule`, all.filter((r) => r.formationId === undefined));
  if (ordinal) {
    const record = all[Number(address.slice(1)) - 1];
    return record ? found(record) : none();
  }
  if (FULL_ID.test(address)) {
    const record = all.find((r) => r.sessionId === address);
    return record ? found(record) : none();
  }
  const suffix = address.toLowerCase();
  const matches = all.filter((r) => r.sessionId.toLowerCase().endsWith(suffix));
  if (matches.length === 1) return found(matches[0]);
  if (matches.length === 0) return none();
  return refused(`'${address}' matches ${matches.length} running capsules: give more characters`, matches);
}
