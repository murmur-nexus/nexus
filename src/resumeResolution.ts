import os from "node:os";
import path from "node:path";
import { getConversation, SessionNotFoundError } from "./client.js";
import type { Conversation } from "./client.js";
import { findResumableSession, listResumableSessions, listUnrecordedCapsules } from "./sessionCatalog.js";
import { formatEmptyResume } from "./emptyResume.js";
import { cannotListMessage, murCannotListLines } from "./murCannotList.js";
import { capsuleUrl, probeCapsuleDoor, readMachineCapsules } from "./capsuleRegistry.js";
import type { Formation } from "./capsuleRegistry.js";
import { formatAge, formatFormationsList } from "./formationView.js";
import { doorRefusalMessage } from "./doorToken.js";
import type { UrlDoorToken } from "./doorToken.js";
import type { CapsuleRecord } from "./capsuleRegistry.js";
import type { ResumableSession } from "./sessionCatalog.js";
import { stripUntrustedFence } from "./untrustedFence.js";
import { stripTurnReminder } from "./turnReminder.js";
import { sanitizeWireText } from "./handoffs.js";
import { adoptHarnessRuns } from "./launchProfile.js";

// ── --continue / --resume resolution ────────────────────────────────────────
//
// Runs to completion (including its error cases) before Terminal/TUI/App are
// constructed, so a bad --resume <id> or a --url + resume combination never
// flashes a TUI screen before failing.
//
// What resolution produces is a session and the conversation it holds. The user
// names the session (`ses_…`, one per run of the capsule, what `mur trace show`
// takes and what the picker lists); the launch sends the conversation id (`ctx_…`,
// the record that session's tasks appended to) with every message. A context id is
// accepted too, since a conversation directory is named by one and a person may be
// holding that instead.

export type ResumeOutcome =
  | { kind: "none" }
  // `conversation` is absent for a capsule whose harness owns the conversation:
  // murmur records no messages for it, and the resume replays this window's own
  // presentation history instead.
  | { kind: "resume"; session: ResumableSession; conversation?: Conversation }
  // `--resume` with no id: the sessions to choose from, for the caller to put in
  // front of the user. Resolution stops here because picking needs a screen.
  // `unrecorded` are live standalone capsules none of them accounts for, named when the
  // list is empty. `formations` are the teams running on this machine, each with at
  // least one member listed.
  | { kind: "pick"; sessions: ResumableSession[]; unrecorded: CapsuleRecord[]; formations: Formation[] }
  // `--url` alone, probed and matched to a session this project has no local record
  // of — a genuinely foreign host, or a session this project never recorded. The
  // caller still connects; this is what lets it say so instead of opening a
  // scrollback that looks complete but is empty. `catalogRefusal` is set when the
  // `mur` on $PATH could not list this project's sessions, so nexus could not look
  // for a record at all: why, and how to point nexus at a `mur` that can.
  | { kind: "remoteNoHistory"; sessionId: string; url: string; catalogRefusal?: string }
  // `notFound` is set only when `--resume <id>` named a session with no conversation to continue.
  | { kind: "error"; message: string; notFound?: true };

export { formatEmptyResume };

/** The "History unavailable" warning for a `--url` capsule this project has no record of. */
export function formatRemoteNoHistory(outcome: { sessionId: string; url: string; catalogRefusal?: string }): string {
  const { sessionId, url, catalogRefusal } = outcome;
  if (catalogRefusal === undefined) {
    return (
      `The capsule at ${url} answers for session ${sessionId}, but this project has no local ` +
      `record of it — connecting without conversation history.`
    );
  }
  return (
    `The capsule at ${url} answers for session ${sessionId}, but nexus could not look for a local ` +
    `record of it — connecting without conversation history.\n${catalogRefusal}`
  );
}

/** A listing the `mur` on $PATH could not run, with nexus's account of why. */
class CannotList {
  constructor(readonly lines: string[]) {}
}

/**
 * Runs `list`, resolving with nexus's account of a `mur` that cannot list sessions
 * in place of that error. Any other error is rethrown as it was.
 */
async function orCannotList<T>(rerun: string, list: () => Promise<T>): Promise<T | CannotList> {
  try {
    return await list();
  } catch (err) {
    const lines = murCannotListLines(err, rerun);
    if (lines === undefined) throw err;
    return new CannotList(lines);
  }
}

function cannotListOutcome(rerun: string, refusal: CannotList): ResumeOutcome {
  return { kind: "error", message: cannotListMessage(rerun, refusal.lines) };
}

export interface ResolveResumeArgs {
  continueFlag: boolean;
  /** `--resume <id>`. An empty string is `--resume` with no id, which opens the picker. */
  resumeId?: string;
  url?: string;
  workdir: string;
  /** Overrides the `fetch` used to probe a remote capsule's agent card. */
  fetchImpl?: typeof fetch;
  /** The door token `--url` presents — see `resolveUrlDoorToken`. */
  urlDoorToken?: UrlDoorToken;
}

export async function resolveResume(args: ResolveResumeArgs): Promise<ResumeOutcome> {
  const { continueFlag, url, workdir } = args;
  const wantsPicker = args.resumeId === "";
  const resumeId = args.resumeId === "" ? undefined : args.resumeId;

  if ((continueFlag || resumeId || wantsPicker) && url) {
    return {
      kind: "error",
      message:
        "--continue/--resume require a local capsule, not --url: pass no --continue/--resume and nexus will " +
        "recover a remote session's history automatically when this project has a local record of it.",
    };
  }
  if (continueFlag && (resumeId || wantsPicker)) {
    return { kind: "error", message: "Use either --continue or --resume <id>, not both." };
  }

  if (url) {
    const address = capsuleUrl(url);
    const probe = await probeCapsuleDoor(address, args.urlDoorToken?.token, args.fetchImpl);
    if (probe.kind === "token-required") {
      return {
        kind: "error",
        message: doorRefusalMessage({ status: 401, tokenPresented: false }, { url: address, via: "url", origin: "none" }),
      };
    }
    if (probe.kind === "refused") {
      return {
        kind: "error",
        message: doorRefusalMessage(probe.refusal, { url: address, via: "url", origin: args.urlDoorToken?.origin ?? "none" }),
      };
    }
    if (probe.kind !== "session") return { kind: "none" };
    const { sessionId } = probe;
    const session = await orCannotList(`nexus --url ${url}`, () => findResumableSession(workdir, sessionId));
    if (session instanceof CannotList) {
      return { kind: "remoteNoHistory", sessionId, url, catalogRefusal: session.lines.join("\n") };
    }
    if (!session) return { kind: "remoteNoHistory", sessionId, url };
    const outcome = await orCannotList(`nexus --url ${url}`, () => loadResumeTarget(session));
    if (outcome instanceof CannotList) {
      return { kind: "remoteNoHistory", sessionId, url, catalogRefusal: outcome.lines.join("\n") };
    }
    return outcome;
  }

  if (resumeId) {
    const rerun = `nexus --resume ${resumeId}`;
    const session = await orCannotList(rerun, () => findResumableSession(workdir, resumeId));
    if (session instanceof CannotList) return cannotListOutcome(rerun, session);
    if (!session) {
      return {
        kind: "error",
        message:
          `No session "${resumeId}" of this project has a conversation to continue. ` +
          `Run "nexus --resume" with no id to pick from the ones that do.`,
        notFound: true,
      };
    }
    const outcome = await orCannotList(rerun, () => loadResumeTarget(session));
    if (outcome instanceof CannotList) return cannotListOutcome(rerun, outcome);
    return outcome;
  }

  if (wantsPicker) {
    const rerun = "nexus --resume";
    // One read of the machine, shared by the sessions, the unrecorded capsules and the
    // teams, so all three describe the same moment.
    const pick = await orCannotList(rerun, async () => {
      const machine = await readMachineCapsules();
      return {
        sessions: await listResumableSessions(workdir, machine.capsules),
        unrecorded: await listUnrecordedCapsules(workdir, machine.capsules),
        formations: machine.formations.filter((f) => f.members.length > 0),
      };
    });
    if (pick instanceof CannotList) return cannotListOutcome(rerun, pick);
    return { kind: "pick", ...pick };
  }

  if (continueFlag) {
    // Not "none": the user asked for the most recent session, and nexus cannot tell
    // whether there is one.
    const rerun = "nexus --continue";
    const sessions = await orCannotList(rerun, () => listResumableSessions(workdir));
    if (sessions instanceof CannotList) return cannotListOutcome(rerun, sessions);
    const [newest] = sessions;
    if (!newest) return { kind: "none" };
    const outcome = await orCannotList(rerun, () => loadResumeTarget(newest));
    if (outcome instanceof CannotList) return cannotListOutcome(rerun, outcome);
    // A record that vanished between listing and loading is not worth an error on
    // the flag that only ever meant "the most recent one": start fresh instead.
    return outcome.kind === "error" ? { kind: "none" } : outcome;
  }

  return { kind: "none" };
}

/**
 * The conversation a chosen session holds, ready for the launch to replay and continue.
 *
 * Rejects as murmur-sdk-ts's getConversation does for a `mur` that cannot show it;
 * the callers in this module turn those into nexus's own words.
 */
async function loadResumeTarget(session: ResumableSession): Promise<ResumeOutcome> {
  let conversation: Conversation | undefined;
  try {
    conversation = await getConversation(session.contextId);
  } catch (err) {
    // No such context: the error below, unless a harness holds the conversation.
    if (!(err instanceof SessionNotFoundError)) throw err;
  }

  // A harness-held conversation is the ordinary case on `inference.transport:
  // process`, where the harness owns the conversation and murmur records no messages.
  // What was said is in this window's presentation history, which the resume replays
  // in the record's place — and a conversation this window never saw replays nothing
  // while still carrying on in the harness, which is the whole of what continuing it
  // means.
  if (session.heldBy === "harness") return { kind: "resume", session };
  if (conversation) return { kind: "resume", session, conversation };
  return {
    kind: "error",
    message: `Session "${session.sessionId}" names conversation ${session.contextId}, which has no record on disk.`,
  };
}

/**
 * What `App` takes to continue a resolved session: the ids and the record to replay.
 * Where its records are filed is not among them: every resume runs in the project
 * folder (see prepareRelaunch).
 */
export function resumeOptionsFor(outcome: { session: ResumableSession; conversation?: Conversation }): {
  sessionId: string;
  contextId: string;
  conversation?: Conversation;
} {
  const { session, conversation } = outcome;
  return {
    sessionId: session.sessionId,
    contextId: session.contextId,
    ...(conversation ? { conversation } : {}),
  };
}

type RelaunchPreparation =
  | { kind: "ready"; notice?: string }
  | { kind: "refused"; message: string };

/**
 * Readies the project folder `workdir` to relaunch an ended conversation whose newest
 * run is filed under another session root, which is a plain `mur run`'s. A record-held
 * conversation needs nothing: its record is keyed by capsule and context, not folder.
 * A harness-held one needs its transcript, which Claude Code filed under that run's
 * own work folder, linked into this project's folder in Claude Code's store first (adoptHarnessRuns);
 * without it the first turn fails E-RUN-036, so it is refused here instead.
 */
export function prepareRelaunch(
  workdir: string,
  session: ResumableSession,
  realHome: string = os.homedir(),
): RelaunchPreparation {
  if (path.resolve(session.workdir) === path.resolve(workdir)) return { kind: "ready" };
  const notice = `Continuing a conversation a plain \`mur run\` started under ${session.workdir}. This run works in ${workdir}.`;
  if (session.heldBy !== "harness") return { kind: "ready", notice };
  const adoption = adoptHarnessRuns(
    workdir,
    session.sessionIds.map((id) => path.join(session.workdir, id)),
    realHome,
  );
  switch (adoption.kind) {
    case "linked":
    case "already":
      return { kind: "ready", notice };
    case "missing":
      return {
        kind: "refused",
        message: [
          `nexus cannot continue session ${session.sessionId}: a plain \`mur run\` started this conversation under ${session.workdir}, and its harness transcript is not in ${adoption.looked[0]}, so relaunching it would fail E-RUN-036.`,
          `Its trace is still readable: mur trace show ${session.sessionIds[0]} --workdir=${session.workdir}`,
        ].join("\n"),
      };
    case "failed":
      return {
        kind: "refused",
        message: `nexus cannot continue session ${session.sessionId}: its harness transcript could not be linked into this project's Claude Code conversations: ${adoption.reason}`,
      };
  }
}

/**
 * The session chosen in the picker, loaded as `nexus --resume` loads one: a `mur`
 * that cannot show its conversation is an error outcome in nexus's words, not a
 * rejection.
 */
export async function loadPickedSession(session: ResumableSession): Promise<ResumeOutcome> {
  const rerun = "nexus --resume";
  const outcome = await orCannotList(rerun, () => loadResumeTarget(session));
  if (outcome instanceof CannotList) return cannotListOutcome(rerun, outcome);
  return outcome;
}

// ── Non-interactive listing ──────────────────────────────────────────────────

function truncate(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/**
 * The picker's list as plain lines, for a `nexus --resume` whose stdin is not a
 * terminal and so has nobody to pick. One session per line, newest first, named by
 * the id `nexus --resume <id>` takes, and tagged with its session root when that is
 * not the project folder (`workdir/`). Teams running on this machine, when there are
 * any, come first.
 */
export function formatSessionsList(
  sessions: readonly ResumableSession[],
  now: Date = new Date(),
  empty: { workdir: string; unrecorded: readonly CapsuleRecord[]; formations?: readonly Formation[] } = {
    workdir: process.cwd(),
    unrecorded: [],
  },
): string[] {
  const formations = empty.formations ?? [];
  const teams = formations.length > 0 ? [...formatFormationsList(formations), ""] : [];
  return [...teams, ...formatSessionLines(sessions, now, empty)];
}

function formatSessionLines(
  sessions: readonly ResumableSession[],
  now: Date,
  empty: { workdir: string; unrecorded: readonly CapsuleRecord[] },
): string[] {
  if (sessions.length === 0) return formatEmptyResume(empty.workdir, empty.unrecorded);
  const project = path.resolve(empty.workdir);
  return sessions.map((s) => {
    const age = formatAge(s.createdAt, now);
    const runs = s.sessionIds.length > 1 ? `  ${s.sessionIds.length} runs` : "";
    const root = path.resolve(s.workdir);
    const where = root !== project ? `  ${path.relative(project, root)}/` : "";
    const prompt = s.firstPrompt ? truncate(sanitizeWireText(stripTurnReminder(stripUntrustedFence(s.firstPrompt))), 60) : "(no recorded prompt)";
    return `${s.sessionId}  ${age}${runs}${where}  ${prompt}`;
  });
}
