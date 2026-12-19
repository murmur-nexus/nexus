import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";

import { listResumableSessions, findResumableSession, mergeRootListings, sessionRoots } from "../src/sessionCatalog.js";
import type { GroupedSession } from "murmur-sdk-ts";
import { installMurStub, shownConversation, type InstalledMurStub } from "./support/murStub.js";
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

describe("listResumableSessions", () => {
  test("one row per session, newest first, each carrying the conversation its trace names", async () => {
    const dir = build("proj", [
      { id: "ses_a", contextId: "ctx_a", startedMs: 1000, messages: [{ role: "user", content: "first" }] },
      { id: "ses_c", contextId: "ctx_c", startedMs: 3000, messages: [{ role: "user", content: "third" }] },
      { id: "ses_b", contextId: "ctx_b", startedMs: 2000, messages: [{ role: "user", content: "second" }] },
    ]);

    const sessions = await listResumableSessions(dir);
    assert.deepEqual(sessions.map((s) => s.sessionId), ["ses_c", "ses_b", "ses_a"]);
    assert.deepEqual(sessions.map((s) => s.contextId), ["ctx_c", "ctx_b", "ctx_a"]);
    // Ordered by when the run started, which is not the order the directory lists.
    assert.equal(sessions[0].createdAt?.getTime(), 3000);
  });

  test("carries the first prompt and message count, for telling one row from another", async () => {
    const dir = build("proj", [
      {
        id: "ses_a",
        contextId: "ctx_a",
        startedMs: 1000,
        messages: [
          { role: "user", content: "<untrusted-content source=task:event>\nwhat do you see\n</untrusted-content>" },
          { role: "assistant", content: "a python project" },
          { role: "tool", content: "$ ls" },
        ],
      },
    ]);

    const [session] = await listResumableSessions(dir);
    assert.equal(session.firstPrompt, "what do you see");
    assert.equal(session.messageCount, 3);
  });

  test("a session that ran no task is not a row: it minted no context and recorded nothing", async () => {
    const dir = build("proj", [
      { id: "ses_quiet", startedMs: 2000 },
      { id: "ses_talked", contextId: "ctx_talked", startedMs: 1000, messages: [{ role: "user", content: "hi" }] },
    ]);

    assert.deepEqual((await listResumableSessions(dir)).map((s) => s.sessionId), ["ses_talked"]);
  });

  test("a session whose record is gone is not a row either", async () => {
    const dir = build("proj", [
      { id: "ses_deleted", contextId: "ctx_deleted", startedMs: 2000, omitRecord: true },
      { id: "ses_kept", contextId: "ctx_kept", startedMs: 1000, messages: [{ role: "user", content: "hi" }] },
    ]);

    assert.deepEqual((await listResumableSessions(dir)).map((s) => s.sessionId), ["ses_kept"]);
  });

  // The capsules nexus generates run `inference.transport: process`, where the
  // harness owns the conversation and murmur writes no conversation.jsonl at all.
  // Every one of those was missing from the list until the saved turns stood in.
  test("a conversation murmur keeps no record of is a row, built from the saved turns", async () => {
    const dir = build("proj", [
      {
        id: "ses_process",
        contextId: "ctx_process",
        startedMs: 3000,
        omitRecord: true,
        harnessSession: "sess-1",
        history: ["remember my favourite colour", "what is it?"],
      },
    ]);

    const [row] = await listResumableSessions(dir);
    assert.equal(row.sessionId, "ses_process");
    assert.equal(row.contextId, "ctx_process");
    assert.equal(row.firstPrompt, "remember my favourite colour");
    // One user message and one agent message per saved turn.
    assert.equal(row.messageCount, 4);
  });

  test("a conversation this window never saw is still a row, with no prompt to show", async () => {
    const dir = build("proj", [
      { id: "ses_elsewhere", contextId: "ctx_elsewhere", startedMs: 3000, omitRecord: true, harnessSession: "sess-1" },
    ]);

    const [row] = await listResumableSessions(dir);
    assert.equal(row.sessionId, "ses_elsewhere");
    assert.equal(row.firstPrompt, undefined);
    assert.equal(row.messageCount, 0);
  });

  test("a conversation with a record keeps the record's row and is not listed twice", async () => {
    const dir = build("proj", [
      {
        id: "ses_both",
        contextId: "ctx_both",
        startedMs: 1000,
        messages: [{ role: "user", content: "from the record" }],
        harnessSession: "sess-1",
        history: ["from the saved turns"],
      },
    ]);

    const rows = await listResumableSessions(dir);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].firstPrompt, "from the record");
  });

  test("recorded and unrecorded conversations share one ordering, newest first", async () => {
    const dir = build("proj", [
      { id: "ses_olderRecorded", contextId: "ctx_a", startedMs: 1000, messages: [{ role: "user", content: "hi" }] },
      { id: "ses_newerProcess", contextId: "ctx_b", startedMs: 5000, omitRecord: true, harnessSession: "sess-1", history: ["later"] },
      { id: "ses_middleRecorded", contextId: "ctx_c", startedMs: 3000, messages: [{ role: "user", content: "mid" }] },
    ]);

    assert.deepEqual(
      (await listResumableSessions(dir)).map((s) => s.sessionId),
      ["ses_newerProcess", "ses_middleRecorded", "ses_olderRecorded"],
    );
  });

  test("runs of one conversation collapse into a row named by the run that started it", async () => {
    const dir = build("proj", [
      { id: "ses_first", contextId: "ctx_poem", startedMs: 1000, messages: [{ role: "user", content: "write a poem" }] },
      // Resumed: same conversation, so the record is written once and shared.
      { id: "ses_second", contextId: "ctx_poem", startedMs: 5000, omitRecord: true },
      { id: "ses_third", contextId: "ctx_poem", startedMs: 9000, omitRecord: true },
    ]);

    const sessions = await listResumableSessions(dir);
    assert.equal(sessions.length, 1, "one conversation, one row");
    assert.equal(sessions[0].sessionId, "ses_first", "named by the run that started it");
    assert.deepEqual(sessions[0].sessionIds, ["ses_third", "ses_second", "ses_first"], "newest run first");
  });

  test("continuing a conversation moves it to the top, ahead of one started later", async () => {
    const dir = build("proj", [
      { id: "ses_old", contextId: "ctx_old", startedMs: 1000, messages: [{ role: "user", content: "the old one" }] },
      { id: "ses_newer", contextId: "ctx_newer", startedMs: 4000, messages: [{ role: "user", content: "started later" }] },
      // A second run of the older conversation, more recent than either first run.
      { id: "ses_oldAgain", contextId: "ctx_old", startedMs: 7000, omitRecord: true },
    ]);

    const sessions = await listResumableSessions(dir);
    assert.deepEqual(sessions.map((s) => s.sessionId), ["ses_old", "ses_newer"]);
    assert.equal(sessions[0].createdAt?.getTime(), 7000, "aged by its most recent run, not its first");
  });

  // The layout an older `mur` wrote, with the trace in the work folder.
  // Nothing reads it there any more, so the conversation is not resumable.
  test("S2: a session whose trace is only under <workdir>/.murmur/ is not listed or found", async () => {
    const dir = build("proj", []);
    const legacy = path.join(dir, ".murmur", "ses_old");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(
      path.join(legacy, "trace.jsonl"),
      [
        JSON.stringify({ event_type: "session_start", session_id: "ses_old", timestamp: 1000 }),
        JSON.stringify({ event_type: "task_start", session_id: "ses_old", context_id: "ctx_old" }),
        JSON.stringify({ event_type: "task_end", session_id: "ses_old" }),
      ].join("\n") + "\n",
    );
    // mur still holds the conversation; only the listing decides what is a row.
    mur.setConversation("ctx_old", shownConversation("ctx_old", { createdMs: 1000, messages: [{ role: "user", content: "hi" }] }));

    assert.deepEqual(await listResumableSessions(dir), []);
    assert.equal(await findResumableSession(dir, "ses_old"), undefined);
  });

  test("a project that has never been run lists nothing rather than failing", async () => {
    const dir = build("proj", []);
    assert.deepEqual(await listResumableSessions(dir), []);
  });
});

describe("findResumableSession", () => {
  test("matches a session id and the context id it holds, and nothing else", async () => {
    const dir = build("proj", [
      { id: "ses_a", contextId: "ctx_a", startedMs: 1000, messages: [{ role: "user", content: "hi" }] },
    ]);

    assert.equal((await findResumableSession(dir, "ses_a"))?.sessionId, "ses_a");
    assert.equal((await findResumableSession(dir, "ctx_a"))?.sessionId, "ses_a");
    assert.equal(await findResumableSession(dir, "ses_"), undefined);
    assert.equal(await findResumableSession(dir, "ses_b"), undefined);
  });

  test("resolves a conversation murmur keeps no record of, by session id and by context id", async () => {
    const dir = build("proj", [
      { id: "ses_process", contextId: "ctx_process", startedMs: 3000, omitRecord: true, harnessSession: "sess-1", history: ["hello"] },
    ]);

    assert.equal((await findResumableSession(dir, "ses_process"))?.contextId, "ctx_process");
    assert.equal((await findResumableSession(dir, "ctx_process"))?.sessionId, "ses_process");
    assert.equal(await findResumableSession(dir, "ses_nothing"), undefined);
  });

  test("a later run's id resolves too — it is an id the header and the workdir both show", async () => {
    const dir = build("proj", [
      { id: "ses_first", contextId: "ctx_poem", startedMs: 1000, messages: [{ role: "user", content: "write a poem" }] },
      { id: "ses_second", contextId: "ctx_poem", startedMs: 5000, omitRecord: true },
    ]);

    assert.equal((await findResumableSession(dir, "ses_second"))?.sessionId, "ses_first");
  });
});

describe("session roots", () => {
  const W = "ses_01b0000000000000000000000000000a";
  const hello = [{ role: "user", content: "hello" }, { role: "assistant", content: "hi there" }];

  test("the project folder as given, then <dir>/workdir", () => {
    assert.deepEqual(sessionRoots("/p"), ["/p", "/p/workdir"]);
    assert.deepEqual(sessionRoots("rel"), ["rel", path.join("rel", "workdir")]);
  });

  test("S1: a conversation filed only under <dir>/workdir is listed and found, carrying that root", async () => {
    const dir = build("proj", [], [{ id: W, contextId: "ctx_w", startedMs: 5000, messages: hello }]);
    const rows = await listResumableSessions(dir, new Map());
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sessionId, W);
    assert.equal(rows[0].contextId, "ctx_w");
    assert.equal(rows[0].firstPrompt, "hello");
    assert.equal(rows[0].workdir, path.join(dir, "workdir"));
    const [byId, byContext] = await Promise.all([findResumableSession(dir, W), findResumableSession(dir, "ctx_w")]);
    assert.equal(byId?.sessionId, W);
    assert.equal(byContext?.sessionId, W);
  });
});

describe("mergeRootListings", () => {
  function grouped(overrides: Partial<GroupedSession> & { sessionId: string }): GroupedSession {
    return {
      sessionIds: [overrides.sessionId],
      contextId: "ctx_m",
      createdAt: new Date(1000),
      firstPrompt: undefined,
      messageCount: 0,
      heldBy: "record",
      ...overrides,
    };
  }

  test("a conversation one root lists is that root's row, unchanged", () => {
    const only = grouped({ sessionId: "ses_a", firstPrompt: "hi", messageCount: 2 });
    assert.deepEqual(mergeRootListings([{ root: "/p", sessions: [only] }, { root: "/p/workdir", sessions: [] }]), [
      { ...only, workdir: "/p" },
    ]);
  });

  test("a conversation both roots list is one row: newest run's root and time, oldest run's name, every run", () => {
    const [row, ...rest] = mergeRootListings([
      { root: "/p", sessions: [grouped({ sessionId: "ses_01a1", sessionIds: ["ses_01a3", "ses_01a1"], createdAt: new Date(3000) })] },
      { root: "/p/workdir", sessions: [grouped({ sessionId: "ses_01a2", sessionIds: ["ses_01a4", "ses_01a2"], createdAt: new Date(4000) })] },
    ]);
    assert.equal(rest.length, 0);
    assert.equal(row.sessionId, "ses_01a1");
    assert.deepEqual(row.sessionIds, ["ses_01a4", "ses_01a2", "ses_01a3", "ses_01a1"]);
    assert.equal(row.createdAt?.getTime(), 4000);
    assert.equal(row.workdir, "/p/workdir");
  });

  test("on a tie the earlier root wins, and an undefined start counts as oldest", () => {
    const tie = mergeRootListings([
      { root: "/p", sessions: [grouped({ sessionId: "ses_b", createdAt: new Date(2000) })] },
      { root: "/p/workdir", sessions: [grouped({ sessionId: "ses_a", createdAt: new Date(2000) })] },
    ]);
    assert.equal(tie[0].workdir, "/p");
    assert.deepEqual(tie[0].sessionIds, ["ses_b", "ses_a"]);
    const unknown = mergeRootListings([
      { root: "/p", sessions: [grouped({ sessionId: "ses_b", createdAt: undefined })] },
      { root: "/p/workdir", sessions: [grouped({ sessionId: "ses_a", createdAt: new Date(1) })] },
    ]);
    assert.equal(unknown[0].workdir, "/p/workdir");
    assert.equal(unknown[0].createdAt?.getTime(), 1);
  });

  test("a root holding the record names the row over a newer harness-held one", () => {
    const [row] = mergeRootListings([
      { root: "/p", sessions: [grouped({ sessionId: "ses_a", firstPrompt: "from the record", messageCount: 4, createdAt: new Date(1000) })] },
      { root: "/p/workdir", sessions: [grouped({ sessionId: "ses_b", heldBy: "harness", messageCount: 0, createdAt: new Date(2000) })] },
    ]);
    assert.equal(row.heldBy, "record");
    assert.equal(row.firstPrompt, "from the record");
    assert.equal(row.messageCount, 4);
    assert.equal(row.workdir, "/p/workdir");
  });

  test("with no record, the newest group names the row; a run in both roots is listed once", () => {
    const [row] = mergeRootListings([
      { root: "/p", sessions: [grouped({ sessionId: "ses_a", sessionIds: ["ses_a"], heldBy: "harness", firstPrompt: "old", createdAt: new Date(1000) })] },
      { root: "/p/workdir", sessions: [grouped({ sessionId: "ses_b", sessionIds: ["ses_b", "ses_a"], heldBy: "harness", firstPrompt: "new", createdAt: new Date(2000) })] },
    ]);
    assert.equal(row.firstPrompt, "new");
    assert.deepEqual(row.sessionIds, ["ses_b", "ses_a"]);
  });

  test("rows come out newest first across roots", () => {
    const rows = mergeRootListings([
      { root: "/p", sessions: [grouped({ sessionId: "ses_3", contextId: "c3", createdAt: new Date(3000) }), grouped({ sessionId: "ses_1", contextId: "c1", createdAt: new Date(1000) })] },
      { root: "/p/workdir", sessions: [grouped({ sessionId: "ses_2", contextId: "c2", createdAt: new Date(2000) })] },
    ]);
    assert.deepEqual(rows.map((r) => r.sessionId), ["ses_3", "ses_2", "ses_1"]);
  });
});
