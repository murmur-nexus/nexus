// The catalog's blocks about what mur records beside the listing: a running door's
// token, capsules no conversation accounts for, and discarding a session. Split from
// sessionCatalog.test.ts so neither file nears the runner's per-file limit.
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { capsuleReachable, readMachineCapsules } from "../src/capsuleRegistry.js";
import {
  listUnrecordedCapsules,
  listResumableSessions,
  findResumableSession,
  discardSessionRecords,
} from "../src/sessionCatalog.js";
import {
  installMurStub,
  NO_COMMANDS_MAP,
  runningCapsule,
  servedWithout,
  type InstalledMurStub,
  type MurStubOptions,
} from "./support/murStub.js";
import { startFakeDoor } from "./support/fakeDoor.js";
import { formationId } from "./support/capsuleRecord.js";
import { buildCatalog, type CatalogFixture } from "./support/catalogFixture.js";

type Fixture = CatalogFixture;

let home: string | undefined;
let workdir: string | undefined;
let prevHome: string | undefined;
let mur: InstalledMurStub;

beforeEach(() => {
  prevHome = process.env.HOME;
  mur = installMurStub();
});

afterEach(() => {
  mur.restore();
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  for (const dir of [home, workdir]) if (dir) rmSync(dir, { recursive: true, force: true });
  home = undefined;
  workdir = undefined;
});

// `nested` are sessions filed under the second session root, `<workdir>/workdir`.
function build(record: string, sessions: Fixture[], nested: Fixture[] = []): string {
  ({ home, workdir } = buildCatalog(mur, record, sessions, nested));
  return workdir;
}


// S1: a capsule whose door requires a token. `mur ps --json` lists it and `mur token`
// gives its token, and the row keeps it, so the picker's reachability check — and the
// attach after it — present it.
describe("listResumableSessions — a door that requires a token", () => {
  const T = "mdt_s1_token_0123456789";

  async function buildAuthenticated(withToken: boolean) {
    const door = await startFakeDoor({ sessionId: "ses_auth", token: T });
    const dir = build("proj", [
      { id: "ses_auth", contextId: "ctx_auth", startedMs: 1000, messages: [{ role: "user", content: "hi" }] },
    ]);
    mur.setRunning([
      runningCapsule({
        session_id: "ses_auth",
        url: door.url.replace(/^http:\/\//, "").replace(/\/$/, ""),
        capsule_name: "proj",
        workdir: dir,
        records_dir: path.join(home!, "listed", "ses_auth"),
      }),
    ]);
    mur.setToken("ses_auth", withToken ? T : undefined);
    return { door, dir };
  }

  const bearerPosts = (door: Awaited<ReturnType<typeof startFakeDoor>>) =>
    door.requests.filter((r) => r.httpMethod === "POST" && r.authorization?.startsWith("Bearer "));

  test("the row's running record keeps its door token, and the door answers with it", async () => {
    const { door, dir } = await buildAuthenticated(true);
    try {
      const [row] = await listResumableSessions(dir);
      assert.equal(row?.sessionId, "ses_auth");
      assert.ok(row.running, "the row is marked running");
      assert.equal(row.running.doorToken, T);
      assert.equal(await capsuleReachable(row.running), true);
      assert.ok(
        door.requests.some(
          (r) => r.httpMethod === "POST" && r.rpcMethod === "GetExtendedAgentCard" && r.authorization === `Bearer ${T}`,
        ),
        "the door saw GetExtendedAgentCard with the token",
      );
      assert.ok(mur.calls().some((c) => c[0] === "token" && c[1] === "ses_auth"), "mur token was asked for ses_auth");
    } finally {
      await door.close();
    }
  });

  test("control: with no token from mur the door does not answer for the session", async () => {
    const { door, dir } = await buildAuthenticated(false);
    try {
      const [row] = await listResumableSessions(dir);
      assert.ok(row?.running, "the row is still marked running");
      assert.equal(row.running.doorToken, undefined);
      assert.equal(await capsuleReachable(row.running), false);
      assert.deepEqual(bearerPosts(door), []);
    } finally {
      await door.close();
    }
  });
});

describe("listUnrecordedCapsules", () => {
  function setRunning(capsules: Array<[id: string, startedAt: string]>): void {
    mur.setRunning(
      capsules.map(([id, startedAt]) =>
        runningCapsule({
          session_id: id,
          url: `localhost:${40000 + id.length}`,
          capsule_name: `cap-${id}`,
          capsule_version: "1.0.0",
          workdir: "/x",
          started_at: startedAt,
          records_dir: path.join(home!, "listed", id),
        }),
      ),
    );
  }

  test("S4: leaves out capsules a listed conversation accounts for, newest first", async () => {
    const dir = build("proj", [{ id: "ses_a", contextId: "ctx_a", startedMs: 1000, messages: [{ role: "user", content: "hi" }] }]);
    setRunning([
      ["ses_a", "2026-09-19T00:00:00Z"],
      ["ses_b", "2026-09-19T01:00:00Z"],
      ["ses_cc", "2026-09-19T02:00:00Z"],
    ]);
    assert.deepEqual((await listUnrecordedCapsules(dir)).map((r) => r.sessionId), ["ses_cc", "ses_b"]);
  });

  test("S4: with no conversations, every running capsule is unrecorded", async () => {
    const dir = build("proj", []);
    setRunning([["ses_b", "2026-09-19T01:00:00Z"]]);
    assert.deepEqual((await listUnrecordedCapsules(dir)).map((r) => r.sessionId), ["ses_b"]);
  });

  test("S3: formation members are never unrecorded, whether mur is asked here or the machine was read first", async () => {
    const dir = build("proj", []);
    const frm = formationId("a");
    mur.setRunning([
      runningCapsule({ session_id: "ses_work", formation_id: frm, formation_member: "worker", records_dir: path.join(home!, "listed", "ses_work") }),
      runningCapsule({ session_id: "ses_solo", capsule_name: "solo", records_dir: path.join(home!, "listed", "ses_solo") }),
      runningCapsule({ session_id: "ses_lead", formation_id: frm, formation_member: "lead", records_dir: path.join(home!, "listed", "ses_lead") }),
    ]);
    assert.deepEqual((await listUnrecordedCapsules(dir)).map((r) => r.sessionId), ["ses_solo"]);

    const machine = await readMachineCapsules();
    const before = mur.calls().length;
    assert.deepEqual((await listUnrecordedCapsules(dir, machine.capsules)).map((r) => r.sessionId), ["ses_solo"]);
    assert.ok(
      !mur.calls().slice(before).some((argv) => argv[0] === "ps"),
      "given the machine's capsules, it does not ask mur for them again",
    );
  });
});

// Undoing a launch nothing was said to: mur removes everything it kept for the
// session — its session directory in the work folder and its records directory —
// which is the last of what the window would otherwise leave.
describe("discardSessionRecords", () => {
  // Everything beside the discarded session that must survive it: another
  // session's records, the records group itself, and nexus's presentation history.
  function survivors(dir: string): string[] {
    return [
      path.join(home!, "listed", "ses_kept"),
      path.join(home!, "listed"),
      path.join(dir, ".murmur", "nexus-history"),
    ];
  }

  function buildWithNeighbours(): string {
    const dir = build("proj", [
      { id: "ses_gone", startedMs: 1000 },
      { id: "ses_kept", contextId: "ctx_kept", startedMs: 2000, messages: [{ role: "user", content: "hi" }] },
    ]);
    mkdirSync(path.join(dir, ".murmur", "ses_gone", "out"), { recursive: true });
    writeFileSync(path.join(dir, ".murmur", "ses_gone", "out", "result.txt"), "made\n");
    mur.setSessionDir(dir, "ses_gone", path.join(dir, ".murmur", "ses_gone"));
    mkdirSync(path.join(dir, ".murmur", "nexus-history"), { recursive: true });
    return dir;
  }

  test("S3a: asks mur to remove the session, and everything mur kept for it goes", () => {
    const dir = buildWithNeighbours();
    assert.ok(existsSync(path.join(home!, "listed", "ses_gone")));
    assert.ok(existsSync(path.join(dir, ".murmur", "ses_gone")));

    assert.equal(discardSessionRecords(dir, "ses_gone"), undefined);

    const rm = mur.calls().filter((argv) => argv[0] === "trace" && argv[1] === "rm");
    assert.deepEqual(rm, [["trace", "rm", "ses_gone", `--workdir=${dir}`, "--json"]]);
    assert.equal(existsSync(path.join(home!, "listed", "ses_gone")), false);
    assert.equal(existsSync(path.join(dir, ".murmur", "ses_gone")), false);
    for (const kept of survivors(dir)) assert.ok(existsSync(kept), `${kept} survives`);
  });

  test("S3b: a discarded conversation is no longer listed or found", async () => {
    const dir = build("proj", [
      { id: "ses_talked", contextId: "ctx_talked", startedMs: 1000, messages: [{ role: "user", content: "hi" }] },
    ]);
    assert.deepEqual((await listResumableSessions(dir)).map((s) => s.sessionId), ["ses_talked"]);

    discardSessionRecords(dir, "ses_talked");

    assert.deepEqual((await listResumableSessions(dir)).map((s) => s.sessionId), []);
    assert.equal(await findResumableSession(dir, "ses_talked"), undefined);
  });

  test("S3c: a name that is not a session id reaches nothing, however it is spelled", () => {
    const dir = buildWithNeighbours();

    for (const name of ["nexus-history", "..", ".", "", "ses_a/../..", "harness-projects", "session-abcdef0123456789"]) {
      assert.doesNotThrow(() => discardSessionRecords(dir, name), `discarding ${JSON.stringify(name)}`);
    }

    assert.ok(existsSync(path.join(home!, "listed", "ses_gone")));
    assert.ok(existsSync(path.join(dir, ".murmur", "ses_gone", "out", "result.txt")));
    for (const kept of survivors(dir)) assert.ok(existsSync(kept), `${kept} survives`);
    assert.deepEqual(mur.calls().filter((argv) => argv[1] === "rm"), [], "mur is never asked");
  });

  test("S3d: a session mur knows nothing of is not a failure", () => {
    const dir = build("proj", [{ id: "ses_kept", startedMs: 1000 }]);
    assert.equal(discardSessionRecords(dir, "ses_never"), undefined);
  });

  test("S7: a bad id is still silent, with nothing to tell the user", () => {
    const dir = buildWithNeighbours();
    assert.equal(discardSessionRecords(dir, "../x"), undefined);
  });

  function assertLeftInPlace(dir: string, lines: string[] | undefined, needles: string[], absent: string[] = []): void {
    assert.ok(lines, "discard says why the session stayed");
    const text = lines.join("\n");
    for (const needle of ["ses_gone", ...needles]) {
      assert.ok(text.includes(needle), `missing ${JSON.stringify(needle)} in:\n${text}`);
    }
    for (const needle of ["murBinary", "failed (binary:", ...absent]) {
      assert.ok(!text.includes(needle), `unexpected ${JSON.stringify(needle)} in:\n${text}`);
    }
    assert.ok(existsSync(path.join(home!, "listed", "ses_gone")), "the records stay where they are");
    assert.ok(existsSync(path.join(dir, ".murmur", "ses_gone", "out", "result.txt")), "so does the session directory");
  }

  const needs = "Nexus needs a mur that serves `mur trace rm --json` at schema 1.";

  for (const [name, opts, needles, absent, runsRm] of [
    [
      "a mur with no commands map",
      NO_COMMANDS_MAP,
      [
        " (mur_version nexus-stub), has no `commands` map in its `mur version --json`, so it does not say whether it serves `mur trace rm --json`.",
        needs,
        "$PATH nexus",
      ],
      [],
      false,
    ],
    [
      "a mur that does not list `trace rm --json`",
      { servedCommands: servedWithout("mur trace rm --json") },
      [" (mur_version nexus-stub), does not serve `mur trace rm --json`: its `mur version --json` does not list it.", needs, "$PATH nexus"],
      [],
      false,
    ],
    [
      "a mur that lists `trace rm --json` and exits 2",
      { commands: { "trace rm": { exit: 2, stderr: "error: unrecognized subcommand 'rm'\n\nUsage: mur trace <COMMAND>\n" } } },
      ["could not answer `mur trace rm --json` (exit 2).", "  error: unrecognized subcommand 'rm'"],
      [needs],
      true,
    ],
  ] as Array<[string, MurStubOptions, string[], string[], boolean]>) {
    test(`S7: ${name} leaves the session in place and says why`, () => {
      const dir = buildWithNeighbours();
      mur.restore();
      mur = installMurStub(opts);

      let lines: string[] | undefined;
      assert.doesNotThrow(() => {
        lines = discardSessionRecords(dir, "ses_gone");
      });
      assertLeftInPlace(dir, lines, [mur.bin, ...needles], absent);
      assert.equal(
        mur.calls().some((argv) => argv[0] === "trace" && argv[1] === "rm"),
        runsRm,
        JSON.stringify(mur.calls()),
      );
    });
  }

  test("S7: no mur on $PATH leaves the session in place and says why", () => {
    const dir = buildWithNeighbours();
    mur.restore();
    const empty = mkdtempSync(path.join(tmpdir(), "nexus-no-mur-"));
    const prevPath = process.env.PATH;
    process.env.PATH = empty;
    try {
      let lines: string[] | undefined;
      assert.doesNotThrow(() => {
        lines = discardSessionRecords(dir, "ses_gone");
      });
      assertLeftInPlace(dir, lines, [
        "There is no mur on $PATH.",
        "Nexus needs a mur whose `mur version --json` lists the commands nexus runs.",
        "$PATH nexus",
      ]);
    } finally {
      process.env.PATH = prevPath;
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
