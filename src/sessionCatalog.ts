import path from "node:path";
import { listGroupedSessions, removeSessionRecords } from "murmur-sdk-ts";
import type { GroupedSession } from "murmur-sdk-ts";
import { listRunningCapsules } from "./capsuleRegistry.js";
import type { CapsuleRecord } from "./capsuleRegistry.js";
import { presentationHistorySummary } from "./presentationHistory.js";
import { murCannotListLines } from "./murCannotList.js";

export interface ResumableSession extends GroupedSession {
  /**
   * The session root this conversation's newest run is filed under — one of
   * `sessionRoots` of the project folder. It says where the records are, not where
   * a resume runs: every resume runs in the project folder (see prepareRelaunch).
   */
  workdir: string;
  /**
   * The capsule still serving this conversation, if a window left one running.
   *
   * Resuming such a row reattaches to it rather than launching another — same
   * process, same port, same workspace. Absent means nothing is running for it, and
   * resuming starts a capsule that continues the record.
   */
  running?: CapsuleRecord;
}

/**
 * The folders mur may have filed this project's sessions under, the project folder
 * first.
 *
 * mur files a session by the work folder it ran in. Nexus launches with
 * `--workdir=<dir>`, so its sessions are under `<dir>`; a bare `mur run` in the same
 * folder takes mur's default, `<manifest-dir>/workdir`, so its sessions are under
 * `<dir>/workdir`. `workdir` is kept exactly as given.
 *
 * A stopgap for mur listing every session root of a project folder itself
 * (`mur trace list --project=<dir> --json`, as `mur trace show <frm_…>` already
 * searches both); once mur offers that, this is the one place to change.
 */
export function sessionRoots(workdir: string): readonly [string, string] {
  return [workdir, path.join(workdir, "workdir")];
}

function newer(a: Date | undefined, b: Date | undefined): boolean {
  return (a?.getTime() ?? -Infinity) > (b?.getTime() ?? -Infinity);
}

/**
 * One list of conversations from the per-root listings of `sessionRoots`, newest
 * first, one row per conversation whichever roots its runs are filed under.
 *
 * A conversation listed by several roots is one row: its latest run decides
 * `createdAt` and the row's `workdir` (the earlier root on a tie), every run of
 * every root is in `sessionIds` (newest group first), and a root holding the
 * conversation record names what the row shows.
 */
export function mergeRootListings(
  listings: ReadonlyArray<{ root: string; sessions: readonly GroupedSession[] }>,
): Array<GroupedSession & { workdir: string }> {
  const byContext = new Map<string, Array<{ root: string; session: GroupedSession }>>();
  for (const { root, sessions } of listings) {
    for (const session of sessions) {
      const groups = byContext.get(session.contextId) ?? [];
      groups.push({ root, session });
      byContext.set(session.contextId, groups);
    }
  }

  const rows = [...byContext.values()].map((groups) => {
    if (groups.length === 1) return { ...groups[0].session, workdir: groups[0].root };
    // Stable: on a tie the earlier root, which `listings` gives first, stays first.
    const newestFirst = [...groups].sort((a, b) =>
      newer(b.session.createdAt, a.session.createdAt) ? 1 : newer(a.session.createdAt, b.session.createdAt) ? -1 : 0,
    );
    const newest = newestFirst[0];
    const shown = groups.find((g) => g.session.heldBy === "record") ?? newest;
    // mur session ids are `ses_` + a UUIDv7, whose leading timestamp makes string
    // order start order: the smallest is the run that began the conversation, and
    // stays the row's name however it is continued.
    const sessionId = groups.map((g) => g.session.sessionId).sort()[0];
    return {
      sessionId,
      sessionIds: [...new Set(newestFirst.flatMap((g) => g.session.sessionIds))],
      contextId: newest.session.contextId,
      createdAt: newest.session.createdAt,
      firstPrompt: shown.session.firstPrompt,
      messageCount: shown.session.messageCount,
      heldBy: shown.session.heldBy,
      workdir: newest.root,
    };
  });

  return rows.sort((a, b) => (newer(b.createdAt, a.createdAt) ? 1 : newer(a.createdAt, b.createdAt) ? -1 : 0));
}

/**
 * Every root's listing, merged. A root mur refuses fails the whole listing with
 * that error — a list from the root that answered would pass for complete.
 *
 * One root after the other rather than together, so a `mur` that cannot list is
 * asked once and nothing further runs past its refusal.
 */
async function listAllRoots(workdir: string): Promise<Array<GroupedSession & { workdir: string }>> {
  const listings: Array<{ root: string; sessions: GroupedSession[] }> = [];
  for (const root of sessionRoots(workdir)) {
    listings.push({ root, sessions: await listGroupedSessions(root) });
  }
  return mergeRootListings(listings);
}

/**
 * Any run of this conversation may be the one still serving it, and the newest is the
 * one to prefer: an older window that never cleaned up is the stale note, and its
 * process is gone or answering for a conversation this one has moved on from.
 */
function attachRunning(
  session: GroupedSession & { workdir: string },
  running: Map<string, CapsuleRecord>,
): ResumableSession {
  const live = session.sessionIds
    .map((id) => running.get(id))
    .filter((record): record is CapsuleRecord => record !== undefined)
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0];

  return live ? { ...session, running: live } : { ...session };
}

/**
 * What a row shows for a conversation murmur keeps no messages for.
 *
 * The SDK lists such a conversation — the harness session map says the harness
 * holds it — but reports only what murmur has, which is the session id and nothing
 * a person would recognise the row by. The turns this window saved are the only
 * account of what was said, so they are what it is named by here. A conversation
 * this window never saw keeps the empty row: it is still continuable, and saying
 * so with no prompt beats leaving it out.
 */
function withSavedTurns<S extends GroupedSession>(workdir: string, session: S): S {
  if (session.heldBy !== "harness") return session;
  const summary = presentationHistorySummary(workdir, session.contextId);
  if (!summary) return session;
  return { ...session, firstPrompt: summary.firstPrompt, messageCount: summary.messageCount };
}

/**
 * Every conversation of this project that can be continued, from every root of
 * `sessionRoots`, most recently used first. `running` is the machine's capsules, when
 * the caller has already read them; without it, mur is asked here.
 */
export async function listResumableSessions(
  workdir: string,
  running?: Map<string, CapsuleRecord>,
): Promise<ResumableSession[]> {
  const sessions = await listAllRoots(workdir);
  const capsules = running ?? (await listRunningCapsules());
  return sessions.map((session) => attachRunning(withSavedTurns(workdir, session), capsules));
}

/** The conversation `id` names, by any run of it or by its own id. */
export async function findResumableSession(
  workdir: string,
  id: string,
): Promise<ResumableSession | undefined> {
  const session = (await listAllRoots(workdir)).find((s) => s.contextId === id || s.sessionIds.includes(id));
  if (!session) return undefined;
  return attachRunning(withSavedTurns(workdir, session), await listRunningCapsules());
}

/**
 * Live standalone capsules on this machine that no listed conversation of `workdir`
 * accounts for, newest first — what a bare `mur run` leaves, since a capsule that ran
 * no recorded task yields no row. A formation member is never one: teams are listed
 * on their own. `running` is the machine's capsules, when the caller has already read
 * them; without it, mur is asked here. Read only.
 */
export async function listUnrecordedCapsules(
  workdir: string,
  running?: Map<string, CapsuleRecord>,
): Promise<CapsuleRecord[]> {
  const accounted = new Set((await listAllRoots(workdir)).flatMap((s) => s.sessionIds));
  const capsules = running ?? (await listRunningCapsules());
  return [...capsules.values()]
    .filter((record) => record.formationId === undefined && !accounted.has(record.sessionId))
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

/**
 * Asks mur (`mur trace rm`, through murmur-sdk-ts) to remove everything it keeps for
 * one ended session of `workdir`, for a capsule being discarded rather than kept: the
 * session's directory in the work folder, its records directory and a stale running
 * record. The conversation record stays. Nexus names no path; mur decides what is
 * the session's.
 *
 * Undefined when mur removed it or found nothing of it left. Lines, saying what to
 * tell the user, when mur could not be asked or refused — then the session stays.
 * A bad id is no reason to hold a window open or to say anything, and is undefined too.
 */
export function discardSessionRecords(workdir: string, sessionId: string): string[] | undefined {
  try {
    removeSessionRecords(workdir, sessionId);
  } catch (err) {
    const lines = murCannotListLines(err, "nexus");
    if (lines !== undefined) return [`Left session ${sessionId} in place: mur did not remove it.`, ...lines];
    // best-effort: a bad id (TypeError) is nothing to tell the user
  }
  return undefined;
}
