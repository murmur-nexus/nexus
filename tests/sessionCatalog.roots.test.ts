// The session catalog across both session roots of a project folder, `<dir>` and
// `<dir>/workdir`: one row per conversation, whichever roots its runs are filed under.
// S1 and the merge rule are in tests/sessionCatalog.test.ts; these are here to keep
// each file inside the runner's per-file timeout.
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";

import { listUnrecordedCapsules, listResumableSessions, findResumableSession } from "../src/sessionCatalog.js";
import { formatSessionsList } from "../src/resumeResolution.js";
import { installMurStub, runningCapsule, type InstalledMurStub } from "./support/murStub.js";
import { buildCatalog, type CatalogFixture } from "./support/catalogFixture.js";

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

function build(record: string, sessions: CatalogFixture[], nested: CatalogFixture[] = []): string {
  ({ home, workdir } = buildCatalog(mur, record, sessions, nested));
  return workdir;
}

describe("session roots, across both", () => {
  const W = "ses_01b0000000000000000000000000000a";
  const hello = [{ role: "user", content: "hello" }, { role: "assistant", content: "hi there" }];

  test("S2: one conversation whose runs span both roots is one row with every run", async () => {
    const ids = ["1", "2", "3", "4"].map((n) => `ses_01a${n.padStart(29, "0")}`);
    const run = (i: number) => ({ id: ids[i], contextId: "ctx_s", startedMs: (i + 1) * 1000 });
    const dir = build(
      "proj",
      [{ ...run(0), messages: hello }, run(2)],
      [run(1), run(3)],
    );
    const rows = await listResumableSessions(dir, new Map());
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.equal(row.sessionId, ids[0]);
    assert.deepEqual(row.sessionIds, [ids[3], ids[1], ids[2], ids[0]]);
    assert.equal(row.createdAt?.getTime(), 4000);
    assert.equal(row.workdir, path.join(dir, "workdir"));
    assert.equal(row.firstPrompt, "hello");
    const found = await Promise.all([...ids, "ctx_s"].map((id) => findResumableSession(dir, id)));
    assert.deepEqual(found.map((f) => f?.contextId), ["ctx_s", "ctx_s", "ctx_s", "ctx_s", "ctx_s"]);
    const lines = formatSessionsList(rows, new Date(10_000), { workdir: dir, unrecorded: [] });
    assert.equal(lines.length, 1);
    assert.match(lines[0], /  4 runs  workdir\/  hello$/);
  });

  test("S3: rows of both roots interleave newest first, each carrying its own root", async () => {
    const dir = build(
      "proj",
      [
        { id: "ses_01a1", contextId: "ctx_1", startedMs: 1000, messages: hello },
        { id: "ses_01a3", contextId: "ctx_3", startedMs: 3000, messages: hello },
      ],
      [
        { id: "ses_01a2", contextId: "ctx_2", startedMs: 2000, messages: hello },
        { id: "ses_01a4", contextId: "ctx_4", startedMs: 4000, messages: hello },
      ],
    );
    const rows = await listResumableSessions(dir, new Map());
    const nested = path.join(dir, "workdir");
    assert.deepEqual(
      rows.map((r) => [r.sessionId, r.workdir]),
      [["ses_01a4", nested], ["ses_01a3", dir], ["ses_01a2", nested], ["ses_01a1", dir]],
    );
  });

  test("S6: a running capsule filed under <dir>/workdir is the row's running record, not unrecorded", async () => {
    const dir = build("proj", [], [{ id: W, contextId: "ctx_w", startedMs: 5000, messages: hello }]);
    mur.setRunning([
      runningCapsule({ session_id: W, url: "localhost:40999", workdir: path.join(dir, "workdir"), records_dir: path.join(home!, "listed", W) }),
    ]);
    const [row] = await listResumableSessions(dir);
    assert.equal(row.running?.sessionId, W);
    assert.equal((await findResumableSession(dir, W))?.running?.sessionId, W);
    assert.deepEqual(await listUnrecordedCapsules(dir), []);
  });

  test("a harness-held conversation under <dir>/workdir is named by the turns saved under the project folder", async () => {
    const dir = build("proj", [], [{ id: W, contextId: "ctx_w", startedMs: 5000, omitRecord: true, harnessSession: "h-1" }]);
    const histDir = path.join(dir, ".murmur", "nexus-history");
    mkdirSync(histDir, { recursive: true });
    writeFileSync(
      path.join(histDir, "ctx_w-presentation-history.json"),
      JSON.stringify({ version: 2, contextId: "ctx_w", turns: [{ index: 0, userText: "hello", assistantText: "hi", message: { id: "a-0", role: "agent", taskId: "t-0", finalState: "completed", items: [{ kind: "text", content: "hi", complete: true }] } }] }),
    );
    const [row] = await listResumableSessions(dir, new Map());
    assert.equal(row.heldBy, "harness");
    assert.equal(row.firstPrompt, "hello");
    assert.equal(row.workdir, path.join(dir, "workdir"));
  });
});
