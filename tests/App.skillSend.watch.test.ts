// S7: a skill typed while watching a team member. Watching sends nothing; steering
// sends the instructions alone as the steered message, and writes nothing anywhere.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  launchApp,
  resetFakeCapsuleScripts,
  getStreamedPayloads,
  getLastStreamOptions,
} from "./support/streamHarness.js";
import { SlashRegistry, builtinSlashProvider } from "../src/components/commandRegistry.js";
import { folderSkillsProvider } from "../src/folderSkills.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { attachTarget } from "../src/capsuleRegistry.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";

const FRM = formationId("a");
const NOT_HERE_NOTE =
  "The skill's other files were not available to the capsule (nexus did not launch it on this machine), so only its instructions were sent.";
const plain = (lines: readonly string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const history = (tui: any): string[] => plain(tui.history as string[]);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const transcript = (tui: any): string => history(tui).map((r) => r.trim()).join(" ").replace(/\s+/g, " ");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let apps: any[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.detach({ kind: "detached" });
});

function tree(dir: string): string[] {
  return (fs.readdirSync(dir, { recursive: true }) as string[]).sort();
}

function fixture(): { home: string; workdir: string; slashRegistry: SlashRegistry } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-skillwatch-home-"));
  const dir = path.join(home, ".claude", "skills", "hello");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    "---\nname: hello\ndescription: test hello\n---\nReply with the word $0 and list the files in ${CLAUDE_SKILL_DIR}\n",
  );
  fs.writeFileSync(path.join(dir, "notes.txt"), "notes\n");
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-skillwatch-work-"));
  const slashRegistry = new SlashRegistry({ cwd: home, home, env: {}, config: DEFAULT_CONFIG }, [builtinSlashProvider, folderSkillsProvider]);
  return { home, workdir, slashRegistry };
}

function watchOptions() {
  return {
    watch: {
      target: attachTarget(capsuleRecord({ sessionId: "ses_worker", url: "127.0.0.1:40999", formationId: FRM, formationMember: "worker" })),
      member: "worker",
      formationId: FRM,
      onDetach: () => {},
    },
  };
}

describe("S7: a skill typed in a watch", () => {
  test("watching: nothing is sent and no row is added", async () => {
    resetFakeCapsuleScripts();
    const { workdir, slashRegistry } = fixture();
    const { app, tui } = await launchApp({ ...watchOptions(), workdir, slashRegistry });
    apps.push(app);
    await wait(100);

    app.sessionScreen.onSend("/hello banana");
    await wait(100);

    assert.deepEqual(getStreamedPayloads(), []);
    assert.equal(app.messages.filter((m: { role: string }) => m.role === "user").length, 0);
    assert.ok(!transcript(tui).includes("/hello"), transcript(tui));
  });

  test("steering: one body-only payload on the steering path, one compact row, nothing written", async () => {
    resetFakeCapsuleScripts();
    const { home, workdir, slashRegistry } = fixture();
    const homeBefore = tree(home);
    // workdir set on purpose: a watched member's folder is never one nexus writes to.
    const { app, tui } = await launchApp({ ...watchOptions(), workdir, slashRegistry });
    apps.push(app);
    await wait(100);

    app.sessionScreen.onSteerRequested();
    app.sessionScreen.onSteerConfirmed();
    app.sessionScreen.onSend("/hello banana");
    await wait(200);

    const payloads = getStreamedPayloads();
    assert.equal(payloads.length, 1);
    const payload = payloads[0];
    assert.ok(payload.startsWith("/hello banana · claude\n\n"), payload);
    assert.ok(payload.includes("Reply with the word banana and list the files in ${CLAUDE_SKILL_DIR}"), payload);
    assert.ok(payload.includes("\nSkill folder: not available to you; paths in the instructions that point into it cannot be read.\n"));
    assert.ok(payload.endsWith("--- end skill hello ---"), payload);
    assert.ok(!payload.includes("Note from nexus"), payload);
    // A member whose conversation policy is not known yet gets this window's own conversation.
    assert.equal(getLastStreamOptions()?.contextId, app.conversationId);

    assert.equal(history(tui).filter((r) => r.trim() === "› /hello banana · claude").length, 1, history(tui).join("\n"));
    assert.equal(history(tui).filter((r) => r.trim().startsWith("›")).length, 1);
    assert.ok(transcript(tui).includes(`› /hello banana · claude ${NOT_HERE_NOTE}`), transcript(tui));
    assert.ok(!transcript(tui).includes("Reply with the word"));

    assert.deepEqual(tree(workdir), []);
    assert.deepEqual(tree(home), homeBefore);
  });
});

describe("a steered message goes to the member exactly as typed", () => {
  test("steering with plain hello sends hello and nothing after it", async () => {
    resetFakeCapsuleScripts();
    const { workdir, slashRegistry } = fixture();
    const { app } = await launchApp({ ...watchOptions(), workdir, slashRegistry });
    apps.push(app);
    await wait(100);

    app.sessionScreen.onSteerRequested();
    app.sessionScreen.onSteerConfirmed();
    app.sessionScreen.onSend("hello");
    await wait(200);

    assert.deepEqual(getStreamedPayloads(), ["hello"]);
  });
});
