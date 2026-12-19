// A `CapsuleRecord` built by hand, for tests that need one without asking a `mur` stub.
import assert from "node:assert/strict";
import type { CapsuleRecord } from "../../src/capsuleRegistry.js";
import { FORMATION_ID_PATTERN } from "../../src/formationView.js";

/** A team id of `fill` repeated: `formationId("a")` is `frm_` and 32 `a`s. */
export function formationId(fill: string): string {
  const id = "frm_" + fill.repeat(32 / fill.length);
  assert.match(id, FORMATION_ID_PATTERN);
  return id;
}

/**
 * A running record with every required field set; `overrides` replace any of them.
 * `doorToken`, when given, is defined non-enumerable, exactly as murmur-sdk-ts defines
 * it on a listed record, so spreading or printing the record drops it.
 */
export function capsuleRecord(
  overrides?: Partial<CapsuleRecord> & { url?: string },
): CapsuleRecord & { readonly url: string };
/** With `url: null`: a record `mur ps` lists with no door. */
export function capsuleRecord(overrides: Partial<CapsuleRecord>): CapsuleRecord;
export function capsuleRecord(overrides: Partial<CapsuleRecord> = {}): CapsuleRecord {
  const { doorToken, ...rest } = overrides;
  const sessionId = rest.sessionId ?? "ses_abc";
  const record: CapsuleRecord = {
    sessionId,
    url: "127.0.0.1:40551",
    pid: 1,
    processStart: "1",
    capsuleName: "demo",
    capsuleVersion: "0.1.0",
    workdir: "/tmp/demo",
    outlivesLauncher: true,
    startedAt: "2026-01-01T00:00:00Z",
    status: "running",
    recordsDir: `/nowhere/${sessionId}`,
    formationEntry: false,
    ...rest,
  };
  if (doorToken !== undefined) {
    Object.defineProperty(record, "doorToken", { value: doorToken, enumerable: false, writable: false, configurable: false });
  }
  return record;
}
