// A harness turn that fails for want of a login reads as nexus's own message,
// naming the table entry's commands and the session id, with the harness's text
// dimmed underneath. Every other failure keeps its single status line.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { launchApp, resetFakeCapsuleScripts, scriptEvents } from "./support/streamHarness.js";

const NOT_LOGGED_IN = "error[E-RUN-033]: the harness turn failed (harness-error): Not logged in · Please run /login";

function flush(ticks = 1): Promise<void> {
  return (async () => {
    for (let i = 0; i < ticks; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  })();
}

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

async function failWith(reason: string) {
  resetFakeCapsuleScripts();
  scriptEvents([{ type: "TaskStatusUpdateEvent", taskId: "tsk_l", status: { state: "failed", reason }, final: true }]);
  const { app, tui } = await launchApp();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const appAny = app as any;
  const commits: string[][] = [];
  const originalCommit = tui.commit.bind(tui);
  tui.commit = (lines: string[]) => {
    commits.push(lines);
    originalCommit(lines);
  };
  appAny.handleSend("hello");
  await flush(4);
  const agent = appAny.messages.filter((m: { role: string }) => m.role === "agent");
  return { appAny, commits, agent };
}

function teardown(appAny: Record<string, unknown>): void {
  (appAny.sessionScreen as { clearLiveTask(): void }).clearLiveTask();
  if (appAny.aliveTimer) clearInterval(appAny.aliveTimer as NodeJS.Timeout);
}

describe("a harness with no login", () => {
  test("gets nexus's message, naming the login command and the session, over the raw error", async () => {
    const { appAny, commits, agent } = await failWith(NOT_LOGGED_IN);

    assert.equal(agent.length, 1);
    assert.equal(agent[0].finalState, "failed");
    assert.equal(agent[0].reason, NOT_LOGGED_IN, "the stored reason is the raw one");

    const raw = commits.flat();
    const plain = raw.map(stripAnsi);
    assert.ok(plain.includes("  ● failed: the harness inside the capsule could not find a login"), plain.join("\n"));
    const joined = plain.map((l) => l.trim()).join(" ");
    assert.match(joined, /If `claude` works in your terminal, .*report it with session session-abcdef0123456789\./);
    assert.match(joined, /Otherwise run `claude auth login` in a terminal, then send the message again\./);

    // The raw error may wrap; its pieces are dimmed and together hold the whole reason.
    const rawStart = plain.findIndex((l) => l.startsWith("    raw error: "));
    assert.ok(rawStart >= 0, plain.join("\n"));
    const rawLines = raw.slice(rawStart).filter((l) => l.startsWith("    \x1b[2m"));
    assert.ok(rawLines.length > 0);
    const rawText = rawLines.map((l) => stripAnsi(l).trim()).join(" ").replace(/\s+/g, " ");
    assert.equal(rawText, `raw error: ${NOT_LOGGED_IN}`);

    // Only the harness's own (dimmed) text may name /login.
    const nexusLines = raw.filter((l) => !l.startsWith("    \x1b[2m"));
    assert.ok(nexusLines.every((l) => !stripAnsi(l).includes("/login")), "nexus never tells the user to run /login");
    teardown(appAny);
  });
});

describe("every other harness failure keeps its single line", () => {
  for (const reason of [
    "error[E-RUN-033]: the harness turn failed (max-turns): the harness stopped after 40 turns",
    "error[E-RUN-033]: the harness turn failed (auth): Invalid API key · Fix external API key",
    "error[E-RUN-034]: Not logged in",
  ]) {
    test(reason, async () => {
      const { appAny, commits, agent } = await failWith(reason);
      assert.equal(agent[0].reason, reason);
      const raw = commits.flat();
      // One status line, wrapped between words at the 80-column terminal: the
      // first row opens with the marker, the rest are indented under it.
      const first = raw.findIndex((l) => l.startsWith("  \x1b[31m●\x1b[0m failed: "));
      assert.ok(first >= 0, raw.join("\n"));
      let end = first + 1;
      while (end < raw.length && /^ {4}\S/.test(raw[end])) end++;
      const status = raw.slice(first, end).map((l) => stripAnsi(l).trim()).join(" ");
      assert.equal(status, `● failed: ${reason}`);
      assert.ok(raw.slice(first, end).every((l) => stripAnsi(l).length <= 80));
      assert.ok(raw.every((l) => !l.includes("could not find a login")));
      assert.ok(raw.every((l) => !l.includes("raw error:")));
      teardown(appAny);
    });
  }
});
