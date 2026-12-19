// resolveResume on a mur that cannot list this project's sessions — none on $PATH,
// one without the commands nexus runs, or one that refuses a root's listing. Split
// from sessionResolution.test.ts so neither file nears the runner's per-file limit.
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { resolveResume, loadPickedSession, formatRemoteNoHistory } from "../src/resumeResolution.js";
import type { ResumableSession } from "../src/sessionCatalog.js";
import {
  installMurStub,
  NO_COMMANDS_MAP,
  servedWithout,
  type InstalledMurStub,
  type MurStubOptions,
} from "./support/murStub.js";
import { makeFixture as makeResolutionFixture, type FixtureSession } from "./support/resolutionFixture.js";

// ── Fixture helpers ───────────────────────────────────────────────────────────

function makeFixture(record: string, sessions: FixtureSession[]): { home: string; workdir: string } {
  return makeResolutionFixture(mur, record, sessions);
}

let prevHome: string | undefined;
let cleanupDirs: string[] = [];
let mur: InstalledMurStub;

beforeEach(() => {
  prevHome = process.env.HOME;
  mur = installMurStub();
});

afterEach(() => {
  mur.restore();
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
  cleanupDirs = [];
});

function useFixture(record: string, sessions: FixtureSession[]): string {
  const { home, workdir } = makeFixture(record, sessions);
  cleanupDirs.push(home, workdir);
  return workdir;
}

// ── A mur that cannot list ───────────────────────────────────────────────────

describe("resolveResume when the mur on $PATH cannot list sessions", () => {
  // Each test swaps the file's stub for the `mur` it is about before building the
  // fixture, so the fixture lands in that stub; the no-mur cases point $PATH at an
  // empty directory afterwards. The file's afterEach restores whichever stub is
  // current, which puts $PATH back.
  let emptyDir: string;

  beforeEach(() => {
    emptyDir = mkdtempSync(path.join(tmpdir(), "nexus-no-mur-"));
    cleanupDirs.push(emptyDir);
  });

  function swap(opts: MurStubOptions): InstalledMurStub {
    mur.restore();
    mur = installMurStub(opts);
    return mur;
  }

  function fixture(): string {
    return useFixture("proj", [
      { id: "ses_a", contextId: "ctx_a", createdMs: 1000, messages: [{ role: "user", content: "hi" }] },
    ]);
  }

  const REFUSED_LISTING: MurStubOptions = {
    commands: { "trace list": { exit: 1, stderr: "error[E-TRC-001]: cannot read the records group\n  hint: second line\n" } },
  };

  const commands: Array<{ args: { continueFlag: boolean; resumeId?: string }; rerun: string }> = [
    { args: { continueFlag: false, resumeId: "ses_x" }, rerun: "nexus --resume ses_x" },
    { args: { continueFlag: false, resumeId: "" }, rerun: "nexus --resume" },
    { args: { continueFlag: true }, rerun: "nexus --continue" },
  ];

  function assertNexusMessage(message: string, needles: string[], absent: string[] = []): void {
    for (const needle of needles) {
      assert.ok(message.includes(needle), `missing ${JSON.stringify(needle)} in:\n${message}`);
    }
    for (const needle of ["murBinary", "failed (binary:", ...absent]) {
      assert.ok(!message.includes(needle), `unexpected ${JSON.stringify(needle)} in:\n${message}`);
    }
    for (const line of message.split("\n")) assert.ok(!/^\s+at /.test(line), line);
  }

  const noMurNeedles = ["Nexus needs a mur whose `mur version --json` lists the commands nexus runs.", "$PATH"];

  for (const { args, rerun } of commands) {
    // The picker reads the machine's capsules (`mur ps --json`) before this project's
    // sessions, so that is the first command it needs; the others list sessions first.
    const picker = rerun === "nexus --resume";
    const first = picker ? "mur ps --json" : "mur trace list --json";
    test(`S3: ${rerun} on a mur with no commands map is nexus's error, not a rejection`, async () => {
      const bare = swap(NO_COMMANDS_MAP);
      const workdir = fixture();
      const outcome = await resolveResume({ ...args, workdir });
      assert.equal(outcome.kind, "error");
      if (outcome.kind !== "error") return;
      assertNexusMessage(outcome.message, [
        `The mur on $PATH, ${bare.bin} (mur_version nexus-stub), has no \`commands\` map in its \`mur version --json\`, so it does not say whether it serves \`${first}\`.`,
        `Nexus needs a mur that serves \`${first}\` at schema 1.`,
        `$PATH ${rerun}`,
      ]);
      assert.deepEqual(bare.calls(), [["version", "--json"]], "nothing runs past the report");
    });

    // A session is found by its listing and its conversation, so both are checked before
    // either runs; the picker needs `ps --json` first.
    const lacking = picker ? "mur ps --json" : "mur conversation show --json";
    test(`S3: ${rerun} on a mur that does not list \`${lacking.slice("mur ".length)}\` is nexus's error, not a rejection`, async () => {
      const partial = swap({ servedCommands: servedWithout(lacking) });
      const workdir = fixture();
      const outcome = await resolveResume({ ...args, workdir });
      assert.equal(outcome.kind, "error");
      if (outcome.kind !== "error") return;
      assertNexusMessage(outcome.message, [
        `The mur on $PATH, ${partial.bin} (mur_version nexus-stub), does not serve \`${lacking}\`: its \`mur version --json\` does not list it.`,
        `Nexus needs a mur that serves \`${lacking}\` at schema 1.`,
        `$PATH ${rerun}`,
      ]);
      assert.deepEqual(partial.calls(), [["version", "--json"]], "neither the listing nor the missing command runs");
    });

    test(`S4: ${rerun} with no mur on $PATH is nexus's error, not a rejection`, async () => {
      const workdir = fixture();
      process.env.PATH = emptyDir;
      const outcome = await resolveResume({ ...args, workdir });
      assert.equal(outcome.kind, "error");
      if (outcome.kind !== "error") return;
      assertNexusMessage(outcome.message, ["There is no mur on $PATH.", ...noMurNeedles, rerun]);
    });

    test(`${rerun} on a mur that refuses the listing names its code and first line, and nothing more`, async () => {
      const refusing = swap(REFUSED_LISTING);
      const workdir = fixture();
      const outcome = await resolveResume({ ...args, workdir });
      assert.equal(outcome.kind, "error");
      if (outcome.kind !== "error") return;
      assertNexusMessage(
        outcome.message,
        [
          `${rerun} needs this project's sessions, and cannot list them.`,
          refusing.bin,
          "exit 1",
          "E-TRC-001",
          "error[E-TRC-001]: cannot read the records group",
        ],
        ["hint: second line"],
      );
    });
  }

  test("the picked row on a mur that refuses to show its conversation is nexus's error, not a rejection", async () => {
    swap({
      commands: {
        "conversation show": { exit: 1, stderr: "error[E-CNV-002]: context ctx_a is in more than one record\n  hint: pass --record\n" },
      },
    });
    const workdir = fixture();
    const row: ResumableSession = {
      sessionId: "ses_a",
      sessionIds: ["ses_a"],
      contextId: "ctx_a",
      createdAt: new Date(1000),
      firstPrompt: "hi",
      messageCount: 1,
      heldBy: "record",
      workdir,
    };
    const outcome = await loadPickedSession(row);
    assert.equal(outcome.kind, "error");
    if (outcome.kind !== "error") return;
    assertNexusMessage(
      outcome.message,
      ["nexus --resume", "E-CNV-002", "error[E-CNV-002]: context ctx_a is in more than one record"],
      ["hint: pass --record"],
    );
  });

  const remote = (async () => ({
    ok: true,
    json: async () => ({ session_id: "ses_remote" }),
  })) as unknown as typeof fetch;

  test("S5: --url still connects, its warning saying why there is no history", async () => {
    const bare = swap(NO_COMMANDS_MAP);
    const workdir = fixture();
    const outcome = await resolveResume({ continueFlag: false, url: "http://127.0.0.1:9", workdir, fetchImpl: remote });
    assert.equal(outcome.kind, "remoteNoHistory");
    if (outcome.kind !== "remoteNoHistory") return;
    assert.equal(outcome.sessionId, "ses_remote");
    assert.equal(outcome.url, "http://127.0.0.1:9");
    assert.ok(outcome.catalogRefusal);
    assert.ok(outcome.catalogRefusal.includes(`${bare.bin} (mur_version nexus-stub)`), outcome.catalogRefusal);
    assert.ok(outcome.catalogRefusal.includes("has no `commands` map"), outcome.catalogRefusal);
    assert.ok(outcome.catalogRefusal.includes("nexus --url http://127.0.0.1:9"), outcome.catalogRefusal);
    assert.ok(!outcome.catalogRefusal.includes("murBinary"), outcome.catalogRefusal);

    const warning = formatRemoteNoHistory(outcome);
    assert.ok(warning.includes("ses_remote"), warning);
    assert.ok(warning.includes("without conversation history"), warning);
    assert.ok(warning.includes(outcome.catalogRefusal), warning);
  });

  test("S5: --url with no mur on $PATH connects, saying there is none", async () => {
    const workdir = fixture();
    process.env.PATH = emptyDir;
    const outcome = await resolveResume({ continueFlag: false, url: "http://127.0.0.1:9", workdir, fetchImpl: remote });
    assert.equal(outcome.kind, "remoteNoHistory");
    if (outcome.kind !== "remoteNoHistory") return;
    assert.ok(outcome.catalogRefusal?.includes("There is no mur on $PATH."), outcome.catalogRefusal);
  });

  test("--url on a mur that refuses the listing connects, its warning carrying the refusal", async () => {
    const refusing = swap(REFUSED_LISTING);
    const workdir = fixture();
    const outcome = await resolveResume({ continueFlag: false, url: "http://127.0.0.1:9", workdir, fetchImpl: remote });
    assert.equal(outcome.kind, "remoteNoHistory");
    if (outcome.kind !== "remoteNoHistory") return;
    assert.ok(outcome.catalogRefusal?.includes("E-TRC-001"), outcome.catalogRefusal);
    assert.ok(!outcome.catalogRefusal?.includes("hint: second line"), outcome.catalogRefusal);
    const listings = refusing.calls().filter((argv) => argv[0] === "trace" && argv[1] === "list");
    assert.deepEqual(listings, [["trace", "list", `--workdir=${workdir}`, "--json"]]);
  });

  // S12b: only the second root refuses. The project folder's own listing is good, but
  // the listing is one answer: it fails whole, and the good root's session shows nowhere.
  describe("S12b: when only <dir>/workdir refuses the listing", () => {
    const NESTED_REFUSAL = "error[E-TRC-001]: cannot read the records group\n  hint: second line\n";
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);

    function nestedRefusing(): string {
      swap({});
      const workdir = fixture();
      mur.setListingRefusal(path.join(workdir, "workdir"), NESTED_REFUSAL);
      return workdir;
    }

    beforeEach(() => {
      unhandled.length = 0;
      process.on("unhandledRejection", onUnhandled);
    });
    afterEach(() => {
      process.off("unhandledRejection", onUnhandled);
    });

    for (const { args, rerun } of commands) {
      test(`S12b: ${rerun} is nexus's error naming the rerun, and ses_a is in no outcome`, async () => {
        const workdir = nestedRefusing();
        const outcome = await resolveResume({ ...args, workdir });
        assert.equal(outcome.kind, "error");
        if (outcome.kind !== "error") return;
        assertNexusMessage(
          outcome.message,
          [`${rerun} needs this project's sessions, and cannot list them.`, "exit 1", "E-TRC-001"],
          ["hint: second line", "ses_a"],
        );
        const listed = mur.calls().filter((argv) => argv[0] === "trace" && argv[1] === "list");
        assert.ok(listed.some((argv) => argv.includes(`--workdir=${path.join(workdir, "workdir")}`)), "the second root was asked");
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(unhandled, []);
      });
    }

    test("S12b: --url connects with no history, its warning carrying the refusal, even for ses_a's own capsule", async () => {
      const workdir = nestedRefusing();
      const ownCapsule = (async () => ({
        ok: true,
        json: async () => ({ session_id: "ses_a" }),
      })) as unknown as typeof fetch;
      const outcome = await resolveResume({ continueFlag: false, url: "http://127.0.0.1:9", workdir, fetchImpl: ownCapsule });
      assert.equal(outcome.kind, "remoteNoHistory");
      if (outcome.kind !== "remoteNoHistory") return;
      assert.ok(outcome.catalogRefusal?.includes("E-TRC-001"), outcome.catalogRefusal);
      assert.ok(!outcome.catalogRefusal?.includes("hint: second line"), outcome.catalogRefusal);
      assert.ok(!("session" in outcome), "no catalog row reaches the outcome");
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(unhandled, []);
    });
  });

  test("S5: the warning for a session with no record is the one nexus always gave", () => {
    assert.equal(
      formatRemoteNoHistory({ sessionId: "ses_a", url: "http://h:1" }),
      "The capsule at http://h:1 answers for session ses_a, but this project has no local record of it — " +
        "connecting without conversation history.",
    );
  });

  test("S5: a refused probe resolves to none without running mur", async () => {
    const bare = swap(NO_COMMANDS_MAP);
    const workdir = fixture();
    const refuses = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const outcome = await resolveResume({ continueFlag: false, url: "http://127.0.0.1:9", workdir, fetchImpl: refuses });
    assert.deepEqual(outcome, { kind: "none" });
    assert.deepEqual(bare.calls(), []);
  });

  test("S6: a plain launch never asks mur for the list", async () => {
    const bare = swap(NO_COMMANDS_MAP);
    const workdir = fixture();
    const outcome = await resolveResume({ continueFlag: false, workdir });
    assert.deepEqual(outcome, { kind: "none" });
    assert.deepEqual(bare.calls(), [], "no mur command at all, the report and the listing included");
  });
});
