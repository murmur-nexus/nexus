// The plan a window makes before it joins a running capsule, over a loopback door and a
// stub `mur`.
import { test, describe, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { firstPromptOf, newestContext, planJoin, reattachPlan } from "../src/capsuleConversation.js";
import { presentationHistoryMessages, savePresentationHistory } from "../src/presentationHistory.js";
import { saveOpenTurns } from "../src/openTurns.js";
import type { ResumableSession } from "../src/sessionCatalog.js";
import type { Message } from "../src/state.js";
import { capsuleRecord } from "./support/capsuleRecord.js";
import { startFakeDoor, type FakeDoor, type FakeDoorTask } from "./support/fakeDoor.js";
import { installMurStub, shownConversation, type InstalledMurStub } from "./support/murStub.js";

let mur: InstalledMurStub;
let doors: FakeDoor[] = [];
let folders: string[] = [];
before(() => {
  mur = installMurStub();
});
after(() => mur.restore());
afterEach(async () => {
  for (const door of doors.splice(0)) await door.close();
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

function folder(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-join-"));
  folders.push(dir);
  return dir;
}

const task = (id: string, contextId: string, state = "TASK_STATE_COMPLETED"): FakeDoorTask => ({ id, contextId, state });

async function capsule(tasks: readonly FakeDoorTask[], workdir = folder()) {
  const door = await startFakeDoor({ sessionId: "ses_join", tasks });
  doors.push(door);
  return { door, record: capsuleRecord({ sessionId: "ses_join", url: door.url, workdir }), workdir };
}

function turn(taskId: string, prompt: string): Message[] {
  return [
    { id: `u-${taskId}`, role: "user", text: prompt },
    { id: `a-${taskId}`, role: "agent", taskId, finalState: "completed", items: [], response: `answer to ${prompt}` },
  ];
}

function session(contextId: string): ResumableSession {
  return {
    sessionId: "ses_row",
    sessionIds: ["ses_row", "ses_join"],
    contextId,
    createdAt: new Date(),
    firstPrompt: undefined,
    messageCount: 0,
    heldBy: "harness",
    workdir: "/nowhere",
  };
}

const NO_TASK = "This capsule has run no task yet, so there is no history. What you send starts a new conversation.";
const none = (dir: string) =>
  `No history of this conversation is saved in ${dir}. What follows is only what the capsule still holds of its recent work.`;
const part = (dir: string, n: number) =>
  `Part of this conversation is not saved in ${dir}: ${n} of its turns. Those the capsule still holds follow, without the messages that started them.`;

describe("S7: what a plan says about the history", () => {
  test("S7: the newest task that names a conversation decides it", () => {
    const snapshot = (contextId: string) => ({ id: "t", contextId, status: { state: "completed" as const }, timestamp: undefined });
    assert.equal(newestContext([snapshot(""), snapshot("ctx_b"), snapshot("ctx_a")]), "ctx_b");
    assert.equal(newestContext([]), undefined);
  });

  test("S7: no task: no conversation, and the one notice", async () => {
    const { record, workdir } = await capsule([]);
    const plan = await planJoin(record);
    assert.equal(plan.resume, undefined);
    assert.equal(plan.historyWorkdir, workdir);
    assert.deepEqual(plan.notices, [NO_TASK]);
    assert.equal(plan.running, false);
  });

  test("S7: nothing recorded or saved, with ended turns", async () => {
    const { record, workdir } = await capsule([task("tsk_a", "ctx_none"), task("tsk_b", "ctx_none", "TASK_STATE_WORKING")]);
    const plan = await planJoin(record);
    assert.deepEqual(plan.resume, { sessionId: "ses_join", contextId: "ctx_none" });
    assert.equal(plan.missing, 1);
    assert.equal(plan.running, true);
    assert.deepEqual([...plan.skip], []);
    assert.deepEqual(plan.notices, [none(workdir)]);
  });

  test("S7: part saved: the saved and the other conversation's turns are skipped, the rest counted", async () => {
    const { record, workdir } = await capsule([
      task("tsk_saved", "ctx_part"),
      task("tsk_lost", "ctx_part", "TASK_STATE_FAILED"),
      task("tsk_other", "ctx_other", "TASK_STATE_CANCELED"),
    ]);
    savePresentationHistory(workdir, "ctx_part", turn("tsk_saved", "kept"));
    const plan = await planJoin(record);
    assert.deepEqual([...plan.skip].sort(), ["tsk_other", "tsk_saved"]);
    assert.equal(plan.missing, 1);
    assert.deepEqual(plan.notices, [part(workdir, 1)]);
  });

  test("S7: everything saved: no notice", async () => {
    const { record, workdir } = await capsule([task("tsk_a", "ctx_all")]);
    savePresentationHistory(workdir, "ctx_all", turn("tsk_a", "kept"));
    const plan = await planJoin(record);
    assert.equal(plan.missing, 0);
    assert.deepEqual(plan.notices, []);
  });

  test("S7: with murmur's record every ended turn is skipped", async () => {
    mur.setConversation("ctx_rec", shownConversation("ctx_rec", {
      createdMs: Date.now(),
      messages: [{ role: "user", content: "recorded prompt" }, { role: "assistant", content: "recorded answer" }],
    }));
    const { record } = await capsule([task("tsk_a", "ctx_rec"), task("tsk_b", "ctx_rec")]);
    const plan = await planJoin(record);
    assert.ok(plan.resume?.conversation);
    assert.deepEqual([...plan.skip].sort(), ["tsk_a", "tsk_b"]);
    assert.deepEqual(plan.notices, []);
    assert.equal(await firstPromptOf(record), "recorded prompt");
  });

  test("S7: the door's refusal rejects, and firstPromptOf never does", async () => {
    const door = await startFakeDoor({ sessionId: "ses_join" });
    doors.push(door);
    const record = capsuleRecord({ sessionId: "ses_join", url: door.url, workdir: folder() });
    await assert.rejects(() => planJoin(record));
    assert.equal(await firstPromptOf(record), undefined);
    assert.equal(await firstPromptOf(capsuleRecord({ url: null })), undefined);
  });
});

describe("S7: a task that ends between the two listings", () => {
  test("S7: the plan is made again, so its saved turn is neither lost nor drawn twice", async () => {
    const { door, record, workdir } = await capsule([task("tsk_a", "ctx_race", "TASK_STATE_WORKING")]);
    // The turn ends, and is saved, after the history was read and before the second listing.
    const push = door.requests.push.bind(door.requests);
    let listings = 0;
    door.requests.push = (...entries) => {
      if (entries[0].rpcMethod === "ListTasks" && ++listings === 2) {
        savePresentationHistory(workdir, "ctx_race", turn("tsk_a", "just ended"));
        door.setTasks([task("tsk_a", "ctx_race")]);
      }
      return push(...entries);
    };
    const plan = await planJoin(record);
    assert.deepEqual([...plan.skip], ["tsk_a"]);
    assert.equal(plan.missing, 0);
    assert.equal(listings, 3);
  });
});

describe("the history folder", () => {
  test("a work folder named workdir with no history of its own uses its parent's", async () => {
    const project = folder();
    const workdir = path.join(project, "workdir");
    fs.mkdirSync(workdir);
    const { record } = await capsule([task("tsk_a", "ctx_up")], workdir);
    assert.equal((await planJoin(record)).historyWorkdir, workdir, "neither holds history: the capsule's own");

    savePresentationHistory(project, "ctx_up", turn("tsk_a", "from the project"));
    assert.equal((await planJoin(record)).historyWorkdir, project);
    assert.equal(await firstPromptOf(record), "from the project");

    saveOpenTurns(workdir, "ctx_up", [
      { taskId: "tsk_o", sessionId: "ses_join", userText: "open", state: "running", items: [], savedAt: 1 },
    ]);
    assert.equal((await planJoin(record)).historyWorkdir, workdir, "its own history wins");
  });
});

describe("S12: a reattach opens the most recent conversation", () => {
  const OTHER =
    "This capsule has run more than one conversation, and this window continues the most recent. To open the other: nexus --resume ctx_launch";

  async function launchedWithTask() {
    const made = await capsule([task("tsk_typed", "ctx_typed"), task("tsk_launch", "ctx_launch")]);
    savePresentationHistory(made.workdir, "ctx_typed", turn("tsk_typed", "what the person typed"));
    return made;
  }

  test("S12: the catalog names the launch task's conversation, and the saved turns still show", async () => {
    const { record, workdir } = await launchedWithTask();
    const plan = await reattachPlan(record, session("ctx_launch"), { workdir });
    assert.equal(plan?.resume?.contextId, "ctx_typed");
    assert.equal(plan?.resume?.sessionId, "ses_row", "the header names the row chosen");
    assert.equal(presentationHistoryMessages(plan!.historyWorkdir, plan!.resume!.contextId)?.length, 2);
    assert.deepEqual(plan?.notices, [OTHER]);
  });

  test("S12: a ctx_ id keeps the conversation named", async () => {
    const { record, workdir } = await launchedWithTask();
    const plan = await reattachPlan(record, session("ctx_launch"), { workdir, named: "ctx_launch" });
    assert.equal(plan?.resume?.contextId, "ctx_launch");
    assert.ok(!plan!.notices.includes(OTHER));
  });

  test("S12: no task, or a door that cannot list, leaves the reattach as it was", async () => {
    const empty = await capsule([]);
    assert.equal(await reattachPlan(empty.record, session("ctx_launch"), { workdir: empty.workdir }), undefined);
    assert.equal(
      await reattachPlan(empty.record, session("ctx_launch"), { workdir: empty.workdir, named: "ctx_launch" }),
      undefined,
    );
    const door = await startFakeDoor({ sessionId: "ses_join" });
    doors.push(door);
    const record = capsuleRecord({ url: door.url, workdir: folder() });
    assert.equal(await reattachPlan(record, session("ctx_launch"), { workdir: record.workdir }), undefined);
  });
});
