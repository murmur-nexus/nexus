// The capsule stages a board's recorded verdicts say cannot start, and the causes they
// share: one missing key that stops five capsules is one cause naming five stages. Pure,
// but for the folders `boundCapsules` resolves: it runs no mur and reads no board.

import type { ReadinessFinding, StageReadinessRecord } from "../board/index.js";
import type { Preset } from "../preset/index.js";
import { boundCapsules } from "./capsules.js";
import { REFUSED_NO_ERROR, UNCHECKED_NO_REASON } from "./format.js";
import { harnessState, NEXUS_LOGIN_MISSING } from "./logins.js";

/** A stage or track whose newest recorded verdict is not ready, for the capsule the preset binds there. */
export interface UnreadyAddress {
  address: string;
  stage: string;
  track: string | null;
  capsule: string;
  host: string;
  verdict: "refused" | "unchecked";
  /** When the verdict was recorded, epoch ms. */
  checkedAt: number;
  errors: ReadinessFinding[];
  reason: string | null;
}

/** One thing to fix, and every stage and track it stops. Mur's words are kept whole. */
export interface UnreadyCause {
  host: string;
  verdict: "refused" | "unchecked";
  /** Mur's error code; null with `block` and `subject` when the capsule is unchecked, or refused with no error named. */
  code: string | null;
  block: string | null;
  subject: string | null;
  /** The first stage's message, the reason an unchecked capsule was not checked, or that mur named no error. */
  message: string;
  /** Each distinct fix that is not blank, in the order met. */
  fixes: string[];
  /** The earliest `checkedAt` of `stages`, epoch ms. */
  since: number;
  /** In preset order. */
  stages: { address: string; stage: string; track: string | null; capsule: string; checkedAt: number }[];
}

/** The newest record of each address, whichever host it is from. */
export function newestByAddress(records: readonly StageReadinessRecord[]): Map<string, StageReadinessRecord> {
  const newest = new Map<string, StageReadinessRecord>();
  for (const r of records) {
    const seen = newest.get(r.address);
    if (seen === undefined || r.eventId > seen.eventId) newest.set(r.address, r);
  }
  return newest;
}

/**
 * The preset's capsule stages and tracks, in preset order, whose newest record across
 * hosts is not ready. A record for another capsule than the one the preset binds there
 * says nothing about it and is passed over.
 */
export function unreadyAddresses(records: readonly StageReadinessRecord[], preset: Preset, projectDir: string): UnreadyAddress[] {
  const newest = newestByAddress(records);
  const labels = new Map<string, string>();
  for (const capsule of boundCapsules(preset, projectDir)) for (const at of capsule.addresses) labels.set(at.address, capsule.label);
  const out: UnreadyAddress[] = [];
  for (const stage of preset.stages) {
    const places = stage.work.kind === "tracks" ? stage.work.tracks.map((t) => ({ address: t.address, track: t.name })) : [{ address: stage.name, track: null }];
    for (const { address, track } of places) {
      const r = newest.get(address);
      if (r === undefined || r.verdict === "ready" || r.capsule !== labels.get(address)) continue;
      out.push({ address, stage: stage.name, track, capsule: r.capsule, host: r.host, verdict: r.verdict, checkedAt: r.at, errors: r.errors, reason: r.reason });
    }
  }
  return out;
}

/**
 * The causes of `unready`, in the order first met. Two errors are one cause when they come
 * from the same host with the same code and subject, or with no subject, the same code and
 * message: mur words a missing variable's message and fix per capsule. Nexus's own login
 * error adds its fix to the mur error it is about, and is a cause only without one.
 */
export function unreadyCauses(unready: readonly UnreadyAddress[]): UnreadyCause[] {
  const causes = new Map<string, UnreadyCause>();
  const add = (a: UnreadyAddress, e: { code: string | null; block: string | null; subject: string | null; message: string }, fix: string) => {
    const key = JSON.stringify([a.verdict, a.host, e.code, e.subject === null ? ["message", e.message] : ["subject", e.subject]]);
    let cause = causes.get(key);
    if (cause === undefined) {
      cause = { host: a.host, verdict: a.verdict, code: e.code, block: e.block, subject: e.subject, message: e.message, fixes: [], since: a.checkedAt, stages: [] };
      causes.set(key, cause);
    }
    cause.since = Math.min(cause.since, a.checkedAt);
    if (fix.trim() !== "" && !cause.fixes.includes(fix)) cause.fixes.push(fix);
    if (!cause.stages.some((s) => s.address === a.address)) {
      cause.stages.push({ address: a.address, stage: a.stage, track: a.track, capsule: a.capsule, checkedAt: a.checkedAt });
    }
  };
  for (const a of unready) {
    if (a.verdict === "unchecked") {
      add(a, { code: null, block: null, subject: null, message: a.reason ?? UNCHECKED_NO_REASON }, "");
      continue;
    }
    if (a.errors.length === 0) add(a, { code: null, block: null, subject: null, message: REFUSED_NO_ERROR }, "");
    const harness = harnessState(a.errors);
    for (const e of a.errors) add(a, e.code === NEXUS_LOGIN_MISSING && harness.kind !== "silent" ? harness.finding : e, e.fix);
  }
  return [...causes.values()];
}
