// `readResourcesUsed`: what a session reached of its limits, from the `session_end` of its
// trace.jsonl. One test per row of what can be found there; it never rejects, and never puts
// text of the trace into `why`.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readResourcesUsed } from "../src/transit/trace/traceFile.js";
import { SESSION_START, sessionEnd, writeLimitsTrace, writeTraceText } from "./support/limitsTrace.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-resources-used-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
let made = 0;
const records = (): string => path.join(root, `ses_${made++}`);

const USED = { workdir_max_bytes: { peak: 104857600, limit: 107374182400 }, cgroup_cpu_percent: { peak: 0, limit: null } };
const NOT_JSON = "its last line is not valid JSON";

/** What a trace holding `text` reads as; an unreadable one names its own file. */
async function readText(text: string): Promise<unknown> {
  const dir = records();
  const file = writeTraceText(dir, text);
  const read = await readResourcesUsed(dir);
  if (read.kind === "unreadable") assert.equal(read.path, file);
  return read.kind === "unreadable" ? { kind: read.kind, why: read.why } : read;
}

test("no trace file, no records folder, or a file where the folder would be: none", async () => {
  const empty = records();
  fs.mkdirSync(empty);
  assert.deepEqual(await readResourcesUsed(empty), { kind: "none" });
  assert.deepEqual(await readResourcesUsed(records()), { kind: "none" });
  const file = records();
  fs.writeFileSync(file, "");
  assert.deepEqual(await readResourcesUsed(file), { kind: "none" }, "ENOTDIR");
});

test("any other read error: unreadable, with the error's text", async () => {
  const dir = records();
  const file = path.join(dir, "trace.jsonl");
  fs.mkdirSync(file, { recursive: true });
  const read = await readResourcesUsed(dir);
  assert.ok(read.kind === "unreadable", JSON.stringify(read));
  assert.equal(read.path, file);
  assert.match(read.why, /EISDIR/);
  assert.equal((await readResourcesUsed("a\0b")).kind, "unreadable", "a path no file can have does not reject");
});

test("a session_end with keys: read, a measured zero and an absent limit kept", async () => {
  const dir = records();
  writeLimitsTrace(dir, { ...USED, cgroup_pids_max: { peak: 5, limit: 1024, extra: "x" } });
  assert.deepEqual(await readResourcesUsed(dir), { kind: "read", used: { ...USED, cgroup_pids_max: { peak: 5, limit: 1024 } } });
});

test("a session_end with no resources_used, or with {}: none", async () => {
  assert.deepEqual(await readText(`${SESSION_START}\n${sessionEnd()}\n`), { kind: "none" });
  assert.deepEqual(await readText(`${SESSION_START}\n${sessionEnd({})}\n`), { kind: "none" });
});

test("a resources_used that is refused: unreadable, with the reason and no text of the trace", async () => {
  const cases: [unknown, string][] = [
    [null, "resources_used is not an object"],
    ["SECRET", "resources_used is not an object"],
    [{ "SECRET\u001b[2J": { peak: 1, limit: null } }, "resources_used has a key that is not the name of a limit"],
    [{ cgroup_pids_max: { peak: "SECRET", limit: null } }, "resources_used.cgroup_pids_max has no valid peak"],
    [{ cgroup_pids_max: { peak: 1 } }, "resources_used.cgroup_pids_max has no valid limit"],
  ];
  for (const [used, why] of cases) assert.deepEqual(await readText(`${SESSION_START}\n${sessionEnd(used)}\n`), { kind: "unreadable", why });
});

test("the last session_end counts, whatever follows it", async () => {
  assert.deepEqual(await readText(`${SESSION_START}\n${sessionEnd({ cgroup_pids_max: { peak: 1, limit: null } })}\n${sessionEnd(USED)}\n`), { kind: "read", used: USED });
  assert.deepEqual(await readText(`${SESSION_START}\n${sessionEnd(USED)}\n{"event_type":"sh`), { kind: "read", used: USED });
});

test("no session_end and a last line that is not a JSON object: unreadable", async () => {
  for (const last of ['{"event_type":"shell","output":"SECRET', sessionEnd(USED).slice(0, -5), "[1]", "7"]) {
    assert.deepEqual(await readText(`${SESSION_START}\n${last}\n\n  \n`), { kind: "unreadable", why: NOT_JSON }, last);
  }
});

test("no session_end otherwise, an empty file included: none", async () => {
  assert.deepEqual(await readText(""), { kind: "none" });
  assert.deepEqual(await readText("\n\n"), { kind: "none" });
  assert.deepEqual(await readText(`${SESSION_START}\n`), { kind: "none" });
  // A broken line that is not the last one is skipped, and so is a line that only names session_end.
  assert.deepEqual(await readText(`${SESSION_START}\n{"broken\n${JSON.stringify({ event_type: "shell", args: ["session_end"], resources_used: USED })}\n`), { kind: "none" });
});
