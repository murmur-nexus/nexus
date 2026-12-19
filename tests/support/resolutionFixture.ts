// The resolution tests' fixture: what murmur-sdk-ts asks the stub `mur` for — the
// listing and each context's conversation — plus a workdir with a murmur.yaml.
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { listedSession, shownConversation, type InstalledMurStub } from "./murStub.js";

export interface FixtureSession {
  /** The run. Omitted `contextId` means a session that ran no task. */
  id: string;
  contextId?: string;
  createdMs: number;
  messages: Array<{ role: string; content: unknown }>;
  /**
   * A capsule on `inference.transport: process`: the harness owns the
   * conversation, so murmur writes no record and the saved turns are all there is.
   */
  historyOnly?: string[];
}

// Builds both halves of what resolution asks for: the sessions the stub `mur` lists,
// each with its records directory at `$HOME/listed/<ses_id>` and the context its
// first task ran under, and what `mur conversation show` gives for those contexts.
export function makeFixture(
  mur: InstalledMurStub,
  record: string,
  sessions: FixtureSession[],
): { home: string; workdir: string } {
  const home = mkdtempSync(path.join(tmpdir(), "nexus-home-"));
  const workdir = mkdtempSync(path.join(tmpdir(), "nexus-work-"));
  process.env.HOME = home;
  writeFileSync(path.join(workdir, "murmur.yaml"), `name: ${record}\nversion: "0.1.0"\n`);

  mur.setListing(
    workdir,
    [...sessions]
      .sort((a, b) => b.createdMs - a.createdMs)
      .map((s) => listedSession(s.id, path.join(home, "listed", s.id), s.createdMs, s.contextId)),
  );

  const shown = new Set<string>();
  for (const s of sessions) {
    mkdirSync(path.join(home, "listed", s.id), { recursive: true });

    if (!s.contextId) continue;

    if (s.historyOnly) {
      const histDir = path.join(workdir, ".murmur", "nexus-history");
      mkdirSync(histDir, { recursive: true });
      writeFileSync(
        path.join(histDir, `${s.contextId}-presentation-history.json`),
        JSON.stringify({
          version: 2,
          contextId: s.contextId,
          turns: s.historyOnly.map((userText, index) => ({
            index,
            userText,
            assistantText: "answered",
            message: {
              id: `a-${index}`,
              role: "agent",
              taskId: `tsk-${index}`,
              finalState: "completed",
              items: [{ kind: "text", content: "answered", complete: true }],
            },
          })),
        }),
      );
    }

    // Runs of one conversation share one show.
    if (shown.has(s.contextId)) continue;
    shown.add(s.contextId);
    mur.setConversation(
      s.contextId,
      s.historyOnly
        ? shownConversation(s.contextId, { harnessSession: { sessionId: "sess-1", createdMs: s.createdMs } })
        : shownConversation(s.contextId, { createdMs: s.createdMs, messages: s.messages }),
    );
  }
  return { home, workdir };
}
