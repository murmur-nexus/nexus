// How `nexus attach <session>` reads a name: the rules of `mur watch`.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { inMurOrder, resolveCapsuleAddress, type AddressResult } from "../src/capsuleAddress.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";

const id = (tail: string) => "ses_" + tail.padStart(32, "0");
const OLD = capsuleRecord({ sessionId: id("1abcd") });
const MEMBER = capsuleRecord({ sessionId: id("2beef"), formationId: formationId("a"), formationMember: "worker" });
const NEW = capsuleRecord({ sessionId: id("3abcd") });
// The order of `readMachineCapsules`' map: members first.
const ALL = [MEMBER, OLD, NEW];

const found = (result: AddressResult) => {
  assert.equal(result.kind, "found", result.kind === "refused" ? result.message : "");
  return result.kind === "found" ? result.record : undefined;
};
const refused = (result: AddressResult) => {
  assert.equal(result.kind, "refused");
  return result.kind === "refused"
    ? { message: result.message, candidates: result.candidates.map((r) => r.sessionId) }
    : undefined;
};

describe("S3: a name resolves as mur watch reads it", () => {
  test("S3: mur's order is session id descending, whatever order the records come in", () => {
    assert.deepEqual(inMurOrder(ALL), [NEW, MEMBER, OLD]);
  });

  test("S3: @N counts over every running capsule, team members included", () => {
    assert.equal(found(resolveCapsuleAddress("@1", ALL)), NEW);
    assert.equal(found(resolveCapsuleAddress("@2", ALL)), MEMBER);
    assert.equal(found(resolveCapsuleAddress("@3", ALL)), OLD);
  });

  test("S3: a full id, and a suffix of 4 or more characters in any case", () => {
    assert.equal(found(resolveCapsuleAddress(OLD.sessionId, ALL)), OLD);
    assert.equal(found(resolveCapsuleAddress("beef", ALL)), MEMBER);
    assert.equal(found(resolveCapsuleAddress("BEEF", ALL)), MEMBER);
    assert.equal(found(resolveCapsuleAddress("3abcd", ALL)), NEW);
  });
});

describe("S4: what names no one capsule is refused", () => {
  test("S4: a path, a host:port and a trace file are not session names", () => {
    for (const address of ["127.0.0.1:40551", "a/b", "trace.jsonl"]) {
      assert.deepEqual(refused(resolveCapsuleAddress(address, ALL)), {
        message: `'${address}' is not a session name: use @1, a ses_ id, or its last 4 or more characters`,
        candidates: [],
      });
    }
  });

  test("S4: @ with no whole number of 1 or more", () => {
    for (const address of ["@", "@0", "@-1", "@1.5", "@one"]) {
      assert.deepEqual(refused(resolveCapsuleAddress(address, ALL)), {
        message: `'${address}' is not an ordinal: use @1, @2, …`,
        candidates: [],
      });
    }
  });

  test("S4: fewer than 4 characters", () => {
    assert.deepEqual(refused(resolveCapsuleAddress("bcd", ALL)), {
      message: "'bcd' is too short to name a session: give at least its last 4 characters",
      candidates: [],
    });
  });

  test("S4: a suffix two capsules share lists the two", () => {
    assert.deepEqual(refused(resolveCapsuleAddress("abcd", ALL)), {
      message: "'abcd' matches 2 running capsules: give more characters",
      candidates: [NEW.sessionId, OLD.sessionId],
    });
  });

  test("S4: a name matching nothing lists every standalone capsule", () => {
    for (const address of ["zzzz", "@99", id("ffff")]) {
      assert.deepEqual(refused(resolveCapsuleAddress(address, ALL)), {
        message: `'${address}' names no running capsule`,
        candidates: [NEW.sessionId, OLD.sessionId],
      });
    }
  });

  test("S4: nothing running", () => {
    for (const address of ["@1", "abcd"]) {
      assert.deepEqual(refused(resolveCapsuleAddress(address, [])), {
        message: "No capsule is running on this machine.",
        candidates: [],
      });
    }
  });
});
