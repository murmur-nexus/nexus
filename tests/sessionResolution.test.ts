import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { rmSync, existsSync } from "node:fs";
import path from "node:path";

import { conversationToMessages } from "../src/components/conversationToMessages.js";
import { formatEmptyResume, formatSessionsList, resolveResume, resumeOptionsFor } from "../src/resumeResolution.js";
import type { Conversation } from "../src/client.js";
import type { CapsuleRecord } from "../src/capsuleRegistry.js";
import type { ResumableSession } from "../src/sessionCatalog.js";
import type { Message } from "../src/state.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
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

// ── resolveResume ─────────────────────────────────────────────────────────────

describe("resolveResume", () => {
  const twoSessions: FixtureSession[] = [
    { id: "ses_old", contextId: "ctx_old", createdMs: 1000, messages: [{ role: "user", content: "first" }] },
    { id: "ses_new", contextId: "ctx_new", createdMs: 2000, messages: [{ role: "user", content: "second" }] },
  ];

  test("--continue resolves to the newest session", async () => {
    const workdir = useFixture("proj", twoSessions);

    const outcome = await resolveResume({ continueFlag: true, workdir });
    assert.equal(outcome.kind, "resume");
    if (outcome.kind === "resume") {
      assert.equal(outcome.session.sessionId, "ses_new");
      assert.equal(outcome.session.contextId, "ctx_new");
    }
  });

  test("S1: --continue finds a session kept only in its records directory, none in the work folder", async () => {
    const workdir = useFixture("proj", [
      { id: "ses_only", contextId: "ctx_only", createdMs: 1000, messages: [{ role: "user", content: "hi" }] },
    ]);

    const outcome = await resolveResume({ continueFlag: true, workdir });
    assert.equal(outcome.kind, "resume");
    if (outcome.kind === "resume") {
      assert.equal(outcome.session.sessionId, "ses_only");
      assert.equal(outcome.session.contextId, "ctx_only");
    }
    assert.equal(existsSync(path.join(workdir, ".murmur")), false);
  });

  test("--resume <session id> resolves to exactly that session, never the newest", async () => {
    const workdir = useFixture("proj", twoSessions);

    const outcome = await resolveResume({ continueFlag: false, resumeId: "ses_old", workdir });
    assert.equal(outcome.kind, "resume");
    if (outcome.kind === "resume") {
      assert.equal(outcome.session.sessionId, "ses_old");
      assert.equal(outcome.session.contextId, "ctx_old");
      assert.deepEqual(outcome.conversation?.messages.map((m) => m.content), ["first"]);
    }
  });

  test("--resume <context id> also resolves, since a record directory is named by one", async () => {
    const workdir = useFixture("proj", twoSessions);

    const outcome = await resolveResume({ continueFlag: false, resumeId: "ctx_old", workdir });
    assert.equal(outcome.kind, "resume");
    if (outcome.kind === "resume") assert.equal(outcome.session.sessionId, "ses_old");
  });

  test("--resume with no id offers the sessions to pick from, newest first", async () => {
    const workdir = useFixture("proj", twoSessions);

    const outcome = await resolveResume({ continueFlag: false, resumeId: "", workdir });
    assert.equal(outcome.kind, "pick");
    if (outcome.kind === "pick") {
      assert.deepEqual(outcome.sessions.map((s) => s.sessionId), ["ses_new", "ses_old"]);
    }
  });

  test("a session that ran no task is neither listed nor resumable — it recorded nothing to continue", async () => {
    const workdir = useFixture("proj", [
      { id: "ses_talked", contextId: "ctx_talked", createdMs: 1000, messages: [{ role: "user", content: "hi" }] },
      { id: "ses_quiet", createdMs: 2000, messages: [] },
    ]);

    const picked = await resolveResume({ continueFlag: false, resumeId: "", workdir });
    assert.equal(picked.kind, "pick");
    if (picked.kind === "pick") assert.deepEqual(picked.sessions.map((s) => s.sessionId), ["ses_talked"]);

    // The newest session on disk is the taskless one; --continue must skip past it.
    const continued = await resolveResume({ continueFlag: true, workdir });
    assert.equal(continued.kind, "resume");
    if (continued.kind === "resume") assert.equal(continued.session.sessionId, "ses_talked");

    const named = await resolveResume({ continueFlag: false, resumeId: "ses_quiet", workdir });
    assert.equal(named.kind, "error");
  });

  test("--resume <unknown-id> fails with a message naming the id and how to pick one", async () => {
    const workdir = useFixture("proj", twoSessions);

    const outcome = await resolveResume({ continueFlag: false, resumeId: "ses_missing", workdir });
    assert.equal(outcome.kind, "error");
    if (outcome.kind === "error") {
      assert.match(outcome.message, /ses_missing/);
      assert.match(outcome.message, /nexus --resume/);
    }
  });

  test("--continue --url is rejected before any resolution, naming the remote-session limitation", async () => {
    const workdir = useFixture("proj", []);
    const outcome = await resolveResume({ continueFlag: true, url: "http://localhost:1234", workdir });
    assert.equal(outcome.kind, "error");
    if (outcome.kind === "error") assert.match(outcome.message, /remote/i);
  });

  test("--resume <id> --url is rejected the same way", async () => {
    const workdir = useFixture("proj", []);
    const outcome = await resolveResume({ continueFlag: false, resumeId: "ses_x", url: "http://localhost:1234", workdir });
    assert.equal(outcome.kind, "error");
    if (outcome.kind === "error") assert.match(outcome.message, /remote/i);
  });

  test("--resume with no id plus --url is rejected too, before the picker could open", async () => {
    const workdir = useFixture("proj", []);
    const outcome = await resolveResume({ continueFlag: false, resumeId: "", url: "http://localhost:1234", workdir });
    assert.equal(outcome.kind, "error");
    if (outcome.kind === "error") assert.match(outcome.message, /remote/i);
  });

  test("--continue --resume together is rejected, telling the user to use one or the other", async () => {
    const workdir = useFixture("proj", []);
    const outcome = await resolveResume({ continueFlag: true, resumeId: "ses_x", workdir });
    assert.equal(outcome.kind, "error");
    if (outcome.kind === "error") assert.match(outcome.message, /one or the other|either/i);
  });

  test("--continue with no recorded sessions falls back to a fresh launch rather than erroring", async () => {
    const workdir = useFixture("proj", []);
    const outcome = await resolveResume({ continueFlag: true, workdir });
    assert.equal(outcome.kind, "none");
  });

  test("plain launch (no flags) resolves to none", async () => {
    const workdir = useFixture("proj", []);
    const outcome = await resolveResume({ continueFlag: false, workdir });
    assert.equal(outcome.kind, "none");
  });
  // Where the harness owns the conversation there is no record to load, and
  // refusing on that was what made --continue skip past every such session to the
  // last one murmur happened to have recorded.
  test("--continue resolves a conversation murmur keeps no record of, carrying no record", async () => {
    const workdir = useFixture("proj", [
      {
        id: "ses_process",
        contextId: "ctx_process",
        createdMs: 5000,
        messages: [],
        historyOnly: ["remember my favourite colour"],
      },
      { id: "ses_older", contextId: "ctx_older", createdMs: 1000, messages: [{ role: "user", content: "older" }] },
    ]);

    const outcome = await resolveResume({ continueFlag: true, workdir });
    assert.equal(outcome.kind, "resume");
    if (outcome.kind === "resume") {
      assert.equal(outcome.session.sessionId, "ses_process");
      assert.equal(outcome.conversation, undefined);
    }
  });

  test("--url alone recovers history when the probed session id has a local record", async () => {
    const workdir = useFixture("proj", twoSessions);
    const fetchImpl = (async () => ({
      ok: true,
      json: async () => ({ session_id: "ses_old" }),
    })) as unknown as typeof fetch;

    const outcome = await resolveResume({ continueFlag: false, url: "http://127.0.0.1:9", workdir, fetchImpl });
    assert.equal(outcome.kind, "resume");
    if (outcome.kind === "resume") {
      assert.equal(outcome.session.sessionId, "ses_old");
      assert.ok(outcome.conversation);
    }
  });

  test("--url naming a session with no local record still connects, saying so instead of an error", async () => {
    const workdir = useFixture("proj", twoSessions);
    const fetchImpl = (async () => ({
      ok: true,
      json: async () => ({ session_id: "ses_unrecorded" }),
    })) as unknown as typeof fetch;

    const outcome = await resolveResume({
      continueFlag: false,
      url: "http://10.0.0.5:8080",
      workdir,
      fetchImpl,
    });
    assert.equal(outcome.kind, "remoteNoHistory");
    if (outcome.kind === "remoteNoHistory") {
      assert.equal(outcome.sessionId, "ses_unrecorded");
      assert.equal(outcome.url, "http://10.0.0.5:8080");
    }
  });

  test("--url whose probe fails resolves to none, exactly as with no probing at all", async () => {
    const workdir = useFixture("proj", twoSessions);
    const refuses = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;

    const outcome = await resolveResume({ continueFlag: false, url: "http://127.0.0.1:9", workdir, fetchImpl: refuses });
    assert.equal(outcome.kind, "none");
  });

  test("--url whose agent card names no session id resolves to none", async () => {
    const workdir = useFixture("proj", twoSessions);
    const noSessionId = (async () => ({ ok: true, json: async () => ({}) })) as unknown as typeof fetch;

    const outcome = await resolveResume({
      continueFlag: false,
      url: "http://127.0.0.1:9",
      workdir,
      fetchImpl: noSessionId,
    });
    assert.equal(outcome.kind, "none");
  });
});

describe("resumeOptionsFor", () => {
  const session: ResumableSession = {
    sessionId: "ses_a",
    sessionIds: ["ses_a"],
    contextId: "ctx_a",
    createdAt: new Date(1000),
    firstPrompt: "hi",
    messageCount: 1,
    heldBy: "harness",
    workdir: "/p/workdir",
  };

  test("S8: carries the ids and nothing of where the records are", () => {
    assert.deepEqual(resumeOptionsFor({ session }), { sessionId: "ses_a", contextId: "ctx_a" });
    assert.ok(!("conversation" in resumeOptionsFor({ session })));
    assert.ok(!("workdir" in resumeOptionsFor({ session })));
  });

  test("S8: carries the conversation when there is one", () => {
    const conversation = { contextId: "ctx_a", messages: [] } as unknown as Conversation;
    assert.deepEqual(resumeOptionsFor({ session, conversation }), { sessionId: "ses_a", contextId: "ctx_a", conversation });
  });
});

// ── conversationToMessages ────────────────────────────────────────────────────

describe("conversationToMessages", () => {
  test("maps a mix of user/assistant messages, including content-block-array shapes, in order", () => {
    const conversation: Conversation = {
      sessionId: "ctx_abc",
      createdAt: new Date(),
      messages: [
        { role: "user", content: "what is the secret?" },
        { role: "assistant", content: [{ type: "text", text: "the " }, { type: "text", text: "secret is 42" }] },
        { role: "user", content: "thanks" },
      ],
    };

    const result = conversationToMessages(conversation);
    assert.equal(result.length, 3);

    assert.equal(result[0].role, "user");
    assert.equal((result[0] as { text: string }).text, "what is the secret?");

    assert.equal(result[1].role, "agent");
    const agentMsg = result[1] as { items: Array<{ kind: string; content: string }> };
    assert.equal(agentMsg.items[0].content, "the secret is 42");

    assert.equal(result[2].role, "user");
    assert.equal((result[2] as { text: string }).text, "thanks");
  });

  test("produces no messages when the conversation has none, and never drops or duplicates entries", () => {
    const conversation: Conversation = { sessionId: "ctx_empty", createdAt: undefined, messages: [] };
    assert.deepStrictEqual(conversationToMessages(conversation), []);
  });

  test("strips a fenced user-turn string and a fenced assistant-turn content-block-array", () => {
    const conversation: Conversation = {
      sessionId: "ctx_fenced",
      createdAt: new Date(),
      messages: [
        { role: "user", content: "<untrusted-content source=file:notes.txt>\nwhat is the secret?\n</untrusted-content>" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "<untrusted-content source=tool:read_file>\n" },
            { type: "text", text: "the secret is 42\n</untrusted-content>" },
          ],
        },
      ],
    };

    const result = conversationToMessages(conversation);
    assert.equal((result[0] as { text: string }).text, "what is the secret?");
    const agentMsg = result[1] as { items: Array<{ kind: string; content: string }> };
    assert.equal(agentMsg.items[0].content, "the secret is 42");
  });

  test("rebuilds a recorded model log into one agent message per prompt with its steps", () => {
    const fenced = (source: string, text: string) =>
      [{ type: "text", text: `<untrusted-content source=${source}>\n${text}\n</untrusted-content>` }];
    // Record ids are UUIDv7: the first 48 bits are the creation time in ms.
    const id = (ms: number) => `msg_${ms.toString(16).padStart(12, "0")}7${"0".repeat(19)}`;
    const conversation: Conversation = {
      sessionId: "ctx_log",
      createdAt: new Date(),
      messages: [
        { role: "user", id: id(1_000), content: fenced("task:event", "first") },
        { role: "user", id: id(1_100), content: [{ type: "text", text: "hook-inserted summary" }] },
        {
          role: "assistant",
          id: id(2_000),
          content: [
            { type: "thinking", text: "considering" },
            { type: "text", text: "Reading " },
            { type: "text", text: "the file." },
            { type: "tool_call", id: "c1", name: "shell", input: {} },
          ],
        },
        { role: "tool", id: id(3_000), content: fenced("tool:shell", "output") },
        { role: "assistant", id: id(5_400), content: [{ type: "text", text: "answer one" }] },
        { role: "user", id: id(6_000), content: fenced("task:event", "second") },
        { role: "assistant", content: [{ type: "tool_call", id: "c2", name: "shell", input: {} }] },
      ],
    };

    const result = conversationToMessages(conversation);
    assert.deepStrictEqual(result.map((m) => m.role), ["user", "agent", "user", "agent"]);
    assert.equal((result[0] as { text: string }).text, "first");

    const turn = result[1] as Extract<Message, { role: "agent" }>;
    assert.equal(turn.replayed, true);
    assert.equal(turn.durationMs, 4_400, "prompt to last step, from the record ids");
    assert.deepStrictEqual(turn.items, [
      { kind: "thinking", content: "considering", complete: true },
      { kind: "text", content: "Reading the file.", complete: true },
      {
        kind: "tool",
        source: "shell",
        summary: "<untrusted-content source=tool:shell>\noutput\n</untrusted-content>",
        fenceSource: "tool:shell",
        outcome: undefined,
      },
      { kind: "text", content: "answer one", complete: true },
    ]);
    assert.deepStrictEqual((result[3] as { items: unknown[] }).items, [], "a call with no result shows nothing");
  });

  test("strips a truncated fence (no closing tag) down to its opener's content", () => {
    const conversation: Conversation = {
      sessionId: "ctx_truncated",
      createdAt: new Date(),
      messages: [{ role: "user", content: "<untrusted-content source=file:notes.txt>\ncut off mid" }],
    };

    const result = conversationToMessages(conversation);
    assert.equal((result[0] as { text: string }).text, "cut off mid");
  });
});

// ── formatSessionsList ────────────────────────────────────────────────────────

describe("formatSessionsList", () => {
  function row(overrides: Partial<ResumableSession>): ResumableSession {
    return {
      sessionId: "ses_row",
      sessionIds: ["ses_row"],
      contextId: "ctx_row",
      createdAt: new Date("2026-01-01T23:00:00Z"),
      firstPrompt: undefined,
      messageCount: 2,
      heldBy: "record",
      workdir: process.cwd(),
      ...overrides,
    };
  }

  test("zero sessions: says so in one line rather than printing nothing", () => {
    const lines = formatSessionsList([]);
    assert.match(lines[0], /no session .*to continue/i);
    assert.ok(lines.some((l) => l.includes("nexus --url <address>")));
  });

  test("S6: the piped empty listing carries the same lines as formatEmptyResume", () => {
    const rec = foreign();
    assert.deepEqual(
      formatSessionsList([], new Date(), { workdir: "/w", unrecorded: [rec] }),
      formatEmptyResume("/w", [rec]),
    );
  });

  test("one line per session, named by the id `nexus --resume <id>` takes", () => {
    const now = new Date("2026-01-02T00:00:00Z");
    const lines = formatSessionsList(
      [
        row({ sessionId: "ses_new", firstPrompt: "explain the record store hook" }),
        row({ sessionId: "ses_old", createdAt: new Date("2025-12-30T00:00:00Z"), firstPrompt: "what does --sealed do" }),
      ],
      now,
    );
    assert.equal(lines.length, 2);
    assert.match(lines[0], /ses_new/);
    assert.match(lines[0], /record store hook/);
    assert.match(lines[1], /ses_old/);
    assert.match(lines[1], /--sealed/);
    // Never the context id: it is not what the flag accepts by name here.
    assert.doesNotMatch(lines.join("\n"), /ctx_/);
  });

  test("strips a fenced firstPrompt so no untrusted-content tag ever reaches the line", () => {
    const lines = formatSessionsList([
      row({
        sessionId: "ses_fenced",
        firstPrompt: "<untrusted-content source=file:notes.txt>\nexplain the record store hook\n</untrusted-content>",
      }),
    ], new Date("2026-01-02T00:00:00Z"));
    assert.match(lines[0], /record store hook/);
    assert.doesNotMatch(lines[0], /untrusted-content/);
  });

  test("control characters in a first prompt never reach the line", () => {
    const lines = formatSessionsList(
      [row({ firstPrompt: "read\x1b[2J the\x1b]0;x\x07 whole\x07\x9b\r\nmanifest" })],
      new Date("2026-01-02T00:00:00Z"),
    );
    assert.equal(lines.length, 1);
    assert.doesNotMatch(lines[0], /[\x00-\x1f\x7f-\x9f]/);
    assert.match(lines[0], /read the whole manifest$/);
  });

  test("strips a truncated fenced firstPrompt (no closing tag) so no raw opener tag leaks through", () => {
    const lines = formatSessionsList([
      row({ sessionId: "ses_truncated", firstPrompt: "<untrusted-content source=file:notes.txt>\nexplain the record store" }),
    ], new Date("2026-01-02T00:00:00Z"));
    assert.match(lines[0], /record store/);
    assert.doesNotMatch(lines[0], /untrusted-content/);
  });
});

function foreign(overrides: Partial<CapsuleRecord> = {}): CapsuleRecord {
  return {
    sessionId: "ses_foreign",
    url: "localhost:41731",
    pid: 1,
    processStart: "1",
    capsuleName: "nexus-capsule",
    capsuleVersion: "1.0.0",
    workdir: "/elsewhere",
    outlivesLauncher: true,
    startedAt: "2026-09-19T00:00:00Z",
    status: "running",
    recordsDir: "/nowhere/ses_foreign",
    formationEntry: false,
    ...overrides,
  };
}

describe("formatSessionsList — session roots", () => {
  function row(sessionId: string, workdir: string): ResumableSession {
    return {
      sessionId,
      sessionIds: [sessionId],
      contextId: `ctx_${sessionId}`,
      createdAt: new Date("2026-01-01T23:00:00Z"),
      firstPrompt: "hello",
      messageCount: 2,
      heldBy: "record",
      workdir,
    };
  }

  test("S13: a row filed under <dir>/workdir is tagged workdir/, a project-folder row is not", () => {
    const [nested, own] = formatSessionsList([row("ses_n", "/p/workdir"), row("ses_o", "/p")], new Date("2026-01-02T00:00:00Z"), {
      workdir: "/p",
      unrecorded: [],
    });
    assert.match(nested, /^ses_n  \S+ ago  workdir\/  hello$/);
    assert.doesNotMatch(own, /workdir/);
  });

  test("S13: the comparison is by resolved path, so a trailing slash or a relative project folder is no tag", () => {
    const cwd = process.cwd();
    const [line] = formatSessionsList([row("ses_o", `${cwd}/`)], new Date(), { workdir: ".", unrecorded: [] });
    assert.doesNotMatch(line, /\/  hello/);
  });
});

describe("formatEmptyResume", () => {
  test("S11: says it looked in both session roots of the project folder", () => {
    assert.equal(formatEmptyResume("/p", [])[1], "Looked for recorded conversations of the project at /p and /p/workdir.");
  });

  test("S2: names the workdir, the scope, and the --url route via mur ps", () => {
    const text = formatEmptyResume("/proj", []).join("\n");
    assert.ok(text.includes("/proj"));
    assert.match(text, /conversations? of the project|recorded conversations/);
    assert.ok(text.includes("nexus --url <address>"));
    assert.ok(text.includes("mur ps"));
    assert.ok(!text.includes("no accounts"));
    assert.doesNotMatch(text, /Live capsules/);
  });

  test("S3: a foreign live capsule is named with a copyable line and no invented scheme", () => {
    const lines = formatEmptyResume("/proj", [foreign()]);
    const line = lines.find((l) => l.includes("nexus-capsule"));
    assert.ok(line?.includes("nexus --url localhost:41731"));
    assert.ok(!lines.join("\n").includes("http://"));
  });

  test("S7: the route is spelled with --url and no other flag", () => {
    const code = formatEmptyResume("/p", [foreign()]).join("\n");
    assert.ok(code.includes("--url <address>"));
    assert.doesNotMatch(code, /--(attach|connect|address|endpoint)\b/);
  });
});
