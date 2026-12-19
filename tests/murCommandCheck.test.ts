// Every surface that runs `mur` through murmur-sdk-ts words a `mur` without a `commands`
// map the same way: murCannotListLines for the first command of the SDK call, with the
// surface's own rerun, after nothing but `mur version --json` has run. Each case installs
// a fresh stub, because the SDK keeps a found map per binary path.
//
// App's launch, which the stream harness mocks, is pinned in App.murCommandCheck.test.ts.
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { MurCommandNotServedError, type MurCommand } from "murmur-sdk-ts";

import { recordDoorToken } from "../src/capsuleRegistry.js";
import { firstRunMurRefusal } from "../src/firstRunMur.js";
import { resolveFormation } from "../src/formationView.js";
import { murCannotListLines } from "../src/murCannotList.js";
import { stopAndRelist } from "../src/pickerStop.js";
import { resolveResume } from "../src/resumeResolution.js";
import { discardSessionRecords, type ResumableSession } from "../src/sessionCatalog.js";
import { startFakeDoor } from "./support/fakeDoor.js";
import { installMurStub, NO_COMMANDS_MAP, servedWithout, type InstalledMurStub } from "./support/murStub.js";

let stub: InstalledMurStub;
let scratch: string[] = [];
let workdir: string;
let prevHome: string | undefined;

beforeEach(() => {
  prevHome = process.env.HOME;
  const home = mkdtempSync(path.join(tmpdir(), "nexus-murcheck-home-"));
  workdir = mkdtempSync(path.join(tmpdir(), "nexus-murcheck-work-"));
  scratch.push(home, workdir);
  process.env.HOME = home;
  stub = installMurStub({ ...NO_COMMANDS_MAP, murVersion: "nexus-stub" });
});

afterEach(() => {
  stub.restore();
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** What nexus says for this stub, lacking a map, when the SDK checks `command` first. */
function expected(command: MurCommand, rerun: string): string[] {
  const lines = murCannotListLines(
    new MurCommandNotServedError(stub.bin, "$PATH", command, "no-commands-map", { murVersion: "nexus-stub" }),
    rerun,
  );
  assert.ok(lines);
  return lines;
}

function assertSaid(text: string, command: MurCommand, rerun: string): void {
  const lines = expected(command, rerun);
  assert.ok(text.includes(lines.join("\n")), `missing, in order:\n${lines.join("\n")}\nin:\n${text}`);
  assert.ok(!text.includes("murBinary"), text);
}

function assertOnlyVersionAsked(): void {
  assert.deepEqual(stub.calls(), [["version", "--json"]]);
}

describe("a mur with no commands map, on every surface", () => {
  test("a first run: `mur run --json`, rerun nexus", () => {
    assert.deepEqual(firstRunMurRefusal(), expected("mur run --json", "nexus"));
    assertOnlyVersionAsked();
  });

  test("--resume <id>: `mur trace list --json`", async () => {
    const outcome = await resolveResume({ continueFlag: false, resumeId: "ses_x", workdir });
    assert.equal(outcome.kind, "error");
    if (outcome.kind !== "error") return;
    assertSaid(outcome.message, "mur trace list --json", "nexus --resume ses_x");
    assertOnlyVersionAsked();
  });

  test("--continue: `mur trace list --json`", async () => {
    const outcome = await resolveResume({ continueFlag: true, workdir });
    assert.equal(outcome.kind, "error");
    if (outcome.kind !== "error") return;
    assertSaid(outcome.message, "mur trace list --json", "nexus --continue");
    assertOnlyVersionAsked();
  });

  test("the picker: `mur ps --json`, rerun nexus --resume", async () => {
    const outcome = await resolveResume({ continueFlag: false, resumeId: "", workdir });
    assert.equal(outcome.kind, "error");
    if (outcome.kind !== "error") return;
    assertSaid(outcome.message, "mur ps --json", "nexus --resume");
    assertOnlyVersionAsked();
  });

  test("the picker's x, re-listing: `mur trace list --json`, rerun nexus --resume", async (t) => {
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
    const written: string[] = [];
    t.mock.method(process.stderr, "write", ((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as never);
    const exit = t.mock.method(process, "exit", (() => undefined) as never);

    await stopAndRelist(workdir, row, { stop: () => {} });

    assertSaid(written.join(""), "mur trace list --json", "nexus --resume");
    assert.equal(exit.mock.calls[0]?.arguments[0], 1);
    assertOnlyVersionAsked();
  });

  test("discarding an empty window's session: `mur trace rm --json`, rerun nexus", async () => {
    const lines = await discardSessionRecords(workdir, "ses_x");
    assert.deepEqual(lines, ["Left session ses_x in place: mur did not remove it.", ...expected("mur trace rm --json", "nexus")]);
    assertOnlyVersionAsked();
  });

  test("the launch's door-token lookup: `mur ps --json`, rerun nexus", async () => {
    assert.deepEqual(await recordDoorToken("ses_x"), { kind: "cannot-list", lines: expected("mur ps --json", "nexus") });
    assertOnlyVersionAsked();
  });

  test("--url history: `mur trace list --json`, rerun nexus --url <url>", async () => {
    const door = await startFakeDoor({ sessionId: "ses_x" });
    try {
      const outcome = await resolveResume({ continueFlag: false, url: door.url, workdir });
      assert.equal(outcome.kind, "remoteNoHistory");
      if (outcome.kind !== "remoteNoHistory") return;
      assert.equal(outcome.catalogRefusal, expected("mur trace list --json", `nexus --url ${door.url}`).join("\n"));
      assertOnlyVersionAsked();
    } finally {
      await door.close();
    }
  });

  test("--formation: `mur ps --json`, rerun nexus --formation <id>", async () => {
    const frm = "frm_" + "0".repeat(32);
    const outcome = await resolveFormation(frm);
    assert.equal(outcome.kind, "error");
    if (outcome.kind !== "error") return;
    assertSaid(outcome.message, "mur ps --json", `nexus --formation ${frm}`);
    assertOnlyVersionAsked();
  });
});

describe("a mur whose map leaves a command out", () => {
  test("discard reports `mur trace rm --json` as not served, and never runs it", async () => {
    const without = installMurStub({ servedCommands: servedWithout("mur trace rm --json") });
    try {
      const lines = await discardSessionRecords(workdir, "ses_x");
      const notServed = murCannotListLines(
        new MurCommandNotServedError(without.bin, "$PATH", "mur trace rm --json", "not-in-map", { murVersion: "nexus-stub" }),
        "nexus",
      );
      assert.deepEqual(lines, ["Left session ses_x in place: mur did not remove it.", ...(notServed ?? [])]);
      assert.equal(
        lines?.[1],
        `The mur on $PATH, ${without.bin} (mur_version nexus-stub), does not serve \`mur trace rm --json\`: its \`mur version --json\` does not list it.`,
      );
      assert.ok(!without.calls().some((argv) => argv[0] === "trace" && argv[1] === "rm"), JSON.stringify(without.calls()));
    } finally {
      without.restore();
    }
  });
});
