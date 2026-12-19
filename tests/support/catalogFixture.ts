// Builds what the stub `mur` lists for a project's session catalog, under a scratch
// HOME and workdir: shared by tests/sessionCatalog*.test.ts.
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { listedSession, shownConversation, type InstalledMurStub } from "./murStub.js";

// A session as the stub `mur` lists it, with its records directory at
// `<home>/listed/<ses_id>`, plus the conversation `mur conversation show` gives for
// the context its tasks appended to.
// `contextId: undefined` is a run that never reached a task, which the listing gives
// a null `context_id`.
export interface CatalogFixture {
  id: string;
  contextId?: string;
  startedMs: number;
  messages?: Array<{ role: string; content: unknown }>;
  /** Lists the session but shows no record for it, as a deleted conversation looks. */
  omitRecord?: boolean;
  /**
   * Prompts this window saved as presentation history. With `omitRecord` and
   * `harnessSession`, that is a capsule on `inference.transport: process`: the
   * harness owns the conversation, so murmur writes no record and this is all
   * there is of what was said.
   */
  history?: string[];
  /** The harness session mur shows in a record's place on that transport. */
  harnessSession?: string;
}

// `nested` are sessions filed under the second session root, `<workdir>/workdir`, as
// a bare `mur run` in the project folder files them.
export function buildCatalog(
  mur: InstalledMurStub,
  record: string,
  sessions: CatalogFixture[],
  nested: CatalogFixture[] = [],
): { home: string; workdir: string } {
  const home = mkdtempSync(path.join(tmpdir(), "nexus-catalog-home-"));
  const workdir = mkdtempSync(path.join(tmpdir(), "nexus-catalog-work-"));
  process.env.HOME = home;
  writeFileSync(path.join(workdir, "murmur.yaml"), `name: ${record}\nversion: "0.1.0"\n`);

  const listedHome = home;
  const listing = (root: CatalogFixture[]) =>
    [...root]
      .sort((a, b) => b.startedMs - a.startedMs)
      .map((s) => listedSession(s.id, path.join(listedHome, "listed", s.id), s.startedMs, s.contextId));
  mur.setListing(workdir, listing(sessions));
  if (nested.length > 0) mur.setListing(path.join(workdir, "workdir"), listing(nested));
  const all = [...sessions, ...nested];

  for (const s of all) {
    mkdirSync(path.join(home, "listed", s.id), { recursive: true });

    if (s.contextId && s.history) {
      const histDir = path.join(workdir, ".murmur", "nexus-history");
      mkdirSync(histDir, { recursive: true });
      writeFileSync(
        path.join(histDir, `${s.contextId}-presentation-history.json`),
        JSON.stringify({
          version: 2,
          contextId: s.contextId,
          turns: s.history.map((userText, index) => ({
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
  }

  // One show per conversation, however many runs share it.
  const contexts = new Set(all.flatMap((s) => (s.contextId ? [s.contextId] : [])));
  for (const contextId of contexts) {
    const runs = all.filter((s) => s.contextId === contextId);
    const recorded = runs.find((s) => !s.omitRecord);
    const harness = runs.find((s) => s.harnessSession);
    const harnessSession = harness && { sessionId: harness.harnessSession, createdMs: harness.startedMs };
    if (recorded) {
      mur.setConversation(
        contextId,
        shownConversation(contextId, { createdMs: recorded.startedMs, messages: recorded.messages ?? [], harnessSession }),
      );
    } else if (harnessSession) {
      mur.setConversation(contextId, shownConversation(contextId, { harnessSession }));
    }
  }
  return { home, workdir };
}
