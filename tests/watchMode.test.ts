import { test, describe } from "node:test";
import assert from "node:assert/strict";

import type { TaskSnapshot } from "../src/client.js";
import {
  STEERING_FOOTER_HINT,
  WATCH_FOOTER_HINT,
  closedNotice,
  formatArrival,
  gapNotice,
  isLiveTask,
  KnownTasks,
  listingFailedLine,
  memberConversationOf,
  requestLines,
  sameTarget,
  steeringChangedLine,
  steeringStartLine,
  watchLine,
} from "../src/watchMode.js";
import type { MemberConversation, SteerContext, SteeringTarget, WatchOwner } from "../src/watchMode.js";
import { formationId } from "./support/capsuleRecord.js";
import { WATCH_LEAVE_FOOTER_HINT, WATCH_SESSION_FOOTER_HINT, exitLine, watchFooterHint, watchOwnerOf } from "../src/watchMode.js";

const FRM = formationId("a");
const NOW = new Date("2026-10-22T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const LAST = "What follows is what worker's door still holds of its recent work, then everything live.";

function task(id: string, status: TaskSnapshot["status"], timestamp?: string): TaskSnapshot {
  return { id, contextId: "ctx_team", status, timestamp };
}

describe("S7: watchMode's words", () => {
  test("arrival with no live task", () => {
    assert.deepEqual(formatArrival("worker", FRM, [], NOW), [
      `Watching worker of team ${FRM} — it has no task in progress.`,
      LAST,
    ]);
  });

  test("arrival with one working task, with its age", () => {
    assert.deepEqual(formatArrival("worker", FRM, [task("tsk_1", { state: "working" }, ago(120_000))], NOW), [
      `Watching worker of team ${FRM} — it is working on 1 task:`,
      "  task tsk_1 · working · since 2m ago",
      LAST,
    ]);
  });

  test("arrival with three live tasks and one completed: newest first, completed left out, no timestamp last", () => {
    const tasks = [
      task("tsk_old", { state: "working" }, ago(3 * 3600_000)),
      task("tsk_done", { state: "completed" }, ago(1_000)),
      task("tsk_untimed", { state: "submitted" }),
      task("tsk_ask", { state: "input-required", prompt: "Which branch?" }, ago(30_000)),
    ];
    assert.deepEqual(formatArrival("worker", FRM, tasks, NOW), [
      `Watching worker of team ${FRM} — it is working on 3 tasks:`,
      "  task tsk_ask · waiting for an answer · since 30s ago",
      "  task tsk_old · working · since 3h ago",
      "  task tsk_untimed · waiting to start",
      LAST,
    ]);
  });

  test("failed, canceled and rejected tasks are not live either", () => {
    for (const status of [
      { state: "failed", reason: "x" },
      { state: "canceled" },
      { state: "rejected", reason: "x" },
      { state: "completed" },
    ] as TaskSnapshot["status"][]) {
      assert.equal(isLiveTask(task("t", status)), false, status.state);
    }
    for (const status of [{ state: "submitted" }, { state: "working" }, { state: "input-required", prompt: "?" }] as TaskSnapshot["status"][]) {
      assert.equal(isLiveTask(task("t", status)), true, status.state);
    }
  });

  test("arrival when nexus could not ask", () => {
    assert.deepEqual(formatArrival("worker", FRM, { error: "Could not reach the capsule: refused" }, NOW), [
      `Watching worker of team ${FRM} — nexus could not ask what it is working on: Could not reach the capsule: refused`,
      LAST,
    ]);
  });

  test("the watch line in each phase", () => {
    assert.equal(
      watchLine("watching", "worker", false),
      "  watching worker — nothing you type is sent · s to steer · Ctrl+C to go back to the team",
    );
    assert.equal(
      watchLine("watching", "worker", true),
      "  watching worker — it is waiting for an answer · s to steer and answer it · Ctrl+C to go back to the team",
    );
    assert.equal(
      watchLine("confirm", "worker", false),
      "  Steer worker? nexus cannot tell yet whether worker remembers its earlier tasks, so say everything it needs. y to steer · any other key to keep watching",
    );
    assert.equal(watchLine("steering", "worker", true), "");
  });

  test("a request, a gap and the end of the watch", () => {
    assert.deepEqual(requestLines("worker", "Which branch?\nmain or dev"), [
      "worker is waiting for an answer:",
      "Which branch?",
      "main or dev",
      "That question came from its team. Answering it is steering: press s.",
    ]);
    assert.equal(
      gapNotice("worker"),
      "Earlier events are gone: worker's door keeps only its most recent ones, so this starts partway through.",
    );
    assert.deepEqual(closedNotice("worker"), ["worker has shut down.", "Ctrl+C to go back to the team."]);
    assert.deepEqual(closedNotice("worker", "Could not reach the capsule: socket hang up"), [
      "The watch on worker ended: Could not reach the capsule: socket hang up.",
      "Ctrl+C to go back to the team.",
    ]);
    assert.equal(WATCH_FOOTER_HINT, "[ctrl-c] back to the team");
    assert.equal(STEERING_FOOTER_HINT, "steering");
  });

  test("the full team id is shown, and no string says formation", () => {
    const all = [
      ...formatArrival("worker", FRM, [], NOW),
      ...formatArrival("worker", FRM, [task("tsk_1", { state: "working" }, ago(5_000))], NOW),
      ...formatArrival("worker", FRM, { error: "e" }, NOW),
      watchLine("watching", "worker", false),
      watchLine("watching", "worker", true),
      watchLine("confirm", "worker", false),
      ...requestLines("worker", "?"),
      gapNotice("worker"),
      ...closedNotice("worker"),
      ...closedNotice("worker", "r"),
      WATCH_FOOTER_HINT,
      STEERING_FOOTER_HINT,
    ];
    assert.ok(all[0].includes(FRM));
    for (const line of all) assert.doesNotMatch(line, /formation/i, line);
  });
});

describe("watchMode's words for a card: leave instead of going back, no team for a single capsule", () => {
  test("arrival: a team's member is unchanged, a capsule of no team has no team", () => {
    assert.deepEqual(formatArrival("worker", FRM, [], NOW)[0], `Watching worker of team ${FRM} — it has no task in progress.`);
    assert.deepEqual(formatArrival("card 12", null, [], NOW), [
      "Watching card 12 — it has no task in progress.",
      "What follows is what card 12's door still holds of its recent work, then everything live.",
    ]);
    assert.equal(
      formatArrival("card 12", null, [task("tsk_1", { state: "working" }, ago(5_000))], NOW)[0],
      "Watching card 12 — it is working on 1 task:",
    );
    assert.equal(
      formatArrival("card 12", null, { error: "e" }, NOW)[0],
      "Watching card 12 — nexus could not ask what it is working on: e",
    );
  });

  test("the watch line: exit leave, with and without a team", () => {
    assert.equal(
      watchLine("watching", "worker", false, false, "leave"),
      "  watching worker — nothing you type is sent · s to steer · Ctrl+C to leave; it keeps running",
    );
    assert.equal(
      watchLine("watching", "worker", true, true, "leave"),
      "  watching worker — it is waiting for an answer · s to steer and answer it · Tab for the next member · Ctrl+C to leave; it keeps running",
    );
    assert.equal(
      watchLine("watching", "card 12", false, false, "leave", "card"),
      "  watching card 12 — nothing you type is sent · s to steer · Ctrl+C to leave; it keeps running",
    );
    assert.equal(
      watchLine("watching", "card 12", false, false, "team", "card"),
      "  watching card 12 — nothing you type is sent · s to steer · Ctrl+C to go back to the team",
    );
    assert.equal(
      watchLine("confirm", "worker", false, false, "leave"),
      "  Steer worker? nexus cannot tell yet whether worker remembers its earlier tasks, so say everything it needs. y to steer · any other key to keep watching",
    );
    assert.equal(
      watchLine("confirm", "card 12", false, false, "leave", "card", { conversation: "stateless", target: { kind: "own", contextId: "ctx_own" } }),
      "  Steer card 12? card 12 starts every message from nothing: it will not see the work above. Say everything it needs. y to steer · any other key to keep watching",
    );
    assert.equal(watchLine("steering", "card 12", false, false, "leave", "card"), "");
  });

  test("a request, the end of the watch, and the footer", () => {
    assert.deepEqual(requestLines("worker", "Which file?", "team").at(-1), "That question came from its team. Answering it is steering: press s.");
    assert.deepEqual(requestLines("card 12", "Which file?", "card"), [
      "card 12 is waiting for an answer:",
      "Which file?",
      "That question came from the card's run. Answering it is steering: press s.",
    ]);
    assert.deepEqual(closedNotice("worker", undefined, "team"), ["worker has shut down.", "Ctrl+C to go back to the team."]);
    assert.deepEqual(closedNotice("card 12", "its door closed the watch.", "leave"), [
      "The watch on card 12 ended: its door closed the watch.",
      "Ctrl+C to leave.",
    ]);
    assert.equal(exitLine(), "Ctrl+C to go back to the team.");
    assert.equal(exitLine("leave"), "Ctrl+C to leave.");
    assert.equal(WATCH_LEAVE_FOOTER_HINT, "[ctrl-c] leave");
    assert.equal(watchFooterHint(), WATCH_FOOTER_HINT);
    assert.equal(watchFooterHint("team"), "[ctrl-c] back to the team");
    assert.equal(watchFooterHint("leave"), "[ctrl-c] leave");
  });
});

const OWN = "ctx_own";
const snap = (id: string, contextId: string, state: Exclude<TaskSnapshot["status"]["state"], "unknown">): TaskSnapshot =>
  ({ id, contextId, status: { state } as TaskSnapshot["status"], timestamp: undefined });

describe("S1: where a steering message goes", () => {
  // Every state below, read under each policy: only threaded ever leaves the window's own conversation.
  function states(): Array<[string, KnownTasks]> {
    const listed = new KnownTasks();
    listed.noteListing([snap("tsk_b", "ctx_b", "working"), snap("tsk_a", "ctx_a", "completed")]);
    const ended = new KnownTasks();
    ended.noteListing([snap("tsk_b", "ctx_b", "working"), snap("tsk_a", "ctx_a", "completed")]);
    ended.noteEvent("tsk_b", false);
    const noContext = new KnownTasks();
    noContext.noteListing([snap("tsk_x", "", "working"), snap("tsk_a", "ctx_a", "completed")]);
    const sent = new KnownTasks();
    sent.noteSent("tsk_1", OWN);
    return [["listed", listed], ["ended", ended], ["no context", noContext], ["nothing", new KnownTasks()], ["sent", sent]];
  }

  test("threaded: the live task with a context, else the last with one, else the window's own", () => {
    const [[, listed], [, ended], [, noContext], [, nothing]] = states();
    assert.deepEqual(listed.target("threaded", OWN), { kind: "in-flight", taskId: "tsk_b", contextId: "ctx_b" });
    assert.deepEqual(ended.target("threaded", OWN), { kind: "last", taskId: "tsk_b", contextId: "ctx_b" });
    assert.deepEqual(noContext.target("threaded", OWN), { kind: "last", taskId: "tsk_a", contextId: "ctx_a" }, "a live task with no context is passed over");
    assert.deepEqual(nothing.target("threaded", OWN), { kind: "own", contextId: OWN });
  });

  test("a stream event ranks a task above one only listed; within a listing the first ranks highest", () => {
    const k = new KnownTasks();
    k.noteListing([snap("tsk_new", "ctx_new", "completed"), snap("tsk_old", "ctx_old", "completed")]);
    assert.deepEqual(k.target("threaded", OWN), { kind: "last", taskId: "tsk_new", contextId: "ctx_new" });
    k.noteEvent("tsk_old", undefined);
    assert.deepEqual(k.target("threaded", OWN), { kind: "last", taskId: "tsk_old", contextId: "ctx_old" },
      "the event ranks tsk_old first, and undefined leaves it not live");
  });

  test("noteEvent: false ends a task, true revives it, undefined leaves it; an unknown task is live", () => {
    const k = new KnownTasks();
    k.noteListing([snap("tsk_a", "ctx_a", "completed")]);
    k.noteEvent("tsk_a", undefined);
    assert.equal(k.target("threaded", OWN).kind, "last");
    k.noteEvent("tsk_a", true);
    assert.deepEqual(k.target("threaded", OWN), { kind: "in-flight", taskId: "tsk_a", contextId: "ctx_a" });
    k.noteEvent("tsk_a", false);
    assert.equal(k.target("threaded", OWN).kind, "last");
    // A task only the stream has shown has no context yet, so it is not a target until a listing gives one.
    k.noteEvent("tsk_s", undefined);
    assert.deepEqual(k.target("threaded", OWN), { kind: "last", taskId: "tsk_a", contextId: "ctx_a" });
    k.noteListing([snap("tsk_s", "ctx_s", "working")]);
    assert.deepEqual(k.target("threaded", OWN), { kind: "in-flight", taskId: "tsk_s", contextId: "ctx_s" });
    // A later listing that sends no context keeps the one known.
    k.noteListing([snap("tsk_s", "", "completed")]);
    assert.deepEqual(k.target("threaded", OWN), { kind: "last", taskId: "tsk_s", contextId: "ctx_s" });
  });

  test("a listing never forgets a task it leaves out", () => {
    const k = new KnownTasks();
    k.noteListing([snap("tsk_a", "ctx_a", "working")]);
    k.noteListing([]);
    assert.deepEqual(k.target("threaded", OWN), { kind: "in-flight", taskId: "tsk_a", contextId: "ctx_a" });
  });

  test("noteSent makes a second steer reuse the same conversation", () => {
    const k = new KnownTasks();
    const first = k.target("threaded", OWN);
    assert.deepEqual(first, { kind: "own", contextId: OWN });
    k.noteSent("tsk_1", first.contextId);
    assert.equal(k.target("threaded", "ctx_other").contextId, OWN);
  });

  test("the task id \"\" is ignored", () => {
    const k = new KnownTasks();
    k.noteListing([snap("", "ctx_blank", "working")]);
    k.noteEvent("", true);
    assert.deepEqual(k.target("threaded", OWN), { kind: "own", contextId: OWN });
  });

  test("control: stateless and unknown give the window's own conversation in every state", () => {
    for (const conversation of ["stateless", "unknown"] as const) {
      for (const [name, k] of states()) {
        assert.deepEqual(k.target(conversation, OWN), { kind: "own", contextId: OWN }, `${conversation}, ${name}`);
      }
    }
  });

  test("memberConversationOf", () => {
    assert.equal(memberConversationOf("threaded"), "threaded");
    assert.equal(memberConversationOf("stateless"), "stateless");
    assert.equal(memberConversationOf(""), "unknown");
    assert.equal(memberConversationOf("other"), "unknown");
  });
});

describe("S2: what steering says the member will see", () => {
  const inFlight: SteeringTarget = { kind: "in-flight", taskId: "tsk_lead1", contextId: "ctx_team" };
  const last: SteeringTarget = { kind: "last", taskId: "tsk_lead2", contextId: "ctx_team" };
  const own: SteeringTarget = { kind: "own", contextId: OWN };
  const confirm = (steer: SteerContext | undefined, owner: WatchOwner = "team", member = "worker") =>
    watchLine("confirm", member, false, false, "team", owner, steer);
  const ask = (body: string, member = "worker") => `  Steer ${member}? ${body} y to steer · any other key to keep watching`;
  const STATELESS = "worker starts every message from nothing: it will not see the work above. Say everything it needs.";
  const UNKNOWN = "nexus cannot tell yet whether worker remembers its earlier tasks, so say everything it needs.";

  test("the steer question, for each policy and target", () => {
    assert.equal(confirm({ conversation: "stateless", target: own }), ask(STATELESS));
    assert.equal(confirm({ conversation: "unknown", target: own }), ask(UNKNOWN));
    assert.equal(confirm(undefined), ask(UNKNOWN), "steer absent reads as unknown");
    assert.equal(confirm({ conversation: "threaded", target: inFlight }),
      ask("What you send joins the task worker is working on, in its conversation, and can derail its team's work."));
    assert.equal(confirm({ conversation: "threaded", target: inFlight }, "card"),
      ask("What you send joins the task worker is working on, in its conversation, and can derail the card's work."));
    assert.equal(confirm({ conversation: "threaded", target: last }),
      ask("What you send continues worker's last task, in its conversation, and can derail its team's work."));
    assert.equal(confirm({ conversation: "threaded", target: last }, "card"),
      ask("What you send continues worker's last task, in its conversation, and can derail the card's work."));
    assert.equal(confirm({ conversation: "threaded", target: own }),
      ask("worker remembers, but nexus has seen no task of its: what you send starts a new conversation, apart from its team's work."));
    assert.equal(confirm({ conversation: "threaded", target: own }, "card"),
      ask("worker remembers, but nexus has seen no task of its: what you send starts a new conversation, apart from the card's work."));
  });

  test("the start line, for each policy and target", () => {
    assert.equal(steeringStartLine("worker", "stateless", own), `Steering worker. ${STATELESS}`);
    assert.equal(steeringStartLine("worker", "unknown", own), `Steering worker. ${UNKNOWN}`);
    assert.equal(steeringStartLine("worker", "threaded", inFlight),
      "Steering worker. What you send joins the conversation of task tsk_lead1, which it is working on for its team: the next task in that conversation reads what you send.");
    assert.equal(steeringStartLine("card 12", "threaded", inFlight, "card"),
      "Steering card 12. What you send joins the conversation of task tsk_lead1, which it is working on for the card's run: the next task in that conversation reads what you send.");
    assert.equal(steeringStartLine("worker", "threaded", last),
      "Steering worker. What you send continues the conversation of its last task, tsk_lead2: the next task in that conversation reads what you send.");
    assert.equal(steeringStartLine("worker", "threaded", last, "card"), steeringStartLine("worker", "threaded", last));
    assert.equal(steeringStartLine("worker", "threaded", own),
      "Steering worker. nexus has seen no task of worker's, so what you send starts a new conversation with it, apart from its team's work.");
    assert.equal(steeringStartLine("worker", "threaded", own, "card"),
      "Steering worker. nexus has seen no task of worker's, so what you send starts a new conversation with it, apart from the card's work.");
  });

  test("the changed and listing-failed lines", () => {
    assert.equal(steeringChangedLine("worker", { kind: "in-flight", taskId: "tsk_c", contextId: "ctx_next" }),
      "This message joins the conversation of task tsk_c, which worker is working on now.");
    assert.equal(steeringChangedLine("worker", last), "This message continues the conversation of worker's last task, tsk_lead2.");
    assert.equal(steeringChangedLine("worker", own), "This message starts a new conversation with worker.");
    assert.equal(listingFailedLine("worker", "ListTasks is not served"),
      "nexus could not ask worker what it is working on: ListTasks is not served. This message goes by what the watch has seen.");
  });

  test("sameTarget compares kind and conversation", () => {
    assert.ok(sameTarget(inFlight, { kind: "in-flight", taskId: "tsk_other", contextId: "ctx_team" }));
    assert.ok(!sameTarget(inFlight, last), "same conversation, another kind");
    assert.ok(!sameTarget(inFlight, { kind: "in-flight", taskId: "tsk_lead1", contextId: "ctx_next" }));
    assert.ok(sameTarget(own, { kind: "own", contextId: OWN }));
    assert.ok(!sameTarget(own, { kind: "own", contextId: "ctx_other" }));
  });

  test("control: no stateless or unknown question or start line says it joins or continues anything", () => {
    for (const conversation of ["stateless", "unknown"] as MemberConversation[]) {
      for (const target of [inFlight, last, own]) {
        for (const owner of ["team", "card", "parent"] as WatchOwner[]) {
          for (const line of [confirm({ conversation, target }, owner), steeringStartLine("worker", conversation, target, owner)]) {
            assert.doesNotMatch(line, /joins|continues|team's work/, line);
          }
        }
      }
    }
  });
});

describe("a hand-off watch: back to the session, the work it was handed", () => {
  const inFlight: SteeringTarget = { kind: "in-flight", taskId: "tsk_w1", contextId: "ctx_w" };
  const own: SteeringTarget = { kind: "own", contextId: "ctx_own" };

  test("the session exit: footer, exit line, closed notice and the watch line's way back", () => {
    assert.equal(WATCH_SESSION_FOOTER_HINT, "[ctrl-c] back to the session");
    assert.equal(watchFooterHint("session"), "[ctrl-c] back to the session");
    assert.equal(exitLine("session"), "Ctrl+C to go back to the session.");
    assert.deepEqual(closedNotice("reviewer", undefined, "session"), ["reviewer has shut down.", "Ctrl+C to go back to the session."]);
    assert.equal(
      watchLine("watching", "worker", false, false, "session", "team"),
      "  watching worker — nothing you type is sent · s to steer · Esc or Ctrl+C to go back to the session",
    );
    assert.equal(
      watchLine("watching", "reviewer", true, false, "session", "parent"),
      "  watching reviewer — it is waiting for an answer · s to steer and answer it · Esc or Ctrl+C to go back to the session",
    );
  });

  test("the parent owner's words", () => {
    assert.deepEqual(requestLines("reviewer", "Which file?", "parent"), [
      "reviewer is waiting for an answer:",
      "Which file?",
      "That question came from the session that handed it this work. Answering it is steering: press s.",
    ]);
    assert.equal(
      steeringStartLine("reviewer", "threaded", inFlight, "parent"),
      "Steering reviewer. What you send joins the conversation of task tsk_w1, which it is working on for the session that handed it this work: the next task in that conversation reads what you send.",
    );
    assert.equal(
      steeringStartLine("reviewer", "threaded", own, "parent"),
      "Steering reviewer. nexus has seen no task of reviewer's, so what you send starts a new conversation with it, apart from the work it was handed.",
    );
    assert.equal(
      watchLine("confirm", "reviewer", false, false, "session", "parent", { conversation: "threaded", target: inFlight }),
      "  Steer reviewer? What you send joins the task reviewer is working on, in its conversation, and can derail the work it was handed. y to steer · any other key to keep watching",
    );
  });

  test("the owner a watch defaults to", () => {
    assert.equal(watchOwnerOf({ formationId: "frm_x" }), "team");
    assert.equal(watchOwnerOf({ formationId: null }), "card");
    assert.equal(watchOwnerOf({ formationId: null, owner: "parent" }), "parent");
  });
});
