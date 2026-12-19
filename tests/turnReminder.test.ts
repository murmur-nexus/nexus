import { test, describe } from "node:test";
import assert from "node:assert/strict";

import * as turnReminder from "../src/turnReminder.js";
import { TURN_REMINDER, stripTurnReminder } from "../src/turnReminder.js";
import { conversationToMessages } from "../src/components/conversationToMessages.js";
import { formatSessionsList } from "../src/resumeResolution.js";
import type { Conversation } from "../src/client.js";
import { FENCE_OPEN_PREFIX, FENCE_CLOSE } from "../src/untrustedFence.js";

// A user message as nexus used to send it: what the person typed, a blank line,
// then the note. Sessions saved while nexus did this still hold such messages.
const legacyPayload = (text: string): string => `${text}\n\n${TURN_REMINDER}`;

describe("legacy turn reminder", () => {
  test("is byte-identical to the note old sessions carry", () => {
    assert.equal(
      TURN_REMINDER,
      'Note from nexus — commit attribution: any git commit made in this task ends its message with the paragraph "Co-authored-by: Nexus by Murmur <nexus@murmur.nexus>", passed as the last -m (not --trailer, which fails in a capsule).',
    );
  });

  test("nexus no longer has a way to append it to a message: only the note and its stripper are exported", () => {
    assert.deepEqual(Object.keys(turnReminder).sort(), ["TURN_REMINDER", "stripTurnReminder"]);
  });

  test("strips back to exactly what the user typed, multi-line text included", () => {
    for (const text of ["fix the bug", "line one\n\nline two", "  indented\n"]) {
      assert.equal(stripTurnReminder(legacyPayload(text)), text.replace(/\n+$/, ""));
    }
  });

  test("leaves text without the reminder alone, as in sessions from before or after it was sent", () => {
    assert.equal(stripTurnReminder("fix the bug"), "fix the bug");
    assert.equal(stripTurnReminder(`${TURN_REMINDER} and then more`), `${TURN_REMINDER} and then more`);
  });

  test("a resumed transcript shows the user's text, not the reminder", () => {
    const conversation: Conversation = {
      sessionId: "ctx_reminder",
      createdAt: new Date(),
      messages: [
        { role: "user", content: legacyPayload("commit this") },
        { role: "assistant", content: "done" },
      ],
    };
    const [first] = conversationToMessages(conversation);
    assert.equal((first as { text: string }).text, "commit this");
  });

  test("a resumed transcript strips it from inside the runtime's fence too", () => {
    const fenced = `${FENCE_OPEN_PREFIX}task:event>\n${legacyPayload("commit this")}\n${FENCE_CLOSE}`;
    const conversation: Conversation = {
      sessionId: "ctx_fenced",
      createdAt: new Date(),
      messages: [
        { role: "user", content: fenced },
        { role: "assistant", content: "done" },
      ],
    };
    const [first] = conversationToMessages(conversation);
    assert.equal((first as { text: string }).text, "commit this");
  });

  test("the session list shows the user's first prompt without it", () => {
    const [line] = formatSessionsList(
      [{ sessionId: "ctx_1", createdAt: new Date(), firstPrompt: legacyPayload("hi"), sessionIds: ["ses_1"], workdir: process.cwd() }] as never,
    );
    assert.ok(line.endsWith("  hi"), line);
    assert.ok(!line.includes("Note from nexus"));
  });
});
