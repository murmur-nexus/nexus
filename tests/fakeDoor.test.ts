// The fake door pages `ListTasks` as murmur's agent-card.md#list-tasks says, so a test
// that counts tasks across pages counts against murmur's values, not invented ones.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";

import {
  LIST_TASKS_DEFAULT_PAGE_SIZE,
  LIST_TASKS_MAX_PAGE_SIZE,
  startFakeDoor,
  type FakeDoor,
  type FakeDoorTask,
} from "./support/fakeDoor.js";

const WORKING = "TASK_STATE_WORKING";

function tasks(n: number, timestamp?: (i: number) => string): FakeDoorTask[] {
  return Array.from({ length: n }, (_, i) => ({ id: `tsk_${i}`, state: WORKING, timestamp: timestamp?.(i) }));
}

async function listTasks(door: FakeDoor, params: Record<string, unknown>): Promise<Record<string, any>> {
  const res = await fetch(door.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ListTasks", params }),
  });
  return (await res.json()) as Record<string, any>;
}

describe("the fake door's ListTasks paging", () => {
  let door: FakeDoor;
  before(async () => {
    door = await startFakeDoor({ sessionId: "ses_page", tasks: tasks(130) });
  });
  after(() => door.close());

  test("murmur's values: 50 when absent, at most 100", () => {
    assert.equal(LIST_TASKS_DEFAULT_PAGE_SIZE, 50);
    assert.equal(LIST_TASKS_MAX_PAGE_SIZE, 100);
  });

  test("pageSize absent: a page of 50, a token for the next, totalSize every match", async () => {
    const { result } = await listTasks(door, {});
    assert.equal(result.tasks.length, 50);
    assert.equal(result.pageSize, 50);
    assert.equal(result.totalSize, 130);
    assert.notEqual(result.nextPageToken, "");
  });

  test("pageSize 150: used as 100, and the token's page holds the remaining 30 with no token after it", async () => {
    const first = (await listTasks(door, { pageSize: 150 })).result;
    assert.equal(first.tasks.length, 100);
    assert.equal(first.pageSize, 100);
    assert.equal(first.totalSize, 130);
    const second = (await listTasks(door, { pageSize: 150, pageToken: first.nextPageToken })).result;
    assert.equal(second.tasks.length, 30);
    assert.equal(second.tasks[0].id, "tsk_100");
    assert.equal(second.nextPageToken, "");
    assert.equal(second.totalSize, 130);
  });

  test("pageSize 0, or not an integer: -32602", async () => {
    for (const pageSize of [0, 1.5, "10"]) {
      const answer = await listTasks(door, { pageSize });
      assert.equal(answer.error?.code, -32602, JSON.stringify(pageSize));
      assert.equal(answer.result, undefined);
    }
  });

  test("a pageToken the door did not answer: -32602", async () => {
    const answer = await listTasks(door, { pageToken: "made_up" });
    assert.equal(answer.error?.code, -32602);
  });

  test("statusTimestampAfter is inclusive, and a task with no timestamp does not match it", async () => {
    const stamped = await startFakeDoor({
      sessionId: "ses_stamp",
      tasks: [...tasks(3, (i) => `2026-10-13T09:00:0${3 - i}.000Z`), { id: "tsk_bare", state: WORKING }],
    });
    try {
      const { result } = await listTasks(stamped, { statusTimestampAfter: "2026-10-13T09:00:02.000Z" });
      assert.deepEqual(
        result.tasks.map((t: { id: string }) => t.id),
        ["tsk_0", "tsk_1"],
      );
      assert.equal(result.totalSize, 2);
      const bad = await listTasks(stamped, { statusTimestampAfter: "yesterday" });
      assert.equal(bad.error?.code, -32602);
    } finally {
      await stamped.close();
    }
  });
});
